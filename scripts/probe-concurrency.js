#!/usr/bin/env node
// 自动探测某个模型「同时最多能跑多少路」，结果写进 concurrency-limits.json，
// 服务端的限流器（chat/provider-limiter.js）和 3D 分部件并发写作会自动读取并「开满」。
//
//   node scripts/probe-concurrency.js                     # 探测 AEGNT_AGENT_MODEL 指定的模型
//   node scripts/probe-concurrency.js --model baili       # 模型 key（server.js 里的 MODELS，或百炼三档里的 bl_xxx）
//   node scripts/probe-concurrency.js --model scnet/SCNet-Max    # 也可以直接写 服务商/模型ID
//   node scripts/probe-concurrency.js --list              # 看有哪些模型可探测（只列配了 key 的）
//   node scripts/probe-concurrency.js --model baili --yes --max 96 --safety 0.8
//
// 选项：--max 探测上限（默认 64）  --safety 安全折扣（默认 0.8，即实测 30 路就用 24 路）
//       --cooldown 每档之间歇几秒（默认 8）  --rest 某档没通过后歇几秒再原样重试一次（默认 30）  --hold-tokens 每个请求让模型输出多少 token（默认 96，越大请求越长、重叠越充分）
//       --max-requests 总请求数上限（默认 400，防止费用失控）  --no-save 只看结果不写文件  --yes 跳过确认  --key 临时指定密钥
// 注意：探测会真的向服务商发请求（每档同时发 n 个，每个只输出几十个 token），一次完整探测约 100~250 个小请求。
'use strict';
const fs = require('fs');
const path = require('path');
require('../core/env-loader');
const { probe } = require('../chat/concurrency-probe');
const LS = require('../chat/limit-store');

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

// ---------- 配置读取：环境变量 > config.json（和 server.js 的 cfg() 一致）----------
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')) || {}; } catch (_) { /* 没有 config.json 就只看环境变量 */ }
const cfg = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : (fileCfg[k] !== undefined && fileCfg[k] !== '' ? String(fileCfg[k]) : d));

// 服务商：key 的配置名、地址（与 server.js / account/userkeys.js 保持一致）
const PROVIDERS = {
  deepseek: { key: 'DEEPSEEK_API_KEY', base: cfg('DEEPSEEK_BASE_URL', 'https://api.deepseek.com') },
  kimi: { key: 'KIMI_API_KEY', base: cfg('KIMI_BASE_URL', 'https://api.moonshot.cn/v1') },
  zhipu: { key: 'ZHIPU_API_KEY', base: cfg('ZHIPU_BASE_URL', 'https://open.bigmodel.cn/api/paas/v4') },
  bailian: { key: 'BAILIAN_API_KEY', base: cfg('BAILIAN_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1') },
  gemini: { key: 'GEMINI_API_KEY', base: cfg('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta/openai') },
  ecloud: { key: 'ECLOUD_API_KEY', base: cfg('ECLOUD_BASE_URL', 'https://zhenze-huhehaote.cmecloud.cn/v1') },
  scnet: { key: 'SCNET_API_KEY', base: cfg('SCNET_BASE_URL', 'https://api.scnet.cn/api/llm/v1') },
  openrouter: { key: 'OPENROUTER_API_KEY', base: cfg('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1') },
  siliconflow: { key: 'SILICONFLOW_API_KEY', base: cfg('SILICONFLOW_BASE_URL', 'https://api.siliconflow.cn/v1') },
  volcengine: { key: 'VOLCENGINE_API_KEY', base: cfg('VOLCENGINE_BASE_URL', 'https://ark.cn-beijing.volces.com/api/v3') },
  tencent: { key: 'TENCENT_API_KEY', base: cfg('TENCENT_BASE_URL', 'https://tokenhub.tencentmaas.com/v1') },
  openai: { key: 'OPENAI_API_KEY', base: cfg('OPENAI_BASE_URL', 'https://api.openai.com/v1') },
};

