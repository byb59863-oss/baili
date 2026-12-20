'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const create = require('../chat/chat-tool-loop');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
const script = []; const seen = [];
axios.post = async (url, payload) => {
  if (!payload.tools) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
  seen.push(payload.messages.length);
  const n = script.shift(); if (!n) throw new Error('剧本用完');
  if (n.__err) { const e = new Error(n.__err); if (n.__url) e.config = { url: n.__url }; throw e; }
  return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
};
const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
const run = create({
  makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [] }, x),
  errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
});
const notes = [];
const ctxOf = () => ({ emit: (t, d) => { if (t === 'note') notes.push(d.text); }, owner: 'u1', convKey: 'c1', developer: true, userText: '帮我查一下 foo', tag: 't', aborted: () => false, liveView: null });
const msgs = [{ role: 'user', content: '帮我查一下 foo' }];

test('上游断连：原地重试后成功（不丢进度）', async () => {
  script.length = 0; notes.length = 0;
  script.push({ __err: 'The connection closed before the model finished sending the response. The response is incomplete.' });
  script.push({ role: 'assistant', content: '好了，结果是 bar' });
  const t0 = Date.now();
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf());
  assert.match(r.content, /bar/);
  /* 单次断连由 chatOnce 内部先重试消化 */
  console.log('重试耗时', Date.now() - t0, 'ms');
});

test('重试用尽 → 存断点；再点重试 → 接上断点，不从头', async () => {
  script.length = 0; notes.length = 0; seen.length = 0;
  // 第 1 步：调一个工具（list_files）成功；之后连续 3 次断连（1 次 + 2 次原地重试）→ 抛错并存档
  script.push(tc('list_files', { depth: 1 }));
  for (let i = 0; i < 3; i++) script.push({ __err: 'socket hang up' });
  let err = null;
  try { await run('m1', 'sys', msgs, { deep: false }, ctxOf()); } catch (e) { err = e; }
  assert.ok(err, '应当抛错');
  const files = fs.existsSync(path.join(DATA, 'chat-resume')) ? fs.readdirSync(path.join(DATA, 'chat-resume')) : [];
  assert.strictEqual(files.length, 1, '应当存了 1 份断点');
  // 用户点「重试」：同一句话再来一次
  script.length = 0; notes.length = 0; seen.length = 0;
  script.push({ role: 'assistant', content: '接着做完了' });
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf());
  assert.match(r.content, /接着做完了/);
  assert.ok(notes.some((x) => /已从上次中断的地方接着做/.test(x)), notes.join('|'));
  assert.ok(seen[0] >= 4, '第一次调用就带着之前的消息（system+user+assistant工具调用+工具结果+续跑提示），实际 ' + seen[0]);
  assert.strictEqual(fs.readdirSync(path.join(DATA, 'chat-resume')).length, 0, '断点用完即删');
});

test('证书类（非过期）错误：也存断点，报错里带出问题地址，重试能接上', async () => {
  script.length = 0; notes.length = 0; seen.length = 0;
  script.push(tc('list_files', { depth: 1 }));
  script.push({ __err: 'unable to get local issuer certificate', __url: 'https://api.scnet.cn/api/llm/v1/chat/completions' });
  let err = null;
  try { await run('m1', 'sys', msgs, { deep: false }, ctxOf()); } catch (e) { err = e; }
  assert.ok(err && /issuer certificate/.test(err.message));
  assert.match(err.message, /api\.scnet\.cn/, '报错应带出问题地址：' + err.message);
  script.length = 0; notes.length = 0; seen.length = 0;
  script.push({ role: 'assistant', content: '续上了' });
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf());
  assert.match(r.content, /续上了/);
  assert.ok(notes.some((x) => /已从上次中断的地方接着做/.test(x)), notes.join('|'));
});

test('certificate has expired 按可重试的上游错误处理（对方多台后端有一台证书过期时，重试会换到好的）', () => {
  const M = require('../aegnt/aegnt-models');
  assert.strictEqual(M.classifyError(new Error('certificate has expired')), 'transient');
  const e = new Error('x'); e.code = 'CERT_HAS_EXPIRED';
  assert.strictEqual(M.classifyError(e), 'transient');
  assert.strictEqual(M.classifyError(new Error('unable to get local issuer certificate')), 'other');
});
