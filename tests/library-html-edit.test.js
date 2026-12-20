'use strict';
// 新任务 / 新对话里改「以前做过的网页」：edit_html_page 要能从文件库把原文读回来
const test = require('node:test');
const assert = require('node:assert');
const H = require('../aegnt/html-edit-helpers');

const PAGE = '<!doctype html><html><body>' + 'x'.repeat(130000) + '<h1>FPS</h1></body></html>';
function fakeDeps(files) {
  return {
    fileLibRead: async (owner, o) => {
      const f = files.find((x) => (o.id ? x.id === o.id : x.name.includes(o.name)));
      if (!f) throw new Error('文件库里没有这个文件');
      const off = o.offset || 0, lim = Math.min(60000, o.limit || 20000);
      return { id: f.id, kind: f.kind, name: f.name, size: f.text.length, text: f.text.slice(off, off + lim), next: off + lim < f.text.length ? off + lim : undefined, total_chars: f.text.length };
    },
  };
}

test('分段读完整个网页并拼回原文', async () => {
  const r = await H.loadLibraryHtml(fakeDeps([{ id: 'a'.repeat(24), kind: 'html', name: 'fps-range.html', text: PAGE }]), 'u1', 'fps-range.html');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.filename, 'fps-range.html');
  assert.strictEqual(r.content, PAGE);
});

test('按 id 读', async () => {
  const id = 'b'.repeat(24);
  const r = await H.loadLibraryHtml(fakeDeps([{ id, kind: 'html', name: 'x.html', text: PAGE }]), 'u1', id);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.content.length, PAGE.length);
});

test('不是网页 / 找不到 / 没账号 / 太大 都返回 ok:false 而不是抛错', async () => {
  const d = fakeDeps([{ id: 'c'.repeat(24), kind: 'image', name: 'p.html', text: 'abc' }, { id: 'd'.repeat(24), kind: 'html', name: 'big.html', text: PAGE }]);
  assert.strictEqual((await H.loadLibraryHtml(d, 'u1', 'p.html')).ok, false);
  assert.strictEqual((await H.loadLibraryHtml(d, 'u1', 'nope.html')).ok, false);
  assert.strictEqual((await H.loadLibraryHtml(d, '', 'big.html')).ok, false);
  assert.strictEqual((await H.loadLibraryHtml(d, 'anon', 'big.html')).ok, false);
  assert.strictEqual((await H.loadLibraryHtml(d, 'u1', 'big.html', 50000)).ok, false);
  assert.strictEqual((await H.loadLibraryHtml({}, 'u1', 'big.html')).ok, false);
});

test('读回来的原文可以直接用 applyEdits 局部修改', async () => {
  const r = await H.loadLibraryHtml(fakeDeps([{ id: 'e'.repeat(24), kind: 'html', name: 'fps-range.html', text: PAGE }]), 'u1', 'fps-range.html');
  const ap = H.applyEdits(r.content, [{ old_str: '<h1>FPS</h1>', new_str: '<h1>FPS 触屏版</h1>' }], 40);
  assert.strictEqual(ap.applied, 1);
  assert.ok(ap.html.includes('FPS 触屏版'));
});
