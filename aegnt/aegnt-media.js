/* Aegnt 媒体模型层（百炼 DashScope 生图 / 改图 / 视频）：
 *   58 个模型登记成「能力 → 候选链」，按任务自动选模型，额度用完 / 限流 / 模型没开通 / 报错自动换下一个。
 *
 * 能力（cap）：
 *   t2i 文生图 · i2i 参考图改图 · t2v 文生视频 · i2v 图生视频 · kf2v 首尾帧生视频 · r2v 参考生视频
 *   special 专用模型（对口型、动作迁移、视频风格化、海报、虚拟模特……）：不自动选，指定模型名 + 原始参数调用
 *
 * 自动选择：规则打分（不花钱、不慢）——文字渲染/海报 → 千问生图 Pro 系；草稿/批量配图 → 便宜快的；高清/商用 → 质量最高的；
 *   额度多的优先用、额度快见底的往后放（留着救急）。调用方（绘图导演 / Agent）还可以直接给 quality / text / ratio 提示。
 * 额度账本：启动时用你导出的「模型额度表」做底（下面 SEED），每次成功扣减（图片按张、视频按秒），存到 DATA_DIR/aegnt/media-quota.json；
 *   额度为 0 的模型不会再被选中（所以不会悄悄产生按量扣费）；接口返回「额度用尽」也会立刻把账本清零。
 *   账本和百炼控制台对不上时：POST /api/media/quota/import 贴新的 CSV，或 node aegnt-media.js import 新表.csv。
 *
 * 环境变量（可选）：MEDIA_PREFER_T2I / _I2I / _T2V / _I2V / _KF2V / _R2V = 模型名逗号列表，写了就排在最前。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const swallow = require('../core/swallow');
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
let axiosLib = null; try { axiosLib = require('axios'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-media 辅助操作失败不影响主流程 */ }
let DATA_DIR = require('../core/paths').DEFAULT_DATA_DIR;
try { DATA_DIR = require('../core/datadir').DATA_DIR; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-media 辅助操作失败不影响主流程 */ }

// ---------- 你导出的额度表（模型 → [剩余, 总额度]）；图片按「张」，视频按「秒」，其余按「次」----------
const SEED = {"wanx2.1-t2i-turbo":[500,500],"wanx2.1-t2i-plus":[500,500],"wanx2.0-t2i-turbo":[500,500],"wan2.2-t2i-plus":[100,100],"wan2.2-t2i-flash":[7,100],"wan2.6-t2i":[50,50],"wan2.5-t2i-preview":[50,50],"wanx-v1":[500,500],"qwen-image-2.0":[100,100],"qwen-image-2.0-pro":[100,100],"qwen-image-2.0-pro-2026-03-03":[100,100],"qwen-image-2.0-pro-2026-04-22":[100,100],"qwen-image-2.0-pro-2026-06-22":[100,100],"qwen-image-2.0-2026-03-03":[100,100],"qwen-image-2.1-pro":[10,10],"qwen-image-2.1-turbo":[9,10],"qwen-image-3.0":[8,10],"qwen-image-3.0-pro":[10,10],"z-image-turbo":[100,100],"wan2.5-i2i-preview":[26,50],"wanx2.1-imageedit":[500,500],"wanx-x-painting":[500,500],"wanx-sketch-to-image-lite":[500,500],"qwen-mt-image":[100,100],"qwen-mt-image-2.0":[100,100],"wanx2.1-i2v-turbo":[200,200],"wanx2.1-i2v-plus":[200,200],"wan2.2-i2v-flash":[50,50],"wan2.2-i2v-plus":[50,50],"wan2.5-i2v-preview":[50,50],"wan2.6-i2v":[50,50],"wan2.6-i2v-flash":[50,50],"wan2.6-image":[50,50],"wanx2.1-t2v-turbo":[200,200],"wanx2.1-t2v-plus":[200,200],"wan2.2-t2v-plus":[50,50],"wan2.5-t2v-preview":[50,50],"wan2.6-t2v":[50,50],"wan2.2-animate-mix":[50,50],"wan2.2-animate-move":[50,50],"video-style-transform":[600,600],"wanx-style-repaint-v1":[500,500],"videoretalk":[1800,1800],"wanx2.1-vace-plus":[50,50],"happyhorse-1.0-video-edit":[10,10],"wanx2.1-kf2v-plus":[200,200],"wan2.2-kf2v-flash":[50,50],"wan2.6-r2v":[50,50],"wan2.6-r2v-flash":[50,50],"happyhorse-1.1-r2v":[10,10],"wan2.2-s2v":[100,100],"wan2.2-s2v-detect":[200,200],"happyhorse-1.1-t2v":[10,10],"happyhorse-1.1-i2v":[10,10],"wanx-poster-generation-v1":[500,500],"wanx-virtualmodel":[500,500],"wan2.7-image":[50,50],"wan2.7-image-pro":[50,50]};

// ---------- 模型登记 ----------
// q 质量 1~10 · spd 速度/便宜程度 1~10 · txt 文字渲染 0~3 · verified=false 表示协议是按同系列推断的、没在真实账号上跑过（失败会自动换，/api/media/test 可单测）
const MODELS = {};
function def(id, o) { MODELS[id] = Object.assign({ id, caps: [], proto: '', q: 5, spd: 5, txt: 0, unit: 'img', verified: true }, o); }
const ALL_DURS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

