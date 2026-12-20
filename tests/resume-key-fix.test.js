// 回归：第一次发送时只有临时编号（convKey），失败后对话有了正式编号（convId）、重试时服务器解析出的 convKey 变了，
// 断点也必须能接上（断点键用客户端稳定的 convKeyRaw）。
'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const create = require('../chat/chat-tool-loop');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-key-'));
const script = []; const seen = [];
axios.post = async (url, payload) => {
  if (!payload.tools) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
  seen.push(payload.messages.length);
  const n = script.shift(); if (!n) throw new Error('剧本用完');
  if (n.__err) throw new Error(n.__err);
  return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
};
const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
const run = create({
  makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [] }, x),
  errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
});
const notes = [];
// convKey 是服务器解析后的编号（临时 → 正式）；convKeyRaw 是客户端原样传来的稳定编号
const ctxOf = (convKey) => ({ emit: (t, d) => { if (t === 'note') notes.push(d.text); }, owner: 'u1', convKey, convKeyRaw: 'kSTABLE', developer: true, userText: '打开谷歌邮箱', tag: 't', aborted: () => false, liveView: null });
const msgs = [{ role: 'user', content: '打开谷歌邮箱' }];

test('失败后对话有了正式编号，重试仍能接上断点（不从头做）', async () => {
  script.length = 0; notes.length = 0; seen.length = 0;
  script.push(tc('list_files', { depth: 1 }));
  for (let i = 0; i < 3; i++) script.push({ __err: 'socket hang up' });
  let err = null;
  try { await run('m1', 'sys', msgs, { deep: false }, ctxOf('tmp-key-1')); } catch (e) { err = e; }
  assert.ok(err, '应当抛错');
  assert.strictEqual(fs.readdirSync(path.join(DATA, 'chat-resume')).length, 1, '应当存了 1 份断点');
  // 重试：这时服务器解析出的 convKey 已经变成正式编号
  script.length = 0; notes.length = 0; seen.length = 0;
  script.push({ role: 'assistant', content: '接着做完了' });
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf('real-conv-id-9'));
  assert.match(r.content, /接着做完了/);
  assert.ok(notes.some((x) => /已从上次中断的地方接着做/.test(x)), '应当接上断点：' + notes.join('|'));
});

test('不同的话不会接到别人的断点上', async () => {
  script.length = 0; notes.length = 0;
  script.push({ role: 'assistant', content: '新任务' });
  const other = Object.assign(ctxOf('x'), { userText: '完全不同的一句话' });
  const r = await run('m1', 'sys', [{ role: 'user', content: '完全不同的一句话' }], { deep: false }, other);
  assert.match(r.content, /新任务/);
  assert.ok(!notes.some((x) => /接着做/.test(x)));
});
