/* 用户自己的 API Key（右侧「API」按钮）
 *
 * 1. 加密存储：AES-256-GCM。主密钥是 DATA_DIR/userkeys.key（第一次启动自动生成，权限 600），
 *    密文放 DATA_DIR/userkeys.json。注意：这只能防「数据文件被单独泄露」，防不了服务器本身被入侵。
 * 2. 自动识别厂家：OpenAI GPT / Claude / Gemini / DeepSeek / Kimi / 智谱 / 阿里云百炼，以及中转/聚合平台
 *    （OpenRouter / 硅基流动 / 火山方舟）。先按 key 格式缩小范围，再逐家请求「模型列表」，
 *    哪家返回 200 就是哪家；同时拿到该 key 能用的完整模型清单（不再截断），由 modelcatalog.js 分类、排名、分组。
 *    开发者的「服务器内置」key 走同一套（也拉完整清单），key 本身不会传给前端。
 * 3. 按请求取 key：server.js 把原来的 XXX_API_KEY 常量换成了 getter，getter 调这里的 keyFor()。
 *    开发者账号 = 用服务器 config.json 里的 key（自己填了同家的 key 则优先用自己填的）；
 *    其他所有人（包括已授权的）= 只能用自己填的 key；没有登录/没填 = 空字符串（各处会提示“没配置”）。
 *    后台定时任务（没有请求上下文）= 服务器自己的 key，和以前一样。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const axios = require('axios');
const { AsyncLocalStorage } = require('async_hooks');
const catalog = require('./modelcatalog');
const modelCapabilities = require('../chat/model-capabilities');
const concurrencyProbe = require('../chat/concurrency-probe');
const providerLimiter = require('../chat/provider-limiter');   // 探针也走限流器：16 路快速检测别把免费模型自撞 429 标成红点
const policy = require('../admin/policy');

const als = new AsyncLocalStorage();

const PROVIDERS = {
  openai: { label: 'OpenAI GPT' },
  anthropic: { label: 'Claude' },
  deepseek: { label: 'DeepSeek' },
  kimi: { label: 'Kimi' },
  zhipu: { label: '智谱 GLM' },
  bailian: { label: '阿里云百炼' },
  gemini: { label: 'Google Gemini' },
  openrouter: { label: 'OpenRouter' },
  siliconflow: { label: '硅基流动' },
  volcengine: { label: '火山方舟（豆包）' },
  tencent: { label: '腾讯云 TokenHub' },
  ecloud: { label: '移动云' },
  scnet: { label: '超算互联网 SCNet' },
  qiniu: { label: '七牛云 Conatus' },
  dots: { label: '小红书 Dots' },
  baili: { label: 'Baili' },   // 本站自己的 API（用户在控制台申请的 sk-baili- Key）：只显示 Baili 一个模型，不暴露底层的超算
};
// 走 OpenAI 兼容接口、server.js 里用同一个通用调用（callCompat）的厂家。再加一家中转站：这里加一行 + BASES 加地址 + candidatesFor 加 key 格式即可
const COMPAT = new Set(['openrouter', 'siliconflow', 'volcengine', 'tencent', 'scnet', 'qiniu', 'dots']);
const BASES = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  deepseek: 'https://api.deepseek.com',
  kimi: 'https://api.moonshot.cn/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  bailian: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  volcengine: 'https://ark.cn-beijing.volces.com/api/v3',
  baili: 'http://127.0.0.1:3000/v1',   // 本站自己的中转接口，端口以 server.js 里 setProviderNet('baili') 为准
  scnet: 'https://api.scnet.cn/api/llm/v1',   // 超算互联网 SCNet：OpenAI 兼容 /chat/completions，Authorization: Bearer <API Key>；控制台「API Key」页创建
  ecloud: 'https://zhenze-huhehaote.cmecloud.cn/v1',   // 移动云：OpenAI 兼容 /v1/chat/completions，控制台「调用模型服务」页可看接入地址
  tencent: 'https://tokenhub.tencentmaas.com/v1',
  qiniu: 'https://api.qnaigc.com/v1',
  dots: 'https://note3-prev-api.askdiandian.com/v1',   // 小红书 Dots：dots3-note-prev 当前免费体验（60次/分、150万token/分，按 key 计），多模态+工具调用，Bearer 认证可用   // 七牛云 AI 大模型平台：OpenAI 兼容；Conatus 免费活动模型 qiniu/conatus-free（2026-12-31 截止）   // 腾讯云 TokenHub：OpenAI 兼容 /v1/chat/completions，模型名写成「厂商/模型」，例如 deepseek/deepseek-flash
};
const TENCENT_STATIC = ['deepseek/deepseek-flash'];   // 腾讯云如果没有 /models 清单接口：至少用这个已知能用的模型验证 Key；其余模型 ID 用 config.json 的 TENCENT_MODELS 补
const SCNET_STATIC = ['DeepSeek-V4-Flash', 'MiniMax-M2.5'];   // 超算互联网如果没有 /models 清单接口：用这几个已知模型验证 Key（任何一个能通就算正常）；其余模型 ID 用 config.json 的 SCNET_MODELS 补
const QINIU_STATIC = ['qiniu/conatus-free'];
const DOTS_STATIC = ['dots3-note-prev'];   // 小红书 Dots 免费体验模型（512K 上下文，识图/视频/音频）   // 七牛 Conatus 免费融合模型（每日 1 亿 Token 活动额度，2026-12-31 截止）
const ECLOUD_STATIC = ['qwen3.5-397b-a17b'];   // 移动云如果没有 /models 清单接口：用这个已知模型验证 Key；其余模型 ID 用 config.json 的 ECLOUD_MODELS 补
const EXTRA = {};   // provider -> [手动补充的模型 ID]（config.json 里的 TENCENT_MODELS）
function setExtraModels(p, list) { EXTRA[p] = (list || []).map((x) => String(x).trim()).filter(Boolean); }
function withExtra(provider, models) {
  const ex = EXTRA[provider]; if (!ex || !ex.length) return models;
  const seen = new Set(models.map((m) => m.id)), out = models.slice();
  ex.forEach((id) => { if (!seen.has(id)) out.push({ id, name: id }); });
  return out;
}
const ZHIPU_STATIC = ['glm-4.7-flash', 'glm-4.6v-flash', 'glm-4.6', 'glm-4.5', 'glm-4.5-air', 'glm-4.5-flash', 'glm-4.6v'];   // glm-4.7-flash / glm-4.6v-flash 是智谱长期免费的文本 / 视觉模型

let SHARED = new Set();   // 服务器的 key 对所有登录用户开放的厂家（config.json: SHARED_PROVIDERS，默认只有 gemini）
function setSharedProviders(list) { SHARED = new Set((list || []).map((x) => String(x).trim()).filter(Boolean)); }
let SERVER = {};          // 服务器自己的 key（来自 config.json）：{ deepseek, kimi, zhipu, gemini, ecloud, wanx, bailian }
let DB = { users: {} };   // userKey -> { provider -> { enc, hint, ok, err, at, models } }
let MASTER = null;
let MODEL_PROBE = null;   // server.js 注入：和主页「模型」弹窗同一套检测
function setModelProbe(fn) { MODEL_PROBE = fn; }
let DB_FILE = '';
const plain = new Map();  // userKey -> { provider -> 明文 key }（只在内存里）

function setServerKeys(keys, bases) {
  SERVER = Object.assign({}, keys);
  if (bases) Object.keys(bases).forEach((k) => { if (BASES[k] && bases[k]) BASES[k] = String(bases[k]).replace(/\/+$/, ''); });
}

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, 'userkeys.key');
  let hex = '';
  try { hex = fs.readFileSync(keyFile, 'utf8').trim(); } catch (_) { /* [P0] 故意忽略：account/userkeys 辅助操作失败不影响主流程 */ }
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    hex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyFile, hex, { mode: 0o600 });
  }
  MASTER = Buffer.from(hex, 'hex');
  DB_FILE = path.join(dataDir, 'userkeys.json');
  try { DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) || { users: {} }; } catch (_) { DB = { users: {} }; }
  if (!DB.users) DB.users = {};
  if (!DB.vision) DB.vision = {};
}

function persist() {
  if (!DB_FILE) return;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}

