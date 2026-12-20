'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../chat/page-regen-gate');

const ok = { type: 'html', filename: 'p.html', quality: { passed: true } };
const bad = { type: 'html', filename: 'p.html', quality: { passed: false } };

test('验收通过的网页：禁止整份重写（保持原规则）', () => {
  const st = { artifacts: [ok] };
  assert.equal(G.pageGate(st, { name: 'generate_html_page', isPageGen: true }).action, 'block');
});

test('验收失败的网页：允许重写，最多 MAX_REGENS 次，超过后拦截', () => {
  const st = { artifacts: [bad], pageRegens: 0 };
  for (let i = 0; i < G.MAX_REGENS; i++) {
    const g = G.pageGate(st, { name: 'generate_html_page', isPageGen: true });
    assert.equal(g.action, 'regen');
    G.commitGate(st, { name: 'generate_html_page', isPageGen: true }, g);
  }
  assert.equal(G.pageGate(st, { name: 'generate_html_page', isPageGen: true }).action, 'block', '超过上限必须拦住');
});

test('混合：只要有一个网页通过，就不允许重写', () => {
  const st = { artifacts: [bad, ok] };
  assert.equal(G.pageGate(st, { name: 'generate_html_page', isPageGen: true }).action, 'block');
});

test('坏页面上连续调试浏览器超过上限：拦截浏览器，直到重新生成', () => {
  const st = { artifacts: [bad], pageRegens: 0, browserNoGen: 0 };
  for (let i = 0; i < G.MAX_BROWSER_NOGEN; i++) {
    assert.equal(G.pageGate(st, { name: 'browser', isPageGen: false }).action, 'allow');
    G.commitGate(st, { name: 'browser', isPageGen: false }, { action: 'allow' });
  }
  const g = G.pageGate(st, { name: 'browser', isPageGen: false });
  assert.equal(g.action, 'block');
  assert.equal(g.reason, 'browser');
  // 重新生成一次会清零调试计数
  const regen = G.pageGate(st, { name: 'generate_html_page', isPageGen: true });
  assert.equal(regen.action, 'regen');
  G.commitGate(st, { name: 'generate_html_page', isPageGen: true }, regen);
  assert.equal(G.pageGate(st, { name: 'browser', isPageGen: false }).action, 'allow');
});

test('没有网页时：生成和浏览器都放行', () => {
  const st = { artifacts: [] };
  assert.equal(G.pageGate(st, { name: 'generate_html_page', isPageGen: true }).action, 'allow');
  assert.equal(G.pageGate(st, { name: 'browser', isPageGen: false }).action, 'allow');
});


test('HTML 计额只识别新增/替换的网页产物', () => {
  const old = { type: 'html', filename: 'p.html', quality: { passed: false } };
  const st = { artifacts: [old] };
  const before = G.snapshotHtmlArtifacts(st);
  assert.equal(G.htmlArtifactsChanged(st, before), false, '没有执行生成时不应记账');
  st.artifacts[0] = { type: 'html', filename: 'p.html', quality: { passed: false } };
  assert.equal(G.htmlArtifactsChanged(st, before), true, '同名网页替换应当记账');
  const next = G.snapshotHtmlArtifacts(st);
  st.artifacts.push({ type: 'image', filename: 'cover.png' });
  assert.equal(G.htmlArtifactsChanged(st, next), false, '只新增图片不应记网页生成次数');
  st.artifacts.push({ type: 'html', filename: 'other.html' });
  assert.equal(G.htmlArtifactsChanged(st, next), true, '新增另一个 HTML 应当记账');
});
