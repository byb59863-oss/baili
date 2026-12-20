'use strict';
/* download_file 取「页面里的媒体」（blob: 视频等）：Muse 只把成片放进 <video src="blob:…">，没有下载按钮。
 * 这里不开真浏览器：把 aegnt-browser.js 里这一段代码取出来，用一个假的页面 / DOM 跑，验证字节完整落盘、扩展名正确、报错带可用提示。 */
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../aegnt/aegnt-browser.js'), 'utf8');
const a = src.indexOf('const MEDIA_SINK = new WeakSet();');
const b = src.indexOf('// 等一个新文件下完');
assert.ok(a > 0 && b > a, '找不到媒体下载代码段');
const clip = (s, n) => String(s).slice(0, n);

function load(doc) {
  const sandbox = { fs, path, clip, Buffer, WeakSet, Map, JSON, Math, Date, Promise, Error, RegExp, String, Number, console,
    document: doc, window: {}, fetch: (u, o) => globalThis.fetch(u, o), FileReader: class { readAsDataURL(blob) { blob.arrayBuffer().then((ab) => { this.result = 'data:;base64,' + Buffer.from(ab).toString('base64'); this.onload(); }, (e) => this.onerror(e)); } },
    getComputedStyle: () => ({}) };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(a, b) + '\n;this.__api = { ensureMediaSink, isMediaTarget, grabMediaToFile, mediaHintFor, inPageMediaSource, inPageStream };', sandbox);
  return sandbox;
}
function fakeDoc(videos) {
  const mk = (v) => Object.assign({ tagName: 'VIDEO', getBoundingClientRect: () => ({ width: 1280, height: 720 }), videoWidth: 1280, videoHeight: 720, duration: 10, querySelector: () => null, shadowRoot: null }, v);
  const els = videos.map(mk);
  return { querySelectorAll: (s) => (/video|audio/.test(s) || s === '*' ? (s === '*' ? [] : els) : els.filter((e) => e.tagName.toLowerCase() === s)), querySelector: (s) => els.find((e) => e.tagName.toLowerCase() === s) || null };
}
function fakePage(sandbox, doc) {
  const frame = { evaluate: async (fn, ...args) => { sandbox.document = doc; return fn(...args); } };
  return { mainFrame: () => frame, frames: () => [frame], exposeFunction: async (name, f) => { sandbox.window[name] = f; } };
}

test('blob 视频：整段字节落盘，是合法 mp4 头，扩展名 mp4', async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from('ftypisom'), Buffer.alloc(1300000, 5)]);   // 1.3MB：跨 3 个 512KB 块
  const blob = new Blob([mp4], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const sb = load(null); const doc = fakeDoc([{ currentSrc: url, src: url }]);
  sb.window = sb.window || {}; sb.__api; const page = fakePage(sb, doc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlm-'));
  assert.equal(await sb.__api.isMediaTarget(page, { selector: 'video' }), true);
  const r = await sb.__api.grabMediaToFile(page, { selector: 'video' }, dir);
  assert.equal(r.size, mp4.length); assert.ok(r.name.endsWith('.mp4'));
  assert.deepEqual(fs.readFileSync(r.path), mp4);
  assert.deepEqual(fs.readdirSync(dir), [r.name], '不能留下 .part 临时文件');
});
test('没写 selector：默认取最长 / 最大的视频', async () => {
  const mk = (n, dur) => { const u = URL.createObjectURL(new Blob([Buffer.alloc(n, 1)], { type: 'video/mp4' })); return { currentSrc: u, src: u, duration: dur }; };
  const sb = load(null); const page = fakePage(sb, fakeDoc([mk(1000, 5), mk(2000, 10)]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlm-'));
  const r = await sb.__api.grabMediaToFile(page, {}, dir);
  assert.equal(r.size, 2000);
});
test('url 直接给 blob: 也行（以前 checkUrl 会拒绝）', async () => {
  const u = URL.createObjectURL(new Blob([Buffer.alloc(777, 2)], { type: 'audio/mpeg' }));
  const sb = load(null); const page = fakePage(sb, fakeDoc([]));
  assert.equal(await sb.__api.isMediaTarget(page, { url: u }), true);
  const r = await sb.__api.grabMediaToFile(page, { url: u }, fs.mkdtempSync(path.join(os.tmpdir(), 'dlm-')));
  assert.equal(r.size, 777); assert.ok(r.name.endsWith('.mp3'));
});
test('取不到时报错带候选清单；没有媒体时给明确提示', async () => {
  const sb = load(null); const page = fakePage(sb, fakeDoc([]));
  await assert.rejects(() => sb.__api.grabMediaToFile(page, { selector: 'video' }, os.tmpdir()), /没找到带地址的媒体/);
  const u = URL.createObjectURL(new Blob([Buffer.alloc(10)], { type: 'video/mp4' }));
  const page2 = fakePage(sb, fakeDoc([{ currentSrc: u, src: u }]));
  const h = await sb.__api.mediaHintFor(page2);
  assert.match(h, /download_file.*selector.*video/);
});