// ---------- 看图能力：真实检测的结果（不再按模型名字猜）----------
// DB.vision[人][厂家|模型ID] = { ok: true|false, at, note }。检测由 server.js 的 probeVision 做：发一张纯色小图，问是什么颜色。
// 能看图保留 30 天；不能看图只保留 6 小时（之后下次发图时会重测，避免一次偶然失败永久封死一个模型）。
const VISION_TTL_OK = 30 * 86400 * 1000, VISION_TTL_NO = 6 * 3600 * 1000;
function visionScope() { const s = als.getStore(); return s && s.userKey ? String(s.userKey) : 'srv'; }
function visionEntry(provider, id) {
  const e = DB.vision && DB.vision[visionScope()] && DB.vision[visionScope()][provider + '|' + id];
  if (!e) return null;
  return (Date.now() - e.at > (e.ok ? VISION_TTL_OK : VISION_TTL_NO)) ? null : e;
}
function getVision(provider, id) { const e = visionEntry(provider, id); return e ? !!e.ok : undefined; }   // undefined = 还没测过（或结果过期）
function getVisionNote(provider, id) { const e = visionEntry(provider, id); return e ? String(e.note || '') : ''; }
function setVision(provider, id, ok, note) {
  if (!DB.vision) DB.vision = {};
  const sc = visionScope();
  (DB.vision[sc] || (DB.vision[sc] = {}))[provider + '|' + id] = { ok: !!ok, at: Date.now(), note: String(note || '').slice(0, 120) };
  persist();
}
function clearVisionFor(uid, provider) {   // 换了 Key / 删了 Key：这一家之前的看图结果作废
  const m = DB.vision && DB.vision[uid]; if (!m) return;
  Object.keys(m).forEach((k) => { if (k.indexOf(provider + '|') === 0) delete m[k]; });
}

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', MASTER, iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
function decrypt(s) {
  const [v, iv, tag, ct] = String(s).split('.');
  if (v !== 'v1') throw new Error('bad format');
  const d = crypto.createDecipheriv('aes-256-gcm', MASTER, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

function ownKey(uid, provider) {
  if (!uid || !MASTER) return '';
  let m = plain.get(uid);
  if (!m) { m = {}; plain.set(uid, m); }
  if (m[provider] !== undefined) return m[provider];
  const e = DB.users[uid] && DB.users[uid][provider];
  let k = '';
  if (e && e.enc) { try { k = decrypt(e.enc); } catch (_) { k = ''; } }
  m[provider] = k;
  return k;
}

// ---------- 按请求取 key ----------
function keyFor(provider) {
  const srv = SERVER[provider] || '';
  const s = als.getStore();
  if (!s) return srv;                                   // 后台任务 / 启动阶段：服务器自己的 key
  const ownProvider = provider === 'wanx' ? 'bailian' : provider;   // 万相绘图和百炼是同一个 DashScope key
  const own = s.userKey ? ownKey(s.userKey, ownProvider) : '';
  if (own) return own;
  if (s.userKey && hiddenOf(s.userKey).includes(ownProvider)) return '';   // 在「API」里删掉了服务器内置的这一家：不再给他用，主页「模型」里也不再出现
  // 控制台授权：这个账号可以用开发者的 Key（服务器配置的，或开发者在「API」页保存的）
  if (!s.developer && s.userKey && policy.granted(String(s.userKey), 'key:' + ownProvider)) return srv || (DB.devUid ? ownKey(DB.devUid, ownProvider) : '') || '';
  if (!(s.developer || (s.userKey && SHARED.has(ownProvider)))) return '';   // 开发者 + 开放给所有人的厂家（Gemini 两个免费模型）用服务器的 key
  if (srv) return srv;
  // 服务器没配这一家的 key：开放给所有人的厂家，改用开发者自己在「API」页保存的 key（超算 Baili：不用再去服务器填）
  if (ownProvider === 'scnet' && DB.devUid && DB.devUid !== s.userKey) return ownKey(DB.devUid, 'scnet') || '';
  return srv;
}
// 记下开发者账号的 userKey（开发者每次请求时调用），供「开放给所有人」的厂家取开发者保存的 key
function noteDeveloper(uid) { uid = String(uid || ''); if (uid && !DB.devUid) { DB.devUid = uid; persist(); } }   // devUid 只认第一个，不被后来登录覆盖
function ctx() { return als.getStore() || null; }
// 开放给所有人的超算 Key（服务器配置的，或开发者在「API」页保存的）：免费额度和中转用
function sharedScnetKey() { return SERVER.scnet || (DB.devUid ? ownKey(DB.devUid, 'scnet') : '') || ''; }
function developerUid() { return String(DB.devUid || ''); }
function isDeveloperKey(k) {
  if (!k) return false;
  return Object.values(SERVER).includes(k) || (!!DB.devUid && Object.keys(PROVIDERS).some((p) => ownKey(DB.devUid, p) === k));
}
// 当前用户能不能用「开放给所有人」的服务器 key（SHARED_PROVIDERS，默认 gemini）：服务器配了 key，且用户没在「API」里把这一家隐藏
function currentUid() { const s = als.getStore(); return s && s.userKey ? s.userKey : ''; }
function userProviders() {
  const uid = currentUid();
  const u = (uid && DB.users[uid]) || {};
  return Object.keys(u).filter((p) => PROVIDERS[p] && ownKey(uid, p));
}

// ---------- 模型清单 ----------
// 厂商返回的全量清单原样存（不再 slice(0,60)），分类/排名在读取时算（modelcatalog.js），排名表更新后不用重新拉
function extractModels(provider, data) {
  const arr = (data && Array.isArray(data.data) && data.data) || (data && Array.isArray(data.models) && data.models) || [];
  const out = [];
  const seen = new Set();
  arr.forEach((x) => {
    const id = String((x && (x.id || x.name)) || '').replace(/^models\//, '');
    if (!id || seen.has(id)) return;
    seen.add(id); out.push(Object.assign({ id, name: (x && (x.display_name || x.displayName)) || id }, modelCapabilities.normalizeModel(x)));
  });
  return out.slice(0, 2000);
}
// 【已停用】看图能力不再按名字猜，统一看真实检测结果（getVision）。函数留着只为兼容旧的导出。
// 给界面用的清单：按组、强的靠前。status = 真实检测过的结果 { id: true|false }
function view(provider, raw, status) {
  const v = catalog.build(raw, { status: status || {}, mediaProvider: provider === 'bailian' });
  if (provider === 'qiniu') {   // 免费活动模型钉到最前：91 个付费模型里找它太费劲
    const i = v.findIndex((m) => m.id === 'qiniu/conatus-free');
    if (i >= 0) { const [m] = v.splice(i, 1); m.grp = 'flagship'; m.tags = ['免费 · 每日1亿']; v.unshift(m); }
    else v.unshift({ id: 'qiniu/conatus-free', name: 'qiniu/conatus-free', grp: 'flagship', tags: ['免费 · 每日1亿'], snaps: [], ok: null, s: 95, contextTokens: 1000000, maxOutputTokens: 128000 });
  }
  return v;
}
function capabilityFor(provider, model, apiKey) {
  const observed = modelCapabilities.get(provider, model.id, apiKey) || {};
  const concurrency = observed.concurrency || null;
  return Object.assign({}, model, {
    contextTokens: model.contextTokens || null,
    maxOutputTokens: model.maxOutputTokens || null,
    concurrency: Number.isFinite(Number(concurrency)) && Number(concurrency) > 0 ? Number(concurrency) : null,
    concurrencyLimit: observed.concurrencyLimit || null,
    concurrencyCapped: !!observed.concurrencyCapped,
    rpm: observed.rpm || model.rpm || null,
    tpm: observed.tpm || model.tpm || null, projectTpm: observed.projectTpm || null,
    itpm: observed.itpm || null, otpm: observed.otpm || null,
    rpmSource: observed.rpm != null ? 'response-header' : (model.rpm != null ? 'catalog' : ''),
    tpmSource: observed.tpm != null ? 'response-header' : (model.tpm != null ? 'catalog' : ''),
    rateObservedAt: observed.observedAt || '',
    concurrencyObservedAt: observed.concurrencyProbedAt || '',
    concurrencySource: observed.concurrencySource || '',
    concurrencyError: observed.concurrencyError || ''
  });
}
function enrichModels(provider, models, apiKey) { return (models || []).map((m) => capabilityFor(provider, m, apiKey)); }
function dynamicModels() {
  const uid = currentUid();
  const u = (uid && DB.users[uid]) || {};
  const list = [];
  Object.keys(u).forEach((p) => {
    if (!PROVIDERS[p] || p === 'baili' || !ownKey(uid, p)) return;   // Baili：模型弹窗里本来就有内置的「Baili」，用的是同一份额度，不再重复列一个
    // 主页「模型」弹窗：旗舰/均衡/轻量（文本，进 Pro / Flash / Lite）+ 视频（进 Vidora），快照已折叠；生图、「其他」不进
    enrichModels(p, view(p, u[p].models, u[p].status), ownKey(uid, p)).filter((m) => (m.grp === 'flagship' || m.grp === 'balanced' || m.grp === 'light') && !isOff(p, m.id)).forEach((m) => {
      list.push({ key: 'u:' + p + ':' + m.id, provider: p, id: m.id, tier: m.grp, s: m.s, contextTokens: m.contextTokens, maxOutputTokens: m.maxOutputTokens, concurrency: m.concurrency, concurrencyLimit: m.concurrencyLimit, concurrencyCapped: m.concurrencyCapped, concurrencyError: m.concurrencyError, rpm: m.rpm, tpm: m.tpm, projectTpm: m.projectTpm, itpm: m.itpm, otpm: m.otpm, rpmSource: m.rpmSource, tpmSource: m.tpmSource, name: (p === 'bailian' ? '百炼 ' : p === 'tencent' ? '腾讯 ' : p === 'ecloud' ? '移动云 ' : p === 'scnet' ? '超算 ' : p === 'qiniu' ? '七牛 ' : p === 'dots' ? '小红书 ' : '') + (p === 'anthropic' && m.name ? m.name : m.id), vision: getVision(p, m.id) === true, visionKnown: getVision(p, m.id) !== undefined, ok: m.ok });
    });
  });
  return list;
}
function parseDynamicKey(k) {
  const m = new RegExp('^u:(' + Object.keys(PROVIDERS).join('|') + '):([\\w.\\-:/+@]{1,100})$').exec(String(k || ''));
  return m && !isOff(m[1], m[2]) ? { provider: m[1], id: m[2], vision: getVision(m[1], m[2]) === true } : null;
}
function statusOf(models) {   // MODEL_PROBE 的结果 → { id: ok }
  const st = {};
  (models || []).forEach((m) => { if (m && m.id && typeof m.ok === 'boolean') st[m.id] = m.ok; });
  return st;
}

// ---------- 检测 ----------
function scrub(s, key) { s = String(s || ''); return key ? s.split(key).join('***') : s; }
function httpMsg(r, key) {
  const d = r && r.data;
  const raw = scrub((d && ((d.error && (d.error.message || d.error)) || d.message || d.msg)) || '', key);
  const txt = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const base = r.status === 401 ? 'Key 无效或已被撤销' : r.status === 403 ? (/country|region|territory/i.test(txt) ? '这台服务器所在地区被该厂家屏蔽' : 'Key 被拒绝或没有权限') : r.status === 429 ? '额度不足或请求太频繁' : ('HTTP ' + r.status);
  return (base + (txt ? '：' + txt.slice(0, 100) : '')).slice(0, 160);
}
// 和主页「模型」弹窗同一种检测：发一条真实的 1 token 请求，能出字才算正常（只查模型列表会漏掉余额不足/无权限）
function pickChatModel(provider, models) {
  const ids = (models || []).map((m) => m.id);
  if (provider === 'zhipu' && ids.includes('glm-4.7-flash')) return 'glm-4.7-flash';   // 免费模型探针：验 key 不烧额度
  const pref = { openai: /mini|nano/i, anthropic: /haiku/i, deepseek: /chat|flash/i, kimi: /8k|k2|turbo/i, zhipu: /air|flash/i, bailian: /turbo|flash|plus/i, gemini: /flash-lite|flash/i, openrouter: /mini|flash|haiku/i, siliconflow: /7b|8b|flash|mini|lite/i, volcengine: /lite|mini|flash/i, tencent: /flash|lite|mini/i, ecloud: /flash|lite|mini/i, scnet: /flash|lite|mini/i, qiniu: /conatus/i, dots: /dots/i }[provider];
  const textIds = view(provider, models).filter((m) => m.grp === 'light' || m.grp === 'balanced').map((m) => m.id);   // 只在文本模型里挑，不会拿 embedding / 生图模型去测
  const hit = pref && (textIds.concat(ids).find((id) => pref.test(id) && (textIds.includes(id) || !textIds.length)));
  if (hit) return hit;
  return { openai: 'gpt-4o-mini', anthropic: 'claude-haiku-4-5', deepseek: 'deepseek-chat', kimi: 'moonshot-v1-8k', zhipu: 'glm-4.5-air', bailian: 'qwen-turbo', gemini: 'gemini-2.5-flash', tencent: 'deepseek/deepseek-flash', ecloud: 'qwen3.5-397b-a17b', scnet: 'DeepSeek-V4-Flash', qiniu: 'qiniu/conatus-free', dots: 'dots3-note-prev' }[provider] || textIds[0] || ids[0];
}
async function chatProbe(provider, key, models, opt, fixedModel, text, maxTokens) {
  const base = BASES[provider], model = fixedModel || pickChatModel(provider, models), msgs = [{ role: 'user', content: text || 'hi' }];
  const noLimit = !!(opt && opt.noLimit);
  opt = Object.assign({}, opt, { timeout: 15000 }); delete opt.noLimit;
  const outputLimit = Math.max(1, Math.min(32, Number(maxTokens) || 1));
  const isVisionId = /(?:^|[-_])v(?:[-_]|$)|vision|vl/i.test(String(model || ''));
  const payload = { model, messages: msgs };
  if (provider === 'openai') payload.max_completion_tokens = outputLimit;   // gpt-5 / o 系列不认 max_tokens
  else payload.max_tokens = outputLimit;
  if (provider === 'zhipu' && !isVisionId) payload.thinking = { type: 'disabled' };   // 视觉模型不带 thinking（和 server.js callZhipu 一致），带了可能 400
  if (provider === 'deepseek' && !/^deepseek-(chat|reasoner)$/.test(String(model || ''))) payload.thinking = { type: 'disabled' };
  if (provider === 'kimi' && /^kimi-k3/.test(String(model || ''))) payload.reasoning_effort = 'low';
  const post = async (pl) => {
    const url = provider === 'anthropic' ? base + '/messages' : base + '/chat/completions';
    const fire = async () => {
      const r = await axios.post(url, pl, opt);
      if (r.status === 429) throw Object.assign(new Error('HTTP 429'), { response: r });   // 让 limiter 看见 429 做自适应降并发；下面再转回普通响应处理
      return r;
    };
    if (noLimit || provider === 'baili') return fire();
    return providerLimiter.run(provider, fire, { model, scope: key, retry429: 0, noRpmGate: true });   // 探针只受并发上限/自适应约束：不重试（掩盖真实状态）、不进 RPM 闸门（拖慢检测、挤占聊天名额）
  };
  try {
    let r;
    try { r = await post(payload); }
    catch (e) {
      if (e && e.response) r = e.response;
      else throw e;
    }
    // 参数不被这个模型接受（thinking / reasoning_effort 等）：剥掉可选参数重试一次，别把能用的模型探成灰/红
    if ((r.status === 400 || r.status === 422) && (payload.thinking || payload.reasoning_effort)) {
      const txt0 = JSON.stringify(r.data || '').toLowerCase();
      if (/thinking|reasoning_effort|unknown|unsupported|not support|invalid.*param|参数/.test(txt0)) {
        const pl2 = Object.assign({}, payload); delete pl2.thinking; delete pl2.reasoning_effort;
        try { r = await post(pl2); } catch (e) { if (e && e.response) r = e.response; else throw e; }
      }
    }
    modelCapabilities.recordResponse(provider, model, r, key);
    if (r.status === 200) return { ok: true, status: r.status };
    const txt = JSON.stringify(r.data || {}).toLowerCase();
    if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, error: httpMsg(r, key) };
    if (r.status === 402 || (/insufficient|quota|balance|arrearage|billing|余额|欠费|额度/.test(txt) && r.status !== 400 && r.status !== 404)) return { ok: false, status: r.status, error: '余额/额度不足' };
    if (r.status === 429) return { ok: false, status: r.status, error: httpMsg(r, key) };   // 智谱的「资源包用完/达到使用上限」就是 429，主页也把它当不可用
    if (r.status === 404) return { ok: false, status: r.status, error: '模型不可用/未开通：' + httpMsg(r, key).slice(0, 60) };
    // 逐个模型检测（fixedModel）：官方没有「这个模型能不能用」的接口，标准做法就是发最小请求看错误。
    // 只有明确说「模型不存在 / 没开通 / 无权限」才算不可用；其他 400（参数不兼容之类）、超时、限流、5xx 都算「不确定」，不能拿去误杀能用的模型
    if (fixedModel && r.status !== 200) {
      const clear = /not activated|not been activated|未激活|未开通|does not exist|do not have access|model_not_found|invalid.?model|no permission|access ?denied|modelnotopen|无权|不存在/.test(txt);
      if (r.status >= 500) return { ok: false, status: r.status, error: '请求失败：HTTP ' + r.status };
      if (clear && [400, 403, 404, 422].includes(r.status)) return { ok: false, status: r.status, error: '模型不可用：' + httpMsg(r, key).slice(0, 80) };
      if (r.status === 400 || r.status === 422) return { ok: false, status: r.status, error: '请求失败：参数不兼容（不确定）' };
    }
    if (r.status !== 200 && /not activated|not been activated|未激活|未开通|does not exist|do not have access|not exist|not found|not supported|model_not_found|invalid.?model|no permission|access ?denied|无权/.test(txt)) return { ok: false, status: r.status, error: '模型没开通：' + httpMsg(r, key).slice(0, 60) };
    return { ok: true, status: r.status };            // 其余 400 等：Key 本身是认的，不能说它坏了
  } catch (e) {
    const slow = /timeout|ECONNABORTED/i.test(String(e && e.message) + String(e && e.code));
    return { ok: false, status: e && e.response && e.response.status || 0, error: slow ? '响应超时（服务器连该厂家很慢）' : ('请求失败：' + scrub(e && (e.code || e.message), key)).slice(0, 100) };
  }
}
const NET = {};   // provider -> 额外的 axios 选项（如 Gemini 的代理 httpsAgent），由 server.js 通过 setProviderNet 注入
function setProviderNet(provider, cfg) {   // cfg: { base?: 改写接口地址, opts?: 额外 axios 选项 }
  cfg = cfg || {};
  if (cfg.base && BASES[provider]) BASES[provider] = String(cfg.base).replace(/\/+$/, '');
  NET[provider] = cfg.opts || {};
}
function reqOpt(provider, key) {
  const headers = provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { Authorization: 'Bearer ' + key };
  if (provider === 'gemini') headers['x-goog-api-key'] = key;   // 和 server.js 实际调用保持一致：两个头都带
  const o = Object.assign({ headers, timeout: 8000, validateStatus: () => true, maxRedirects: 0 }, NET[provider] || {});
  if (provider === 'ecloud') o.httpsAgent = new https.Agent({ family: 4, keepAlive: true });   // 服务器没有 IPv6：和 server.js 的 callEcloud 一样强制 IPv4，避免先试 IPv6 白等
  return o;
}
// 只拉模型清单（不发聊天请求）：保存 key / 点「检测」/ 隔一段时间才会调用，不是每次打开弹窗都请求厂商
async function listModels(provider, key) {
  if (provider === 'baili') return bailiProbe(key);
  const opt = reqOpt(provider, key);
  try {
    const r = await axios.get(BASES[provider] + '/models' + (provider === 'anthropic' ? '?limit=1000' : ''), opt);
    if (r.status === 200) return { state: 'ok', models: withExtra(provider, extractModels(provider, r.data)) };
    if ((r.status === 401 || r.status === 403) && provider !== 'ecloud' && provider !== 'scnet') return { state: 'invalid', error: httpMsg(r, key) };
    if (provider === 'zhipu') return { state: 'ok', models: ZHIPU_STATIC.map((id) => ({ id, name: id })), static: true };   // 智谱不一定有清单接口
    if (provider === 'tencent') return { state: 'ok', models: withExtra('tencent', TENCENT_STATIC.map((id) => ({ id, name: id }))), static: true };   // 腾讯云清单接口不可用：用已知模型 + TENCENT_MODELS 顶上，Key 对不对由后面的真实请求判断
    if (provider === 'scnet') return { state: 'ok', models: withExtra('scnet', SCNET_STATIC.map((id) => ({ id, name: id }))), static: true };   // 超算互联网清单接口不可用：用已知模型 + SCNET_MODELS 顶上
    if (provider === 'ecloud') return { state: 'ok', models: withExtra('ecloud', ECLOUD_STATIC.map((id) => ({ id, name: id }))), static: true };   // 移动云清单接口不可用：用已知模型 + ECLOUD_MODELS 顶上
    if (provider === 'qiniu') return { state: 'ok', models: withExtra('qiniu', QINIU_STATIC.map((id) => ({ id, name: id }))), static: true };   // 七牛清单接口不可用：用 Conatus 免费模型顶上
    return { state: 'unknown', error: httpMsg(r, key) };
  } catch (e) {
    const code = e && e.code;
    return { state: 'unknown', error: /timeout|ECONNABORTED/i.test(String(e && e.message) + String(code)) ? '连接超时（服务器连不上该厂家）' : ('连不上：' + scrub(e && (code || e.message), key)).slice(0, 100) };
  }
}
// 移动云专用检测（v6）：
// 1. 先查 /models。能返回清单 = Key 被认，直接算正常，把清单交给界面；每个模型能不能用，由后面逐模型的真实检测（绿点 / 红点）单独判断。
//    以前的做法是从清单里随手挑一个模型发请求、拿它的结果判断整个 Key——挑到账号没开通的模型就 404，把好 Key 误判成异常。
// 2. /models 查不到时（404 / 超时等），才退回「已知模型逐个发真实聊天请求」，任何一个能通就算正常。
// 失败时把请求地址、每个模型的 HTTP 状态、返回内容原样报出来。
async function ecloudProbe(key) {
  const base = BASES.ecloud, opt = reqOpt('ecloud', key);
  let listNote = '';
  try {
    const r = await axios.get(base + '/models', opt);
    if (r.status === 200) {
      const listed = withExtra('ecloud', extractModels('ecloud', r.data));
      if (listed.length) return { state: 'ok', models: listed };
      listNote = '/models 返回了空清单';
    } else listNote = '/models → HTTP ' + r.status;
  } catch (e) { listNote = '/models → ' + scrub(e && (e.code || e.message), key).slice(0, 60); }
  const models = withExtra('ecloud', ECLOUD_STATIC.map((id) => ({ id, name: id }))).slice(0, 6);
  const okModels = [], notes = [];
  for (const m of models) {
    try {
      const r = await axios.post(base + '/chat/completions', { model: m.id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }, Object.assign({}, opt, { timeout: 20000 }));
      if (r.status === 200) { okModels.push(m); continue; }
      const body = scrub(typeof r.data === 'string' ? r.data : JSON.stringify(r.data || ''), key).replace(/\s+/g, ' ').slice(0, 120);
      notes.push(m.id + ' → HTTP ' + r.status + (body ? ' ' + body : '（无返回内容）'));
      if (r.status === 401 || r.status === 403) break;
    } catch (e) { notes.push(m.id + ' → ' + scrub(e && (e.code || e.message), key).slice(0, 60)); }
  }
  if (okModels.length) return { state: 'ok', models: okModels };
  const msg = '[v6] ' + listNote + '；POST ' + base.replace(/^https?:\/\//, '') + '/chat/completions：' + notes.join('；');
  console.log('[userkeys] 移动云检测失败：' + msg);
  return { state: 'invalid', error: msg.slice(0, 300) };
}
// 本站自己的 API：中转接口会先验 Key，/models 返回 200 就说明 Key 有效。清单固定只有 Baili 一个，
// 不发聊天请求（Baili 带推理，max_tokens 太小会被截断成空内容，会误判；也不白花用户额度）。
const BAILI_MODELS = [{ id: 'baili', name: 'Baili' }];
async function bailiProbe(key) {
  try {
    const r = await axios.get(BASES.baili + '/models', reqOpt('baili', key));
    if (r.status === 200) return { state: 'ok', models: BAILI_MODELS.map((m) => Object.assign({}, m)) };
    if (r.status === 401 || r.status === 403) return { state: 'invalid', error: httpMsg(r, key) };
    return { state: 'unknown', error: httpMsg(r, key) };
  } catch (e) {
    return { state: 'unknown', error: ('连不上 Baili 接口：' + scrub(e && (e.code || e.message), key)).slice(0, 100) };
  }
}
async function probe(provider, key) {
  if (provider === 'baili') return bailiProbe(key);
  if (provider === 'ecloud') return ecloudProbe(key);   // 移动云走专用检测
  const base = BASES[provider];
  const opt = reqOpt(provider, key);
  try {
    const r = await axios.get(base + '/models' + (provider === 'anthropic' ? '?limit=1000' : ''), opt);
    if (r.status === 200) {
      const models = withExtra(provider, extractModels(provider, r.data));
      const c = await chatProbe(provider, key, models, opt);
      if (c.ok) return { state: 'ok', models };
      if (/余额|额度/.test(String(c.error))) return { state: 'balance', error: c.error, models };   // /models 已证明 Key 有效，只是没钱：照样识别出厂家，让用户能保存、充值后再用
      return { state: 'invalid', error: c.error, models };
    }
    if ((r.status === 401 || r.status === 403) && provider !== 'ecloud' && provider !== 'scnet') return { state: 'invalid', error: httpMsg(r, key) };   // 超算互联网同移动云：/models 不一定对 Key 开放，交给真实聊天请求判断；移动云的 /models 常常不对 Key 开放：不在这里判死，交给下面的真实聊天请求
    if (provider === 'bailian') {   // 百炼：兼容模式 /models 不一定可用（404 等），直接用真实聊天请求验证，别判成「未知」
      const models = withExtra('bailian', ['qwen-turbo', 'qwen-plus', 'qwen-max', 'qwen-flash'].map((id) => ({ id, name: id })));
      let lastErr = '';
      for (const m of models) {
        const c1 = await chatProbe(provider, key, models, opt, m.id);
        if (c1.ok) return { state: 'ok', models };
        if (/余额|额度/.test(String(c1.error))) return { state: 'balance', error: c1.error, models };
        lastErr = c1.error || lastErr;
        if (/Key 无效|被拒绝|没有权限/.test(String(lastErr))) break;
      }
      return { state: 'invalid', error: lastErr || 'Key 无效' };
    }
    if (provider === 'scnet') {   // 超算互联网：/models 查不到时，已知模型逐个发真实请求，任何一个能通就算 Key 正常
      const models = withExtra('scnet', SCNET_STATIC.map((id) => ({ id, name: id })));
      const okModels = []; let lastErr = '';
      for (const m of models) {
        const c1 = await chatProbe(provider, key, models, opt, m.id);
        if (c1.ok) okModels.push(m); else lastErr = c1.error || lastErr;
        if (!c1.ok && /Key 无效|被拒绝|没有权限/.test(String(c1.error))) break;
      }
      if (okModels.length) return { state: 'ok', models: okModels };
      return { state: 'invalid', error: (lastErr || 'Key 无效') + '（试过：' + models.map((m) => m.id).join('、') + '）' };
    }
    if (provider === 'zhipu' || provider === 'tencent' || provider === 'ecloud' || provider === 'qiniu') {   // 这几家不一定有模型列表接口：直接用真实请求验证
      const models = withExtra(provider, (provider === 'tencent' ? TENCENT_STATIC : provider === 'ecloud' ? ECLOUD_STATIC : provider === 'qiniu' ? QINIU_STATIC : ZHIPU_STATIC).map((id) => ({ id, name: id })));
      if (provider === 'ecloud') {   // 移动云：每个模型要单独开通，Key 对但某个模型没开通会 404。逐个试，能用的才算，全都不行才报错
        const okModels = []; let lastErr = '';
        for (const m of models) {
          const c1 = await chatProbe(provider, key, models, opt, m.id);
          if (c1.ok) okModels.push(m); else lastErr = c1.error || lastErr;
          if (!c1.ok && /Key 无效|被拒绝|没有权限/.test(String(c1.error))) break;   // Key 本身不行，不用再试了
        }
        if (okModels.length) return { state: 'ok', models: okModels };
        console.log('[userkeys] 移动云检测失败：/models → HTTP ' + r.status + '；聊天请求 → ' + lastErr);
        return { state: 'invalid', error: (lastErr || 'Key 无效') + '（试过：' + models.map((m) => m.id).join('、') + '）' };
      }
      const c = await chatProbe(provider, key, models, opt);
      if (c.ok) return { state: 'ok', models };
      return { state: 'invalid', error: c.error };
    }
    return { state: 'unknown', error: httpMsg(r, key) };
  } catch (e) {
    const code = e && e.code;
    return { state: 'unknown', error: /timeout|ECONNABORTED/i.test(String(e && e.message) + String(code)) ? '连接超时（服务器连不上该厂家）' : ('连不上：' + scrub(e && (code || e.message), key)).slice(0, 100) };
  }
}
function candidatesFor(key) {
  if (/^ak_[A-Za-z0-9]{16,}$/.test(key)) return ['dots'];   // 小红书 Dots 的 Key 是 ak_ 开头
  if (/^sk-baili-/.test(key)) return ['baili'];   // 本站发的 Key：必须第一个判断，否则会被下面的 sk-… 通配规则当成超算 / Kimi 等去试
  if (/^sk-ant-/.test(key)) return ['anthropic'];
  if (/^sk-[A-Za-z0-9+\/_\-]{20,}={1,2}$/.test(key)) return ['scnet'];   // SCNet 的 Key 末尾带 =，旧正则认不出，会把所有厂家都试一遍
  if (/^sk-or-/.test(key)) return ['openrouter'];
  if (/^sk-ws-/i.test(key)) return ['bailian'];   // 阿里云百炼新版（工作空间）Key：sk-ws- 开头，中间带 . 号，只可能是百炼，别再拿去试其他家（移动云的 /models 不验 Key，会被误认）
  if (/^AIza[\w-]{30,}$/.test(key)) return ['gemini'];
  if (/^AQ\.[\w.\-]{20,}$/.test(key)) return ['gemini'];   // 谷歌 AI Studio 新版 Auth Key：AQ.Ab… 开头，不再是 AIza
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) return ['volcengine'];
  if (/^sk-(proj|svcacct|admin)-/.test(key)) return ['openai'];
  if (/^[0-9a-f]{32}\.[A-Za-z0-9]{6,}$/.test(key)) return ['zhipu'];
  if (/^sk-[0-9a-f]{32}$/.test(key)) return ['deepseek', 'bailian'];
  if (/^sk-[a-z]{40,}$/.test(key)) return ['siliconflow'];
  if (/^sk-[0-9a-f]{64}$/.test(key)) return ['qiniu', 'tencent', 'kimi', 'openai', 'siliconflow', 'scnet'];   // 七牛云 Key 是 sk- + 64 位十六进制
  if (/^sk-[A-Za-z0-9]{40,64}$/.test(key)) return ['tencent', 'kimi', 'openai', 'siliconflow', 'scnet'];   // 腾讯云 TokenHub 的 Key 是 sk- + 48 位大小写字母数字
  if (/^sk-[A-Za-z0-9_\-]{20,}$/.test(key)) return ['kimi', 'openai', 'siliconflow', 'tencent', 'scnet'];
  if (/^(?!sk-)[A-Za-z0-9_\-]{36,64}$/.test(key)) return ['ecloud', 'scnet'];   // 没有 sk- 前缀的 Key：移动云（约 43 位）或超算互联网，两家都试，谁认就是谁。移动云的 Key 没有 sk- 前缀，约 43 位字母数字 _ -
  return Object.keys(PROVIDERS).filter((p) => p !== 'ecloud' && p !== 'scnet');   // 格式都对不上时：不拿移动云/超算去试——它们的 /models 对任何 Key 都返回 200，会把别家的 Key 误认成自己
}
function cleanKey(k) { return String(k || '').trim().replace(/^Bearer\s+/i, '').replace(/\s+/g, ''); }
async function detect(rawKey) {
  const key = cleanKey(rawKey);
  if (key.length < 16 || key.length > 300 || /[^\x21-\x7e]/.test(key)) return { provider: null, ok: false, error: '这不像一个 API Key（有空格/中文，或长度不对）' };
  const cands = candidatesFor(key);
  const res = await Promise.all(cands.map(async (p) => [p, await probe(p, key)]));
  const hit = res.find(([, r]) => r.state === 'ok');
  if (hit) return { provider: hit[0], label: PROVIDERS[hit[0]].label, ok: true, models: hit[1].models, key };
  const bal = res.find(([, r]) => r.state === 'balance');
  if (bal) return { provider: bal[0], label: PROVIDERS[bal[0]].label, ok: false, models: bal[1].models, error: 'Key 有效，但余额/额度不足：请到厂家控制台充值（赠送专项通常不能用于模型 API）', key };
  if (cands.length === 1) return { provider: cands[0], label: PROVIDERS[cands[0]].label, ok: false, models: [], error: res[0][1].error || 'Key 无效', key };
  const unk = res.filter(([, r]) => r.state === 'unknown');
  if (unk.length) return { provider: null, ok: false, error: '没法确定是哪一家：' + unk.map(([p, r]) => PROVIDERS[p].label + '（' + r.error + '）').join('；') };
  return { provider: null, ok: false, error: '没有任何一家认这个 Key：' + res.map(([p, r]) => PROVIDERS[p].label + '（' + String(r.error || r.state).slice(0, 90) + '）').join('；') };
}

// ---------- 保存 / 删除 / 重新检测 ----------
function save(uid, det) {
  const u = DB.users[uid] || (DB.users[uid] = {});
  const prev = u[det.provider] || {};
  u[det.provider] = {
    enc: encrypt(det.key), hint: det.key.slice(0, 3) + '…' + det.key.slice(-4),
    ok: !!det.ok, err: det.ok ? '' : (det.error || ''), at: Date.now(),
    models: (det.models && det.models.length) ? det.models : (prev.models || []),
    status: prev.status || {},
  };
  if (det.provider === 'qiniu' && !prev.models) {   // 首次添加七牛：默认只启用免费 Conatus，其余 90 个付费模型默认禁用，防误选扣费
    const off = (u._off || (u._off = {}));
    off.qiniu = (u.qiniu.models || []).map((m) => m.id).filter((id) => id !== 'qiniu/conatus-free');
  }
  clearVisionFor(uid, det.provider);
  plain.delete(uid); persist();
}
function remove(uid, provider) {
  clearVisionFor(uid, provider);
  if (DB.users[uid] && DB.users[uid][provider]) { delete DB.users[uid][provider]; if (!Object.keys(DB.users[uid]).length) delete DB.users[uid]; plain.delete(uid); persist(); return true; }
  return false;
}
async function recheck(uid, provider) {
  const e = DB.users[uid] && DB.users[uid][provider];
  const key = ownKey(uid, provider);
  if (!e || !key) return null;
  let detail = null, covered = {};
  const mp = MODEL_PROBE ? await MODEL_PROBE(provider).catch(() => null) : null;   // 优先用主页那套：真实请求每个已登记的模型
  if (mp && mp.models && mp.models.length) {
    e.ok = !!mp.ok; e.err = e.ok ? '' : (mp.err || ''); detail = mp.models;
    covered = statusOf(mp.models);
    e.status = Object.assign({}, e.status, covered);
    const L = await listModels(provider, key);   // 同时刷新完整清单
    if (L.state === 'ok' && L.models.length) e.models = L.models;
  } else {
    const r = await probe(provider, key);
    e.ok = r.state === 'ok'; e.err = e.ok ? '' : (r.error || '');
    if (e.ok && r.models && r.models.length) e.models = r.models;
  }
  // 逐个模型发 1 token 的真实请求：没开通 / 没额度的模型（比如百炼里的 GLM）单独标红，不再继承「Key 整体正常」
  if (e.ok && provider !== 'gemini') {   // 谷歌有免费额度、服务器连它也不稳定，不逐个测
    const opt = reqOpt(provider, key);
    const todo = view(provider, e.models, e.status).filter((m) => ['flagship', 'balanced', 'light'].includes(m.grp) && !(m.id in covered)).slice(0, 60);   // 每次检测都重新测一遍（主页那套已测过的除外）
    e.status = Object.assign({}, e.status);
    let i = 0, stop = '';
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (i < todo.length && !stop) {
        const m = todo[i++];
        const r = await chatProbe(provider, key, e.models, Object.assign({}, opt, { timeout: 12000 }), m.id, '1');
        const v = verdict(r);
        if (v === null) delete e.status[m.id]; else e.status[m.id] = v;   // 不确定 = 灰点，不冤枉
        if (!r.ok && /^Key 无效或已被撤销/.test(r.error || '')) stop = r.error;   // 只有 401（Key 本身被撤销）才整家一样，不用再测；其余错误（403 / 额度 / 没开通）只代表这一个模型
      }
    }));
    if (stop) todo.forEach((m) => { if (!(m.id in e.status)) e.status[m.id] = false; });
    e.probedAt = Date.now();
  }
  e.at = Date.now();
  persist();
  return Object.assign({}, e, { detail });
}
// 快速检测：直接用已存的模型清单，16 个同时发 1 token 的请求（不再先跑主页那套串行检测、不再重新拉清单），一般几秒测完；结果边测边写，界面边刷新
async function fastProbe(uid, provider) {
  const e = DB.users[uid] && DB.users[uid][provider], key = ownKey(uid, provider);
  if (!e || !key || provider === 'gemini') return;
  if (!(e.models || []).length) { const L = await listModels(provider, key); if (L.state === 'ok') e.models = L.models; }
  const opt = reqOpt(provider, key);
  const todo = view(provider, e.models, e.status).filter((m) => ['flagship', 'balanced', 'light'].includes(m.grp)).slice(0, 80);   // 强的排在前面，先测
  e.status = Object.assign({}, e.status);
  let i = 0, stop = '';
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (i < todo.length && !stop) {
      const m = todo[i++];
      const r = await chatProbe(provider, key, e.models, Object.assign({}, opt, { timeout: 6000 }), m.id, '1');
      const v = verdict(r);
      if (v === true) e.status[m.id] = true;
      else if (v === false) { e.status[m.id] = false; e.why = e.why || {}; e.why[m.id] = String(r.error || '').slice(0, 100); }
      /* v === null：超时 / 限流 / 参数不兼容 = 不确定，保持灰点（不覆盖之前真实成功过的绿点） */
      if (!r.ok && /^Key 无效或已被撤销/.test(r.error || '')) stop = r.error;   // 只有 401 才整家连坐；403 / 额度 / 没开通只算这一个模型（百炼的免费额度是按模型算的）
    }
  }));
  if (stop) todo.forEach((m) => { if (!(m.id in e.status)) e.status[m.id] = false; });
  const allBad = todo.length > 0 && todo.every((m) => e.status[m.id] === false);
  e.ok = !stop && !allBad; e.err = stop || (allBad ? '测过的模型全都不可用（看红点旁的原因）' : ''); e.pv = 2; e.probedAt = Date.now(); persist();
  // 每家 API 每 24 小时仅对一个首选可用文本模型做轻量并发探测：最多 4 路、24 个短请求。
  await autoProbeConcurrency(uid, provider, key, view(provider, e.models, e.status));
}
const capabilityProbeRunning = new Set();
async function probeConcurrency(uid, provider, modelId, opts) {
  opts = opts || {};
  const e = DB.users[uid] && DB.users[uid][provider];
  const key = opts.key || ownKey(uid, provider);
  if (!key) throw new Error('没有这个厂家的 API Key');
  const modelRows = Array.isArray(opts.models) ? opts.models : (e ? view(provider, e.models, e.status) : []);
  const model = modelRows.find((m) => m.id === modelId && ['flagship','balanced','light'].includes(m.grp));
  if (!model) throw new Error('模型不在当前文本模型清单中');
  const lock = uid + ':' + provider + ':' + modelId + ':' + modelCapabilities.scopeOf(key);
  if (capabilityProbeRunning.has(lock)) throw new Error('这个模型正在探测，请勿重复点击');
  const previous = modelCapabilities.get(provider, modelId, key) || {};
  const lastAttemptAt = previous.concurrencyAttemptedAt || previous.concurrencyProbedAt;
  const cooldownMs = previous.concurrencyProbedAt ? 6 * 3600000 : 30 * 60000;
  if (!(opts && opts.force) && lastAttemptAt && Date.now() - Date.parse(lastAttemptAt) < cooldownMs)
    return { skipped: true, reason: previous.concurrencyProbedAt ? '6 小时内已经探测过' : '上次探测失败，30 分钟后可重试', safe: previous.concurrency, limit: previous.concurrencyLimit };
  capabilityProbeRunning.add(lock);
  try {
    const opt = reqOpt(provider, key);
    const result = await concurrencyProbe.probe({
      max: 4, levels: [1,2,4], safety: 0.8, cooldownMs: 250, restMs: 500,
      maxRequests: 24, slowFactor: 3, slowMinMs: 5000,
      fire: async () => {
        const t0 = Date.now();
        const r = await chatProbe(provider, key, modelRows, Object.assign({}, opt, { timeout: 20000, noLimit: true }), modelId,
          '请输出 1 到 8 的数字，数字之间用空格分开。', 8);
        return { ok: !!r.ok && Number(r.status) === 200, status: Number(r.status) || 0,
          ms: Date.now() - t0, fatal: [401,402,403,404].includes(Number(r.status)), error: r.error || '' };
      }
    });
    modelCapabilities.recordConcurrency(provider, modelId, key, result);
    return { ok: true, limit: result.limit, safe: result.safe, capped: result.capped, incomplete: result.incomplete, requests: result.requests };
  } finally { capabilityProbeRunning.delete(lock); }
}
let capabilityAutoQueue = Promise.resolve();
function enqueueCapabilityProbe(fn) {
  const next = capabilityAutoQueue.then(fn, fn);
  capabilityAutoQueue = next.catch(() => {});
  return next;
}
async function autoProbeConcurrency(uid, provider, key, models) {
  if (!uid || !key || provider === 'gemini' || provider === 'baili') return;
  const candidate = (models || []).find((m) => m.ok === true && ['flagship','balanced','light'].includes(m.grp));
  if (!candidate) return;
  return enqueueCapabilityProbe(async () => {
    const previous = modelCapabilities.get(provider, candidate.id, key) || {};
    const lastAttempt = previous.concurrencyAttemptedAt || previous.concurrencyProbedAt;
    const cooldown = previous.concurrencyProbedAt ? 24 * 3600000 : 30 * 60000;
    if (lastAttempt && Date.now() - Date.parse(lastAttempt) < cooldown) return;
    try { await probeConcurrency(uid, provider, candidate.id, { force: true }); }
    catch (e) { modelCapabilities.recordConcurrency(provider, candidate.id, key, { error: e && e.message || '探测失败' }); }
  });
}
// 一次 1 token 检测结果 → 这个模型的结论：true 可用 / false 确定不可用 / null 不确定（超时、限流、参数不兼容、5xx）
function verdict(r) {
  if (r && r.ok) return true;
  const t = String((r && r.error) || '');
  if (/超时|频繁|不确定|请求失败/.test(t)) return null;
  return false;
}
// 真实聊天成功了：以真实调用为准，这个模型直接变绿（检测误判时自愈）
function markModelOk(provider, id) {
  const uid = currentUid(); const e = uid && DB.users[uid] && DB.users[uid][provider];
  if (!e || !id) return;
  e.status = e.status || {};
  if (e.status[id] === true) return;
  e.status[id] = true; if (e.why) delete e.why[id];
  persist();
}

