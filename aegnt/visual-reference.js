'use strict';
/**
 * 视觉参考（按部件搜图 → 在结果页挑图 → 点开看大图 → 看图描述）
 * 和你手动做的一样：每个部件单独搜，看清楚哪张图最能说明这个部件，再点开取大图，逐张描述尺寸与形状。
 *
 * 依赖全部注入（便于测试）：
 *   run(args, opts)        无头浏览器（aegnt-browser.run）
 *   ask(url, question, max) 看图模型，按问题回答文字
 *   download(url)          下载成 data URL（失败返回 null）
 */

// 视角不写死：由模型按任务规划（见 resolveViews）。
// ---- 任意物体：先由模型规划要查哪些视角（英文搜图词 + 要看清什么），规划失败再用通用视角兜底 ----
const MAX_VIEWS = 9;
const GENERIC_ANGLES = [
  { id: 'front', suffix: 'front view', focus: '正面整体轮廓与比例' },
  { id: 'side', suffix: 'side view', focus: '侧面整体轮廓、各部件的位置与比例' },
  { id: 'blueprint', suffix: 'blueprint orthographic three view', focus: '三视图/蓝图：精确比例与尺寸' },
  { id: 'detail', suffix: 'close up detail', focus: '最复杂的局部细节：形状、数量、排列方式' },
  { id: 'rear', suffix: 'rear view', focus: '背面/后部结构' },
  { id: 'top', suffix: 'top view', focus: '俯视结构与对称关系' },
];

// 从用户原话里去掉动作词和「3D/模型」这类词，剩下的就是要查的对象
function subjectOf(taskPrompt) {
  return String(taskPrompt || '')
    .replace(/(帮我|请你?|给我|做一个|做个|做|制作|设计|建模|生成|写一个|使用|用)/g, ' ')
    .replace(/three(\.js)?|webgl|3d|三维|模型|高精度|细节拉满|所有细节|1\s*[:：]\s*1|一比一|完全还原|还原/ig, ' ')
    .replace(/[，。,.!！?？]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function genericViews(taskPrompt) {
  const subject = subjectOf(taskPrompt);
  if (!subject) return [];
  return GENERIC_ANGLES.map((a) => ({ id: a.id, q: subject + ' ' + a.suffix, focus: a.focus, generic: true }));
}

// 解析规划结果：只收字段齐全、搜索词和说明长度合理的项；id 去重；最多 MAX_VIEWS 个
function parsePlan(text) {
  const m = String(text || '').match(/\[[\s\S]*\]/);
  if (!m) return [];
  let arr = null;
  try { arr = JSON.parse(m[0]); } catch (_) { return []; }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue;
    const q = String(x.q || '').trim();
    const focus = String(x.focus || '').trim();
    if (q.length < 4 || q.length > 90 || focus.length < 4) continue;
    const id = String(x.id || ('v' + (out.length + 1))).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || ('v' + (out.length + 1));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, q, focus: focus.slice(0, 120), planned: true });
    if (out.length >= MAX_VIEWS) break;
  }
  return out;
}

const PLAN_SYSTEM = [
  '你是 3D 建模的资料员。用户要建模一个真实物体，建模前必须先查图。你要列出需要查证的视角和部件，每一项会被拿去图片搜索，再由看图模型逐张描述。',
  '要求：1) 6~8 项；2) 必须包含：整体正面、整体侧面、一项三视图/蓝图（blueprint / orthographic），以及至少 3 项这个物体最复杂、最容易做错的细节特写；',
  '3) q 是英文搜图关键词，要带具体品牌、型号、年款或系列，越具体越好，不超过 80 个字符；4) focus 是中文，写清楚要从图里看清什么（形状、数量、排列、比例）；',
  '5) 用户没有给出具体型号时，选最常见的那一款，并在第一项的 focus 里写明你选的是哪一款。',
  '只输出 JSON 数组，每项 {\"id\":\"短英文id\",\"q\":\"...\",\"focus\":\"...\"}，不要 Markdown，不要解释。',
].join('\n');

/** 返回要查的视角：先用模型规划（plan），规划失败再用通用视角（generic）。 */
async function resolveViews(taskPrompt, deps) {
  if (deps && typeof deps.plan === 'function') {
    try {
      const planned = parsePlan(await deps.plan(String(taskPrompt || ''), PLAN_SYSTEM));
      if (planned.length >= 3) return planned;
    } catch (_) { /* 规划失败，走通用视角 */ }
  }
  return deps && deps.generic ? genericViews(taskPrompt) : [];
}