// -- 文生图 / 改图：千问生图、万相 2.7（同步接口 multimodal-generation，messages 格式，能带参考图）
def('qwen-image-3.0-pro', { caps: ['t2i'], proto: 'mm', q: 10, spd: 3, txt: 3, verified: false });
def('qwen-image-3.0', { caps: ['t2i'], proto: 'mm', q: 9, spd: 4, txt: 3, verified: false });
def('qwen-image-2.1-pro', { caps: ['t2i'], proto: 'mm', q: 9, spd: 3, txt: 3, verified: false });
def('qwen-image-2.1-turbo', { caps: ['t2i'], proto: 'mm', q: 8, spd: 6, txt: 2, verified: false });
['qwen-image-2.0-pro', 'qwen-image-2.0-pro-2026-06-22', 'qwen-image-2.0-pro-2026-04-22', 'qwen-image-2.0-pro-2026-03-03'].forEach((id, i) => def(id, { caps: ['t2i', 'i2i'], proto: 'mm', q: 9, spd: 4 - i * 0.01, txt: 3, maxRef: 3 }));
['qwen-image-2.0', 'qwen-image-2.0-2026-03-03'].forEach((id, i) => def(id, { caps: ['t2i', 'i2i'], proto: 'mm', q: 8, spd: 6 - i * 0.01, txt: 2, maxRef: 3 }));
def('wan2.7-image-pro', { caps: ['t2i', 'i2i'], proto: 'mm', q: 10, spd: 3, txt: 2, maxRef: 9, big: true });
def('wan2.7-image', { caps: ['t2i', 'i2i'], proto: 'mm', q: 9, spd: 4, txt: 2, maxRef: 9, big: true });
def('z-image-turbo', { caps: ['t2i'], proto: 'mm', q: 7, spd: 9, txt: 2, verified: false });
// -- 万相 2.6 新协议（image-generation/generation，异步，messages 格式）
def('wan2.6-t2i', { caps: ['t2i'], proto: 'gen', q: 8, spd: 5, txt: 1, plim: 2000 });
def('wan2.6-image', { caps: ['t2i', 'i2i'], proto: 'gen', q: 8, spd: 4, txt: 1, maxRef: 4, verified: false });
// -- 万相 2.5 及以前（text2image/image-synthesis，异步，prompt 字符串）
def('wan2.5-t2i-preview', { caps: ['t2i'], proto: 't2i', q: 8, spd: 5, txt: 1, plim: 2000, area: [1280 * 1280, 1440 * 1440] });
def('wan2.2-t2i-plus', { caps: ['t2i'], proto: 't2i', q: 7, spd: 5, plim: 500 });
def('wan2.2-t2i-flash', { caps: ['t2i'], proto: 't2i', q: 6, spd: 9, plim: 500 });
def('wanx2.1-t2i-plus', { caps: ['t2i'], proto: 't2i', q: 7, spd: 5, plim: 500 });
def('wanx2.1-t2i-turbo', { caps: ['t2i'], proto: 't2i', q: 6, spd: 8, plim: 500 });
def('wanx2.0-t2i-turbo', { caps: ['t2i'], proto: 't2i', q: 5, spd: 8, plim: 800 });
def('wanx-v1', { caps: ['t2i'], proto: 't2i', q: 4, spd: 7, plim: 500, fixedSizes: ['1024*1024', '720*1280', '1280*720', '768*1152'] });
// -- 参考图改图
def('wan2.5-i2i-preview', { caps: ['i2i'], proto: 'i2i', q: 7, spd: 5, maxRef: 3 });
def('wanx2.1-imageedit', { caps: ['i2i'], proto: 'edit21', q: 6, spd: 6, maxRef: 1, verified: false });

// -- 视频（video-synthesis，异步）。durs = 允许的秒数；size/res = 清晰度参数写法；hi = 高清档
const VID = (id, caps, proto, o) => def(id, Object.assign({ caps, proto, unit: 'sec' }, o));
VID('happyhorse-1.1-t2v', ['t2v'], 'v-t2v', { q: 10, spd: 2, durs: ALL_DURS, res: '720P', hi: '1080P', hh: true });
VID('wan2.6-t2v', ['t2v'], 'v-t2v', { q: 9, spd: 3, durs: [5, 10, 15], size: '1280*720', hi: '1920*1080' });
VID('wan2.5-t2v-preview', ['t2v'], 'v-t2v', { q: 8, spd: 4, durs: [5, 10], size: '1280*720', hi: '1920*1080' });
VID('wan2.2-t2v-plus', ['t2v'], 'v-t2v', { q: 7, spd: 5, durs: [5], size: '1280*720', hi: '1920*1080' });
VID('wanx2.1-t2v-plus', ['t2v'], 'v-t2v', { q: 7, spd: 5, durs: [5], size: '1280*720' });
VID('wanx2.1-t2v-turbo', ['t2v'], 'v-t2v', { q: 6, spd: 7, durs: [5], size: '1280*720' });
VID('happyhorse-1.1-i2v', ['i2v'], 'v-i2v', { q: 10, spd: 2, durs: ALL_DURS, res: '720P', hi: '1080P', hh: true });
VID('wan2.6-i2v', ['i2v'], 'v-i2v', { q: 9, spd: 3, durs: [5, 10, 15], res: '720P', hi: '1080P' });
VID('wan2.6-i2v-flash', ['i2v'], 'v-i2v', { q: 8, spd: 6, durs: [5, 10, 15], res: '720P', hi: '1080P' });
VID('wan2.5-i2v-preview', ['i2v'], 'v-i2v', { q: 8, spd: 4, durs: [5, 10], res: '720P', hi: '1080P' });
VID('wan2.2-i2v-plus', ['i2v'], 'v-i2v', { q: 7, spd: 5, durs: [5], res: '720P', hi: '1080P' });
VID('wan2.2-i2v-flash', ['i2v'], 'v-i2v', { q: 6, spd: 8, durs: [5], res: '720P', hi: '1080P' });
VID('wanx2.1-i2v-plus', ['i2v'], 'v-i2v', { q: 7, spd: 5, durs: [5], res: '720P' });
VID('wanx2.1-i2v-turbo', ['i2v'], 'v-i2v', { q: 6, spd: 7, durs: [3, 4, 5], res: '720P' });
VID('wanx2.1-kf2v-plus', ['kf2v'], 'v-kf2v', { q: 7, spd: 5, durs: [5], res: '720P', verified: false });
VID('wan2.2-kf2v-flash', ['kf2v'], 'v-kf2v', { q: 7, spd: 7, durs: [5], res: '720P', hi: '1080P', verified: false });
VID('wan2.6-r2v', ['r2v'], 'v-r2v', { q: 9, spd: 3, durs: [2, 3, 4, 5, 6, 7, 8, 9, 10], size: '1280*720', hi: '1920*1080', maxRef: 5 });
VID('wan2.6-r2v-flash', ['r2v'], 'v-r2v', { q: 8, spd: 6, durs: [2, 3, 4, 5, 6, 7, 8, 9, 10], size: '1280*720', hi: '1920*1080', maxRef: 5 });
VID('happyhorse-1.1-r2v', ['r2v'], 'v-r2v', { q: 10, spd: 2, durs: ALL_DURS, res: '720P', hi: '1080P', hh: true, maxRef: 9 });