const probing = new Set();
// 自动检测：打开「模型」弹窗时调用。每家（谷歌除外）从没测过、或上次测已超过 30 分钟，就在后台逐个测一遍；30 分钟内的不重复
function isProbing() { const uid = currentUid(); if (!uid) return false; for (const k of probing) if (k.indexOf(uid + ':') === 0) return true; return false; }
function autoProbe() {
  const uid = currentUid(); if (!uid) return;
  const u = DB.users[uid] || {};
  Object.keys(u).forEach((p) => {
    if (!PROVIDERS[p] || p === 'gemini' || p === 'baili' || !ownKey(uid, p) || (u[p].pv === 2 && u[p].probedAt && Date.now() - u[p].probedAt < 30 * 60000) || probing.has(uid + ':' + p)) return;
    probing.add(uid + ':' + p);
    fastProbe(uid, p).catch(() => {}).then(() => probing.delete(uid + ':' + p));
  });
}
function list(uid) {
  const u = DB.users[uid] || {};
  return Object.keys(u).filter((p) => PROVIDERS[p]).map((p) => { const v = view(p, u[p].models, u[p].status); return { provider: p, label: PROVIDERS[p].label, hint: u[p].hint, ok: u[p].ok, err: u[p].err || '', at: u[p].at, modelCount: v.length, models: enrichModels(p, v, ownKey(uid, p)) }; });
}

