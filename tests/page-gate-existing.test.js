'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const G = require('../chat/page-regen-gate');

test('拦截时带上已有网页的文件名和验收状态（换文件名也是整页重写）', () => {
  const st = { artifacts: [{ type: 'html', filename: 'f35-lightning-3d.html', quality: { passed: true } }] };
  const gate = G.pageGate(st, { name: 'generate_html_page', isPageGen: true });
  assert.equal(gate.action, 'block');
  assert.deepEqual(gate.existing, [{ filename: 'f35-lightning-3d.html', status: 'passed' }]);
  const note = G.existingNote(gate);
  assert.match(note, /f35-lightning-3d\.html/);
  assert.match(note, /验收通过/);
});

test('没有被拦截时不追加任何文字', () => {
  assert.equal(G.existingNote({ action: 'allow' }), '');
  assert.equal(G.existingNote(undefined), '');
});

test('任务步骤提示不再宣称一个不存在的 save_text_file 工具', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'task', 'engine.js'), 'utf8');
  assert.ok(!src.includes('save_text_file'));
});
