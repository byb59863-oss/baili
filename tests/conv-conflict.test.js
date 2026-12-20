'use strict';
// 回归：旧标签页用过时的历史覆盖服务器上的新消息（「消息出来又消失」「回复走题」的根因之一）
const test = require('node:test');
const assert = require('node:assert');
const { isStaleSave } = require('../core/conv-conflict');

test('服务器版本比客户端拿到的新 = 过时保存，必须拒绝', () => {
  assert.strictEqual(isStaleSave(1700000005000, 1700000001000), true);
});

test('客户端拿到的就是服务器当前版本 = 正常保存，放行', () => {
  assert.strictEqual(isStaleSave(1700000001000, 1700000001000), false);
});

test('没带 baseUpdatedAt（老客户端 / 第一次保存）不校验', () => {
  assert.strictEqual(isStaleSave(1700000005000, undefined), false);
  assert.strictEqual(isStaleSave(1700000005000, null), false);
});

test('服务器上还没有 updatedAt（老数据）不算过时', () => {
  assert.strictEqual(isStaleSave(undefined, 1700000001000), false);
});
