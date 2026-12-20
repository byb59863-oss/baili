'use strict';
// 流式：OpenAI 兼容接口逐段收正文 + 工具调用分片拼装 + 参数不认时退回普通请求
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const core = require('../aegnt/aegnt-agent');

function serve(handler) {
  return new Promise((resolve) => { const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => handler(JSON.parse(b), res)); }); srv.listen(0, () => resolve(srv)); });
}
const mkDeps = (port) => ({ MODELS: { k: { id: 'm', provider: 'deepseek', label: 'T' } }, DEEPSEEK_BASE: 'http://127.0.0.1:' + port, DEEPSEEK_API_KEY: 'x', errMsg: (e) => e.message, pinKey: 'k' });
const sse = (res, arr) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); arr.forEach((o) => res.write('data: ' + JSON.stringify(o) + '\n\n')); res.end('data: [DONE]\n\n'); };

test('流式：正文逐段回调，最终内容完整', async () => {
  const srv = await serve((p, res) => { assert.strictEqual(p.stream, true); sse(res, [{ choices: [{ delta: { content: '你' } }] }, { choices: [{ delta: { content: '好' } }] }, { choices: [{ finish_reason: 'stop', delta: {} }] }]); });
  const got = [];
  const r = await core.chatOnce(mkDeps(srv.address().port), 'k', [{ role: 'user', content: 'hi' }], undefined, 'low', 50, undefined, { onDelta: (t) => got.push(t) });
  srv.close();
  assert.strictEqual(r.message.content, '你好'); assert.deepStrictEqual(got, ['你', '好']);
});

test('流式：工具调用参数分片拼装', async () => {
  const srv = await serve((p, res) => sse(res, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'web_search', arguments: '{"que' } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }] } }] }, { choices: [{ finish_reason: 'tool_calls', delta: {} }] }]));
  const r = await core.chatOnce(mkDeps(srv.address().port), 'k', [{ role: 'user', content: 'hi' }], [{ type: 'function', function: { name: 'web_search', parameters: {} } }], 'low', 50);
  srv.close();
  assert.strictEqual(r.message.tool_calls[0].function.arguments, '{"query":"x"}');
});

test('stream_options 被拒（400）：去掉它再流式重试', async () => {
  const srv = await serve((p, res) => { if (p.stream_options) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'bad stream_options' } })); } sse(res, [{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ finish_reason: 'stop', delta: {} }] }]); });
  const r = await core.chatOnce(mkDeps(srv.address().port), 'k', [{ role: 'user', content: 'hi' }], undefined, 'low', 50);
  srv.close(); assert.strictEqual(r.message.content, 'ok');
});

test('网关 200 + 错误体：报错而不是当成空回复', async () => {
  const srv = await serve((p, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'boom' })); });
  await assert.rejects(() => core.chatOnce(mkDeps(srv.address().port), 'k', [{ role: 'user', content: 'hi' }], undefined, 'low', 50));
  srv.close();
});

