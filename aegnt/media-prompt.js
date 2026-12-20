'use strict';
/*
 * 生图 / 生视频提示词：先把任务里的硬性要求从原文抽出来，再让文本模型写画面描述，
 * 最后用代码把硬性要求强制写进成品（画幅、时长、清晰度、要写的字、不要的东西）。
 *
 * 为什么要这样：以前模型写什么提示词就原样送去生成，任务里说的「竖屏」「5 秒」「不要字幕」
 * 只要模型漏写一次，生出来的就不对，而且没有任何环节去核对。
 * 现在硬性要求由代码保证，不依赖模型记得住；模型只负责把主体、服饰、场景、镜头、光线写得更具体。
 *
 * 纯函数为主（便于测试）；只有 craftMediaPrompt 会调用模型，且模型失败时退回到「原文 + 硬性要求」，不会卡住任务。
 */

const MAX_PROMPT_CHARS = 800;

// ---------- 1. 从任务原文抽硬性要求 ----------
function extractRequirements(text, kind) {
  const t = String(text || '');
  const reqs = [];
  if (/竖屏|竖版|竖向|竖幅|9\s*[:：比]\s*16/.test(t)) reqs.push({ key: 'ratio', value: '竖屏 9:16' });
  else if (/横屏|横版|横向|16\s*[:：比]\s*9/.test(t)) reqs.push({ key: 'ratio', value: '横屏 16:9' });
  else if (/方形|正方形|1\s*[:：比]\s*1\b/.test(t)) reqs.push({ key: 'ratio', value: '方形 1:1' });

  if (kind === 'video') {
    const d = t.match(/(\d+(?:\.\d+)?)\s*(?:秒|s\b|sec)/i);
    if (d) reqs.push({ key: 'duration', value: d[1] + ' 秒' });
  }
  if (/1080\s*[pP]|全高清|超清|4[kK]/.test(t)) reqs.push({ key: 'quality', value: /4[kK]/.test(t) ? '4K' : '1080P 高清' });

  // 图里要写的字：用引号括起来的短语（任务原文里明确写出的才算）
  const quoted = [...t.matchAll(/[“"「『]([^”"」』]{1,30})[”"」』]/g)].map((m) => m[1].trim()).filter(Boolean);
  if (kind === 'image' && quoted.length) reqs.push({ key: 'text', value: quoted });

  // 明确的禁忌：「不要 / 别 / 避免 / 禁止」后面的短语
  const neg = [...t.matchAll(/(?:不要|不能|避免|禁止|不许)([^，,。；;！!？?\n]{1,20})/g)]
    .map((m) => m[1].trim()).filter((x) => x.length >= 2);
  if (neg.length) reqs.push({ key: 'avoid', value: [...new Set(neg)] });
  return reqs;
}

// 每条硬性要求在提示词里的判定：返回 true = 已满足
const RATIO_RE = {
  '竖屏 9:16': /竖|9\s*[:：比]\s*16|portrait|vertical/i,
  '横屏 16:9': /横|16\s*[:：比]\s*9|landscape/i,
  '方形 1:1': /方|1\s*[:：比]\s*1\b|square/i,
};
function satisfied(prompt, req) {
  const p = String(prompt || '');
  switch (req.key) {
    case 'ratio': return (RATIO_RE[req.value] || /./).test(p);
    case 'duration': return p.includes(req.value.replace(/\s/g, '')) || p.includes(req.value);
    case 'quality': return req.value === '4K' ? /4\s*[kK]/.test(p) : /1080|高清/.test(p);
    case 'text': return req.value.every((x) => p.includes(x));
    case 'avoid': return req.value.every((x) => p.includes(x));
    default: return true;
  }
}
function missingRequirements(prompt, reqs) {
  return (reqs || []).filter((r) => !satisfied(prompt, r));
}

// ---------- 2. 模型输出的结构化 spec ----------
function parseSpec(text) {
  let s = String(text || '').trim().replace(/```(?:json)?/gi, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch (_) {
    return null;
  }
}

function asText(v) {
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join('、');
  return v == null ? '' : String(v).trim();
}

// ---------- 3. 组装成品提示词（中文，按段落，硬性要求单独成段） ----------
function composeMediaPrompt(spec, kind, reqs) {
  const s = spec || {};
  const parts = [];
  const add = (label, v) => { const x = asText(v); if (x) parts.push(label ? label + '：' + x : x); };

  add('', s.subject);
  add('外观与服饰', s.appearance || s.wardrobe);
  add('场景', s.scene);
  if (kind === 'video') {
    add('动作', s.action);
    const beats = Array.isArray(s.beats) ? s.beats.map((b) => (b && (b.t || b.time) ? (b.t || b.time) + '：' + asText(b.d || b.desc || b.action) : asText(b))).filter(Boolean) : [];
    if (beats.length) parts.push('节奏：' + beats.join('；'));
    add('镜头运动', s.camera);
  } else {
    add('构图', s.composition || s.camera);
  }
  add('光线', s.lighting);
  add('色彩', s.color);
  add('风格', s.style);
  add('画质', s.quality || '主体清晰、细节精致、光影自然、画面干净');

  const hard = reqs || [];
  const ratio = hard.find((r) => r.key === 'ratio');
  if (ratio) parts.push('画幅：' + ratio.value);
  const dur = hard.find((r) => r.key === 'duration');
  if (dur && kind === 'video') parts.push('时长：' + dur.value);
  const q = hard.find((r) => r.key === 'quality');
  if (q) parts.push('清晰度：' + q.value);
  const tx = hard.find((r) => r.key === 'text');
  if (tx) parts.push('画面中清晰可读的文字：' + tx.value.map((x) => '“' + x + '”').join('、'));

  const avoid = [].concat(s.avoid || [], ...hard.filter((r) => r.key === 'avoid').map((r) => r.value));
  const avoidText = asText([...new Set(avoid.map((x) => String(x).trim()).filter(Boolean))]);
  if (avoidText) parts.push('避免：' + avoidText);

  let out = parts.join('。').replace(/。。+/g, '。');
  return out.length > MAX_PROMPT_CHARS ? out.slice(0, MAX_PROMPT_CHARS) : out;
}

// 成品里漏掉的硬性要求，由代码补上（不再赌模型会不会写）
function enforceRequirements(prompt, reqs, kind) {
  let p = String(prompt || '').trim();
  for (const r of missingRequirements(p, reqs)) {
    let add = '';
    if (r.key === 'ratio') add = '画幅：' + r.value;
    else if (r.key === 'duration' && kind === 'video') add = '时长：' + r.value;
    else if (r.key === 'quality') add = '清晰度：' + r.value;
    else if (r.key === 'text') add = '画面中清晰可读的文字：' + r.value.map((x) => '“' + x + '”').join('、');
    else if (r.key === 'avoid') add = '避免：' + r.value.join('、');
    if (add) p = (p ? p + '。' : '') + add;
  }
  return p.length > MAX_PROMPT_CHARS ? p.slice(0, MAX_PROMPT_CHARS) : p;
}

// ---------- 4. 发给文本模型的指令（只要 JSON） ----------
function buildCraftMessages(kind, raw, taskPrompt, reqs) {
  const isVideo = kind === 'video';
  const sys = [
    '你是资深的' + (isVideo ? '视频' : '图像') + '生成提示词工程师。你的目标：让生成结果尽可能精准地满足用户任务的要求，画面具体、可执行、无歧义。',
    '只输出一个 JSON 对象，不要任何解释、不要 Markdown 代码块。字段如下（没有的字段留空字符串或空数组）：',
    '{"subject":"主体是谁/是什么，性别年龄或种类、神态、动作状态",' +
      '"appearance":"外观与服饰的具体材质、颜色、纹样、配饰",' +
      '"scene":"场景地点、时间、环境细节",' +
      (isVideo
        ? '"action":"核心动作，要具体到身体部位和幅度",' +
          '"beats":[{"t":"0-2秒","d":"这段的动作与画面变化"}],' +
          '"camera":"镜头运动（推/拉/摇/移/跟随/固定）与景别",'
        : '"composition":"构图、景别、视角、主体位置",') +
      '"lighting":"光源方向、光质、时段氛围",' +
      '"color":"主色调与色彩关系",' +
      '"style":"画面风格与参考质感（如写实摄影、国风插画、电影感）",' +
      '"quality":"清晰度与细节要求",' +
      '"avoid":["画面里不应出现的内容"]}',
    '硬性要求（必须体现在 JSON 的对应字段中，不许省略）：' + (reqs.length ? reqs.map((r) => r.value ? (r.key + '=' + asText(r.value)) : r.key).join('；') : '无额外硬性要求') + '。',
    '用户的任务原文是最高准则：不要添加任务没有的主体、不要改变人物身份和用途、不要擅自加入文字或水印。',
    isVideo ? '视频要按时长切分节奏，动作要能在时长内完成，镜头运动要单一、清晰。' : '图像要写清主体与背景的关系，避免多主体抢戏。',
  ].join('\n');
  const user = '用户任务原文：\n' + String(taskPrompt || '').slice(0, 3000)
    + '\n\n模型给出的初稿（只供参考，可以大改）：\n' + String(raw || '').slice(0, 2000);
  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

/**
 * 主入口。callModel(messages) -> 字符串（模型输出）。失败不抛出，退回「初稿 + 硬性要求」。
 * 返回 { prompt, reqs, crafted:boolean, missing:[], note }
 */
async function craftMediaPrompt({ callModel, kind, raw, taskPrompt }) {
  const k = kind === 'video' ? 'video' : 'image';
  const rawText = String(raw || '').trim();
  const reqs = extractRequirements(String(taskPrompt || '') + '\n' + rawText, k);
  let spec = null, note = '';
  if (typeof callModel === 'function') {
    try {
      spec = parseSpec(await callModel(buildCraftMessages(k, rawText, taskPrompt, reqs)));
      if (!spec) note = '提示词模型没有返回可解析的 JSON，用初稿兜底';
    } catch (e) {
      note = '提示词模型出错，用初稿兜底：' + String((e && e.message) || e).slice(0, 120);
    }
  }
  const base = spec ? composeMediaPrompt(spec, k, reqs) : rawText;
  const prompt = enforceRequirements(base || rawText || String(taskPrompt || ''), reqs, k);
  const missing = missingRequirements(prompt, reqs).map((r) => r.key);
  return { prompt, reqs, crafted: !!spec, missing, note };
}

module.exports = {
  extractRequirements,
  satisfied,
  missingRequirements,
  parseSpec,
  composeMediaPrompt,
  enforceRequirements,
  buildCraftMessages,
  craftMediaPrompt,
  MAX_PROMPT_CHARS,
};
