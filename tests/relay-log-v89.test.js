'use strict';
const test = require('node:test');
const assert = require('node:assert');
const R = require('../core/relay-first');

test('只有明说要存才先下到服务器', () => {
  assert.ok(!R.wantsSave('发币安app给我'));
  assert.ok(!R.wantsSave('【任务】发那个 pdf 给我\n\n【对话背景】用户：存到文件库'));
  assert.ok(R.wantsSave('把这个 zip 下载存到文件库'));
});