// 开发者的「服务器内置」key：状态（真实请求检测，10 分钟缓存）+ 完整模型清单（30 分钟缓存）。和用户自己粘贴的 key 走同一套分类/分组；key 不会传给前端
const BUILTIN_PROVIDERS = ['deepseek', 'kimi', 'zhipu', 'bailian', 'gemini'];
const builtinCache = { at: 0, data: [] };
const serverList = {};   // provider -> { at, models }
async function serverModels(p, force) {
  const c = serverList[p];
  if (c && !force && Date.now() - c.at < 30 * 60000) return c.models;
  const L = await listModels(p, SERVER[p]);
  if (L.state === 'ok' && L.models.length) { serverList[p] = { at: Date.now(), models: L.models }; return L.models; }
  return c ? c.models : [];
}
async function builtinStatus(force) {
  if (!force && Date.now() - builtinCache.at < 10 * 60000) return builtinCache.data.map((p) => Object.assign({}, p, { models: enrichModels(p.provider, p.models || [], SERVER[p.provider]) }));
  const ps = BUILTIN_PROVIDERS.filter((p) => SERVER[p]);
  const data = await Promise.all(ps.map(async (p) => {
    const mp = MODEL_PROBE ? await MODEL_PROBE(p).catch(() => null) : null;   // 和主页同一套检测
    const raw = await serverModels(p, force);
    const st = statusOf(mp && mp.models);
    let ok, err;
    if (mp && mp.models && mp.models.length) { ok = !!mp.ok; err = mp.ok ? '' : (mp.err || ''); }
    else { const r = await probe(p, SERVER[p]); ok = r.state === 'ok'; err = ok ? '' : (r.error || ''); }
    const v = enrichModels(p, view(p, raw, st), SERVER[p]);
    autoProbeBuiltinConcurrency(p, SERVER[p], v).catch(() => {});
    return { provider: p, label: PROVIDERS[p].label, ok, err, hint: '', modelCount: v.length, models: v };
  }));
  builtinCache.at = Date.now(); builtinCache.data = data;
  return data;
}