// -- 专用模型：只登记 + 记额度，调用时给模型名和原始 input / parameters（接口见百炼文档对应模型页）
const SP = (id, endpoint, o) => def(id, Object.assign({ caps: ['special'], proto: 'raw', endpoint, verified: false }, o));
const EP = {
  mm: '/services/aigc/multimodal-generation/generation',
  gen: '/services/aigc/image-generation/generation',
  t2i: '/services/aigc/text2image/image-synthesis',
  i2i: '/services/aigc/image2image/image-synthesis',
  vid: '/services/aigc/video-generation/video-synthesis',
  i2v: '/services/aigc/image2video/video-synthesis',
};
SP('wan2.2-animate-mix', EP.i2v, { unit: 'sec', note: '视频换人（角色替换）' });
SP('wan2.2-animate-move', EP.i2v, { unit: 'sec', note: '动作迁移（让图里的人做视频里的动作）' });
SP('video-style-transform', EP.vid, { unit: 'sec', note: '视频风格转换' });
SP('wanx-style-repaint-v1', EP.gen, { unit: 'img', note: '人像风格重绘' });
SP('videoretalk', EP.i2v, { unit: 'sec', note: '视频对口型' });
SP('wanx2.1-vace-plus', EP.vid, { unit: 'sec', note: '一站式视频编辑（参考生成/重绘/扩展/局部编辑）' });
SP('happyhorse-1.0-video-edit', EP.vid, { unit: 'sec', note: '视频编辑（最多 5 张参考图）' });
SP('wan2.2-s2v', EP.i2v, { unit: 'sec', note: '主体+音频生成说话/唱歌视频' });
SP('wan2.2-s2v-detect', '/services/aigc/image2video/face-detect', { unit: 'call', note: 's2v 的人像检测（按次）' });
SP('wanx-poster-generation-v1', EP.t2i, { unit: 'img', note: '海报生成' });
SP('wanx-virtualmodel', '/services/aigc/virtualmodel/generation', { unit: 'img', note: '虚拟模特' });
SP('wanx-x-painting', EP.i2i, { unit: 'img', note: '涂鸦作画' });
SP('wanx-sketch-to-image-lite', EP.i2i, { unit: 'img', note: '草图生图' });
SP('qwen-mt-image', EP.i2i, { unit: 'img', note: '图片内文字翻译' });
SP('qwen-mt-image-2.0', EP.i2i, { unit: 'img', note: '图片内文字翻译 2.0' });

// ---------- 配置 / 状态 ----------
const cfg = { base: 'https://dashscope.aliyuncs.com/api/v1', key: () => '', serverKey: null, classify: null, http: axiosLib, pollScale: 1 };
let ledger = null;       // { models: { id: { left, total } } }
const dead = new Map();  // id -> { until, kind, msg }
const DEAD_MS = { quota: 6 * 3600e3, model: 24 * 3600e3, rate: 45e3, transient: 20e3, bad_request: 0, other: 15e3 };
const KIND_TEXT = { quota: '额度用完', model: '模型没开通/不可用', rate: '被限流', transient: '网络/服务异常', bad_request: '参数不被这个模型接受', filtered: '内容审核没通过', other: '调用失败' };
// 谁在调用：服务器自己的 key（额度账本对应的就是这个账号）= 'srv'；其他用户自己填的 key = 各自独立的账本（额度不明，默认不限，只靠报错自动换），互不影响
function scopeOf(key) { const sk = cfg.serverKey ? cfg.serverKey() : ''; return (!key || key === sk) ? 'srv' : 'k:' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10); }
function ctx() { const c = als.getStore(); if (c) return c; const key = cfg.key(); return { key, scope: scopeOf(key) }; }
const others = new Map();
function lg() {
  const c = ctx(); if (!ledger) load();
  if (c.scope === 'srv') return ledger.models;
  let m = others.get(c.scope);
  if (!m) { m = {}; Object.keys(MODELS).forEach((id) => { m[id] = { left: Infinity, total: null }; }); if (others.size > 200) others.clear(); others.set(c.scope, m); }
  return m;
}
const dk = (id) => ctx().scope + '|' + id;
const stateFile = () => path.join(DATA_DIR, 'aegnt', 'media-quota.json');

function init(o) {
  o = o || {};
  if (o.base) cfg.base = String(o.base).replace(/\/+$/, '');
  if (typeof o.key === 'function') cfg.key = o.key; else if (o.key) cfg.key = () => o.key;
  if (typeof o.serverKey === 'function') cfg.serverKey = o.serverKey;
  if (o.classifyError) cfg.classify = o.classifyError;
  if (o.http) cfg.http = o.http;
  if (o.dataDir) DATA_DIR = o.dataDir;
  if (o.pollScale) cfg.pollScale = o.pollScale;
  load();
}
function load() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {}; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-media 辅助操作失败不影响主流程 */ }
  ledger = { models: {} };
  Object.keys(MODELS).forEach((id) => {
    const s = (saved.models || {})[id], d = SEED[id];
    if (s && Number.isFinite(s.left)) ledger.models[id] = { left: s.left, total: s.total != null ? s.total : (d ? d[1] : s.left) };
    else if (d) ledger.models[id] = { left: d[0], total: d[1] };
    else ledger.models[id] = { left: Infinity, total: null };   // 表里没有的模型：不限（按量计费，谨慎）
  });
}
let saveTimer = null;
function writeNow() {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const out = { v: 1, saved: new Date().toISOString(), models: {} };
    Object.keys(ledger.models).forEach((id) => { const l = ledger.models[id]; if (Number.isFinite(l.left)) out.models[id] = { left: l.left, total: l.total }; });
    const tmp = stateFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(out)); fs.renameSync(tmp, stateFile());
  } catch (e) { console.warn('⚠️ 媒体额度账本保存失败：', e.message); }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; writeNow(); }, 300);
  if (saveTimer.unref) saveTimer.unref();
}
function flushSync() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } if (ledger) writeNow(); }

const leftOf = (id) => { const l = lg()[id]; return l ? l.left : 0; };
function debit(id, units) { const l = lg()[id]; if (l && Number.isFinite(l.left)) { l.left = Math.max(0, +(l.left - units).toFixed(2)); if (ctx().scope === 'srv') save(); } }
function isAlive(id) { const d = dead.get(dk(id)); if (!d) return true; if (Date.now() >= d.until) { dead.delete(dk(id)); return true; } return false; }
function revive(id) { if (id) dead.delete(dk(id)); else dead.clear(); }

