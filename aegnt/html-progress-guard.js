'use strict';
/**
 * 网页修改「只进不退」守卫（解决：改着改着越改越差）
 *
 * 规则（v3）：
 *  1. 每个网页文件有一个「当前最好版本」。第一次生成通过验收的版本就是第 1 版（基线）。
 *  2. 每次修改验收通过后，新版截图和当前最好版截图由看图模型比较，且「交换顺序各判一次」：
 *     只有两次都认为新版更好才算 better；两次都认为更差才算 worse；其余（包括顺序不一致）算 same。
 *     这样可以去掉看图模型「总选第 2 张」之类的位置偏好。
 *  3. better：保存，成为新的最好版本，连续 same 计数清零。
 *     worse：丢弃，文件保持最好版本不变。
 *     same：没有明显差别，允许保存推进（同等质量的改动不能被丢掉），但连续 same 超过 MAX_SAME_STREAK 次就停止修改。
 *  4. 没有可比较的截图或没有看图模型（judge 返回 null）：无法判断，照常保存（调用方必须如实告诉用户「未经看图验收」）。
 *  5. 3D 页面：每个版本带着正面 / 侧面 / 斜上方三视图，用 judgeCandidateViews 一起比，并附真实参考照片（以真图为准）。
 *
 * 纯逻辑模块：不依赖浏览器和模型，截图与看图调用由调用方注入，方便测试。
 */

const MAX_SAME_STREAK = 3;

/** spec：用户原始需求（判断「好不好」的依据；3D 任务会附上形态规格）。 */
function createGuard(opts) {
  const o = opts || {};
  return {
    spec: String(o.spec || ''),
    files: new Map(),   // filename -> { versions: [{n, content, shot}], best: index }
  };
}

function fileState(g, filename) {
  let st = g.files.get(filename);
  if (!st) {
    st = { versions: [], best: -1, sameStreak: 0 };
    g.files.set(filename, st);
  }
  return st;
}

function hasBaseline(g, filename) {
  const st = g.files.get(filename);
  return !!(st && st.best >= 0);
}

/** 重新登记基线（重新生成同名页面时调用，清空旧的修改计数）。 */
function recordBaseline(g, filename, content, shot, views) {
  g.files.delete(filename);
  const st = fileState(g, filename);
  st.versions.push({ n: 1, content: String(content || ''), shot: shot || null, views: views || null });
  st.best = 0;
  return st.versions[0];
}

function bestVersion(g, filename) {
  const st = g.files.get(filename);
  if (!st || st.best < 0) return null;
  return st.versions[st.best];
}

/**
 * 判定一次修改能不能保存。
 * cand: { content, shot }；verdict: 'better' | 'same' | 'worse' | null（null = 没法比较）
 * 返回 { accept, version, judged, reason }。accept=false 时调用方不得保存 cand.content。
 */
function decide(g, filename, cand, verdict) {
  const st = fileState(g, filename);
  if (st.best < 0) {
    // 没有基线：这次就是第一版
    const v = recordBaseline(g, filename, cand.content, cand.shot, cand.views);
    return { accept: true, version: v.n, judged: false, reason: '已保存为第 1 版' };
  }
  const best = st.versions[st.best];

  if (verdict === 'better' || verdict === null) {
    const judged = verdict === 'better';
    st.sameStreak = 0;
    st.versions.push({ n: st.versions.length + 1, content: String(cand.content || ''), shot: cand.shot || null, views: cand.views || null });
    st.best = st.versions.length - 1;
    const n = st.versions[st.best].n;
    return {
      accept: true,
      version: n,
      judged,
      reason: judged
        ? '第 ' + n + ' 版比上一版更好，已保存'
        : '没有可比较的截图，无法判断好坏，已保存为第 ' + n + ' 版（只受连续无进展上限约束）',
    };
  }

  if (verdict === 'same') {
    if (st.sameStreak >= MAX_SAME_STREAK) {
      return {
        accept: false,
        version: best.n,
        judged: true,
        reason: '连续 ' + MAX_SAME_STREAK + ' 次修改都没有实质进展，停止修改，页面保持第 ' + best.n + ' 版',
      };
    }
    st.sameStreak += 1;
    st.versions.push({ n: st.versions.length + 1, content: String(cand.content || ''), shot: cand.shot || null, views: cand.views || null });
    st.best = st.versions.length - 1;
    const n = st.versions[st.best].n;
    return {
      accept: true,
      version: n,
      judged: true,
      reason: '和上一版差别不明显，已保存为第 ' + n + ' 版；若连续没有进展会停止修改',
    };
  }

  // worse：丢弃新版，文件保持不变
  return {
    accept: false,
    version: best.n,
    judged: true,
    reason: '这次修改比当前最好版本（第 ' + best.n + ' 版）差，已丢弃，页面保持第 ' + best.n + ' 版',
  };
}