// 结果页缩略图的选择器（Google 图片）：只取够大的图，排除小图标
const GRID_COUNT_JS = "return document.querySelectorAll('img')?.length ? Array.from(document.querySelectorAll('img')).filter(function(i){return (i.naturalWidth||i.width)>=120 && i.getBoundingClientRect().width>=80;}).length : 0;";
const openJs = (k) => "var im=Array.from(document.querySelectorAll('img')).filter(function(i){return (i.naturalWidth||i.width)>=120 && i.getBoundingClientRect().width>=80;}); if(im[" + (k - 1) + "]) im[" + (k - 1) + "].click(); return !!im[" + (k - 1) + "];";
// 点开后找预览区里分辨率最高的 http 图片
const BIG_JS = "var best=null,w=0; Array.from(document.querySelectorAll('img')).forEach(function(i){var n=i.naturalWidth||0; if(n>w && /^https?:\\/\\//.test(i.src)){w=n;best=i.src;}}); return {src:best,w:w};";

// 从浏览器 eval 的输出里取值（兼容单层 / 双层 JSON）
function parseEval(out) {
  const line = (out && Array.isArray(out.actionLog) ? out.actionLog : []).map(String).find((x) => /eval → /.test(x));
  if (!line) return null;
  const body = line.slice(line.indexOf('eval → ') + 7).trim();
  try {
    let v = JSON.parse(body);
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { /* 字符串本身就是值 */ } }
    return v;
  } catch (_) { return null; }
}

// 看图模型的回答里取出序号，如「[3, 7]」→ [3, 7]；越界、重复、非数字都丢掉，最多取 2 张
function parseIndices(text, max) {
  const m = String(text || '').match(/\[([\d,\s]+)\]/);
  if (!m) return [];
  const nums = m[1].split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n >= 1 && n <= max);
  return Array.from(new Set(nums)).slice(0, 2);
}

// 真实参考照片的数量与体积上限：太多会拖慢每一次看图调用，也会撑爆上下文
const MAX_REF_IMAGES = 6;
const MAX_REF_IMAGE_CHARS = 1800000;      // 单张 data URL 上限（约 1.3MB 原图）
const MAX_REF_TOTAL_CHARS = 7000000;      // 全部合计上限
function pickRefImages(list) {
  const out = [];
  let total = 0;
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || typeof x.dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp|gif);base64,/.test(x.dataUrl)) continue;
    if (x.dataUrl.length > MAX_REF_IMAGE_CHARS || total + x.dataUrl.length > MAX_REF_TOTAL_CHARS) continue;
    out.push({ id: String(x.id || ''), name: String(x.name || ''), focus: String(x.focus || ''), dataUrl: x.dataUrl });
    total += x.dataUrl.length;
    if (out.length >= MAX_REF_IMAGES) break;
  }
  return out;
}

