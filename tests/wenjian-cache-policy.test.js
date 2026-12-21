'use strict';
const test = require('node:test');
const assert = require('node:assert');
const wenjian = require('../files/wenjian');

test('HTML 预览不缓存签名页面；非 HTML 文件继续使用原缓存策略', () => {
  assert.equal(wenjian._fileCacheControl('html'), 'no-store');
  assert.equal(wenjian._fileCacheControl('image'), 'private, max-age=86400');
});

test('HTML 不使用 ETag 304 复用浏览器中的旧签名页面', () => {
  assert.equal(wenjian._canReturnNotModified('html', { headers: { 'if-none-match': '"old"' } }), false);
  assert.equal(wenjian._canReturnNotModified('html', { headers: { range: 'bytes=0-10' } }), false);
  assert.equal(wenjian._canReturnNotModified('image', { headers: { 'if-none-match': '"image"' } }), true);
});
