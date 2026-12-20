'use strict';
/**
 * P2-独立评审员 + 验证步骤：拼装后渲染正/侧/俯/斜四角度，
 * 加上控制台报错、绘制调用数和 FPS，按固定量表打分。
 * 评审结论指到具体部件；只有低于及格线才重写，且只重写出问题的部件；
 * 修完由验证步骤确认真的改好了。
 *
 * 纯逻辑模块：不依赖浏览器和模型（打分规则和阈值在此定义，
 * 实际渲染数据由调用方传入）。
 */

// 打分档位：0~100，及格线 60
const PASS_SCORE = 60;
const GRADE_THRESHOLDS = [
  { min: 90, label: '优秀' },
  { min: 75, label: '良好' },
  { min: 60, label: '及格' },
  { min: 40, label: '不及格' },
  { min: 0,  label: '严重缺陷' },
];

/**
 * 对单次渲染结果打分。
 * @param {object} renderResult - { consoleErrors: string[], drawCalls: number, fps: number, partErrors: {id,msg}[] }
 * @returns {{ score: number, grade: string, issues: {partId?: string, msg: string, severity: string}[] }}
 */
function scoreRender(renderResult) {
  const r = renderResult && typeof renderResult === 'object' ? renderResult : {};
  const issues = [];
  let score = 100;

  // 控制台报错：每条扣 15 分
  const errs = Array.isArray(r.consoleErrors) ? r.consoleErrors.filter((x) => x) : [];
  if (errs.length) {
    score -= errs.length * 15;
    for (const e of errs.slice(0, 3)) {
      issues.push({ msg: `控制台报错: ${String(e).slice(0, 120)}`, severity: 'error' });
    }
  }

  // 部件运行时错误：每条扣 20 分，指到具体部件
  const partErrs = Array.isArray(r.partErrors) ? r.partErrors : [];
  for (const pe of partErrs) {
    if (!pe || !pe.msg) continue;
    score -= 20;
    issues.push({ partId: pe.id, msg: `部件 ${pe.id || '?'} 运行时报错: ${String(pe.msg).slice(0, 120)}`, severity: 'error' });
  }

  // 确定性几何问题（deterministic-geo.checkPartBoxes 的输出，已带 partId）：error 扣 15，warn 扣 3（最多扣 15）
  const geo = Array.isArray(r.geoIssues) ? r.geoIssues : [];
  let warnPenalty = 0;
  for (const g of geo) {
    if (!g || !g.msg) continue;
    if (g.severity === 'error') { score -= 15; issues.push({ partId: g.partId, msg: g.msg, severity: 'error' }); }
    else { if (warnPenalty < 15) { score -= 3; warnPenalty += 3; } issues.push({ partId: g.partId, msg: g.msg, severity: 'warn' }); }
  }

  // 看图评审（视觉模型的问题列表，已按「部件id：问题」归到部件）：每条扣 8，最多扣 40
  const vis = Array.isArray(r.visualIssues) ? r.visualIssues : [];
  let visPenalty = 0;
  for (const v of vis) {
    if (!v || !v.msg) continue;
    if (visPenalty < 40) { score -= 8; visPenalty += 8; }
    issues.push({ partId: v.partId, msg: v.msg, severity: v.partId ? 'error' : 'warn' });
  }

  // 绘制调用数过高：>200 扣 10 分，>500 扣 25 分
  if (typeof r.drawCalls === 'number' && isFinite(r.drawCalls)) {
    if (r.drawCalls > 500) { score -= 25; issues.push({ msg: `绘制调用 ${r.drawCalls} 过高（>500）`, severity: 'warn' }); }
    else if (r.drawCalls > 200) { score -= 10; issues.push({ msg: `绘制调用 ${r.drawCalls} 偏高（>200）`, severity: 'warn' }); }
  }

  // FPS 过低：<15 扣 15 分，<30 扣 5 分
  if (typeof r.fps === 'number' && isFinite(r.fps)) {
    if (r.fps < 15) { score -= 15; issues.push({ msg: `FPS ${r.fps.toFixed(1)} 过低（<15）`, severity: 'warn' }); }
    else if (r.fps < 30) { score -= 5; issues.push({ msg: `FPS ${r.fps.toFixed(1)} 偏低（<30）`, severity: 'info' }); }
  }

  score = Math.max(0, Math.min(100, score));
  const grade = (GRADE_THRESHOLDS.find((g) => score >= g.min) || GRADE_THRESHOLDS[GRADE_THRESHOLDS.length - 1]).label;
  return { score, grade, issues };
}

/**
 * 判断是否需要重写，以及需要重写哪些部件。
 * @param {{ score: number, issues: {partId?: string, msg: string, severity: string}[] }} review
 * @returns {{ needRewrite: boolean, partsToRewrite: string[], reason: string }}
 */
function decideRewrite(review) {
  if (!review || typeof review !== 'object') return { needRewrite: false, partsToRewrite: [], reason: '无评审结果' };
  const issues = Array.isArray(review.issues) ? review.issues.filter(Boolean) : [];
  const hard = [...new Set(issues.filter((i) => i.partId && i.severity === 'error').map((i) => i.partId))];
  // 硬缺陷：已经定位到具体部件的错误（空部件、运行时报错、NaN、尺寸严重超界、看图指出的部件问题）。
  // 一个部件整个缺失，总分可能还有 65，但交付出去就是缺了一块，所以不看总分。
  if (hard.length) return { needRewrite: true, partsToRewrite: hard, reason: '部件有硬缺陷（' + hard.join(', ') + '），得分 ' + review.score };
  if (review.score >= PASS_SCORE) return { needRewrite: false, partsToRewrite: [], reason: `得分 ${review.score} ≥ ${PASS_SCORE}，无需重写` };
  return { needRewrite: true, partsToRewrite: [], reason: `得分 ${review.score} < ${PASS_SCORE}，但没有定位到具体部件，需整体检查（不整页重写）` };
}

/**
 * 验证修复是否生效：对比修复前后的评审结果。
 * @param {{ score: number, issues: {partId?: string, msg: string}[] }} before
 * @param {{ score: number, issues: {partId?: string, msg: string}[] }} after
 * @param {string[]} rewrittenParts - 本次重写的部件 id 列表
 * @returns {{ verified: boolean, detail: string }}
 */
function verifyFix(before, after, rewrittenParts) {
  if (!before || !after) return { verified: false, detail: '缺少修复前或修复后的评审结果' };
  if (!Array.isArray(rewrittenParts) || !rewrittenParts.length) return { verified: false, detail: '未指定重写的部件' };
  const beforeErrs = new Set((before.issues || []).filter((i) => i && i.partId && rewrittenParts.includes(i.partId)).map((i) => i.msg));
  const afterErrs = (after.issues || []).filter((i) => i && i.partId && rewrittenParts.includes(i.partId));
  const fixed = [...beforeErrs].filter((msg) => !afterErrs.some((e) => e.msg === msg));
  const remaining = afterErrs.map((e) => e.msg);
  if (remaining.length === 0 && after.score >= PASS_SCORE) {
    return { verified: true, detail: `修复验证通过：${fixed.length} 个问题已解决，得分 ${after.score}` };
  }
  if (remaining.length === 0 && after.score < PASS_SCORE) {
    return { verified: false, detail: `部件问题已解决，但总分仍为 ${after.score}，可能有其他部件问题` };
  }
  return { verified: false, detail: `仍有 ${remaining.length} 个未解决问题: ${remaining.slice(0, 2).join('; ')}` };
}

module.exports = { scoreRender, decideRewrite, verifyFix, PASS_SCORE, GRADE_THRESHOLDS };
