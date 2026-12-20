'use strict';
process.env.AEGNT_GOAL = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
// 聊天页用的是 chat/chat-tool-loop.js（不是 runAgent）：目标没达成时，文字收尾 / 假证据都必须被拦住，真证据放行，用户点停止能停。
const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const create = require('../chat/chat-tool-loop');

const script = [];
const realPost = axios.post;
axios.post = async (url, payload) => {
  const sys = (payload.messages[0] || {}).content || '';
  if (!payload.tools) {
    const last = String(payload.messages[payload.messages.length - 1].content || '');
    if (/目标合同解析员/.test(sys)) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"until_done":true,"goal":"闲鱼卖出一单","done_when":["订单页出现第一笔真实成交订单"],"report_when":"出单后","free_hands":""}' } }] } };
    if (/目标核对员/.test(sys)) return { data: { choices: [{ finish_reason: 'stop', message: { content: /order-1001/.test(last) ? '{"met":true,"reason":"ok"}' : '{"met":false,"reason":"发布≠出单"}' } }] } };
    return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
  }
  const n = script.shift(); if (!n) throw new Error('剧本用完');
  return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
};
test.after(() => { axios.post = realPost; });

const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
const run = create({
  makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [], allAegntToolMeta: () => [], extractAegntTaskSpec: () => ({}) }, x),
  errMsg: (e) => e.message, CHAT_TOOL_STEPS: Infinity, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core,
});
const userText = '任务：打开闲鱼帮我运营，你自由发挥\n目标：卖出一单';
const ctxOf = (aborted) => ({ emit() {}, owner: 'u', developer: true, userText, tag: 't', aborted, liveView: null });

test('聊天循环：文字收尾和假证据被拦，真证据放行', async () => {
  script.length = 0;
  script.push({ role: 'assistant', content: '这一部分我做不了，你扫一下吧。' });
  script.push({ role: 'assistant', content: '你扫完码告诉我一声。' });
  script.push(tc('goal_done', { evidence: '商品已填好，等你扫码发布', report: '好了' }));
  script.push(tc('goal_wait', { seconds: 5, memo: '等咨询' }));
  script.push(tc('goal_done', { evidence: '订单页看到 order-1001 订单号，已付款 38 元', report: '出单了 order-1001' }));
  const r = await run('m1', 'sys', [{ role: 'user', content: userText }], { deep: false }, ctxOf(() => false));
  assert.strictEqual(r.content, '出单了 order-1001');
  assert.strictEqual(script.length, 0);
});

test('聊天循环：目标任务里用户点停止能停', async () => {
  script.length = 0; for (let i = 0; i < 50; i++) script.push({ role: 'assistant', content: '我先说一句' });
  let stop = false; setTimeout(() => { stop = true; }, 800);
  const r = await run('m1', 'sys', [{ role: 'user', content: userText }], { deep: false }, ctxOf(() => stop));
  assert.strictEqual(r.aborted, true);
});
