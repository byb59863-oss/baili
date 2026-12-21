'use strict';
// 对话档案：被打断的一轮做完的步骤、上传的文件、工具的完整返回，下一轮都读得到，模型不用重做。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const create = require('../chat/chat-tool-loop');
const convmem = require('../chat/convmem');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'convmem-'));
const seen = [];          // 每次调模型时看到的 system 提示 + 工具名
const script = [];
const realPost = axios.post;
axios.post = async (url, payload) => {
  if (!payload.tools) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
  seen.push({ sys: (payload.messages[0] || {}).content || '', tools: payload.tools.map((t) => t.function.name), msgs: payload.messages });
  const n = script.shift(); if (!n) throw new Error('剧本用完');
  return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
};
test.before(async () => { await convmem.init(TMP); });   // init 是 async：等它真正建好目录
test.after(() => { axios.post = realPost; fs.rmSync(TMP, { recursive: true, force: true }); });

const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
const BIG = 'X'.repeat(20000);   // 比 summarizeObservation 会留的长，验证完整返回确实存了
const fakeCore = Object.assign({}, core, {
  buildTools: () => [{ type: 'function', function: { name: 'browser', description: 'b', parameters: { type: 'object', properties: {} } } }],
  executeTool: async (deps, key, name, args, userText, emit, state) => {
    state.artifacts.push({ type: 'html', filename: 'draft.html', content: '<html>谷歌账号稿</html>' });
    return JSON.stringify({ ok: true, body: '评分 9 分，结论：可以发。' + BIG });
  },
});
const run = create({
  makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [], allAegntToolMeta: () => [], extractAegntTaskSpec: () => ({}) }, x),
  errMsg: (e) => e.message, CHAT_TOOL_STEPS: Infinity, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: fakeCore, DATA_DIR: TMP,
});
const ctx = (over) => Object.assign({ emit() {}, owner: 'u1', developer: true, tag: 't', aborted: () => false, liveView: null, convKey: 'conv1', turnRef: {} }, over);

test('场景：第1轮做了一步后被打断 → 第2轮看得到、读得到', async () => {
  script.length = 0; seen.length = 0;
  let calls = 0;
  script.push(tc('browser', { url: 'https://copilot.microsoft.com/', note: '评分' }));
  const c1 = ctx({ userText: '去微软 AI 评分，9 分才发', aborted: () => ++calls > 1 });   // 第一次检查放行（开始第 1 步），之后视为用户点了停止
  const r1 = await run('m1', 'sys', [{ role: 'user', content: '去微软 AI 评分，9 分才发' }], { deep: false }, c1);
  assert.strictEqual(r1.aborted, true, '第 1 轮应该是被打断返回');

  // 第 2 轮：用户追问「你不是做好了吗」
  script.length = 0; seen.length = 0;
  script.push(tc('recall_conversation', { action: 'step', turn: 1, step: 1 }));
  script.push({ role: 'assistant', content: '上一轮已经拿到 9 分结果，直接发。' });
  const r2 = await run('m1', 'sys', [{ role: 'user', content: '刚才你不是做好了吗你为什么又要重新做' }], { deep: false }, ctx({ userText: '刚才你不是做好了吗你为什么又要重新做' }));
  assert.match(r2.content, /9 分/);
  const first = seen[0];
  assert.ok(first.tools.includes('recall_conversation'), '第 2 轮要有 recall 工具');
  const prompt = first.msgs.filter((m) => m.role === 'user').at(-1).content;
  assert.match(prompt, /第1轮［被打断］/, '目录里要标出第 1 轮被打断');
  assert.match(prompt, /browser/, '目录里要有第 1 轮用过的工具');
  assert.match(prompt, /评分 9 分/, '被打断那一轮最后几步的结果要直接带在提示里');
  // recall 读回的是完整返回（不是被压缩的摘要）
  const toolMsg = seen[1].msgs.filter((m) => m.role === 'tool').pop();
  assert.ok(toolMsg.content.includes('评分 9 分') && toolMsg.content.length > 11000, 'recall step 应返回完整内容，实际长度 ' + toolMsg.content.length);

  // 第 1 轮产物（网页稿）也存了
  const mem = convmem.open('u1', 'conv1');
  assert.match(await mem.recall({ action: 'file' }), /draft\.html/);
  assert.match(await mem.recall({ action: 'file', name: 'draft' }), /谷歌账号稿/);
  assert.match(await mem.recall({ action: 'search', query: '9 分才发' }), /第1轮 用户消息/);
  assert.match(await mem.recall({ action: 'turn', turn: 1 }), /状态=interrupted/);
});

test('上传的文件内容单独存档，后面的轮次还能按名字读', async () => {
  script.length = 0; seen.length = 0;
  const text = '帮我看看\n\n【附件：notes.txt】\n第一行机密内容 ABC123\n【附件结束：notes.txt】';
  script.push({ role: 'assistant', content: '收到' });
  await run('m1', 'sys', [{ role: 'user', content: text }], { deep: false }, ctx({ userText: text, convKey: 'conv2' }));
  const mem = convmem.open('u1', 'conv2');
  assert.match(await mem.recall({ action: 'turn', turn: 1 }), /已存档为 t1-upload-notes\.txt/);
  assert.doesNotMatch(await mem.recall({ action: 'turn', turn: 1 }), /ABC123/, '用户消息里只留说明，正文在文件里');
  assert.match(await mem.recall({ action: 'file', name: 'notes' }), /ABC123/);
});

test('账号隔离 + 编号净化 + 临时编号并入正式编号', async () => {
  assert.strictEqual(await convmem.open('u2', 'conv1').recall({ action: 'index' }), '档案是空的（这是对话的第一轮）。', '别的账号读不到 u1 的档案');
  assert.strictEqual(convmem.open('u1', '../../etc'), null, '非法编号不允许');
  const a = convmem.open('u3', 'ktmp1');
  await a.beginTurn({ user: 'hello' }); await a.endTurn(1, { status: 'done', final: 'hi' });
  assert.strictEqual(await convmem.resolveKey('u3', 'abc123def456', 'ktmp1'), 'abc123def456');
  const b = convmem.open('u3', 'abc123def456');
  assert.match(await b.recall({ action: 'index' }), /hello/, '临时档案应并入正式编号');
});

test('读文件不能跳出对话目录', async () => {
  const mem = convmem.open('u1', 'conv1');
  assert.doesNotMatch(await mem.recall({ action: 'file', name: '../../../../etc/passwd' }), /root:/);
});
