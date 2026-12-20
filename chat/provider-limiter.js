// 按「服务商 / 模型」限制并发 + 遇到 429 自动退避重试 + 多任务之间按需分路。
// 用法：await limiter.run('scnet', () => axios.post(...), { model: 'SCNet-Max' })
//
// 并发上限（从高到低）：
//   1) scripts/probe-concurrency.js 的本机探测值，或 API 页对真实 Key 的短请求探测值（多账号共享时取近 7 天最保守安全值）
//   2) 环境变量 <PROVIDER>_MAX_CONCURRENT（如 DEEPSEEK_MAX_CONCURRENT=8）
//   3) DEFAULT_CAP 里的内置值
//   都没有 = 不限制。传了 opts.model 才会按模型分开计数；不传还是整个服务商共用一个名额池（和旧版一样）。
// 429 重试：<PROVIDER>_RETRY_429（默认不重试）；等待时间优先用响应头 Retry-After，否则 1s、2s、4s…（带抖动，封顶 20s）。
// 402（余额不足）、其它错误一律不重试，原样抛出，交给 aegnt-models 的 classifyError / 死亡表换模型。
//
// 多任务分路（join / share）：批量任务（如 3D 分部件并发写作）先 join，然后每次要起新的一路之前问 share()：
//   只有自己 → 返回上限的全部（开满）；别的任务也在用 → 至少保证平均份额，别人没用完的空位也能借走。
'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const LS = require('./limit-store');
const modelCapabilities = require('./model-capabilities');
const als = new AsyncLocalStorage();   // lease.scope(fn) 里发起的所有请求自动算到这个任务头上：不用把 task 参数一层层传过 chatOnce / callOneModel

const DEFAULT_CAP = {};
const DEFAULT_RPM = {};   // 每分钟最多发起多少次请求（滚动 60 秒）；环境变量 <PROVIDER>_RPM 覆盖，0 / off = 不限
// 模型级默认并发：智谱免费 flash 免费层约 1 路，不给它单独分池+限 1 路的话，聊天/任务/探针一起上就自撞 429。
// 只限这两个免费模型，不拖慢同厂付费模型（glm-4.6 等仍不限，除非 env/探测给了上限）。
const DEFAULT_MODEL_CAP = { 'zhipu/glm-4.7-flash': 1, 'zhipu/glm-4.6v-flash': 1 };
// 429 默认退避重试次数（env <PROVIDER>_RETRY_429 覆盖，0 = 不重试）：免费层最容易撞限流的几家默认重试，
// 免得一次 429 就被死亡表标死换模型；探针等不想重试的调用可传 opts.retry429=0。
const DEFAULT_RETRY_429 = { zhipu: 2, gemini: 2, scnet: 3 };
const RPM_WINDOW_MS = Math.max(50, Number(process.env.LIMITER_RPM_WINDOW_MS) || 60 * 1000);   // 只有测试会改它
const slots = new Map();            // key -> { active, waitersHi, waitersLo, cur, ok, capSeen, tasks }；cur = 当前自适应上限（撞 429 降、连续成功升，不超过 capOf）
const GHOST_MS = 120000;            // 登记了的任务超过这么久既没有在途请求、也没问过份额 = 异常退出没 leave()，不再给它预留份额
const RAISE_AFTER = 15;             // 连续成功这么多次才把上限加 1
const RECOVER_MS = 60 * 1000;       // 撞过 429 之后，每隔这么久没有新的 429，就把上限回升一半（不用等几百次成功）

