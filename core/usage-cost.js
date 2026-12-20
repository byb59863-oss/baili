'use strict';
/*
 * 本次花费 = 这一轮所有模型调用返回的 usage（token 数）× 单价。
 * 以前是「查余额接口，和上一次的余额相减」：余额接口有延迟，上一轮的扣费会算到这一轮头上
 * （关一个浏览器窗口也显示 ¥0.07 就是这么来的）。现在完全不看余额，只看每次响应里的 usage。
 *
 * 用法：
 *   server.js 的聊天入口用 run(fn) 包一层；每次调 DeepSeek / Kimi 拿到响应后调 record(provider, modelId, usage)；
 *   回复前用 result() 取总花费。run() 之外调用 record() 什么都不做（不影响别的功能）。
 *
 * 单价（人民币 / 百万 token）：
 *   DeepSeek 默认值取官方价目表的美元价 × USD_CNY（默认 7.2）。你在 DeepSeek 后台看到的人民币价和这个不一样的话，
 *   在 config.json 里加 MODEL_PRICES 覆盖，例如：
 *   "MODEL_PRICES": { "deepseek-v4-flash": {"hit": 0.02, "miss": 1, "out": 2}, "kimi-k3": {"hit": 1, "miss": 4, "out": 16} }
 *   hit = 缓存命中的输入，miss = 没命中的输入，out = 输出（含思考 token），单位都是 元 / 百万 token。
 *   Kimi 没有内置默认价：不填就不显示「本次」，只显示余额（宁可不显示，也不显示一个错的）。
 */
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();

let cfgFn = (n, d) => (process.env[n] !== undefined && process.env[n] !== '' ? process.env[n] : d);
function init(fn) { if (typeof fn === 'function') cfgFn = fn; }

// 会产生「余额」的两家；其它模型（智谱资源包、百炼、Gemini…）没有余额接口，也不在「本次」里统计
const TRACKED = new Set(['deepseek', 'kimi']);

// DeepSeek 官方价目表（美元 / 百万 token）
const DEEPSEEK_USD = [
  { re: /^deepseek-(?:v4-)?pro/i, hit: 0.003625, miss: 0.435, out: 0.87 },
  { re: /^deepseek-(?:v4-)?flash|^deepseek-(?:chat|reasoner)$/i, hit: 0.0028, miss: 0.14, out: 0.28 },
];

function customPrices() {
  let v = cfgFn('MODEL_PRICES', null);
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { v = null; } }
  return v && typeof v === 'object' ? v : {};
}
function priceFor(provider, id) {
  const key = String(id || '').toLowerCase();
  const cp = customPrices();
  const hit = Object.keys(cp).find((k) => k.toLowerCase() === key);
  if (hit) {
    const p = cp[hit] || {};
    const miss = Number(p.miss), out = Number(p.out);
    if (Number.isFinite(miss) && Number.isFinite(out)) return { hit: Number.isFinite(Number(p.hit)) ? Number(p.hit) : miss, miss, out, write: Number.isFinite(Number(p.write)) ? Number(p.write) : miss };
  }
  if (provider === 'deepseek') {
    const d = DEEPSEEK_USD.find((x) => x.re.test(key));
    const rate = Number(cfgFn('USD_CNY', 7.2)) || 7.2;
    if (d) return { hit: d.hit * rate, miss: d.miss * rate, out: d.out * rate };
  }
  return null;
}

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const owns = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

/* 统一各供应商的缓存 usage 字段。
 * reported=false 表示接口没提供缓存统计，不能把它误报成「缓存命中 0」。
 * Anthropic 的 input_tokens 不包含 cache_read / cache_creation，因此需要相加还原总输入。
 */
