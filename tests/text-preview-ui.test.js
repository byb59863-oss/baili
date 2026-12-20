'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ui = fs.readFileSync(path.join(__dirname, '../public/wenjian-ui.js'), 'utf8');
const backend = fs.readFileSync(path.join(__dirname, '../files/wenjian.js'), 'utf8');

test('文件页把 Markdown/TXT 及常见文本源码识别为可预览文件', () => {
  assert.match(ui, /TEXT_PREVIEW_EXTS = new Set\(\['txt','md','markdown'/);
  assert.match(ui, /'mdtxt','mdown','adoc','diff','patch','ipynb'/);
  assert.match(ui, /if \(it\.kind === 'html' \|\| it\.kind === 'image' \|\| it\.kind === 'video' \|\| isTextFile\(it\)\) openItem\(it\)/);
});

test('文本预览走登录态 /peek 接口，并且 Markdown 内容先转义再渲染', () => {
  assert.match(ui, /api\('\/api\/wenjian\/peek\?id='/);
  assert.match(ui, /function renderMarkdown\(source\)/);
  assert.match(ui, /let s = esc\(raw\)/);
  assert.match(ui, /article\.innerHTML = ''/);
  assert.match(ui, /'mdtxt','mdown'\]\.includes\(ext\)/);
  assert.match(backend, /route === '\/peek'/);
  assert.match(backend, /mode: 'text', text: decodeText\(buf\)/);
});