const { judgeCompareRubric } = require('./html-design');

/** 构造给看图模型的两两比较消息。图1 = 当前最好版，图2 = 新版。 */
function buildCompareMessages(spec, bestShot, candShot) {
  const sys = judgeCompareRubric()
    + '\n如果差别不明显、或各有优劣、拿不准，选 same。'
    + '\n只输出一个 JSON：{"winner":"1" 或 "2" 或 "same","reason":"不超过60字"}，不要任何其他文字。';
  return [
    { role: 'system', content: sys },
    {
      role: 'user',
      content: [
        { type: 'text', text: '用户需求：\n' + String(spec || '（未记录）') + '\n\n图1（当前最好版本）：' },
        { type: 'image_url', image_url: { url: bestShot } },
        { type: 'text', text: '图2（新的修改版本）：' },
        { type: 'image_url', image_url: { url: candShot } },
      ],
    },
  ];
}

/** 解析看图模型的回答。解析不出来按 same 处理（不保存，最保守）。 */
function parseVerdict(text) {
  const s = String(text || '');
  let winner = null;
  const m = s.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      winner = String(j.winner == null ? '' : j.winner).trim().toLowerCase();
    } catch (_) { winner = null; }
  }
  if (winner == null) {
    const r = s.match(/winner"?\s*[:：]\s*"?(1|2|same)/i);
    winner = r ? r[1].toLowerCase() : null;
  }
  if (winner === '2') return 'better';
  if (winner === '1') return 'worse';
  return 'same';
}

/**
 * 两两比较，且并行交换两张图的顺序各判一次，抵消看图模型的位置偏好并减半耗时。
 * ask(messages) 由调用方提供（一般是 visionAsk），返回 { text } 或 null。
 * 返回 'better' | 'same' | 'worse'；没有截图或看图模型不可用时返回 null（无法判断）。
 * 规则：两次都说新版更好 → better；两次都说更差 → worse；其余（含顺序不一致）→ same。
 * 只有一次判成功时，采用那一次的结果。
 */
async function judgeCandidate(spec, bestShot, candShot, ask) {
  if (!bestShot || !candShot || typeof ask !== 'function') return null;
  const once = async (a, b) => {
    let r = null;
    try { r = await ask(buildCompareMessages(spec, a, b)); } catch (_) { r = null; }
    if (!r || !r.text) return null;
    return parseVerdict(r.text);
  };
  // 顺序 A（图1=最好版，图2=新版）与顺序 B（图1=新版，图2=最好版）并行判定，提速 2x
  const [a, bRaw] = await Promise.all([once(bestShot, candShot), once(candShot, bestShot)]);
  const b = bRaw === 'better' ? 'worse' : bRaw === 'worse' ? 'better' : bRaw;
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  if (a === b) return a;
  return 'same';   // 两次结论不一致：说明看不出差别或看图模型有偏好，按「没有明显差别」处理
}

const VIEW_LABEL = { front: '正面', side: '侧面', oblique: '斜上方' };
const VIEW_KEYS = ['front', 'side', 'oblique'];
function viewList(views) { return VIEW_KEYS.filter((k) => views && views[k]); }

/**
 * 3D 页面的多视角两两比较消息：版本1 / 版本2 各有正面、侧面、斜上方三张渲染图；
 * 有真实参考照片（refImages: [{name, dataUrl}]）时放在最前面，要求以真照片为准判断哪一版更像实物。
 */
