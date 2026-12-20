/* 模型清单：分类 / 排名 / 快照折叠 / 分组。开发者账号的服务器内置 key 和用户自己粘贴的 key 共用这一套。
 *
 * 厂商的模型列表接口只返回名字，不告诉你谁强，所以「强的靠前」靠两层：
 *   1. RANK：我们自己维护的排名表（已知主流模型，按正则匹配，先匹配到的生效，分值 0-100）
 *   2. 兜底：名字规则（max/pro/opus > plus/sonnet > turbo/flash/mini），再按版本号、日期新的在前
 * 表里没有、规则也认不出的新模型 → 「其他」组，排在最后，不会乱插队。
 *
 * 分组（grp）：flagship 旗舰 / balanced 均衡 / light 轻量 / image 生图 / video 视频 / other 其他
 * 语音、向量、重排、审核等类型直接丢弃。
 * 生图 / 视频：只列代码真的会调用的（aegnt-media.js 里登记过的），顺序直接用那里的质量分 q。
 */
'use strict';
const modelCaps = require('../chat/model-capabilities');

const GROUPS = [
  { k: 'flagship', name: '旗舰' },
  { k: 'balanced', name: '均衡' },
  { k: 'light', name: '轻量' },
  { k: 'image', name: '生图' },
  { k: 'video', name: '视频' },
  { k: 'other', name: '其他' },
];

// ---------- 排名表（自己维护：新主流模型出来了，往这里加一行）----------
// 先匹配到的生效；匹配对象是「去掉厂商前缀和日期后缀的小写名字」。分值：>=80 旗舰，>=50 均衡，其余轻量
const RANK = [
  [/conatus/, 95],
  [/dots3|dots-/, 85],   // 小红书 Dots 多模态免费体验模型   // 七牛 Conatus 免费融合模型（每日 1 亿 Token 活动）：置顶，别埋在 91 个付费模型里找不到
  // OpenAI
  [/^(gpt-5(\.\d+)?-pro|o\d-pro)/, 100],
  [/^gpt-5.*mini/, 55], [/^gpt-5.*nano/, 35], [/^gpt-5/, 95],
  [/^o\d(-preview)?-mini/, 55], [/^o\d/, 90],
  [/^gpt-4\.1.*mini/, 55], [/^gpt-4\.1.*nano/, 35], [/^gpt-4\.1/, 80],
  [/^(chat)?gpt-4o.*mini/, 50], [/^(chat)?gpt-4o/, 75],
  [/^gpt-4/, 60], [/^gpt-3/, 30],
  // Claude
  [/opus/, 98], [/sonnet/, 90], [/haiku/, 55],
  // Gemini / Gemma
  [/gemini.*flash.*lite|gemini.*lite/, 40], [/gemini.*pro/, 92], [/gemini.*flash/, 62], [/gemma/, 40],
  // DeepSeek
  [/deepseek.*(flash|lite)/, 55], [/deepseek.*(reasoner|r1|pro)/, 88], [/deepseek/, 75],
  // 阿里 Qwen / 百炼
  [/qwen.*max|qwen3-(235b|coder-480b|coder-plus)|qwq|qvq/, 92],
  [/qwen.*(turbo|flash|mini|lite)/, 45], [/qwen.*plus/, 72],
  // Kimi / Moonshot
  [/kimi-k\d|k2/, 88], [/kimi-latest/, 80], [/moonshot-v1-(32|128)k/, 55], [/moonshot-v1/, 45],
  // 智谱 GLM
  [/glm.*(flash|lite)/, 45], [/glm.*air/, 50], [/glm-(4\.[5-9]|[5-9])/, 86], [/glm-4/, 70],
  // 豆包 / 火山 / 其他国产
  [/doubao.*(lite|mini)|seed.*(lite|mini|flash)/, 45], [/doubao.*pro|seed.*pro/, 85], [/doubao.*seed|seed/, 80], [/doubao/, 60],
  // 腾讯混元 Hy 系列（能力是按名字推测的：Hy4 > Hy3 最新旗舰；MT2 = 翻译；Role = 角色扮演；Vision = 看图）
  [/^hy-?4/, 90], [/^hy-?3/, 82], [/^hy-?vision/, 60], [/^hy-?mt/, 40], [/^hy-?role/, 55],
  [/hunyuan.*(turbo|lite)/, 50], [/hunyuan/, 72], [/ernie.*(turbo|lite|speed)/, 45], [/ernie/, 75],
  [/minimax|abab/, 78], [/step-?\d/, 70], [/yi-/, 55], [/baichuan/, 50],
  // Llama / Mistral / Grok：按名字里的规模再细分（见 sizeScore）
  [/grok.*mini/, 55], [/grok/, 88], [/mistral.*(large)/, 78], [/mistral.*(small|tiny|nemo)/, 40],
];
const KW = [   // 兜底：名字规则
  [/(max|opus|ultra|pro|large|reasoner|thinking)/, 85],
  [/(plus|sonnet|medium|standard|chat)/, 70],
  [/(turbo|flash|mini|nano|haiku|lite|air|small|tiny)/, 45],
];

