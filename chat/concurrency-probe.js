// 并发极限探测：找出某个模型「同时能跑多少路」而不被限流。
//
// 做法：一路一路加（1,2,4,8,12,16,24,32,48,64…），每一档同时发 n 个请求并让它们互相重叠；
//   · 全部成功且没明显变慢（P95 不超过基线的 1.6 倍）→ 这档通过，往上加
//   · 出现 429 / 5xx / 超时，或者 P95 耗时被拖慢到基线的 1.6 倍以上（服务商在排队而不是拒绝）→ 这档不通过
//   不通过的那一档先歇一会儿再原样重试一次（排除「每分钟请求数」窗口被前面几档用光造成的误判），还不过才算真的撞线
//   然后在「最后通过的一档」和「第一个失败的一档」之间二分，最后复验一次；实际使用值 = 实测极限 × 安全折扣。
//
// 本模块不碰网络：调用方传 fire(i) —— 发一个请求，永远 resolve（不 reject），返回
//   { ok: boolean, status?: number, ms: number, retryAfterMs?: number, fatal?: boolean, error?: string }
//   fatal = true 表示不是限流问题（密钥错 / 欠费 / 模型不存在），直接中止整个探测。
'use strict';

const DEFAULT_LEVELS = [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128];
const real = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]; };

async function probe(o) {
  const fire = o.fire;
  if (typeof fire !== 'function') throw new Error('probe: 需要 fire(i)');
  const max = Math.max(1, o.max || 64);
  const levels = (o.levels || DEFAULT_LEVELS).filter((n) => n <= max);
  if (!levels.includes(max) && max > (levels[levels.length - 1] || 0)) levels.push(max);
  const safety = o.safety > 0 && o.safety <= 1 ? o.safety : 0.8;
  const cooldown = o.cooldownMs == null ? 8000 : o.cooldownMs;
  const slowFactor = o.slowFactor || 1.6;
  const slowMinMs = o.slowMinMs == null ? 1000 : o.slowMinMs;   // 比基线慢不到这么多毫秒就不算排队（耗时本身很短时，倍数会被抖动放大）
  const maxRequests = o.maxRequests || 400;
  const sleep = o.sleep || real;
  const log = o.onLevel || (() => {});

  let requests = 0, baseline = 0, lastRetryAfter = 0;
  const history = [];

  async function burst(n) {
    if (requests + n > maxRequests) { const e = new Error('已达到请求数上限 ' + maxRequests + '（--max-requests），为避免费用失控中止'); e.code = 'BUDGET'; throw e; }
    requests += n;
    const rs = await Promise.all(Array.from({ length: n }, (_, i) => Promise.resolve().then(() => fire(i)).catch((e) => ({ ok: false, ms: 0, error: String((e && e.message) || e) }))));
    const fatal = rs.find((r) => r && r.fatal);
    if (fatal) { const e = new Error(fatal.error || ('不可恢复的错误（HTTP ' + (fatal.status || '?') + '）')); e.code = 'FATAL'; e.status = fatal.status; throw e; }
    const okMs = rs.filter((r) => r.ok).map((r) => r.ms);
    const r429 = rs.filter((r) => r.status === 429).length;
    const ra = Math.max(0, ...rs.map((r) => r.retryAfterMs || 0));
    if (ra) lastRetryAfter = ra;
    const res = { n, ok: okMs.length, r429, other: n - okMs.length - r429, p50: Math.round(median(okMs)), p95: Math.round(pct(okMs, 0.95)) };
    return res;
  }
  function judge(res) {
    if (res.r429) return '429 限流 ×' + res.r429;
    if (res.other) return res.other + ' 个请求失败/超时';
    // 服务商不拒绝、而是把超出的请求排队：最先变慢的是尾部（排到第 2 轮的那批），中位数要到上限的好几倍才动，所以看 P95
    if (baseline && res.p95 > baseline * slowFactor && res.p95 - baseline > slowMinMs) return 'P95 耗时 ' + res.p95 + 'ms，超过基线 ' + baseline + 'ms 的 ' + slowFactor + ' 倍（疑似服务商在排队）';
    return '';
  }
  // 测一档（失败的档位歇一会儿再原样重试一次）
  async function testLevel(n) {
    let res = await burst(n), why = judge(res);
    if (why) {
      const rest = Math.max(cooldown * 3, o.restMs == null ? 30000 : o.restMs, Math.min(lastRetryAfter, 90000));
      log({ n, passed: false, why, retrying: true, ...res });
      await sleep(rest);
      res = await burst(n); why = judge(res);
      res.retried = true;
    }
    res.passed = !why; res.why = why;
    history.push(res); log({ n, ...res });
    return res;
  }

  // 基线：单发 3 次取中位数（顺序发，互不重叠）
  const base = [];
  for (let i = 0; i < 3; i++) {
    if (requests + 1 > maxRequests) break;
    requests++;
    const r = await Promise.resolve().then(() => fire(0)).catch((e) => ({ ok: false, ms: 0, error: String(e && e.message || e) }));
    if (r && r.fatal) { const e = new Error(r.error || ('不可恢复的错误（HTTP ' + (r.status || '?') + '）')); e.code = 'FATAL'; e.status = r.status; throw e; }
    if (r && r.ok) base.push(r.ms);
    else if (r && r.status === 429) { await sleep(Math.max(cooldown, r.retryAfterMs || 0)); }
    if (i < 2) await sleep(Math.min(cooldown, 1500));
  }
  if (!base.length) { const e = new Error('单次请求就失败了，无法建立基线（检查密钥 / 模型名 / 网络）'); e.code = 'NOBASE'; throw e; }
  baseline = Math.round(median(base));
  log({ baseline });

  // 往上爬 → 二分 → 复验。中途撞到请求数上限不丢结果：good 只在「通过」时才前进，所以它永远是可靠的下限
  let good = 1, bad = 0, incomplete = false, capped = false;
  try {
    for (const n of levels) {
      if (n === 1) { good = 1; continue; }   // 1 档就是上面的基线
      await sleep(cooldown);
      const r = await testLevel(n);
      if (r.passed) good = n; else { bad = n; break; }
    }
    capped = !bad;   // 一直没撞线：真实极限 ≥ 测试上限
    // 二分：good < 真实极限 < bad
    if (bad) {
      let lo = good, hi = bad;
      while (hi - lo > Math.max(1, Math.round(lo * 0.1)) && hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        await sleep(cooldown);
        const r = await testLevel(mid);
        if (r.passed) { lo = mid; good = lo; } else hi = mid;   // good 随通过的档位逐步前进：中途撞到预算也不丢进展
      }
      good = lo;
    }
    // 复验：极限值再单独测一次，不稳就按 85% 往下退（最多两次）
    for (let k = 0; k < 2 && good > 1; k++) {
      await sleep(cooldown);
      const r = await testLevel(good);
      if (r.passed) break;
      good = Math.max(1, Math.floor(good * 0.85));
    }
  } catch (e) {
    if (e && e.code === 'BUDGET') incomplete = true; else throw e;
  }

  const limit = Math.max(1, good);
  const safe = Math.max(1, Math.floor(limit * safety));
  return { limit, safe, capped: capped && !incomplete, incomplete, baselineMs: baseline, requests, history, safety };
}

module.exports = { probe, DEFAULT_LEVELS };
