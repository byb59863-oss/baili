'use strict';
// 参考图：Wikimedia 不够时，用无头浏览器取 Bing / Google 图片缩略图（页面端脚本、双层编码、下载兜底）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBrowserImageSearch, createRefImageSearch } = require('../chat/ref-image-search');

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const fakeGet = (url, cfg) => {
  if (/commons\.wikimedia/.test(url)) return Promise.resolve({ data: { query: { pages: {} } } });   // Wikimedia 没结果
  return Promise.resolve({ data: PNG, headers: { 'content-type': 'image/png' } });
};

test('页面脚本可执行：从 DOM 取 img src，过滤 logo / 非 http 地址（脚本本身语法正确）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'chat', 'ref-image-search.js'), 'utf8');
  const m = src.match(/const JS = "([\s\S]*?)";\n/);
  assert.ok(m, '找不到页面脚本');
  const code = eval('"' + m[1] + '"');                       // 还原 JS 字符串得到页面脚本
  assert.doesNotThrow(() => new Function(code), '页面脚本必须能被解析');
  // 在假 DOM 里跑一遍
  const imgs = [
    { getAttribute: (k) => (k === 'src' ? 'https://img.example/a.jpg' : '') },
    { getAttribute: (k) => (k === 'src' ? 'https://img.example/logo.png' : '') },
    { getAttribute: (k) => (k === 'src' ? '/relative.jpg' : '') },
    { getAttribute: (k) => (k === 'data-src' ? 'https://img.example/b.webp' : '') },
  ];
  const doc = { querySelectorAll: () => imgs };
  const out = new Function('document', code)(doc);
  assert.deepEqual(JSON.parse(out), ['https://img.example/a.jpg', 'https://img.example/b.webp']);
});

test('浏览器结果是双层编码时也能取到图片地址，并下载成 data URL', async () => {
  const urls = ['https://tse1.example/a.png', 'https://tse1.example/b.png'];
  const run = async () => ({ actionLog: ['1. ✓ eval → ' + JSON.stringify(JSON.stringify(urls))] });
  const search = createRefImageSearch({ get: fakeGet, browserSearch: createBrowserImageSearch(run) });
  const out = await search('Scania R', 2);
  assert.equal(out.length, 2);
  assert.ok(out.every((x) => x.startsWith('data:image/png;base64,')));
});

test('浏览器没取到结果：返回空数组，不抛错', async () => {
  const run = async () => ({ actionLog: ['1. ✗ 超时'] });
  const search = createRefImageSearch({ get: fakeGet, browserSearch: createBrowserImageSearch(run) });
  assert.deepEqual(await search('x', 3), []);
});

test('浏览器搜索抛错时不影响 Wikimedia 结果（失败只跳过，不连坐）', async () => {
  const run = async () => { throw new Error('浏览器没启动'); };
  const search = createRefImageSearch({ get: fakeGet, browserSearch: createBrowserImageSearch(run) });
  assert.deepEqual(await search('x', 2), []);
});