// 模型 key → { provider, id }：与 server.js 里的 MODELS 一致（可被同名环境变量/配置覆盖）。对不上也没关系，直接写「服务商/模型ID」即可。
function modelTable() {
  const t = {
    flash: { provider: 'deepseek', id: process.env.DEEPSEEK_FLASH_MODEL || 'deepseek-flash' },
    pro: { provider: 'deepseek', id: process.env.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro' },
    k3: { provider: 'kimi', id: process.env.KIMI_MODEL || 'kimi-k3' },
    k26: { provider: 'kimi', id: 'kimi-k2.6' },
    glm46: { provider: 'zhipu', id: cfg('ZHIPU_MAIN_MODEL', 'glm-4.6') },
    glm45air: { provider: 'zhipu', id: cfg('ZHIPU_AIR_MODEL', 'glm-4.5-air') },
    qwenMax: { provider: 'bailian', id: cfg('BAILIAN_MAX_MODEL', 'qwen-max') },
    qwenPlus: { provider: 'bailian', id: cfg('BAILIAN_PLUS_MODEL', 'qwen-plus') },
    qwenTurbo: { provider: 'bailian', id: cfg('BAILIAN_TURBO_MODEL', 'qwen-turbo') },
    gm_flashlite: { provider: 'gemini', id: cfg('GEMINI_LITE_MODEL', 'gemini-3.5-flash-lite') },
    gm_flash: { provider: 'gemini', id: cfg('GEMINI_FLASH_MODEL', 'gemini-3.1-flash-lite') },
    ec_dsv4flash: { provider: 'ecloud', id: cfg('ECLOUD_FLASH_MODEL', 'deepseek-v4-flash-0731') },
    baili: { provider: 'scnet', id: cfg('BAILI_MODEL', 'SCNet-Max') },
  };
  try { const AM = require('../aegnt/aegnt-models'); for (const [k, m] of Object.entries(AM.BAILIAN_AGENT_MODELS || {})) t[k] = { provider: m.provider, id: m.id }; } catch (_) { /* 取不到就只用上面的表 */ }
  return t;
}
const keyOf = (provider) => (opt('key', '') || (PROVIDERS[provider] ? cfg(PROVIDERS[provider].key, '') : ''));

function resolveModel(sel) {
  sel = String(sel || '').trim();
  if (!sel || /^(auto|tier:)/i.test(sel)) throw new Error('当前选择是「' + (sel || '空') + '」（自动选择），请用 --model 指定一个具体模型，例如 --model baili（--list 可查看）');
  const slash = sel.indexOf('/');
  if (slash > 0 && PROVIDERS[sel.slice(0, slash)]) return { provider: sel.slice(0, slash), id: sel.slice(slash + 1), key: sel };
  const m = modelTable()[sel];
  if (!m) throw new Error('不认识的模型「' + sel + '」。用 --list 查看，或直接写 服务商/模型ID，例如 scnet/SCNet-Max');
  return { provider: m.provider, id: m.id, key: sel };
}

// ---------- 发请求（Node 内置 fetch，零依赖）----------
const PROMPT = '请从 1 开始依次输出整数，数字之间用空格分隔，一直输出下去，不要输出任何别的文字。';
let extras = null;   // 关思考的参数：先带着试，服务商不认（400/422）就去掉，之后都不带

function thinkOff(provider) {
  if (provider === 'bailian') return { enable_thinking: false };
  if (provider === 'zhipu' || provider === 'ecloud' || provider === 'deepseek') return { thinking: { type: 'disabled' } };
  return {};
}
async function callOnce(model, apiKey, holdTokens, timeoutMs) {
  const base = PROVIDERS[model.provider].base.replace(/\/+$/, '');
  const body = Object.assign({ model: model.id, messages: [{ role: 'user', content: PROMPT }], max_tokens: holdTokens }, extras || {});
  const t0 = Date.now(), ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey }, body: JSON.stringify(body), signal: ac.signal });
    const ms = Date.now() - t0;
    if (r.ok) { await r.arrayBuffer().catch(() => null); return { ok: true, status: r.status, ms }; }
    let text = ''; try { text = (await r.text()).slice(0, 300); } catch (_) { /* 取不到错误体就只报状态码 */ }
    const ra = Number(r.headers.get('retry-after'));
    return { ok: false, status: r.status, ms, retryAfterMs: Number.isFinite(ra) ? ra * 1000 : 0, error: text };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, error: e && e.name === 'AbortError' ? '超时（' + Math.round(timeoutMs / 1000) + 's）' : String((e && e.cause && e.cause.code) || (e && e.message) || e) };
  } finally { clearTimeout(timer); }
}
// 不可恢复的错误（鉴权/欠费/模型不存在）：不是限流问题，不要继续探测
const isFatal = (r) => [400, 401, 402, 403, 404].includes(r.status);