// 「服务器内置」那几行：开发者可以从自己的列表里移除（只是不再显示，不会动服务器 config.json 里的 key）
function hiddenOf(uid) { const u = DB.users[uid]; return (u && Array.isArray(u._hidden)) ? u._hidden : []; }
function setHidden(uid, provider, on) {
  const u = DB.users[uid] || (DB.users[uid] = {});
  const h = new Set(hiddenOf(uid));
  if (on) h.add(provider); else h.delete(provider);
  u._hidden = Array.from(h);
  if (!u._hidden.length) delete u._hidden;
  if (!Object.keys(u).length) delete DB.users[uid];
  persist();
}

// 用户在「模型 API」里禁用的模型：DB.users[uid]._off = { provider: [id] }。禁用后主页「模型」和自动选择都不再用它
function offOf(uid, provider) { const u = DB.users[uid]; return (u && u._off && Array.isArray(u._off[provider])) ? u._off[provider] : []; }
const baseId = (id) => String(id).replace(/-\d{4}-\d{2}-\d{2}$/, '');   // 日期快照跟主版本一起禁用
// 这一家清单里的模型是不是全禁了（全禁 = 清单外的画图 / 视频模型也一起禁）
function allOff(uid, provider) {
  const u = DB.users[uid]; if (!u) return false;
  const raw = (u[provider] && u[provider].models) || (serverList[provider] && serverList[provider].models) || [];
  const ids = raw.length ? view(provider, raw, {}).map((m) => m.id) : [];
  if (!ids.length) return !!(u._all && u._all[provider]);   // 服务器内置清单重启后还没拉到：用上次记下的结果
  const off = new Set(offOf(uid, provider));
  return ids.every((id) => off.has(id));
}
function noteAll(uid, provider) {
  const u = DB.users[uid]; if (!u) return;
  const on = allOff(uid, provider);
  if (on === !!(u._all && u._all[provider])) return;
  if (on) (u._all || (u._all = {}))[provider] = true; else delete u._all[provider];
  persist();
}
function isOff(provider, id) {
  const uid = currentUid() || (ctx() ? '' : DB.devUid);   // 没有请求上下文的后台任务：按开发者的名单
  if (!uid) return false;
  const off = offOf(uid, provider);
  return off.includes(id) || off.includes(baseId(id));
}
// 画图 / 视频模型（百炼）能不能用：单个禁用，或整家全禁。语音 TTS 不走这里
function mediaOff(id) {
  const uid = currentUid() || (ctx() ? '' : DB.devUid);
  return isOff('bailian', id) || (!!uid && allOff(uid, 'bailian'));
}
function setOff(uid, items, on) {
  const u = DB.users[uid] || (DB.users[uid] = {});
  const off = u._off || (u._off = {});
  (Array.isArray(items) ? items.slice(0, 2000) : []).forEach((x) => {
    const p = String((x && x.provider) || ''), id = String((x && x.id) || '');
    if (!PROVIDERS[p] || !id || id.length > 200) return;
    const s = new Set(off[p] || []);
    if (on) s.add(id); else s.delete(id);
    if (s.size) off[p] = Array.from(s); else delete off[p];
  });
  if (!Object.keys(off).length) delete u._off;
  const touched = new Set((Array.isArray(items) ? items : []).map((x) => x && x.provider).filter((p) => PROVIDERS[p]));
  if (!Object.keys(u).length) delete DB.users[uid];
  persist();
  touched.forEach((p) => noteAll(uid, p));
}
const markOff = (uid, rows) => rows.map((r) => {
  if (r.provider === 'qiniu' && (r.models || []).length > 1) {   // 七牛全禁用 = 还没启用过：把免费 Conatus 启用，其余保持禁用
    const off = offOf(uid, 'qiniu');
    if (off.includes('qiniu/conatus-free') && r.models.every((m) => off.includes(m.id))) setOff(uid, [{ provider: 'qiniu', id: 'qiniu/conatus-free' }], false);
  }
  noteAll(uid, r.provider); r = Object.assign({}, r, { use: useOf(uid, r.provider) }); const off = new Set(offOf(uid, r.provider)); return Object.assign({}, r, { models: (r.models || []).map((m) => Object.assign({}, m, { off: off.has(m.id) })) }); });