// ---------- 额度表导入（CSV：能力分类, 模型名称, 剩 X / 共 Y）----------
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
const toNum = (s) => { const m = /^([\d.,]+)\s*([Kk]?)$/.exec(String(s).trim()); return m ? Math.round(parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)) : NaN; };
function importCsv(text) {
  if (!ledger) load();
  const res = { updated: 0, unknown: [], missing: [] };
  const seen = new Set();
  parseCsv(text).forEach((r) => {
    if (r.length < 3) return;
    const id = String(r[1] || '').trim().split(/[\s(（]/)[0];
    const m = /剩\s*([\d.,]+\s*[Kk]?)\s*\/\s*共\s*([\d.,]+\s*[Kk]?)/.exec(String(r[2] || ''));
    if (!id || !m) return;
    const left = toNum(m[1]), total = toNum(m[2]);
    if (!Number.isFinite(left) || !Number.isFinite(total)) return;
    if (!MODELS[id]) { res.unknown.push(id); return; }
    ledger.models[id] = { left, total }; seen.add(id); res.updated++; dead.delete('srv|' + id);
  });
  Object.keys(MODELS).forEach((id) => { if (!seen.has(id)) res.missing.push(id); });
  save();
  return res;
}
function setQuota(id, left, total) {
  if (!MODELS[id]) throw new Error('没有这个模型：' + id);
  if (!ledger) load();
  const l = ledger.models[id]; l.left = Number(left); if (total != null) l.total = Number(total); dead.delete('srv|' + id); save();
}

// ---------- 需求判断 ----------
const RE_DRAFT = /草稿|草图|示意|占位|随便|快速|简单(画|做|来)|试试|预览|练手|draft|quick|rough|placeholder/i;
const RE_HIGH = /高清|超清|4k|2k|8k|精细|精致|精美|商用|商业|写实|摄影级|大图|高质量|高画质|电影感|海报级|best quality|high quality|photorealistic|ultra/i;
const RE_TEXT = /文字|字体|标题|文案|海报|logo|标语|招牌|对联|菜单|横幅|banner|poster|写着|写上|印着|上面(有|写)|包含.{0,6}(字|文)|[“"「『][^”"」』]{2,24}[”"」』]/i;
const RE_BIG = /4k|2k|超大|大尺寸|印刷|壁纸|超高清/i;
function inferNeeds(prompt, hint) {
  const p = String(prompt || ''), h = hint || {};
  const quality = ['draft', 'normal', 'high'].includes(h.quality) ? h.quality : (RE_HIGH.test(p) ? 'high' : RE_DRAFT.test(p) ? 'draft' : 'normal');
  const text = h.text != null ? !!h.text : RE_TEXT.test(p);
  const big = h.big != null ? !!h.big : RE_BIG.test(p);
  const dm = /(\d{1,2})\s*(秒|s\b|sec)/i.exec(p);
  return { quality, text, big, duration: h.duration || (dm ? Math.min(15, Math.max(2, +dm[1])) : 5) };
}
const WEIGHTS = { draft: { q: 0.4, spd: 1.0, quota: 0.9 }, normal: { q: 0.8, spd: 0.5, quota: 0.6 }, high: { q: 1.5, spd: 0.1, quota: 0.25 } };
function quotaScore(m) {
  const l = lg()[m.id]; if (!l || !Number.isFinite(l.left)) return 1;
  const s = Math.min(4, Math.log10(l.left + 1) * 1.6);
  const low = l.total && l.left / l.total <= 0.2 ? -1.5 : 0;     // 快见底的留着救急
  return s + low;
}
const prefer = (cap) => String(process.env['MEDIA_PREFER_' + cap.toUpperCase()] || '').split(',').map((s) => s.trim()).filter(Boolean);
function pickDur(m, want) {
  const d = m.durs; if (!d || !d.length) return 5;
  want = want || 5;
  return d.find((x) => x >= want) || d[d.length - 1];
}
function unitsFor(m, o) { return m.unit === 'sec' ? pickDur(m, o && o.duration) : 1; }

// 用户在「模型 API」里禁用的画图 / 视频模型（server.js 注入判断函数）
let blocked = () => false;
function setBlocked(fn) { blocked = fn; }
const OFF_MSG = '已在「控制台 → 模型 API」里禁用，没有调用';

// 候选链：能力匹配 + 有 key + 额度够 + 没被标记失效，按分数从高到低
function plan(cap, o) {
  o = o || {};
  const need = inferNeeds(o.prompt, o);
  const w = WEIGHTS[need.quality];
  const nref = (o.refs || o.images || []).length;
  const pref = prefer(cap);
  const list = Object.values(MODELS).filter((m) => m.caps.includes(cap) && !blocked(m.id)).filter((m) => {
    if (m.unit === 'sec' && leftOf(m.id) < unitsFor(m, need)) return false;
    return leftOf(m.id) >= 1 || !Number.isFinite(leftOf(m.id));
  });
  const scored = list.map((m) => {
    let s = w.q * m.q + w.spd * m.spd + w.quota * quotaScore(m) + (need.text ? m.txt * 2.5 : 0) + (need.big && m.big ? 1.5 : 0);
    if (m.maxRef && nref > m.maxRef) s -= 3;
    if (m.durs && m.durs.length && need.duration > m.durs[m.durs.length - 1]) s -= 2.5;   // 要的时长这个模型给不了
    if (!m.verified) s -= 0.6;                         // 没实测过的协议排后一点点
    const pi = pref.indexOf(m.id); if (pi >= 0) s += 100 - pi;
    return { m, s: +s.toFixed(3), alive: isAlive(m.id) };
  });
  scored.sort((a, b) => (b.alive - a.alive) || (b.s - a.s));
  return scored;
}
function pickModel(cap, o) { const c = plan(cap, o).filter((x) => x.alive); return c.length ? c[0].m.id : null; }

// ---------- 尺寸 ----------
const RATIO_WH = { '横': [16, 9], '竖': [9, 16], '方': [1, 1] };
function parseRatio(r) {
  if (!r) return [1, 1];
  if (RATIO_WH[r]) return RATIO_WH[r];
  const m = /^(\d+(?:\.\d+)?)\s*[:：x×*]\s*(\d+(?:\.\d+)?)$/.exec(String(r).trim());
  return m ? [+m[1], +m[2]] : [1, 1];
}
function sizeFor(m, ratio, need, explicit) {
  if (explicit && /^\d+\*\d+$/.test(explicit)) return explicit;
  const [a, b] = parseRatio(ratio);
  const land = a / b;
  if (m.fixedSizes) { const best = m.fixedSizes.map((s) => { const [w, h] = s.split('*').map(Number); return [s, Math.abs(Math.log((w / h) / land))]; }).sort((x, y) => x[1] - y[1])[0]; return best[0]; }
  if (m.area) {                                        // 总像素必须落在区间里（万相 2.5）
    const target = m.area[0] * 1.06; const h = Math.sqrt(target / land), w = h * land;
    return Math.round(w / 16) * 16 + '*' + Math.round(h / 16) * 16;
  }
  const px = m.proto === 'mm' ? ((need.big || need.quality === 'high') ? 2048 * 1536 : need.quality === 'draft' ? 1024 * 1024 : 1536 * 1280) : 1280 * 1280;
  const h = Math.sqrt(px / land), w = h * land;
  const cap = m.proto === 'mm' ? 2048 : 1440;
  const W = Math.min(cap, Math.round(w / 16) * 16), H = Math.min(cap, Math.round(h / 16) * 16);
  return W + '*' + H;
}

// ---------- HTTP ----------
function mkErr(msg, status, data) { const e = new Error(msg); if (status) { e.status = status; e.response = { status, data }; } return e; }
async function http(method, urlPath, body, extraHeaders, timeout) {
  const key = ctx().key;
  if (!key) throw mkErr('服务器没配置 WANX_API_KEY / BAILIAN_API_KEY（或 DASHSCOPE_API_KEY），百炼媒体模型用不了');
  const url = cfg.base + urlPath;
  const headers = Object.assign({ Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, extraHeaders || {});
  if (cfg.http && cfg.http.request) {
    try { const r = await cfg.http.request({ method, url, headers, data: body, timeout: timeout || 60000 }); return r.data; }
    catch (e) { const st = e.response && e.response.status, d = e.response && e.response.data; throw Object.assign(e, { message: brief(d) || e.message, status: st, response: e.response }); }
  }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout || 60000);
  try {
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
    const txt = await r.text(); let d; try { d = JSON.parse(txt); } catch (_) { d = txt; }
    if (!r.ok) throw mkErr(brief(d) || ('HTTP ' + r.status), r.status, d);
    return d;
  } finally { clearTimeout(t); }
}
function brief(d) {
  if (!d) return '';
  if (typeof d === 'string') return d.slice(0, 300);
  const code = d.code || (d.output && d.output.code) || (d.error && d.error.code) || '';
  const msg = d.message || (d.output && d.output.message) || (d.error && d.error.message) || '';
  return (code ? code + '：' : '') + String(msg).slice(0, 300);
}
const { sleep } = require('../core/util');

// 同账号并发限制：图片 2 个、视频 1 个（多了会被限流）
function limiter(n) { let run = 0; const q = []; const next = () => { if (run < n && q.length) { run++; const j = q.shift(); j.fn().then(j.res, j.rej).finally(() => { run--; next(); }); } }; return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); }); }
const limImg = limiter(2), limVid = limiter(1);