// 名额池的归属：探测过的模型（有精确到该模型的记录）单独一个池，上限按它自己的来；
// 没探测过的仍然整个服务商共用一个池——所以原来写 <PROVIDER>_MAX_CONCURRENT 当「账号总并发」的配置行为不变。
const poolModel = (provider, model) => (model && (LS.learnedCap(provider, model, true) || modelCapabilities.learnedConcurrency(provider, model) || DEFAULT_MODEL_CAP[provider + '/' + model]) ? model : undefined);
const keyOf = (provider, model) => (poolModel(provider, model) ? provider + '/' + model : String(provider));
// 探测值的下限：超算这类按「每分钟请求数」限流的服务商，短请求并发探测会先撞 RPM，把 RPM 误读成并发上限（实测：16 路只成功 8 个，
// 但同样 8 路长请求 100% 成功、30 路稳定）。探测值低于这个数就按这个数用——真撞到限流时 429 自适应会再往下降，不会硬顶。
const MIN_TRUSTED_CAP = {};
function capOf(provider, model) {
  const learned = LS.learnedCap(provider, model) || modelCapabilities.learnedConcurrency(provider, model);
  if (learned) return Math.max(learned, MIN_TRUSTED_CAP[provider] || 0);
  const env = process.env[String(provider).toUpperCase() + '_MAX_CONCURRENT'];
  if (env != null && env !== '') { const n = parseInt(env, 10); return Number.isFinite(n) && n > 0 ? n : Infinity; }
  const n = (model && DEFAULT_MODEL_CAP[provider + '/' + model]) || DEFAULT_CAP[provider];
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}
function rpmOf(provider, model) {
  const raw = process.env[String(provider).toUpperCase() + '_RPM'];
  if (raw != null && raw !== '') { if (/^(0|off|false)$/i.test(String(raw).trim())) return Infinity; const n = parseInt(raw, 10); return Number.isFinite(n) && n > 0 ? n : Infinity; }
  // 响应头学到的 RPM（OpenAI/Anthropic 等会给 x-ratelimit-limit-requests）：以前只存不用，现在进闸门；
  // 传了 model 用该模型的，没传用该厂商已学到的最保守值。学不到仍不限，不编造数字。
  const learned = modelCapabilities.learnedRpm(provider, model) || (model ? modelCapabilities.learnedRpm(provider) : 0);
  if (learned) return learned;
  return DEFAULT_RPM[provider] || Infinity;
}
function slotOf(provider, model) {
  model = poolModel(provider, model);
  const k = keyOf(provider, model);
  let s = slots.get(k);
  if (!s) { s = { active: 0, waitersHi: [], waitersLo: [], cur: 0, ok: 0, capSeen: 0, tasks: new Map(), provider, model, stamps: [], rpmCur: 0, rpmWaiting: 0 }; slots.set(k, s); }
  syncCap(s);
  return s;
}
// 配置的上限变了（比如刚探测完写了新值）：自适应上限直接对齐新值，不用靠「每 15 次成功 +1」慢慢爬
function syncCap(s) {
  const max = capOf(s.provider, s.model);
  if (!s.cur || s.cur > max || max !== s.capSeen) { s.cur = max; s.ok = 0; s.unknownCap = false; }
  s.capSeen = max;
  const rmax = rpmOf(s.provider, s.model);
  if (!s.rpmCur || s.rpmCur > rmax || s.rpmSeen !== rmax) { s.rpmCur = rmax; s.rpmSeen = rmax; }
}
// 优先级：普通聊天 / 单次请求是「高优先」；3D 分部件并发写作这类批量请求标 low（opts.low）。
// 1) 空位出来时，高优先的排队者先上；2) 批量请求永远给高优先留名额（总上限的 1/4，至少 1 个），
//    否则 12 路批量写部件把名额占满，用户在另一个对话里发的一句话要排几分钟才轮到（0 token 干等）。
const reserveOf = (cur) => (cur >= 4 ? Math.max(1, Math.floor(cur / 4)) : 0);   // [P3] 原 cur>=2 就留 1 路：上限 2 的模型批量任务只剩 1 路 = 串行（日志「上限 2 路，起步 1 路」）；上限 <4 不再给聊天预留
const lowLimit = (cur) => (Number.isFinite(cur) ? Math.max(1, cur - reserveOf(cur)) : Infinity);   // 上限未知（Infinity）时 Infinity - Infinity = NaN，批量请求会永远排队：不限就是不限
function enter(s, task) { s.active++; const t = task != null && s.tasks.get(task); if (t) { t.inflight++; t.last = Date.now(); } }
function abortError(signal) {
  const reason = signal && signal.reason;
  const err = new Error(reason instanceof Error ? reason.message : (reason == null ? '请求已取消' : String(reason)));
  err.name = 'AbortError'; err.code = 'ERR_CANCELED'; err.cancelled = true;
  if (reason instanceof Error) err.cause = reason;
  return err;
}
function throwIfAborted(signal) { if (signal && signal.aborted) throw abortError(signal); }
function sleepWithSignal(ms, signal) {
  if (!signal) return sleep(ms);
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    let timer;
    const clean = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
    const onAbort = () => { clean(); reject(abortError(signal)); };
    timer = setTimeout(() => { clean(); resolve(); }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
async function acquire(s, low, task, signal) {
  throwIfAborted(signal);
  syncCap(s);
  const lim = low ? lowLimit(s.cur) : s.cur;
  if (s.active < lim && !(low && s.waitersHi.length)) { enter(s, task); return; }
  const queue = low ? s.waitersLo : s.waitersHi;
  await new Promise((resolve, reject) => {
    const waiter = { resolve, reject, task, signal, queue, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        const i = queue.indexOf(waiter);
        if (i >= 0) queue.splice(i, 1);
        signal.removeEventListener('abort', waiter.onAbort);
        reject(abortError(signal));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    queue.push(waiter);
    if (signal && signal.aborted) waiter.onAbort();
  });
}
function pump(s) {   // 有空位就叫醒排队者：高优先先走；批量请求只在没越过它自己的名额上限时放行
  for (;;) {
    let w = null;
    if (s.active < s.cur && s.waitersHi.length) w = s.waitersHi.shift();
    else if (s.waitersLo.length && !s.waitersHi.length && s.active < lowLimit(s.cur)) w = s.waitersLo.shift();
    if (!w) break;
    if (w.signal && w.signal.aborted) {
      if (w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      w.reject(abortError(w.signal));
      continue;
    }
    if (w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
    enter(s, w.task); w.resolve();
  }
}
function release(s, task) {
  s.active = Math.max(0, s.active - 1);   // 先把名额还回去；上限被 429 调低时 active 仍 >= cur，pump 不会放新人进来（多出来的名额自然收回）
  const t = task != null && s.tasks.get(task); if (t) { t.inflight = Math.max(0, t.inflight - 1); t.last = Date.now(); }
  pump(s);
}

// 每分钟请求数闸门：429 是直接拒绝不排队，所以在本地先排队、等窗口腾出空位再发，比撞 429 再退避省时间也省重试额度。
// 批量请求（low）只用 80%，剩下的留给普通聊天。必须在拿到并发名额之后、真正发请求之前调用；发起时刻记入滚动窗口。
async function rpmGate(s, low, signal) {
  for (;;) {
    throwIfAborted(signal);
    syncCap(s);
    const cap = s.rpmCur;
    if (!Number.isFinite(cap) || cap <= 0) return;
    const now = Date.now();
    while (s.stamps.length && now - s.stamps[0] >= RPM_WINDOW_MS) s.stamps.shift();
    const lim = low ? Math.max(1, cap - Math.floor(cap / 5)) : cap;
    if (s.stamps.length < lim) { s.stamps.push(now); return; }
    const free = s.stamps[s.stamps.length - lim] + RPM_WINDOW_MS - now;
    s.rpmWaiting++;
    try { await sleepWithSignal(Math.max(50, free) + Math.floor(Math.random() * 200), signal); } finally { s.rpmWaiting--; }
  }
}

function onRateLimited(s) {   // 撞到 429：上限乘 0.7（至少留 2）
  s.ok = 0; s.last429 = Date.now();
  if (Number.isFinite(s.rpmCur) && s.rpmCur > 5) { s.rpmCur = Math.max(5, Math.floor(s.rpmCur * 0.85)); console.warn('[limiter] ' + keyOf(s.provider, s.model) + ' 每分钟请求数上限降到 ' + s.rpmCur); }
  // 上限未知（没探测、没配置）时 cur 是 Infinity：Infinity * 0.7 还是 Infinity，以前撞多少次 429 都降不下来。
  // 这里用「撞线那一刻实际在跑的路数」当作这个模型实测的上限，再往下打折，之后就能按它自适应
  if (!Number.isFinite(s.cur)) { s.cur = Math.max(2, s.active + 1); s.unknownCap = true; }
  if (s.cur > 2) { s.cur = Math.max(2, Math.floor(s.cur * 0.7)); console.warn('[limiter] ' + keyOf(s.provider, s.model) + ' 自适应上限降到 ' + s.cur); }
}
function onSuccess(s) {       // 连续成功：慢慢加回去，直到配置的上限；长时间没有 429 时按时间回升一半
  const rmax = rpmOf(s.provider, s.model);
  if (Number.isFinite(rmax) && s.rpmCur < rmax && s.last429 && Date.now() - s.last429 >= RECOVER_MS && Date.now() - (s.lastRpmRaise || 0) >= RECOVER_MS) { s.rpmCur = Math.min(rmax, s.rpmCur + Math.max(1, Math.ceil((rmax - s.rpmCur) / 2))); s.lastRpmRaise = Date.now(); }
  const max = capOf(s.provider, s.model);
  if (!s.cur || s.cur >= max) return;
  const now = Date.now();
  if (s.last429 && now - s.last429 >= RECOVER_MS && now - (s.lastRaise || 0) >= RECOVER_MS) {
    s.cur = Math.min(max, s.cur + Math.max(1, Math.ceil((Number.isFinite(max) ? (max - s.cur) : s.cur) / 2)));   // 上限未知（max=Infinity）时按当前值的一半回升，不能一下弹回无限
    s.lastRaise = now; s.ok = 0; pump(s); return;
  }
  if (++s.ok >= RAISE_AFTER) { s.cur++; s.ok = 0; pump(s); }
}
// 限流的文字特征：有的服务商（超算等）不一定回 HTTP 429，而是 200 / 400 / 流里的 error 事件带一句「Request Rate Reaches Maximum Limit」
const RATE_TEXT_RE = /rate\s*(reaches|limit)|too many requests|requests? per (minute|second)|请求频率|请求过于频繁|限流|触发.{0,6}(频控|限速)/i;
function rateTextOf(e) {
  let t = String((e && e.message) || '');
  const d = e && e.response && e.response.data;
  if (d != null && typeof d !== 'object' && typeof d !== 'function') t += ' ' + String(d).slice(0, 600);
  else if (d && typeof d === 'object' && !d.pipe) { try { t += ' ' + JSON.stringify(d).slice(0, 600); } catch (_) { /* 序列化失败就只看 message */ } }
  return t;
}
function statusOf(e) {
  const st = (e && e.response && e.response.status) || (e && e.status) || 0;
  if (st === 429) return 429;
  return RATE_TEXT_RE.test(rateTextOf(e)) ? 429 : st;   // 文字像限流的，一律当 429 处理（退避重试 + 自动降并发）
}
function retryAfterMs(e) {
  const h = e && e.response && e.response.headers;
  const v = h && (h['retry-after'] || h['Retry-After']);
  if (v == null) return null;
  const sec = Number(v);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}
const { sleep } = require('../core/util');

async function run(provider, fn, opts) {
  const low = !!(opts && opts.low), model = opts && opts.model, signal = opts && opts.signal;
  const task = (opts && opts.task != null) ? opts.task : (als.getStore() || {}).task;
  const s = slotOf(provider, model);
  const envRetry = process.env[String(provider).toUpperCase() + '_RETRY_429'];
  const max = Math.max(0, (opts && opts.retry429 != null) ? (parseInt(opts.retry429, 10) || 0)
    : (envRetry != null && envRetry !== '' ? (parseInt(envRetry, 10) || 0) : (DEFAULT_RETRY_429[provider] || 0)));
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    await acquire(s, low, task, signal);
    let err;
    try {
      throwIfAborted(signal);
      if (!(opts && opts.noRpmGate)) await rpmGate(s, low, signal);
      throwIfAborted(signal);
      const r = await fn();
      throwIfAborted(signal);
      try { modelCapabilities.recordResponse(provider, model, r, opts && opts.scope); } catch (_) { /* metrics must never break provider calls */ }
      onSuccess(s); return r;
    }
    catch (e) {
      err = e;
      try { modelCapabilities.recordResponse(provider, model, e && e.response, opts && opts.scope); } catch (_) { /* ignore metrics write errors */ }
      if (statusOf(e) === 429) onRateLimited(s);
    }
    finally { release(s, task); }     // 无论成功、失败还是准备重试，名额都在这里归还一次
    if (signal && signal.aborted) throw abortError(signal);
    if (statusOf(err) !== 429 || attempt >= max) throw err;
    const ra = retryAfterMs(err);   // 服务端给了就听服务端的（0 也算）；没给才自己退避
    const wait = Math.min(20000, ra != null ? ra : (1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5));
    console.warn('[limiter] ' + keyOf(provider, model) + ' 429，' + Math.round(wait) + 'ms 后重试（' + (attempt + 1) + '/' + max + '）');
    await sleepWithSignal(wait, signal);
  }
}

// ---------- 多任务分路 ----------
// join：一个批量任务开工前登记一下，收工时 leave()。task 是任意唯一标识（字符串/对象都行）。
// share(want)：此刻这个任务最多同时开几路 = 上限 − 普通请求正在用的 − 其他已登记任务「各自应得的份额或实际在用的、取大」。
//   · 只有自己 → 上限的全部（扣掉保留给聊天的 1/4），「直接开满」
//   · 别的任务也登记了 → 先给它们留出平均份额 floor(上限 / 任务数)，哪怕它们还没起满；谁占得多谁自己让（已在跑的不打断，
//     新起一路之前重新问，份额随别人进出自然收敛：别人走了就自动补满，别人来了就不再补新的）
//   · 普通聊天（不登记的请求）实际占着的名额直接扣掉；它们本身是高优先，不会被批量任务挤住
//   上限未知（没探测、没配置）时返回 want 原样——不做限制，行为和旧版一致。
function join(provider, model, task) {
  const s = slotOf(provider, model);
  const id = task != null ? task : Symbol('task');
  let t = s.tasks.get(id);
  if (!t) { t = { inflight: 0, leases: 0, last: Date.now() }; s.tasks.set(id, t); }
  t.leases++; t.last = Date.now();
  let left = false;
  return {
    id,
    share(want, o) {
      syncCap(s);
      const w = Math.max(1, Math.floor(want || 1));
      if (!Number.isFinite(s.cur) || s.cur <= 0) return w;
      const now = Date.now(), me = s.tasks.get(id); if (me) me.last = now;
      for (const [tid, t] of s.tasks) if (tid !== id && !t.inflight && now - t.last > GHOST_MS) s.tasks.delete(tid);   // 清掉幽灵任务
      const lim = (o && o.low === false) ? s.cur : lowLimit(s.cur);
      const fair = Math.max(1, Math.floor(lim / Math.max(1, s.tasks.size)));
      let taskInflight = 0, othersHold = 0;
      for (const [tid, t] of s.tasks) { taskInflight += t.inflight; if (tid !== id) othersHold += Math.max(t.inflight, fair); }
      const plain = Math.max(0, s.active - taskInflight);
      return Math.max(1, Math.min(w, lim - plain - othersHold));
    },
    leave() {
      if (left) return; left = true;
      const cur = s.tasks.get(id);
      if (cur && --cur.leases <= 0) s.tasks.delete(id);
    },
    // 在 scope 里（含其中 await 出去的所有异步调用）发起的限流请求，都算这个任务的在途数
    scope: (fn) => als.run({ task: id }, fn),
    // run 的便捷版：显式带上 model / task
    run: (fn, o) => run(provider, fn, Object.assign({}, o, { model, task: id })),
  };
}
// 这个 provider/model 的上限是不是已知（探测过 / 配置过）。未知时调用方应沿用自己原来的固定并发数
const hasLimit = (provider, model) => Number.isFinite(capOf(provider, model)) || (slots.get(keyOf(provider, model)) || {}).unknownCap === true;
const currentCap = (provider, model) => { const s = slotOf(provider, model); return s.cur; };

// 全局压力：给任务调度用。任一模型池最近撞过 429、排队过长、或每分钟请求数快用满，就算「有压力」，新任务先别上。
function pressure() {
  const now = Date.now();
  let hot = false, reason = '', worstUtil = 0, queued = 0, active = 0;
  for (const s of slots.values()) {
    syncCap(s);
    while (s.stamps.length && now - s.stamps[0] >= RPM_WINDOW_MS) s.stamps.shift();
    const q = s.waitersHi.length + s.waitersLo.length + s.rpmWaiting;
    queued += q; active += s.active;
    const util = Number.isFinite(s.rpmCur) && s.rpmCur > 0 ? s.stamps.length / s.rpmCur : 0;
    worstUtil = Math.max(worstUtil, util);
    const cur = Number.isFinite(s.cur) ? s.cur : 0;
    if (s.last429 && now - s.last429 < 45000) { hot = true; reason = reason || '刚撞过限流（429）'; }
    else if (cur && q > Math.max(2, Math.floor(cur / 2))) { hot = true; reason = reason || '请求排队过长'; }
    else if (util >= 0.9) { hot = true; reason = reason || '每分钟请求数快用满'; }
  }
  return { hot, reason, rpmUtil: worstUtil, queued, active };
}

module.exports = {
  run, join, hasLimit, capOf, currentCap, pressure, rpmOf,
  queued: (p, m) => { const s = slotOf(p, m); return s.waitersHi.length + s.waitersLo.length; },
  _state: (p, m) => slotOf(p, m),
};
