/* 模型调用的统一关卡：全项目的模型请求都经过 axios，这里拦一次就够了。
 * 发出前按规则检查 token 额度，返回后记账。流式响应由解析器调用 record()。 */
'use strict';
const policy = require('./policy');
const hooks = require('./hooks');

const MODEL_URL = /\/(chat\/completions|messages)(\?|$)/;
let ctx = () => null;
let isDevKey = () => false;
// 每日免费额度（account/apirelay.js）：只对开发者的超算 Key、非开发者账号生效
let quota = null;
const setQuota = (q) => { quota = q; };
function quotaSub(key) { const s = ctx(); return quota && s && !s.developer && s.userKey && key && quota.counts(key) ? String(s.userKey) : ''; }

function keyOf(config) {
  const h = config.headers || {};
  return String(h.Authorization || h.authorization || h['x-api-key'] || '').replace(/^Bearer\s+/i, '');
}
function who() { const s = ctx(); return s && s.userKey ? String(s.userKey) : ''; }
let useHook = null;
const setUse = (fn) => { useHook = fn; };
function record(usage, devKey, key) {
  if (!usage) return;
  if (useHook) useHook(key, usage.total_tokens || (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0));
  const qs = quotaSub(key);
  if (qs) quota.add(qs, (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0));
  const cacheIn = (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);   // Claude 的缓存部分单独报
  policy.recordTokens(who(), usage.prompt_tokens != null ? usage.prompt_tokens : (usage.input_tokens || 0) + cacheIn,
    usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens, devKey);
}
function install(axios, opts) {
  ctx = opts.ctx; isDevKey = opts.isDeveloperKey;
  axios.interceptors.request.use(async (config) => {
    if (!MODEL_URL.test(String(config.url || ''))) return config;
    const sub = who();
    await hooks.run('model', { config, sub });
    const qs = quotaSub(keyOf(config)); if (qs) quota.check(qs);
    config.bailiDevKey = isDevKey(keyOf(config));
    if (sub) { policy.check(sub, 'login'); policy.check(sub, 'tokens'); if (config.bailiDevKey) policy.check(sub, 'tokens.dev'); }
    return config;
  });
  axios.interceptors.response.use((res) => {
    if (MODEL_URL.test(String((res.config && res.config.url) || '')) && res.data && res.data.usage) record(res.data.usage, res.config.bailiDevKey, keyOf(res.config));
    return res;
  });
}
module.exports = { install, setUse, setQuota, record, isDevKey: (k) => isDevKey(k) };
