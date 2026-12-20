'use strict';
const test = require('node:test');
const assert = require('node:assert');
const AP = require('../aegnt/agent-policy');
const HD = require('../aegnt/html-design');

test('速度修正：HTML 工具跟进步骤不再强制 high，规划步骤仍 high', () => {
  delete process.env.AEGNT_FAST_EFFORT;
  assert.equal(AP.effortForStep(1, false, false, { isHtml: true }), 'high');
  assert.equal(AP.effortForStep(2, false, false, { isHtml: true }), 'medium');
  assert.equal(AP.effortForStep(3, false, false, { isHtml: true }), 'medium');
  assert.equal(AP.effortForStep(4, false, false, { isHtml: true }), 'medium');   // 新策略：不再每 4 步强制 high，按任务需要决定
  assert.equal(AP.effortForStep(3, false, false), 'medium');
});

test('一次失败不再一律 high，连续失败 ≥2 才 high；代码规划仍 high', () => {
  assert.equal(AP.effortForStep(5, true, false, { isHtml: true }), 'medium');   // 一次失败多半是偶发，直接重跑
  assert.equal(AP.effortForStep(5, true, false, { isHtml: true, consecutiveFails: 2 }), 'high');
  assert.equal(AP.effortForStep(2, false, false, { isCode: true }), 'high');
});

test('真实浏览器验收开关：默认开，AEGNT_HTML_BROWSER_VERIFY=0 关', () => {
  delete process.env.AEGNT_HTML_BROWSER_VERIFY;
  assert.equal(HD.browserVerifyEnabled(), true);
  process.env.AEGNT_HTML_BROWSER_VERIFY = '0';
  assert.equal(HD.browserVerifyEnabled(), false);
  delete process.env.AEGNT_HTML_BROWSER_VERIFY;
});