function createVisualReference(deps) {
  const { run, ask, download } = deps;
  const log = deps.log || (() => {});
  const pickQuestion = (focus, count) => '这是图片搜索结果页的截图，缩略图按从左到右、从上到下编号（共 ' + count + ' 张，只看编号顺序）。请选出最能清楚看到「' + focus + '」的 2 张，只回答 JSON 数组序号，例如 [3,7]，不要解释。';
  const describeQuestion = (focus) => '这是一张真实物体的照片。只描述与「' + focus + '」有关的可见细节：形状、位置、数量（能数的一定要数出来）、相对整体的大致比例（例如占整体宽度的几分之几），客观、不猜测，看不清的直接说看不清，400 字以内。';

  async function detailed(taskPrompt) {
    const views = await resolveViews(taskPrompt, deps);
    if (!views.length) return { block: '', parts: [], checklist: [], refImages: [] };
    const sections = [];
    for (const v of views) {
      const gridUrl = 'https://www.google.com/search?tbm=isch&hl=en&q=' + encodeURIComponent(v.q);
      const items = [];
      try {
        const first = await run({ url: gridUrl, actions: [{ type: 'wait', ms: 1500 }, { type: 'eval', code: GRID_COUNT_JS, maxLen: 200 }] }, { owner: 'system' });
        const count = Number(parseEval(first)) || 0;
        const shot = first && Array.isArray(first.screenshots) && first.screenshots[0] && first.screenshots[0].dataUrl;
        if (!count || !shot) { sections.push({ v, items, note: '搜索结果页没有取到图片或截图' }); log('[visual-ref] ' + v.id + '：没有取到结果页'); continue; }
        const picked = parseIndices(await ask(shot, pickQuestion(v.focus, count), 200), count);
        log('[visual-ref] ' + v.id + '：共 ' + count + ' 张，挑中 ' + (picked.join(',') || '无'));
        for (const k of picked) {
          const pv = await run({ url: gridUrl, actions: [{ type: 'wait', ms: 1500 }, { type: 'eval', code: openJs(k), maxLen: 200 }, { type: 'wait', ms: 2000 }, { type: 'eval', code: BIG_JS, maxLen: 500 }] }, { owner: 'system' });
          const big = parseEval(pv);
          if (!big || !big.src) continue;
          const dataUrl = await download(big.src);
          if (!dataUrl) continue;
          const desc = await ask(dataUrl, describeQuestion(v.focus), 600);
          if (desc && !/看不到|没有检测到|没有配置|看图失败/.test(desc)) items.push({ k, w: big.w, desc: desc.trim(), dataUrl });
        }
      } catch (e) {
        sections.push({ v, items, note: String((e && e.message) || e).slice(0, 100) });
        continue;
      }
      sections.push({ v, items, note: items.length ? '' : '没有拿到可用的大图' });
    }
    const usable = sections.filter((s) => s.items.length);
    if (!usable.length) return { block: '', parts: [], checklist: [], refImages: [] };
    const nameOf = (v) => v.focus.split('：')[0];
    const parts = sections.map((s) => ({ id: s.v.id, name: nameOf(s.v), focus: s.v.focus, verified: s.items.length > 0, facts: s.items.map((it) => it.desc) }));
    // 验收清单：只放查证过的部件（没有真图可对照的部件不能拿来判对错）
    const checklist = parts.filter((x) => x.verified).slice(0, 10).map((x) => x.name + '：' + x.facts[0].replace(/\s+/g, ' ').slice(0, 110));
    const missing = parts.filter((x) => !x.verified).map((x) => x.name);
    const block = '\n\n【视觉参考（按部件逐张看图整理，尺寸与形状以此为准；没有写到的部件不要编造）】\n'
      + sections.map((s) => '## ' + nameOf(s.v) + (s.items.length ? '（已查证）' : '（未查证）') + '\n' + (s.items.length
        ? s.items.map((it) => '- 大图 ' + it.w + 'px：' + it.desc).join('\n')
        : '- （' + (s.note || '没有可用参考') + '，这个部件按通用知识推断，并在回复里标注"推断"）')).join('\n')
      + '\n\n覆盖：已查证 ' + usable.length + '/' + sections.length + ' 个部件' + (missing.length ? '（未查证：' + missing.join('、') + '）' : '') + '。'
      + '回复里必须按这个覆盖情况如实说：已查证的写「参考图」，未查证的写「推断」；有未查证部件时不许说「1:1 还原」或「所有细节都已还原」。';
    // 真实照片本身也留下来（每个已查证部件一张，最多 MAX_REF_IMAGES 张、总量有上限）：
    // 生成页面和验收时直接把真图交给看图模型，不再只靠「图 → 文字」的转述
    const refImages = pickRefImages(sections.filter((s) => s.items.length).map((s) => ({ id: s.v.id, name: nameOf(s.v), focus: s.v.focus, dataUrl: s.items[0].dataUrl })));
    return { block, parts, checklist, refImages };
  }
  // 兼容旧调用：直接返回文字块；需要部件与验收清单时用 .detailed
  const buildBlock = async (taskPrompt) => (await detailed(taskPrompt)).block;
  buildBlock.detailed = detailed;
  return buildBlock;
}

// 下载图片成 data URL（大小限制 2MB，失败返回 null）
async function downloadAsDataUrl(url, maxBytes) {
  const limit = maxBytes || 2 * 1024 * 1024;
  try {
    const r = await require('./file-fetch').fetchBuffer(url, limit, { 'User-Agent': 'Mozilla/5.0 (BailiVisualRef/1.0)' });
    const buf = r.data;
    if (!buf.length || buf.length > limit) return null;
    const mime = String((r.headers && r.headers['content-type']) || 'image/jpeg').split(';')[0];
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) return null;
    return 'data:' + mime + ';base64,' + buf.toString('base64');
  } catch (_) { return null; }
}

module.exports = { pickRefImages, MAX_REF_IMAGES, resolveViews, parsePlan, genericViews, subjectOf, PLAN_SYSTEM, MAX_VIEWS, parseEval, parseIndices, createVisualReference, downloadAsDataUrl, GRID_COUNT_JS, BIG_JS, openJs };
