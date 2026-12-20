'use strict';
/**
 * 网页生成的门控规则（纯逻辑，便于测试）。
 *  - 页面验收通过：禁止整份重写（改用 edit_html_page 小改）。
 *  - 页面验收失败（所有已生成网页都没通过）：允许重写，最多 MAX_REGENS 次，避免无限重试。
 *  - 页面验收失败后，连续 MAX_BROWSER_NOGEN 次浏览器调用没有重新生成：拦截浏览器调用，逼模型重写或如实交代。
 * 修复的问题：之前「只要有网页就禁止重写」，坏页面没有出口，模型只能反复用浏览器调试，1M token 也完不成。
 */

const MAX_REGENS = 2;
const MAX_BROWSER_NOGEN = 8;
const MAX_SPEC_REBUILDS = 2;   // build_3d_model 按规格重建：只是改一份小 JSON，成本远低于整页重写，允许在看过效果后重来

function htmlArtifacts(st) {
  return ((st && st.artifacts) || []).filter((a) => a && a.type === 'html' && a.filename);
}

function snapshotHtmlArtifacts(st) {
  return new Map(htmlArtifacts(st).map((a) => [a.filename, a]));
}

function htmlArtifactsChanged(st, before) {
  const prev = before instanceof Map ? before : new Map();
  return htmlArtifacts(st).some((a) => prev.get(a.filename) !== a);
}

function allBroken(st) {
  const arts = htmlArtifacts(st);
  return arts.length > 0 && arts.every((a) => a.quality && a.quality.passed === false);
}

/** 已有网页的文件名和验收状态：拦截时原样回给模型，让它知道该改哪一个，而不是靠猜或绕道重建 */
function describeExisting(st) {
  return htmlArtifacts(st).map((a) => {
    const q = a.quality;
    return { filename: a.filename, status: q && q.passed === true ? 'passed' : q && q.passed === false ? 'failed' : 'unverified' };
  });
}
const STATUS_ZH = { passed: '验收通过', failed: '验收未通过', unverified: '未验收' };
function existingNote(gate) {
  const list = (gate && gate.existing) || [];
  return list.length ? '\n已有网页：' + list.map((e) => e.filename + '（' + (STATUS_ZH[e.status] || e.status) + '）').join('、') + '。换文件名也算整页重写，同样会被拦截。' : '';
}

/**
 * 判断这一次调用该放行、重写（regen）还是拦截。
 * o: { name, isPageGen }。返回 { action: 'allow' | 'regen' | 'block', reason? }
 */
function pageGate(st, o) {
  const arts = htmlArtifacts(st);
  if (o.isPageGen && arts.length) {
    if (o.name === 'build_3d_model' && (st.specRebuilds || 0) < MAX_SPEC_REBUILDS) return { action: 'regen' };
    if (allBroken(st) && (st.pageRegens || 0) < MAX_REGENS) return { action: 'regen' };
    return { action: 'block', reason: 'rewrite', existing: describeExisting(st) };
  }
  if (o.name === 'browser' && allBroken(st) && (st.browserNoGen || 0) >= MAX_BROWSER_NOGEN) {
    return { action: 'block', reason: 'browser' };
  }
  return { action: 'allow' };
}

/** 调用真正执行后再记账：生成网页会清零调试计数；重写计数 +1；浏览器调用计数 +1。 */
function commitGate(st, o, gate) {
  if (o.isPageGen) {
    st.browserNoGen = 0;
    if (gate && gate.action === 'regen') {
      if (o.name === 'build_3d_model') st.specRebuilds = (st.specRebuilds || 0) + 1;
      else st.pageRegens = (st.pageRegens || 0) + 1;
    }
  } else if (o.name === 'browser') {
    st.browserNoGen = (st.browserNoGen || 0) + 1;
  }
}

module.exports = { describeExisting, existingNote, pageGate, commitGate, htmlArtifacts, snapshotHtmlArtifacts, htmlArtifactsChanged, MAX_REGENS, MAX_BROWSER_NOGEN, MAX_SPEC_REBUILDS };