// 名字里带参数规模的开源模型（Llama-3.1-70B、Qwen2.5-72B-Instruct…）
function sizeScore(low) {
  const m = /(?:^|[^a-z\d.])(\d{1,3}(?:\.\d+)?)b(?:[^a-z]|$)/.exec(low);
  if (!m) return null;
  const b = parseFloat(m[1]);
  return b >= 200 ? 82 : b >= 65 ? 70 : b >= 30 ? 58 : b >= 12 ? 46 : 38;
}

// ---------- 名字处理 ----------
const DATE_RE = /[-_@](20\d{2}-\d{2}-\d{2}|20\d{6}|\d{6}|\d{4})$/;
function bare(id) {   // 去掉 models/ 与 vendor/ 前缀、OpenRouter 的 :free 之类后缀
  return String(id || '').replace(/^models\//, '').split('/').pop().replace(/:(free|beta|extended|thinking|online|nitro|floor|exacto)$/i, '');
}
function baseId(id) { return String(id).replace(DATE_RE, ''); }
function dateOf(id) {
  const m = DATE_RE.exec(String(id));
  if (!m) return 0;
  const d = m[1].replace(/-/g, '');
  return parseInt(d.length === 4 ? '0000' + d : d.length === 6 ? '00' + d : d, 10) || 0;
}
function versionOf(low) {
  const m = /(\d+(?:\.\d+)?)/.exec(low.replace(DATE_RE, ''));
  return m ? parseFloat(m[1]) : 0;
}

// ---------- 类型 ----------
const HIDE = /embed|rerank|moderation|whisper|tts|audio|realtime|transcribe|speech|asr\b|ocr|paraformer|cosyvoice|sambert|gte-|bge-|text-search|search-preview|computer-use|davinci|babbage|gpt-.*instruct|voice|sensevoice|fish-speech|guard|^ft[:-]|codex-mini-latest|translate|qwen-mt/i;
const VIDEO = /video|t2v|i2v|kf2v|r2v|kling|veo\d|sora|seedance|hailuo|vidu|cogvideo|happyhorse|runway|pika|mochi|ltx-video/i;
const IMAGE = /image|t2i|i2i|imageedit|flux|dall-?e|sdxl|stable-diffusion|^sd[-_\d]|seedream|wanx|kolors|cogview|imagen|midjourney|recraft|ideogram|z-image/i;
function kindOf(id) {
  const low = bare(id).toLowerCase();
  if (HIDE.test(low)) return 'hide';
  if (VIDEO.test(low)) return 'video';
  if (IMAGE.test(low)) return 'image';
  return 'text';
}

// ---------- 文本模型打分 ----------
function textScore(id) {
  const low = bare(id).toLowerCase().replace(DATE_RE, '');
  for (const [re, s] of RANK) if (re.test(low)) return s;
  const sz = sizeScore(low);
  if (sz !== null) return sz;
  for (const [re, s] of KW) if (re.test(low)) return s;
  return null;   // 认不出 → 「其他」
}
const tierOf = (s) => (s === null ? 'other' : s >= 80 ? 'flagship' : s >= 50 ? 'balanced' : 'light');
function tagsOf(id) {
  const low = bare(id).toLowerCase(), t = [];
  if (/vl|vision|vlm|\d+v(?:$|[-_])|visual/.test(low)) t.push('VL');
  if (/omni/.test(low)) t.push('omni');
  if (/think|reasoner|r1(?:$|[-_])|qwq|qvq/.test(low)) t.push('思考');
  return t;
}

// ---------- 生图 / 视频：只认代码里登记过的 ----------
function mediaTable() {
  try {
    const M = require('../aegnt/aegnt-media').MODELS || {};
    const t = {};
    Object.keys(M).forEach((id) => {
      if (!(M[id].caps || []).some((c) => /^(t2i|i2i|t2v|i2v|kf2v|r2v)$/.test(c))) return;   // special（风格重绘、数字人、视频编辑…）是专用工具，不是通用生图/视频模型，不进清单
      const kind = M[id].unit === 'sec' ? 'video' : 'image';   // aegnt-media 里视频按秒计费（unit: 'sec'），图片按张
      t[id] = { kind, q: Number(M[id].q) || 0, spd: Number(M[id].spd) || 0 };
    });
    return t;
  } catch (_) { return {}; }
}

/* raw: [{id, name?}]（厂商返回的全量）；opt.status: { [id]: true|false }（已真实检测过的）；
 * opt.mediaProvider: 这一家是不是百炼（图/视频模型走它的 key，列表接口不返回这些，按代码登记的补上，状态未知）
 * 返回按 GROUPS 顺序、组内强的靠前的扁平数组：{ id, name, grp, tags, snaps, ok }  ok: true | false | null(未检测) */
function build(raw, opt) {
  opt = opt || {};
  const status = opt.status || {};
  const media = mediaTable();
  const byId = new Map();
  (raw || []).forEach((x) => { const id = String(x && (x.id || x.name) || '').replace(/^models\//, ''); if (id && !byId.has(id)) byId.set(id, Object.assign({ id, name: (x && (x.display_name || x.displayName || x.name)) || id }, modelCaps.normalizeModel(x))); });
  if (opt.mediaProvider) Object.keys(media).forEach((id) => { if (!byId.has(id)) byId.set(id, { id, name: id, unlisted: true }); });

  // 带日期的快照折叠到主版本下：主版本存在就挂在它下面；不存在就留最新的一个当代表
  const groups = new Map();
  byId.forEach((it) => { const b = baseId(it.id); if (!groups.has(b)) groups.set(b, []); groups.get(b).push(it); });
  const reps = [];
  groups.forEach((arr, b) => {
    let rep = arr.find((x) => x.id === b);
    if (!rep) rep = arr.slice().sort((p, q) => dateOf(q.id) - dateOf(p.id))[0];
    const snaps = arr.filter((x) => x !== rep);
    const merged = Object.assign({}, rep);
    for (const f of ['contextTokens', 'maxOutputTokens', 'rpm', 'tpm']) { if (!merged[f]) { const found = arr.find((x) => x[f]); if (found) merged[f] = found[f]; } }
    reps.push(Object.assign(merged, { snaps: snaps.length }));
  });

  const out = [];
  reps.forEach((it) => {
    const m = media[it.id] || media[baseId(it.id)];   // 登记过的生图/视频模型：先认代码里的类型
    const kind = m ? m.kind : kindOf(it.id);
    if (kind === 'hide') return;
    if (kind === 'image' || kind === 'video') {
      if (!m) return;   // 代码不会调用的生图/视频模型：不列
      out.push({ id: it.id, name: it.name, grp: m.kind === 'video' ? 'video' : 'image', tags: [], snaps: it.snaps, ok: status[it.id] === undefined ? null : status[it.id], s: m.q * 10 + m.spd / 10, ver: versionOf(bare(it.id).toLowerCase()), date: dateOf(it.id), contextTokens: it.contextTokens || null, maxOutputTokens: it.maxOutputTokens || null, rpm: it.rpm || null, tpm: it.tpm || null });
      return;
    }
    const sc = textScore(it.id);
    out.push({ id: it.id, name: it.name, grp: tierOf(sc), tags: tagsOf(it.id), snaps: it.snaps, ok: status[it.id] === undefined ? null : status[it.id], s: sc === null ? -1 : sc, ver: versionOf(bare(it.id).toLowerCase()), date: dateOf(it.id), contextTokens: it.contextTokens || null, maxOutputTokens: it.maxOutputTokens || null, rpm: it.rpm || null, tpm: it.tpm || null });
  });
  const order = GROUPS.map((g) => g.k);
  out.sort((a, b) => (order.indexOf(a.grp) - order.indexOf(b.grp)) || (b.s - a.s) || (b.ver - a.ver) || (b.date - a.date) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out.map((x) => ({ id: x.id, name: x.name, grp: x.grp, tags: x.tags, snaps: x.snaps, ok: x.ok, s: x.s, contextTokens: x.contextTokens || null, maxOutputTokens: x.maxOutputTokens || null, rpm: x.rpm || null, tpm: x.tpm || null }));
}

module.exports = { GROUPS, RANK, build, kindOf, textScore, tierOf, tagsOf, bare, baseId };