async function submit(ep, body, async_) {
  const r = await http('POST', ep, body, async_ ? { 'X-DashScope-Async': 'enable' } : null, 30000);
  return r;
}
async function pollTask(taskId, intervalMs, maxMs) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    await sleep(intervalMs * cfg.pollScale);
    let r;
    try { r = await http('GET', '/tasks/' + taskId, null, null, 20000); }
    catch (e) { if (e.status && e.status < 500 && e.status !== 429) throw e; continue; }
    const out = (r && r.output) || {};
    if (out.task_status === 'SUCCEEDED') return out;
    if (out.task_status === 'FAILED' || out.task_status === 'CANCELED' || out.task_status === 'UNKNOWN') {
      const e = mkErr((out.code ? out.code + '：' : '') + (out.message || '任务失败'));
      e.taskFailed = true; e.code = out.code; throw e;
    }
  }
  throw Object.assign(mkErr('等了太久没出结果（任务可能还在跑，稍后再试）'), { timeout: true });
}
function pickUrls(out) {
  const urls = [];
  const push = (u, kind) => { if (typeof u === 'string' && /^https?:\/\//.test(u)) urls.push({ url: u, kind }); };
  if (!out) return urls;
  const rs = Array.isArray(out.results) ? out.results : (out.results ? [out.results] : []);
  rs.forEach((x) => { push(x.url, 'image'); push(x.video_url, 'video'); push(x.image_url, 'image'); });
  push(out.video_url, 'video'); push(out.image_url, 'image'); push(out.output_image_url, 'image');
  (out.choices || []).forEach((c) => ((c.message || {}).content || []).forEach((p) => { push(p.image, 'image'); push(p.video, 'video'); }));
  return urls;
}
function needUrl(out, kind) {
  const hit = pickUrls(out).find((u) => !kind || u.kind === kind);
  if (!hit) throw mkErr('没生成出内容' + (out && out.message ? '：' + out.message : '，换个描述再试试'));
  return hit.url;
}

// ---------- 各协议调用 ----------
async function callImage(m, o) {
  const refs = (o.refs || []).slice(0, m.maxRef || 3);
  const prompt = String(o.prompt || '').slice(0, m.plim || 800);
  const size = sizeFor(m, o.ratio, o.need, o.size);
  const par = (extra) => Object.assign({ n: 1, prompt_extend: true, watermark: false }, extra);
  if (m.proto === 'mm') {
    const body = { model: m.id, input: { messages: [{ role: 'user', content: refs.map((u) => ({ image: u })).concat([{ text: prompt }]) }] }, parameters: par({ size }) };
    let r;
    try { r = await submit(EP.mm, body, false); }
    catch (e) { if (e.status === 400 && /size/i.test(e.message || '')) { delete body.parameters.size; r = await submit(EP.mm, body, false); } else throw e; }
    return needUrl(r.output, 'image');
  }
  if (m.proto === 'gen') {
    const body = { model: m.id, input: { messages: [{ role: 'user', content: refs.map((u) => ({ image: u })).concat([{ text: prompt }]) }] }, parameters: par({ size }) };
    const r = await submit(EP.gen, body, true);
    const id = r.output && r.output.task_id; if (!id) throw mkErr(brief(r) || '没拿到任务 id');
    return needUrl(await pollTask(id, 2500, 120000), 'image');
  }
  if (m.proto === 't2i') {
    const r = await submit(EP.t2i, { model: m.id, input: { prompt }, parameters: par({ size }) }, true);
    const id = r.output && r.output.task_id; if (!id) throw mkErr(brief(r) || '没拿到任务 id');
    return needUrl(await pollTask(id, 2500, 120000), 'image');
  }
  if (m.proto === 'i2i') {
    const r = await submit(EP.i2i, { model: m.id, input: { prompt: String(o.prompt || '').slice(0, 2000), images: refs }, parameters: par() }, true);
    const id = r.output && r.output.task_id; if (!id) throw mkErr(brief(r) || '没拿到任务 id');
    return needUrl(await pollTask(id, 2500, 120000), 'image');
  }
  if (m.proto === 'edit21') {
    const r = await submit(EP.i2i, { model: m.id, input: { function: 'description_edit', prompt: String(o.prompt || '').slice(0, 800), base_image_url: refs[0] }, parameters: { n: 1 } }, true);
    const id = r.output && r.output.task_id; if (!id) throw mkErr(brief(r) || '没拿到任务 id');
    return needUrl(await pollTask(id, 2500, 120000), 'image');
  }
  throw mkErr('不支持的协议：' + m.proto);
}

async function callVideo(m, o) {
  const dur = pickDur(m, o.duration), hi = o.need && o.need.quality === 'high' && m.hi;
  const images = o.images || [];
  const input = { prompt: String(o.prompt || '').slice(0, 1500) };
  const par = { prompt_extend: true, watermark: false };
  if (m.durs.length > 1) par.duration = dur;
  const qual = hi ? m.hi : (m.size || m.res);
  let ep = EP.vid;
  if (m.proto === 'v-t2v') { if (m.size) par.size = o.size && /^\d+\*\d+$/.test(o.size) ? o.size : (hi ? m.hi : m.size); else par.resolution = qual; }
  else if (m.proto === 'v-i2v') { if (!images[0]) throw mkErr('图生视频需要一张图'); if (m.hh) input.media = [{ type: 'first_frame', url: images[0] }]; else input.img_url = images[0]; par.resolution = qual; }
  else if (m.proto === 'v-kf2v') { if (images.length < 2) throw mkErr('首尾帧生视频需要两张图（首帧、尾帧）'); ep = EP.i2v; input.first_frame_url = images[0]; input.last_frame_url = images[1]; par.resolution = qual; }
  else if (m.proto === 'v-r2v') {
    if (!images.length) throw mkErr('参考生视频至少要一张参考图');
    const refs = images.slice(0, m.maxRef || 5);
    if (m.hh) input.media = refs.map((u) => ({ type: 'reference_image', url: u })); else input.reference_urls = refs;
    if (m.size) par.size = hi ? m.hi : m.size; else par.resolution = qual;
  } else throw mkErr('不支持的协议：' + m.proto);
  const r = await submit(ep, { model: m.id, input, parameters: par }, true);
  const id = r.output && r.output.task_id; if (!id) throw mkErr(brief(r) || '没拿到任务 id');
  const out = await pollTask(id, 8000, o.maxWaitMs || 12 * 60 * 1000);
  return { url: needUrl(out, 'video'), seconds: dur };
}

async function callRaw(m, o) {
  const body = { model: m.id, input: o.input || {}, parameters: o.parameters || {} };
  const r = await submit(o.endpoint || m.endpoint, body, !m.sync);
  const out = r.output || {};
  const res = out.task_id ? await pollTask(out.task_id, 5000, o.maxWaitMs || 12 * 60 * 1000) : out;
  return { output: res, urls: pickUrls(res) };
}

// ---------- 报错归类 ----------
function classify(e) {
  let k = cfg.classify ? cfg.classify(e) : 'other';
  const txt = ((e && e.message) || '') + ' ' + ((e && e.code) || '');
  if (k === 'other' || k === 'bad_request') {
    if (/data_?inspection|inappropriate|审核/i.test(txt)) k = 'filtered';
    else if (/allocationquota|freetieronly|quota|arrearage|insufficient/i.test(txt)) k = 'quota';
    else if (/modelnotopen|invalidmodel|model.*not (exist|found|open)|accessdenied|no permission|unsupported.*model|not supported.*model|url error|InvalidURL/i.test(txt)) k = 'model';
    else if (/throttling|ratelimit|too many/i.test(txt)) k = 'rate';
    else if (/InvalidParameter|BadRequest|invalid/i.test(txt)) k = 'bad_request';
  }
  if (e && e.timeout) k = 'transient';
  return k;
}
function applyKind(id, kind, msg) {
  if (kind === 'quota') { const l = lg()[id]; if (l) { l.left = 0; if (ctx().scope === 'srv') save(); } }
  const ms = DEAD_MS[kind]; if (ms) dead.set(dk(id), { until: Date.now() + ms, kind, msg: String(msg || '').slice(0, 160) });
}

// ---------- 对外：生成 ----------
function generate(cap, o) { const key = cfg.key(); return als.run({ key, scope: scopeOf(key) }, () => generateInner(cap, o)); }
async function generateInner(cap, o) {
  o = Object.assign({}, o);
  o.need = inferNeeds(o.prompt, o);
  const isVid = ['t2v', 'i2v', 'kf2v', 'r2v'].includes(cap);
  let chain = plan(cap, o).filter((x) => x.alive).map((x) => x.m);
  if (o.model) {                                               // 指定了模型：先用它，它不行再自动换
    const pin = MODELS[o.model];
    if (!pin) throw new Error('没有这个模型：' + o.model);
    if (!pin.caps.includes(cap)) throw new Error(o.model + ' 不能做「' + cap + '」');
    const need1 = isVid ? unitsFor(pin, o.need) : 1;
    if (blocked(pin.id)) {
      if (o.strict) throw new Error(pin.id + ' ' + OFF_MSG);
    } else if (leftOf(pin.id) < need1) {                              // 账本显示额度没了：不调用（避免悄悄按量扣费）
      if (o.strict) throw new Error(pin.id + ' 额度已用完（账本显示剩 ' + leftOf(pin.id) + (isVid ? ' 秒' : ' 张') + '），没有调用。控制台额度有变化的话先更新额度表。');
      chain = chain.filter((m) => m.id !== pin.id);
    } else chain = o.strict ? [pin] : [pin].concat(chain.filter((m) => m.id !== pin.id));
  }
  if (!chain.length && Object.values(MODELS).filter((m) => m.caps.includes(cap)).every((m) => blocked(m.id))) throw new Error('「' + capName(cap) + '」模型' + OFF_MSG + '。要用请先去启用。');
  if (!chain.length) {
    const left = plan(cap, o).filter((x) => !x.alive).map((x) => x.m.id);
    throw new Error('现在没有可用的「' + capName(cap) + '」模型：额度用完了，或暂时被限流/不可用' + (left.length ? '（暂停中：' + left.slice(0, 4).join('、') + '）' : '') + '。可以在百炼控制台看额度，或用 /api/media/quota/import 更新额度表。');
  }
  const tried = [];
  for (const m of chain) {
    try {
      const c0 = ctx();
      const run = () => als.run(c0, () => (isVid ? callVideo(m, o) : callImage(m, o)));
      const r = await (isVid ? limVid : limImg)(run);
      const units = isVid ? r.seconds : 1;
      debit(m.id, units);
      const l = lg()[m.id];
      return { cap, model: m.id, url: isVid ? r.url : r, seconds: isVid ? r.seconds : undefined, tried, left: l.left, total: l.total, lowQuota: !!(l.total && l.left / l.total <= 0.2) };
    } catch (e) {
      const kind = classify(e);
      tried.push({ model: m.id, kind, why: KIND_TEXT[kind] || kind, msg: String(e.message || e).slice(0, 160) });
      console.warn('⚠️ 媒体模型 ' + m.id + ' 失败（' + (KIND_TEXT[kind] || kind) + '）：' + String(e.message || e).slice(0, 140) + ' → ' + (kind === 'filtered' ? '不再换模型' : '换下一个'));
      if (kind === 'filtered') { const err = new Error('百炼服务商的内容审核拒绝了这次媒体生成请求；Baili 不会通过改写提示词或切换模型来绕过审核。'); err.filtered = true; err.tried = tried; throw err; }
      applyKind(m.id, kind, e.message);
      if (!ctx().key) break;
    }
  }
  const err = new Error('「' + capName(cap) + '」候选模型都没成功：' + tried.map((t) => t.model + '（' + t.why + '）').join('；'));
  err.tried = tried; throw err;
}
const CAP_NAME = { t2i: '文生图', i2i: '参考图改图', t2v: '文生视频', i2v: '图生视频', kf2v: '首尾帧生视频', r2v: '参考生视频', special: '专用' };
const capName = (c) => CAP_NAME[c] || c;

// 控制台的次数限制：guard 先占一次，生成失败就退回
let guard = () => () => {};
function setGuard(fn) { guard = fn; }
async function guarded(kind, run) {
  const refund = guard(kind);
  try { return await run(); } catch (e) { refund(); throw e; }
}
const generateImage = (o) => guarded('image', () => generate((o && o.refs && o.refs.length) ? 'i2i' : 't2i', o));
function videoCap(o) { const n = ((o && o.images) || []).length; const mode = o && o.mode; if (['t2v', 'i2v', 'kf2v', 'r2v'].includes(mode)) return mode; return n === 0 ? 't2v' : n === 1 ? 'i2v' : 'r2v'; }
const generateVideo = (o) => guarded('video', () => generate(videoCap(o), o));

function callSpecial(o) { const key = cfg.key(); return als.run({ key, scope: scopeOf(key) }, () => callSpecialInner(o)); }
async function callSpecialInner(o) {
  const m = MODELS[o && o.model];
  if (!m || !m.caps.includes('special')) throw new Error('专用模型里没有：' + (o && o.model) + '。可用：' + Object.values(MODELS).filter((x) => x.caps.includes('special')).map((x) => x.id).join('、'));
  if (blocked(m.id)) throw new Error(m.id + ' ' + OFF_MSG);
  if (leftOf(m.id) < 1) throw new Error(m.id + ' 额度已用完（账本显示 0），不再调用。');
  try {
    const c0 = ctx();
    const r = await (m.unit === 'sec' ? limVid : limImg)(() => als.run(c0, () => callRaw(m, o)));
    debit(m.id, o.seconds || (m.unit === 'sec' ? 5 : 1));
    return Object.assign({ model: m.id }, r);
  } catch (e) { const k = classify(e); applyKind(m.id, k, e.message); e.kind = k; throw e; }
}

// 下载生成的视频到本地（百炼的链接 24 小时过期），返回文件名。
// 同一 URL 重复调用（重试/双路生成）只下载一次；先落 .tmp、大小对得上才改名，失败不留半截 mp4 被当成品发出去。
const saveVideoJobs = new Map();   // url -> Promise<{name,file,size}>
function saveVideo(url, dir) {
  const key = String(url || '');
  const hit = saveVideoJobs.get(key);
  if (hit) return hit;
  const pr = saveVideoInner(url, dir);
  saveVideoJobs.set(key, pr);
  pr.then(
    (r) => setTimeout(() => { if (saveVideoJobs.get(key) === pr) saveVideoJobs.delete(key); }, 3600000).unref(),   // 一小时内同链接直接复用已下好的
    () => { if (saveVideoJobs.get(key) === pr) saveVideoJobs.delete(key); });
  return pr;
}
async function saveVideoInner(url, dir) {
  dir = dir || path.join(DATA_DIR, 'downloads', 'media');
  fs.mkdirSync(dir, { recursive: true });
  const name = crypto.randomBytes(12).toString('hex') + '.mp4';
  const fp = path.join(dir, name), tmp = fp + '.tmp';
  try {
    const { res } = await require('./file-fetch').hop(String(url), 5);   // net-guard 安全通道，防 SSRF/rebinding
    want = Number(res.headers['content-length']) || 0;
    let n = 0;
    await new Promise((resolve, reject) => { const w = fs.createWriteStream(tmp); res.on('data', (c) => { n += c.length; if (n > 400 * 1024 * 1024) { res.destroy(); w.destroy(); reject(new Error('视频太大')); } }); res.pipe(w); w.on('finish', resolve); w.on('error', reject); res.on('error', reject); });
    const size = fs.statSync(tmp).size;
    if (!size || (want && size !== want)) throw new Error('视频下载不完整（' + size + '/' + (want || '?') + ' 字节）');
    fs.renameSync(tmp, fp);
    return { name, file: fp, size };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e) { swallow('media.download.cleanup', e); }
    throw e;
  }
}

// ---------- 状态 ----------
function status() {
  const caps = {}; const models = [];
  const L = lg();
  Object.values(MODELS).forEach((m) => {
    const l = L[m.id], d = dead.get(dk(m.id)), live = d && Date.now() < d.until;
    models.push({ id: m.id, caps: m.caps, unit: m.unit, left: Number.isFinite(l.left) ? l.left : null, total: l.total, alive: !live, deadKind: live ? d.kind : '', retryInSec: live ? Math.ceil((d.until - Date.now()) / 1000) : 0, verified: m.verified, note: m.note || '' });
    m.caps.forEach((c) => { const x = caps[c] = caps[c] || { models: 0, usable: 0 }; x.models++; if ((l.left >= 1 || !Number.isFinite(l.left)) && !live) x.usable++; });
  });
  return { hasKey: !!cfg.key(), scope: ctx().scope === 'srv' ? '服务器账号（按额度表计数）' : '你自己的 key（额度不明，只靠报错自动换）', caps, models, note: '图片按张、视频按秒；账本和控制台不一致时用 /api/media/quota/import 更新' };
}


// ---------- 视频模型检测（不扣额度）----------
// 官方没有「这个模型我能不能用」的接口。做法：向视频接口发一个故意缺必填项（没有 prompt / 图片）、且 duration 非法的请求——
//   · 模型没开通 / Key 无效 / 没额度 / 模型不存在：接口会在受理前明确拒绝（401/403/404 或 AccessDenied / ModelNotOpen / Arrearage 等）→ 红点
//   · 返回 400 InvalidParameter（嫌参数不对）：说明 Key 认、模型认、只是参数不对 → 绿点；这个请求不会创建任务，所以不会扣额度
//   · 超时 / 限流 / 5xx：不确定 → 保持灰点，不冤枉能用的模型
//   · 万一接口真的收下了（返回 task_id）：算可用，并立刻尝试取消任务，避免被扣费
const vprobe = new Map();   // scope|id -> { ok, err, at }
const vrun = new Set();     // 正在后台检测的 scope
const VPROBE_TTL = 30 * 60e3;
const isVidModel = (m) => m && m.unit === 'sec' && (m.caps || []).some((c) => /^(t2v|i2v|kf2v|r2v)$/.test(c));
async function probeVideoOne(id, key) {
  const m = MODELS[id]; if (!m) return { ok: false, err: '没有这个模型' };
  if (!key) return { ok: false, err: '没有配置百炼 Key' };
  return als.run({ key, scope: scopeOf(key) }, async () => {
    const l = lg()[id];
    if (l && Number.isFinite(l.left) && l.left <= 0) return { ok: false, err: '额度已用完（账本）' };
    const ep = m.proto === 'v-kf2v' ? EP.i2v : EP.vid;
    try {
      const r = await http('POST', ep, { model: id, input: {}, parameters: { duration: -1 } }, { 'X-DashScope-Async': 'enable' }, 12000);
      const tid = r && r.output && r.output.task_id;
      if (tid) { try { await http('POST', '/tasks/' + tid + '/cancel', null, null, 8000); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-media 辅助操作失败不影响主流程 */ } }
      return { ok: true, err: '' };
    } catch (e) {
      const st = e && e.status, txt = String((e && e.message) || '') + ' ' + String((e && e.code) || '');
      if (e && (e.timeout || /timeout|ECONNABORTED|ECONNRESET|ENOTFOUND|EAI_AGAIN/i.test(txt))) return { ok: null, err: '连接超时（不确定）' };
      if (st === 401 || /InvalidApiKey/i.test(txt)) return { ok: false, err: 'Key 无效：' + txt.slice(0, 80) };
      if (/allocationquota|freetieronly|arrearage|insufficient|quota exceeded|欠费|余额/i.test(txt)) return { ok: false, err: '额度用完/欠费：' + txt.slice(0, 80) };
      if (st === 429 || /throttling|ratelimit|too many/i.test(txt)) return { ok: null, err: '被限流（不确定）' };
      if (st === 403 || st === 404 || /modelnotopen|invalid.?model|model.*(not (exist|found|open|support|activated)|unsupported)|unsupported.*model|accessdenied|unpurchased|no permission|not authorized/i.test(txt)) return { ok: false, err: '模型没开通/不可用：' + txt.slice(0, 80) };
      if (st === 400 || st === 422) return { ok: true, err: '' };   // 只是嫌参数不对 = 模型和 Key 都被认可
      if (st >= 500) return { ok: null, err: '服务异常 HTTP ' + st + '（不确定）' };
      return { ok: null, err: txt.slice(0, 80) };
    }
  });
}
// 同步返回当前已知结果；有没测过 / 过期的就在后台测（4 路并发），测完前端轮询自然拿到
function videoStatus() {
  const key = cfg.key(), scope = scopeOf(key), ids = Object.keys(MODELS).filter((id) => isVidModel(MODELS[id]) && !blocked(id));
  const stale = ids.filter((id) => { const c = vprobe.get(scope + '|' + id); return !c || Date.now() - c.at > VPROBE_TTL; });
  if (key && stale.length && !vrun.has(scope)) {
    vrun.add(scope);
    let i = 0;
    Promise.all(Array.from({ length: 4 }, async () => {
      while (i < stale.length) { const id = stale[i++]; let r; try { r = await probeVideoOne(id, key); } catch (e) { r = { ok: null, err: String(e && e.message || e).slice(0, 80) }; } vprobe.set(scope + '|' + id, Object.assign({ at: Date.now() }, r)); }
    })).then(() => vrun.delete(scope), () => vrun.delete(scope));
  }
  const map = {};
  als.run({ key, scope }, () => {
    ids.forEach((id) => {
      const c = vprobe.get(scope + '|' + id), d = dead.get(dk(id)), live = d && Date.now() < d.until;
      let ok = c ? c.ok : null, err = c ? c.err : '';
      if (live && (d.kind === 'quota' || d.kind === 'model')) { ok = false; err = '刚实际调用失败：' + (d.msg || d.kind); }   // 真实调用出过错的，以真实调用为准
      map[id] = { ok, err };
    });
  });
  return { running: key ? vrun.has(scope) : false, map };
}
function resetVideoProbe() { vprobe.clear(); }

module.exports = { setBlocked, setGuard, videoStatus, resetVideoProbe, probeVideoOne, MODELS, SEED, init, status, plan, pickModel, inferNeeds, generate, generateImage, generateVideo, callSpecial, saveVideo, importCsv, setQuota, revive, parseCsv, leftOf, flush: flushSync, KIND_TEXT };

// 命令行：node aegnt-media.js import 额度表.csv | status | plan t2i "带标题的海报"
if (require.main === module) {
  const [cmd, a, b] = process.argv.slice(2);
  load();
  if (cmd === 'import') { console.log(JSON.stringify(importCsv(fs.readFileSync(a, 'utf8')), null, 1)); flushSync(); }
  else if (cmd === 'plan') console.log(plan(a || 't2i', { prompt: b || '' }).map((x) => x.m.id + '  ' + x.s + (x.alive ? '' : '  (暂停)')).join('\n'));
  else console.log(JSON.stringify(status(), null, 1));
}
