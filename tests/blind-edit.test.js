'use strict';
// v34：没有看图验收时限制连续微调；并行建模页面修复不再让模型整页抄源码
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../aegnt/html-edit-helpers');
const fs = require('node:fs');
const path = require('node:path');

test('没有盲改记录：放行', () => {
  assert.equal(H.blindEditGate({}, 1), null);
  assert.equal(H.blindEditGate(null, 1), null);
});

test('一次没验收的改动之后：第二次被拦，并提示交付', () => {
  const st = {};
  H.recordEditVisual(st, 'skipped');
  const g = H.blindEditGate(st, 1);
  assert.ok(g);
  assert.match(g.error, /没有经过看图验收/);
  assert.match(g.note, /final_answer/);
});

test('看图验收真的做成了（pass / fail）：清零，可以继续改', () => {
  for (const s of ['pass', 'fail']) {
    const st = { blindEdits: 1 };
    H.recordEditVisual(st, s);
    assert.equal(st.blindEdits, 0);
    assert.equal(H.blindEditGate(st, 1), null);
  }
});

test('只改样式（not_needed）和非 3D（undefined）既不算盲改也不清零', () => {
  const st = { blindEdits: 1 };
  H.recordEditVisual(st, 'not_needed'); H.recordEditVisual(st, undefined);
  assert.equal(st.blindEdits, 1);
  const st2 = {};
  H.recordEditVisual(st2, 'not_needed');
  assert.equal(st2.blindEdits || 0, 0);
});

test('limit=0 不限制；limit=2 允许两次', () => {
  assert.equal(H.blindEditGate({ blindEdits: 9 }, 0), null);
  assert.equal(H.blindEditGate({ blindEdits: 1 }, 2), null);
  assert.ok(H.blindEditGate({ blindEdits: 2 }, 2));
});

test('接线：edit_html_page 先过 blindEditGate、保存后记录；并行建模页面不再走整段抄源码修补', () => {
  const src = fs.readFileSync(path.join(__dirname, '../aegnt/aegnt-agent.js'), 'utf8');
  assert.match(src, /HTML_EDIT\.blindEditGate\(state\)/);
  assert.match(src, /HTML_EDIT\.recordEditVisual\(state, visStatus\)/);
  assert.match(src, /if \(!fixed && !genExtra\.pb && retries < HTML_HARD_FAIL_RETRIES\) \{ try \{ fixed = await repairHtmlByEdits/);
  assert.match(src, /chatOnce\(deps, modelKey, msgs, undefined, 'low', HTML_MAX_TOKENS\)/);
});