// 每家 API 的 token 用量（今日按北京时间）：DB.users[uid]._use = { provider: { day, today, total } }
const useDay = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
function addUse(key, n) {
  const uid = currentUid(); n = Number(n) || 0;
  if (!uid || !key || n <= 0) return;
  const p = Object.keys(PROVIDERS).find((x) => ownKey(uid, x) === key) || Object.keys(SERVER).find((x) => SERVER[x] === key);
  if (!p) return;
  const u = DB.users[uid] || (DB.users[uid] = {});
  const all = u._use || (u._use = {});
  const r = all[p] || (all[p] = { day: '', today: 0, total: 0 });
  if (r.day !== useDay()) { r.day = useDay(); r.today = 0; }
  r.today += n; r.total += n;
  persist();
}
function useOf(uid, p) {
  const r = DB.users[uid] && DB.users[uid]._use && DB.users[uid]._use[p];
  return { today: r && r.day === useDay() ? r.today : 0, total: r ? r.total : 0 };
}

// 简单限流：每人每分钟最多 20 次检测
const hits = new Map();
const capabilityProbeUserHits = new Map();
function rateOk(uid) {
  const now = Date.now();
  const a = (hits.get(uid) || []).filter((t) => now - t < 60000);
  if (a.length >= 20) { hits.set(uid, a); return false; }
  a.push(now); hits.set(uid, a); return true;
}

