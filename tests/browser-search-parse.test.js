'use strict';
// 浏览器搜索结果解析：页面脚本返回 JSON 字符串，浏览器模块的 eval 再序列化一次，必须能解出数组
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function load() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('function parseEvalResult(');
  const b = src.indexOf('\nasync function browserSearchFallback(', a);
  return new Function(src.slice(a, b) + '\nreturn parseEvalResult;')();
}
const parse = load();
const rows = [{ title: 'Scania R 规格', url: 'https://www.scania.com/x', snippet: '驾驶室宽 2490' }];

test('双层编码：eval 输出 "\\"[...]\\"" 也能解出数组（v17 的 bug 场景）', () => {
  const pageReturn = JSON.stringify(rows);                      // 页面脚本 return JSON.stringify(...)
  const out = { actionLog: ['1. ✓ eval → ' + JSON.stringify(pageReturn)] };
  const v = parse(out);
  assert.ok(Array.isArray(v), '必须是数组');
  assert.equal(v[0].title, 'Scania R 规格');
});
test('单层编码也能解', () => {
  const out = { actionLog: ['1. ✓ eval → ' + JSON.stringify(rows)] };
  assert.equal(parse(out)[0].url, 'https://www.scania.com/x');
});
test('取不到、被截断、不是 JSON 时返回 null，不抛错', () => {
  assert.equal(parse({ actionLog: [] }), null);
  assert.equal(parse({ actionLog: ['1. ✓ eval → [{"title":"半截'] }), null);
  assert.equal(parse({ actionLog: ['1. ✓ eval → "not json'] }), null);
  assert.equal(parse(null), null);
});