async function main() {
  if (flag('list')) {
    const rows = Object.entries(modelTable()).map(([k, m]) => ({ k, m, has: !!keyOf(m.provider) }));
    console.log('可探测的模型（✓ = 已配置密钥）：');
    rows.forEach((r) => console.log('  ' + (r.has ? '✓' : '·') + ' ' + r.k.padEnd(14) + r.m.provider + '/' + r.m.id));
    const cur = LS.load(true), ks = Object.keys(cur);
    if (ks.length) { console.log('\n已探测过：'); ks.forEach((k) => console.log('  ' + k.padEnd(36) + '实测 ' + cur[k].limit + (cur[k].capped ? '+' : '') + ' → 使用 ' + cur[k].safe + '（' + String(cur[k].probedAt).slice(0, 16).replace('T', ' ') + '）')); }
    return;
  }
  const sel = opt('model', cfg('AEGNT_AGENT_MODEL', ''));
  const model = resolveModel(sel);
  const apiKey = keyOf(model.provider);
  if (!apiKey) throw new Error('没有找到 ' + model.provider + ' 的密钥：请在 .env / config.json 里配置 ' + PROVIDERS[model.provider].key + '，或加 --key 临时指定。\n（如果你的密钥是在网页「API」页里保存的，服务器环境变量里不会有，用 --key 传一次即可）');
  if (model.provider === 'scnet' && process.env.SCNET_TLS_INSECURE === '1') { process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; console.warn('⚠️ SCNET_TLS_INSECURE=1：本次探测跳过证书校验'); }

  const max = Math.max(2, parseInt(opt('max', '64'), 10) || 64);
  const holdTokens = Math.max(8, parseInt(opt('hold-tokens', '96'), 10) || 96);
  const maxRequests = parseInt(opt('max-requests', '400'), 10) || 400;
  const safety = Number(opt('safety', '0.8')) || 0.8;
  const cooldown = Math.max(0, Number(opt('cooldown', '8')) || 0) * 1000;
  const restMs = Math.max(0, Number(opt('rest', '30')) || 0) * 1000;   // 某一档没通过后歇多久再原样重试（排除每分钟请求数窗口的干扰）
  const timeoutMs = 90000;

  console.log('探测对象：' + model.provider + '/' + model.id + '（' + model.key + '）  地址 ' + PROVIDERS[model.provider].base);
  console.log('计划：从 1 路加到最多 ' + max + ' 路，每个请求输出约 ' + holdTokens + ' token，总请求数上限 ' + maxRequests + '，每档间隔 ' + cooldown / 1000 + 's');
  console.log('会真实调用接口并产生少量费用。');
  if (!flag('yes')) {
    if (!process.stdin.isTTY) throw new Error('非交互环境，请加 --yes 确认');
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const ans = await new Promise((r) => rl.question('继续？(y/N) ', r)); rl.close();
    if (!/^y(es)?$/i.test(ans.trim())) { console.log('已取消'); return; }
  }

  // 预检：带「关思考」参数试一次，服务商不认就去掉；顺便确认密钥/模型可用
  extras = thinkOff(model.provider);
  let pre = await callOnce(model, apiKey, holdTokens, timeoutMs);
  if (!pre.ok && (pre.status === 400 || pre.status === 422) && Object.keys(extras).length) { extras = null; pre = await callOnce(model, apiKey, holdTokens, timeoutMs); }
  if (!pre.ok) throw new Error('预检失败：HTTP ' + pre.status + ' ' + String(pre.error || '').slice(0, 200));
  console.log('预检通过，单次耗时 ' + pre.ms + 'ms' + (extras ? '（已关闭思考）' : ''));

  const t0 = Date.now();
  const res = await probe({
    max, safety, cooldownMs: cooldown, restMs, maxRequests,
    fire: async () => { const r = await callOnce(model, apiKey, holdTokens, timeoutMs); if (isFatal(r)) r.fatal = true; return r; },
    onLevel: (x) => {
      if (x.baseline) return console.log('基线耗时 ' + x.baseline + 'ms');
      const tag = x.retrying ? '… 未通过，歇一会儿原样再试一次' : (x.passed ? '✓' : '✗');
      console.log('  ' + String(x.n).padStart(3) + ' 路  成功 ' + x.ok + '/' + x.n + '  429×' + x.r429 + '  其它失败×' + x.other + '  中位 ' + x.p50 + 'ms  P95 ' + x.p95 + 'ms  ' + tag + (x.why ? '  ' + x.why : ''));
    },
  });

  console.log('\n结果：实测极限 ' + res.limit + (res.capped ? '+（到探测上限仍未撞线，真实极限更高，可加大 --max）' : '') + ' 路；安全折扣 ' + Math.round(res.safety * 100) + '% → 实际使用 ' + res.safe + ' 路');
  if (res.incomplete) console.log('⚠️ 达到总请求数上限（' + maxRequests + '）没测完：上面是已确认通过的保守下限，真实极限可能更高。想测准可加大 --max-requests，或把 --max 调小缩短梯度。');
  console.log('用时 ' + Math.round((Date.now() - t0) / 1000) + 's，共发 ' + res.requests + ' 个请求');
  if (flag('no-save')) return console.log('（--no-save：未写入文件）');
  const f = LS.save(model.provider, model.id, { limit: res.limit, safe: res.safe, capped: res.capped, incomplete: !!res.incomplete, baselineMs: res.baselineMs, probedAt: new Date().toISOString(), note: 'probe-concurrency.js' });
  console.log('已保存到 ' + f + '\n正在运行的服务最多 30 秒内自动生效，无需重启。');
}

main().catch((e) => { console.error('\n✗ ' + e.message); process.exit(e.code === 'BUDGET' ? 3 : 1); });