function buildCompareMessagesViews(spec, bestViews, candViews, refImages) {
  const refs = (Array.isArray(refImages) ? refImages : []).filter((x) => x && x.dataUrl).slice(0, 6);
  const sys = '你是严格的三维模型验收员，比较同一个模型的两个版本（版本1、版本2），每个版本各有三张渲染图（正面、侧面、斜上方）。'
    + (refs.length ? '先看真实参考照片，再判断哪个版本在整体轮廓、比例、零件数量、关键部件形状上更接近真实物体；' : '按用户需求判断哪个版本更符合；')
    + '只比较形状、比例、数量、有没有缺件或穿模，不要因为颜色、光照、背景的小差别下结论。差别不明显、各有优劣或拿不准，选 same。'
    + '\n只输出一个 JSON：{"winner":"1" 或 "2" 或 "same","reason":"不超过60字"}，不要任何其他文字。';
  const content = [{ type: 'text', text: '用户需求：\n' + String(spec || '（未记录）') }];
  if (refs.length) {
    content.push({ type: 'text', text: '\n【真实参考照片】以下是真实物体的照片，以它们为准：' });
    refs.forEach((r, i) => {
      content.push({ type: 'text', text: '参考照片 ' + (i + 1) + '：' + String(r.name || '') });
      content.push({ type: 'image_url', image_url: { url: r.dataUrl } });
    });
  }
  const pushSet = (title, views) => {
    content.push({ type: 'text', text: '\n' + title + '（依次为' + viewList(views).map((k) => VIEW_LABEL[k]).join('、') + '）：' });
    for (const k of viewList(views)) content.push({ type: 'image_url', image_url: { url: views[k] } });
  };
  pushSet('版本1', bestViews);
  pushSet('版本2', candViews);
  return [{ role: 'system', content: sys }, { role: 'user', content }];
}

/**
 * 多视角两两比较（交换顺序各判一次，规则同 judgeCandidate）。
 * 任一边一张视图都没有、或没有看图模型 → null（无法判断）。
 */
async function judgeCandidateViews(spec, bestViews, candViews, ask, refImages) {
  if (!viewList(bestViews).length || !viewList(candViews).length || typeof ask !== 'function') return null;
  const once = async (a, b) => {
    let r = null;
    try { r = await ask(buildCompareMessagesViews(spec, a, b, refImages)); } catch (_) { r = null; }
    if (!r || !r.text) return null;
    return parseVerdict(r.text);
  };
  const [a, bRaw] = await Promise.all([once(bestViews, candViews), once(candViews, bestViews)]);
  const b = bRaw === 'better' ? 'worse' : bRaw === 'worse' ? 'better' : bRaw;
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  return a === b ? a : 'same';
}

/**
 * 看图问题前面原样附上用户原话（不改写、不拆成检查项）。
 * task 为空或问题为空时原样返回问题。
 */
function withOriginalTask(question, task) {
  const q = String(question || '');
  const t = String(task || '').trim();
  if (!q || !t) return q;
  return '用户原始任务（原话，逐字）：\n' + t
    + '\n\n看图时以上面这段原话为准，不要用你自己的理解去替换它。'
    + '\n\n本次问题：' + q;
}

/**
 * 生成网页时：用户原话放在最前面，模型自己的整理（text）放在后面。task 为空时只返回 text。
 */
function withVerbatimTask(text, task) {
  const body = String(text || '');
  const t = String(task || '').trim();
  if (!t) return body;
  return '用户原始任务（与页面相关的部分，原文逐字，以此为准）：\n' + t
    + '\n\n本次生成要求（这是对上面原话的整理，如有出入以原话为准）：\n' + body;
}

module.exports = {
  withVerbatimTask,
  withOriginalTask,
  createGuard,
  hasBaseline,
  recordBaseline,
  bestVersion,
  decide,
  MAX_SAME_STREAK,
  buildCompareMessages,
  parseVerdict,
  judgeCandidate,
  buildCompareMessagesViews,
  judgeCandidateViews,
};