const builtinCapabilityProbeRunning = new Set();
async function autoProbeBuiltinConcurrency(provider, key, models) {
  if (!key || provider === 'gemini') return;
  const candidate = (models || []).find((m) => m.ok === true && ['flagship','balanced','light'].includes(m.grp));
  if (!candidate) return;
  return enqueueCapabilityProbe(async () => {
    const prev = modelCapabilities.get(provider, candidate.id, key) || {};
    const prevAt = prev.concurrencyAttemptedAt || prev.concurrencyProbedAt;
    const prevCooldown = prev.concurrencyProbedAt ? 24 * 3600000 : 30 * 60000;
    if (prevAt && Date.now() - Date.parse(prevAt) < prevCooldown) return;
    const lock = provider + ':' + candidate.id + ':' + modelCapabilities.scopeOf(key);
    if (builtinCapabilityProbeRunning.has(lock)) return;
    builtinCapabilityProbeRunning.add(lock);
    try { await probeConcurrency(DB.devUid || 'builtin', provider, candidate.id, { force: true, key, models }); }
    catch (e) { modelCapabilities.recordConcurrency(provider, candidate.id, key, { error: e && e.message || '探测失败' }); }
    finally { builtinCapabilityProbeRunning.delete(lock); }
  });
}

// ---------- HTTP：/api/userkeys* ----------
async function handle(req, res, { sess, developer, readBody }) {
  const url = req.url.split('?')[0];
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); return true; };
  if (!sess) return send(401, { error: '请先登录，再添加你自己的 API Key' });
  const uid = String(sess.sub);
  if (req.method === 'GET' && url === '/api/userkeys') {
    const hidden = hiddenOf(uid);
    return send(200, { providers: markOff(uid, list(uid)), builtin: developer ? markOff(uid, (await builtinStatus()).filter((b) => !hidden.includes(b.provider))) : [], supported: Object.keys(PROVIDERS).map((p) => PROVIDERS[p].label), developer: !!developer });
  }
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  if (url === '/api/userkeys/disable') {   // 禁用 / 启用模型（不发检测请求，不占检测限流）
    const b = await readBody(req, 256 * 1024);
    setOff(uid, b.items, b.off !== false);
    return send(200, { ok: true });
  }
  if (!rateOk(uid)) return send(429, { error: '检测太频繁，请一分钟后再试' });
  if (url === '/api/userkeys/capability-probe') {
    const b = await readBody(req, 64 * 1024);
    const provider = String(b.provider || ''), model = String(b.model || ''), builtin = !!b.builtin;
    if (!PROVIDERS[provider] || provider === 'baili' || !model || model.length > 180) return send(400, { error: '服务商或模型 ID 无效' });
    if (builtin && (!developer || !SERVER[provider])) return send(403, { error: '无权探测服务器内置模型' });
    const now = Date.now(), prior = capabilityProbeUserHits.get(uid) || 0;
    if (now - prior < 120000) return send(429, { error: '并发能力探测有冷却时间，请 2 分钟后再试' });
    capabilityProbeUserHits.set(uid, now);
    try {
      let result, models;
      if (builtin) {
        const all = await builtinStatus();
        const rec = all.find((x) => x.provider === provider);
        if (!rec) return send(404, { error: '没有找到内置模型清单' });
        result = await probeConcurrency(uid, provider, model, { force: !!b.force, key: SERVER[provider], models: rec.models });
        models = enrichModels(provider, rec.models, SERVER[provider]);
      } else {
        result = await probeConcurrency(uid, provider, model, { force: !!b.force });
        const e = DB.users[uid] && DB.users[uid][provider];
        models = e ? enrichModels(provider, view(provider, e.models, e.status), ownKey(uid, provider)) : [];
      }
      return send(200, { ok: true, result, models });
    } catch (e) { return send(400, { error: String(e && e.message || '探测失败').slice(0, 180) }); }
  }
  const body = await readBody(req, 64 * 1024);
  if (url === '/api/userkeys/detect' || url === '/api/userkeys/save') {
    const det = await detect(body.key);
    const dv = { provider: det.provider, label: det.label || '', ok: !!det.ok, error: det.error || '', modelCount: view(det.provider, det.models).length };
    if (url === '/api/userkeys/detect') return send(200, dv);
    if (!det.provider) return send(400, Object.assign({ error: det.error || '无法识别' }, dv));
    save(uid, det); setHidden(uid, det.provider, false);
    fastProbe(uid, det.provider).catch(() => {});   // 后台快速检测模型，不挡保存
    return send(200, Object.assign(dv, { providers: list(uid) }));
  }
  if (url === '/api/userkeys/check') {
    const p = String(body.provider || '');
    if (body.builtin && developer) { builtinCache.at = 0; return send(200, { builtin: await builtinStatus(true) }); }
    const e = await recheck(uid, p);
    if (!e) return send(404, { error: '没有这个厂家的 Key' });
    const v = view(p, e.models, e.status);
    return send(200, { provider: p, ok: e.ok, err: e.err, modelCount: v.length, models: v });
  }
  if (url === '/api/userkeys/delete') {
    const p = String(body.provider || '');
    if (body.builtin) { setHidden(uid, p, true); return send(200, { ok: true, providers: list(uid) }); }
    return send(200, { ok: remove(uid, p), providers: list(uid) });
  }
  return send(404, { error: 'not found' });
}

function purgeUser(uid) { uid=String(uid||''); if(DB.users[uid]) delete DB.users[uid]; plain.delete(uid); persist(); }
module.exports = { purgeUser, addUse, isOff, mediaOff, sharedScnetKey, developerUid, isDeveloperKey, noteDeveloper, getVision, getVisionNote, setVision, setExtraModels, markModelOk, autoProbe, isProbing, COMPAT, als, ctx, setModelProbe, setServerKeys, setSharedProviders, init, keyFor, userProviders, dynamicModels, parseDynamicKey, handle, PROVIDERS, BASES, setProviderNet, capabilityFor, enrichModels, probeConcurrency, autoProbeConcurrency, autoProbeBuiltinConcurrency };
