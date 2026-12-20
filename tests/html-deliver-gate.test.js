'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../chat/html-deliver-gate');

const REAL_3D = '<html><body><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>'
  + '<script>var scene = new THREE.Scene();</script></body></html>';
const STUB_3D = '<html><body><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script></body></html>';
const STATIC = '<html><body><h1>hello</h1></body></html>';

test('空壳 3D 页面（没有内联 script，自检报错）是硬失败，不交付', () => {
  const a = { type: 'html', filename: 'scania-alps.html', content: STUB_3D,
    quality: { passed: false, issues: ['页面没有任何内联 <script>'] } };
  assert.equal(G.isBrokenHtml(a), true);
  const { deliver, dropped } = G.pickDeliverableHtml([a]);
  assert.equal(deliver.length, 0, '空壳不能附在回复里');
  assert.equal(dropped.length, 1);
  assert.match(G.droppedNote(dropped), /没有通过自检/);
  assert.match(G.droppedNote(dropped), /scania-alps\.html/);
});

test('运行报错的页面是硬失败', () => {
  const a = { type: 'html', filename: 'x.html', content: REAL_3D,
    quality: { passed: false, issues: ['页面报错：TypeError: foo is not a function'] } };
  assert.equal(G.isBrokenHtml(a), true);
});

test('软问题（布局、细节）仍然交付，只是回复里说明', () => {
  const soft = { type: 'html', filename: 'a.html', content: REAL_3D,
    quality: { passed: false, issues: ['右侧面板底部被裁切'] } };
  assert.equal(G.isBrokenHtml(soft), false);
  const { deliver, dropped } = G.pickDeliverableHtml([soft]);
  assert.equal(deliver.length, 1);
  assert.equal(dropped.length, 0);
});

test('通过自检的页面照常交付；空壳与通过的并存时只交付通过的', () => {
  const ok = { type: 'html', filename: 'ok.html', content: REAL_3D, quality: { passed: true, issues: [] } };
  const bad = { type: 'html', filename: 'bad.html', content: STUB_3D, quality: { passed: false, issues: ['页面没有任何内联 <script>'] } };
  const { deliver, dropped } = G.pickDeliverableHtml([bad, ok]);
  assert.deepEqual(deliver.map((x) => x.filename), ['ok.html']);
  assert.deepEqual(dropped.map((x) => x.filename), ['bad.html']);
});

test('全部页面都是空壳：一份都不交付，不再兜底附上最后一份', () => {
  const a = { type: 'html', filename: 'a.html', content: STUB_3D, quality: { passed: false, issues: ['页面没有任何内联 <script>'] } };
  const b = { type: 'html', filename: 'b.html', content: STUB_3D, quality: { passed: false, issues: ['页面没有任何内联 <script>'] } };
  const { deliver, dropped } = G.pickDeliverableHtml([a, b]);
  assert.equal(deliver.length, 0);
  assert.equal(dropped.length, 2);
});

test('静态页面（不是 3D）没有 script 也不算空壳，软失败仍交付', () => {
  const a = { type: 'html', filename: 'static.html', content: STATIC, quality: { passed: false, issues: ['标题偏小'] } };
  assert.equal(G.isBrokenHtml(a), false);
  assert.equal(G.pickDeliverableHtml([a]).deliver.length, 1);
});

test('没有 quality 信息的旧产物按通过处理', () => {
  const a = { type: 'html', filename: 'old.html', content: STUB_3D };
  assert.equal(G.isBrokenHtml(a), false);
});

// ---- 回归：模型收尾时写了空的文件标签 → 交付 1 B 空壳（红富士苹果事故） ----
const { stripStubFileTags } = G;
const BIG = '<!DOCTYPE html><html><body><script type="module">' + 'const a=1;'.repeat(60) + '</script></body></html>';
const ART = [{ type: 'html', filename: 'apple-3d.html', content: BIG }];

test('模型写了空的 <file name=...></file>：剥掉，让工具产物补上', () => {
  const r = stripStubFileTags('已完成\n<file name="apple-3d.html">\n</file>', 'file', ART);
  assert.equal(r.out.includes('<file'), false);
  assert.equal(r.stripped.length, 1);
});
test('模型只写了一对空围栏也算空壳', () => {
  const r = stripStubFileTags('<file name="apple-3d.html">\n```html\n```\n</file>', 'file', ART);
  assert.equal(r.out.includes('<file'), false);
});
test('模型贴了同名文件：以工具产物（已验收的最新版）为准', () => {
  const r = stripStubFileTags('<file name="apple-3d.html">' + BIG + '</file>', 'file', ART);
  assert.equal(r.out.includes('<file'), false);
});
test('不同名的真文件、非网页文件不动', () => {
  const other = '<file name="notes.txt">hi</file><file name="other.html">' + BIG + '</file>';
  const r = stripStubFileTags(other, 'file', ART);
  assert.equal(r.out, other);
  assert.equal(r.stripped.length, 0);
});
test('本轮没有工具生成的网页：什么都不剥', () => {
  const raw = '<file name="a.html"></file>';
  assert.equal(stripStubFileTags(raw, 'file', []).out, raw);
});