function cacheUsage(u) {
  if (!u || typeof u !== 'object') return { reported: false, input: 0, hit: 0, miss: 0, write: 0, hitRate: null };
  const ptd = u.prompt_tokens_details || {};
  const itd = u.input_tokens_details || {};
  const md = u.usageMetadata || u.usage_metadata || {};
  const anthropic = owns(u, 'cache_read_input_tokens') || owns(u, 'cache_creation_input_tokens');
  const openAIHit = owns(ptd, 'cached_tokens') || owns(itd, 'cached_tokens') || owns(u, 'cached_tokens');
  const deepseekHit = owns(u, 'prompt_cache_hit_tokens');
  const deepseekMiss = owns(u, 'prompt_cache_miss_tokens');
  const geminiHit = owns(md, 'cachedContentTokenCount') || owns(u, 'cachedContentTokenCount');
  const reported = anthropic || openAIHit || deepseekHit || deepseekMiss || geminiHit;

  let hit = num(u.prompt_cache_hit_tokens);
  if (owns(ptd, 'cached_tokens')) hit = num(ptd.cached_tokens);
  else if (owns(itd, 'cached_tokens')) hit = num(itd.cached_tokens);
  else if (owns(u, 'cached_tokens')) hit = num(u.cached_tokens);
  else if (geminiHit) hit = num(md.cachedContentTokenCount != null ? md.cachedContentTokenCount : u.cachedContentTokenCount);
  if (anthropic) hit = num(u.cache_read_input_tokens);

  const write = anthropic ? num(u.cache_creation_input_tokens)
    : num(u.cache_write_tokens || u.cache_creation_input_tokens || ptd.cache_creation_input_tokens || ptd.cache_write_tokens || itd.cache_creation_input_tokens);
  const rawPrompt = anthropic
    ? num(u.input_tokens)
    : num(u.prompt_tokens != null ? u.prompt_tokens : (u.input_tokens != null ? u.input_tokens : (md.promptTokenCount != null ? md.promptTokenCount : 0)));
  const input = anthropic ? rawPrompt + hit + write : (rawPrompt || hit + write);
  const hitCapped = input > 0 ? Math.min(hit, input) : hit;   // 个别厂商字段口径不一致时 hit 可能 > prompt，命中率不能超过 100%
  const miss = deepseekMiss ? num(u.prompt_cache_miss_tokens) : (anthropic ? rawPrompt : Math.max(0, input - hitCapped - write));
  return { reported, input, hit: hitCapped, miss, write, hitRate: reported && input > 0 ? hitCapped / input : null };
}

function outputTokens(u) {
  if (!u || typeof u !== 'object') return 0;
  const md = u.usageMetadata || u.usage_metadata || {};
  return num(u.completion_tokens != null ? u.completion_tokens
    : (u.output_tokens != null ? u.output_tokens
    : (u.candidatesTokenCount != null ? u.candidatesTokenCount : md.candidatesTokenCount)));
}
function thinkTokens(u) {
  if (!u || typeof u !== 'object') return 0;
  const md = u.usageMetadata || u.usage_metadata || {};
  return num((u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens)
    || (u.output_tokens_details && u.output_tokens_details.reasoning_tokens)
    || u.reasoning_tokens || u.thoughtsTokenCount || md.thoughtsTokenCount);
}
function split(u) {
  const c = cacheUsage(u);
  // 估算成本时，供应商没报告缓存字段就保守按未命中计价，但单独标记为未报告。
  return { hit: c.reported ? c.hit : 0, miss: c.reported ? c.miss : c.input, write: c.reported ? c.write : 0, out: outputTokens(u) };
}

function run(fn) { return als.run({ cost: 0, calls: 0, unpriced: false, tin: 0, tout: 0, tthink: 0, tcalls: 0, cacheCalls: 0, cacheReportedCalls: 0, cacheInput: 0, cacheHit: 0, cacheMiss: 0, cacheWrite: 0, hook: null, liveF: 0, hookAt: 0 }, fn); }
// 每次模型调用后回调（给前端实时更新 token 用）；只在 run() 里有效
function setHook(fn) { const st = als.getStore(); if (st) st.hook = typeof fn === 'function' ? fn : null; }

