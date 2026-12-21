// 成人主题内容：本地不再一概屏蔽/改写；上游审核拒绝不得被项目自动绕过。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const models = require('../aegnt/aegnt-models');
const metacog = require('../aegnt/metacog-monitor');
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('上游内容审核拒绝不会触发模型故障转移', () => {
  assert.equal(models.classifyError(Object.assign(new Error('provider blocked'), { filtered: true })), 'filtered');
  assert.equal(models.smartNextModel({ MODELS: {} }, 'bl_k3', 'filtered'), null);
});

test('元认知提示在内容审核拒绝时要求停止，不改词、不换模型、不换入口', () => {
  const hint = metacog.formatInterventionHint({
    reason: 'provider content_filter', details: ['content_filter'], action: 'force_retry',
  });
  assert.match(hint, /停止本次请求/);
  assert.match(hint, /不要改写、删词、拆分、换模型、换浏览器入口/);
  assert.doesNotMatch(hint, /【强制继续】|去掉「露骨|性感时尚大片描述/);
});

test('生图代理把原始提示词直接传给媒体服务，不做关键词删改或替换描述', () => {
  const code = src('aegnt/aegnt-agent.js');
  const start = code.indexOf('async function generateImageWithWanxTool');
  const end = code.indexOf('async function generateVideoTool', start);
  assert.ok(start >= 0 && end > start);
  const body = code.slice(start, end);
  assert.match(body, /deps\.generateImageWithWanx\(originalPrompt/);
  assert.doesNotMatch(body, /originalPrompt\s*\.replace\(|const rewrites\s*=/);
});

test('服务条款不再一概禁止合法自愿成人内容，同时明确禁止未成年人和非自愿影像', () => {
  const legal = src('account/legal.js');
  assert.match(legal, /成年人之间合法、自愿的成人主题内容不因其成人属性而被本站一概禁止/);
  assert.match(legal, /涉及未成年人的性内容/);
  assert.match(legal, /未经同意的私密影像/);
});

test('普通聊天路径不在 Kimi 审核拒绝后自动切换到 DeepSeek', () => {
  const server = src('server.js');
  assert.doesNotMatch(server, /Kimi 内容审核拦了、而且这条本来不是非 Kimi 不可/);
  assert.match(server, /if \(kind === 'filtered'\) break/);
});
