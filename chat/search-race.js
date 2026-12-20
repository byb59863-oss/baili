'use strict';
/* 搜索提速：多个搜索源「对冲」着跑，谁先给出结果就用谁，而不是排队一个个试。
 *
 * 以前（runWebSearch）：SearXNG（最多等 8 秒，空结果还重搜一次）→ 无头浏览器搜 Google / Bing / 百度（每个引擎最多 25 秒）
 *   → 智谱 → Kimi，前一个彻底失败才试下一个。最慢、最重的排在最快的前面，一次搜索动辄十几秒到几十秒。
 * 现在：
 *   1. 第一个源立刻开跑；
 *   2. 其余的源各有一个 hedgeMs：比赛开始后过了这么久还没人给出结果，就把它也放出来一起跑（对冲）；
 *   3. 任何一个源失败 / 超时 / 空结果，下一个还没开始的源立刻放出来，不用等满 hedgeMs；
 *   4. hedgeMs = Infinity 的源只在前面全部失败后才跑（无头浏览器就是这种：又重又慢，只做最后兜底）；
 *   5. 第一个拿到非空结果的就返回，其余源的结果直接丢掉。
 * 纯函数 + 依赖注入，不碰网络，方便单测。 */

const defaultEmpty = (r) => r == null || !String(r).trim() || /^没有搜到相关结果/.test(String(r).trim());
const msgOf = (e) => String((e && e.message) || e || '未知错误').slice(0, 160);

/**
 * @param {{name:string, run:()=>Promise<string>, hedgeMs?:number, timeoutMs?:number}[]} sources 按优先级排好；hedgeMs 不写 = 0（和第一个同时开跑）
 * @param {{isEmpty?:(r:any)=>boolean, now?:()=>number, onStart?:(name:string)=>void, onFail?:(name:string, why:string)=>void}} [opts]
 * @returns {Promise<{text:string, source:string, ms:number}>} 全部失败 → reject，error.allEmpty = 每个源都只是「没结果」（不是报错）
 */
function raceSearch(sources, opts) {
  const o = opts || {};
  const isEmpty = o.isEmpty || defaultEmpty;
  const now = o.now || Date.now;
  const list = (Array.isArray(sources) ? sources : []).filter((s) => s && typeof s.run === 'function');
  if (!list.length) return Promise.reject(new Error('没有可用的搜索源'));
  const t0 = now();
  const safe = (fn, a, b) => { if (typeof fn !== 'function') return; try { fn(a, b); } catch (_) { /* 日志回调出错不影响搜索 */ } };
  return new Promise((resolve, reject) => {
    const fails = [];
    const timers = [];
    const began = list.map(() => false);
    let running = 0, settled = false, hardFail = false;
    const finish = (fn, v) => { if (settled) return; settled = true; timers.forEach(clearTimeout); fn(v); };
    const startNext = () => { const i = began.indexOf(false); if (i >= 0) start(i); };
    const failed = (i, why, empty) => {
      running--;
      if (settled) return;
      if (!empty) hardFail = true;
      fails.push(list[i].name + '：' + why);
      safe(o.onFail, list[i].name, why);
      if (!began.every(Boolean)) { startNext(); return; }   // 前面的挂了：下一个立刻上，不等 hedgeMs
      if (running === 0) finish(reject, Object.assign(new Error('搜索全部失败 → ' + fails.join('；')), { allEmpty: !hardFail }));
    };
    const start = (i) => {
      if (settled || began[i]) return;
      began[i] = true; running++;
      const s = list[i];
      safe(o.onStart, s.name);
      let over = false;
      const once = () => { if (over) return false; over = true; return true; };
      if (s.timeoutMs > 0) timers.push(setTimeout(() => { if (once()) failed(i, '超时 ' + Math.round(s.timeoutMs / 1000) + ' 秒', false); }, s.timeoutMs));
      Promise.resolve().then(() => s.run()).then(
        (r) => {
          if (!once()) return;
          if (isEmpty(r)) failed(i, '没有结果', true);
          else finish(resolve, { text: String(r), source: s.name, ms: now() - t0 });
        },
        (e) => { if (once()) failed(i, msgOf(e), false); },
      );
    };
    start(0);
    list.forEach((s, i) => {
      if (i === 0) return;
      const h = s.hedgeMs == null ? 0 : Number(s.hedgeMs);
      if (!Number.isFinite(h)) return;   // Infinity：只在前面都失败后才跑（不能交给 setTimeout，Node 会当成 1ms）
      if (h <= 0) start(i); else timers.push(setTimeout(() => start(i), h));
    });
  });
}

/** 搜索结果的短时缓存：同一个搜索词 ttl 内直接用上次的；同时在跑的相同搜索词共用一次请求；失败不缓存。 */
function createSearchCache(cfg) {
  const c = cfg || {};
  const ttlMs = c.ttlMs == null ? 60000 : c.ttlMs;
  const max = c.max || 100;
  const now = c.now || Date.now;
  const store = new Map();
  const norm = (q) => String(q || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return {
    wrap(q, fn) {
      const k = norm(q);
      const hit = store.get(k);
      if (ttlMs > 0 && hit && now() - hit.at < ttlMs) return hit.p;
      const p = Promise.resolve().then(fn);
      const ent = { at: now(), p };
      store.set(k, ent);
      p.catch(() => { if (store.get(k) === ent) store.delete(k); });
      if (store.size > max) store.delete(store.keys().next().value);
      return p;
    },
    clear() { store.clear(); },
    size() { return store.size; },
  };
}

module.exports = { raceSearch, createSearchCache, defaultEmpty };
