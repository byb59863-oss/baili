// 执行日志：工具摘要 / diff / 结果统计 / 工具心跳（聊天模式 + Aegnt 模式）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function loadChatUi() {
  const src = read('public/chat-agent.js');
  const start = src.indexOf('function toolGist(');
  const end = src.indexOf('  function gist(args) {', start);
  assert.ok(start > 0 && end > start, '摘要函数不在 chat-agent.js 里');
  const body = src.slice(start, end);
  return new Function('esc', 'gist', body + '\nreturn { toolGist: toolGist, diffHtml: diffHtml, resultMeta: resultMeta };')(
    (s) => String(s).replace(/</g, '&lt;'), () => '');
}

test('工具摘要说清在做什么（搜什么 / 读哪段 / 改哪个文件）', () => {
  const { toolGist } = loadChatUi();
  assert.match(toolGist('grep_code', { pattern: 'chatOnce' }), /搜索「chatOnce」/);
  assert.match(toolGist('read_file', { path: 'a.js', start_line: 10, end_line: 20 }), /a\.js · 第 10–20 行/);
  assert.match(toolGist('edit_file', { path: 'x.js', old_str: 'a', new_str: 'b', replace_all: true }), /x\.js · 替换全部匹配/);
  assert.match(toolGist('web_search', { query: '比亚迪 股价' }), /搜索：比亚迪 股价/);
});

test('edit_file 的 diff：红色为旧内容、绿色为新内容', () => {
  const { diffHtml } = loadChatUi();
  const h = diffHtml({ old_str: 'foo', new_str: 'bar\nbaz' });
  assert.match(h, /#ff8a8a[^>]*>- foo</);
  assert.match(h, /#8ef0a8[^>]*>\+ bar/);
  assert.match(h, /\+ baz/);
});

test('结果摘要：行数、字数，grep 给出大约匹配条数', () => {
  const { resultMeta } = loadChatUi();
  assert.match(resultMeta({ ok: true, tool: 'grep_code', preview: 'a\nb\nc' }), /返回 3 行 .* 约 3 处匹配/);
  assert.match(resultMeta({ ok: false, tool: 'run_code', preview: '报错' }), /^错误信息 1 行/);
});

test('聊天模式工具心跳 hbTool：执行期间推 tool+sec，结束后停止，并返回原结果', async () => {
  const src = read('chat/chat-tool-loop.js');
  const start = src.indexOf('function hbTool(');
  const hbTool = new Function(src.slice(start) + '\nreturn hbTool;')();
  const events = [];
  const out = await hbTool((type, data) => events.push({ type, data }), 'web_search',
    new Promise((r) => setTimeout(() => r('结果'), 2300)));
  assert.strictEqual(out, '结果');
  const beats = events.filter((e) => e.type === 'working');
  assert.ok(beats.length >= 1);
  assert.strictEqual(beats[0].data.tool, 'web_search');
  const n = events.length;
  await new Promise((r) => setTimeout(r, 2300));
  assert.strictEqual(events.length, n, '工具结束后不再心跳');
});

test('Aegnt 模式工具心跳 _timed：同样推送 tool+sec，并把结果/错误原样返回', async () => {
  const src = read('aegnt/aegnt-agent.js');
  const start = src.indexOf('async function _timed(');
  const end = src.indexOf('\n}\n', start) + 3;
  const timed = new Function(src.slice(start, end) + '\nreturn _timed;')();
  const events = [];
  const emit = (type, data) => events.push({ type, data });
  const ok = await timed('run_code', new Promise((r) => setTimeout(() => r(42), 2300)), emit);
  assert.strictEqual(ok, 42);
  assert.ok(events.some((e) => e.type === 'working' && e.data.tool === 'run_code'));
  await assert.rejects(timed('x', Promise.reject(new Error('boom')), emit), /boom/);
});
