'use strict';
// generatedPageHit：grep_code / read_file 遇到「本轮生成的网页文件名」时要拦下，并指路到 edit_html_page
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function load() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf8');
  const a = src.indexOf('function generatedPageHit(');
  const b = src.indexOf('\nfunction ', a + 10);
  const b2 = src.indexOf('\nasync function ', a + 10);
  const end = [b, b2].filter((x) => x > 0).sort((x, y) => x - y)[0];
  return new Function(src.slice(a, end) + '\nreturn generatedPageHit;')();
}
const hit = load();
const state = { artifacts: [{ type: 'html', filename: 'scania-r-6x2.html' }, { type: 'image', filename: 'x.png' }] };

test('grep_code 的 path 指向生成的网页 → 命中', () => {
  assert.equal(hit(state, { pattern: 'doorPivot', path: 'scania-r-6x2.html' }), 'scania-r-6x2.html');
  assert.equal(hit(state, { pattern: 'x', path: '/www/wwwroot/baili.bond/src/scania-r-6x2.html' }), 'scania-r-6x2.html');
});
test('read_file 的 file 字段 → 命中；普通项目文件不命中', () => {
  assert.equal(hit(state, { file: 'scania-r-6x2.html' }), 'scania-r-6x2.html');
  assert.equal(hit(state, { path: 'aegnt/aegnt-agent.js', pattern: 'generateHtml' }), null);
});
test('只针对 html 产物；没有产物或参数异常时安全返回 null', () => {
  assert.equal(hit(state, { path: 'x.png' }), null);
  assert.equal(hit({ artifacts: [] }, { path: 'a.html' }), null);
  assert.equal(hit(undefined, { path: 'a.html' }), null);
  assert.equal(hit(state, null), null);
});