// ---- 流式输出中的实时估算 ----
// 真实 usage 要等一次模型调用结束才有（有的接口流式时根本不返回），长回复期间 token 会一直是 0。
// 这里按已收到的文字估算「正在生成的这一次调用」的输出 token，作为 live 字段随 hook 推给界面；
// 调用结束后由真实 usage 取代（record），没有 usage 时把估算计入 tout（liveEnd）。
function estTokens(text) {
  const s = String(text || ''); if (!s) return 0;
  const cjk = (s.match(/[\u3000-\u9fff\uff00-\uffef]/g) || []).length;
  return cjk * 0.9 + (s.length - cjk) * 0.3;
}
function emitHook(st) {
  if (!st.hook) return;
  try { st.hook({ in: st.tin, out: st.tout, live: Math.round(st.liveF), think: st.tthink, calls: st.tcalls, cache: { reportedCalls: st.cacheReportedCalls, calls: st.cacheCalls, hit: st.cacheHit, input: st.cacheInput } }); } catch (_) { /* [P0] 故意忽略：core/usage-cost 辅助操作失败不影响主流程 */ }
}
/** 收到一段流式文字：返回这段折合的 token（调用方自己累加，结束时传给 liveEnd） */
function live(text) {
  const st = als.getStore(); if (!st) return 0;
  const n = estTokens(text); if (!n) return 0;
  st.liveF += n;
  const t = Date.now();
  if (t - st.hookAt >= 400) { st.hookAt = t; emitHook(st); }   // 最多每 0.4 秒推一次，别每个字都推
  return n;
}
/** 一次流式调用结束：est = 这次累计估算的 token；commit = 没拿到真实 usage 时把估算记进输出 token */
function liveEnd(est, commit) {
  const st = als.getStore(); if (!st || !est) return;
  st.liveF = Math.max(0, st.liveF - est);
  if (commit) st.tout += Math.round(est);
  st.hookAt = Date.now(); emitHook(st);
}

function record(provider, modelId, usage) {
  const st = als.getStore();
  if (!st) return;
  // token 数：不分厂家，所有模型都统计（花费只算 DeepSeek / Kimi，token 数谁都算）
  if (usage && typeof usage === 'object') {
    st.tcalls++;
    const cu = cacheUsage(usage);
    st.tin += cu.input || num(usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens);
    st.tout += outputTokens(usage);
    st.tthink += thinkTokens(usage);
    st.cacheCalls++;
    if (cu.reported) {
      st.cacheReportedCalls++;
      st.cacheInput += cu.input;
      st.cacheHit += cu.hit;
      st.cacheMiss += cu.miss;
      st.cacheWrite += cu.write;
    }
    emitHook(st);
  }
  const p = priceFor(provider, modelId);
  if (!TRACKED.has(provider) && !p) return;   // 免费/未配价模型：只记 token，不把整轮标成「花费不可信」
  st.calls++;
  if (!p || !usage || typeof usage !== 'object') { st.unpriced = true; return; }   // 没有单价 / 响应里没带 usage：这一轮的总数不可信，不显示
  const t = split(usage);
  st.cost += (t.hit * p.hit + t.miss * p.miss + t.write * (p.write != null ? p.write : p.miss) + t.out * p.out) / 1e6;
}

// { cost, calls, unpriced } ；不在 run() 里返回 null
function result() {
  const st = als.getStore();
  return st ? {
    cost: st.cost, calls: st.calls, unpriced: st.unpriced,
    tokens: st.tcalls ? { in: st.tin, out: st.tout, think: st.tthink, calls: st.tcalls } : null,
    cache: st.cacheCalls ? {
      calls: st.cacheCalls, reportedCalls: st.cacheReportedCalls,
      unreportedCalls: st.cacheCalls - st.cacheReportedCalls,
      input: st.cacheInput, hit: st.cacheHit, miss: st.cacheMiss, write: st.cacheWrite,
      hitRate: st.cacheInput > 0 ? st.cacheHit / st.cacheInput : null,
      coverage: st.cacheReportedCalls / st.cacheCalls,
    } : null,
  } : null;
}

module.exports = { init, run, record, live, liveEnd, result, priceFor, setHook, cacheUsage, split, outputTokens };
