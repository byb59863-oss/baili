'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { callToolModel, canUseChatTools } = require('../chat/chat-model-call');

test('GPT / Claude / compatible models use external tool adapter, including final no-tools turn', async () => {
  const calls = [];
  const externalTools = {
    isExternal: (m) => ['openai', 'anthropic', 'openrouter'].includes(m.provider),
    callToolsExternal: async (...args) => { calls.push(args); return { message: { role: 'assistant', content: 'ok' }, finish: 'stop' }; },
  };
  const core = { chatOnce: async () => { throw new Error('must not use the internal adapter'); } };
  const model = { provider: 'openai', id: 'gpt-test' };
  const messages = [{ role: 'user', content: 'hi' }];
  const tools = [{ type: 'function', function: { name: 'do_it', parameters: { type: 'object' } } }];
  const result = await callToolModel({ externalTools, aegntAgentCore: core, deps: { MODELS: { chosen: model } }, key: 'chosen', messages, tools, maxTokens: 4000, noTools: true });
  assert.equal(result.message.content, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], model);
  assert.equal(calls[0][2], tools);
  assert.equal(calls[0][4], true);
});

test('native providers still use aegntAgentCore.chatOnce and keep tools before final turn', async () => {
  let args;
  const core = { chatOnce: async (...x) => { args = x; return { message: { content: 'native' } }; } };
  await callToolModel({ externalTools: { isExternal: () => false }, aegntAgentCore: core, deps: { MODELS: { k: { provider: 'deepseek' } } }, key: 'k', messages: [], tools: ['t'], effort: 'high', maxTokens: 2000, noTools: false });
  assert.equal(args[3][0], 't');
  await callToolModel({ externalTools: { isExternal: () => false }, aegntAgentCore: core, deps: { MODELS: { k: { provider: 'deepseek' } } }, key: 'k', messages: [], tools: ['t'], effort: 'high', maxTokens: 2000, noTools: true });
  assert.equal(args[3], undefined);
});

test('tool capability is available to chat-capable providers, but not image-only WANX', () => {
  const ext = { isExternal: (m) => ['openai', 'anthropic', 'openrouter'].includes(m.provider) };
  for (const provider of ['deepseek', 'gemini', 'zhipu', 'openai', 'anthropic', 'openrouter']) assert.equal(canUseChatTools({ provider }, ext), true);
  assert.equal(canUseChatTools({ provider: 'wanx' }, ext), false);
  assert.equal(canUseChatTools(null, ext), false);
});


test('外部模型适配器继承任务 AbortSignal，并记录可关联的模型生命周期', async () => {
  const ctl = new AbortController();
  const events = [];
  let adapterOpts;
  const externalTools = {
    isExternal: () => true,
    callToolsExternal: async (...args) => {
      adapterOpts = args[5];
      return { message: { role: 'assistant', content: 'ok' }, finish: 'stop', usage: { total_tokens: 12 } };
    },
  };
  await callToolModel({
    externalTools,
    aegntAgentCore: { chatOnce: async () => { throw new Error('wrong path'); } },
    deps: { MODELS: { selected: { provider: 'openai', id: 'gpt-test', label: 'GPT Test' } } },
    key: 'selected', messages: [], tools: [], maxTokens: 1024,
    copts: { signal: ctl.signal, onLifecycle: (type, detail) => events.push({ type, detail }) },
  });
  assert.equal(adapterOpts.signal, ctl.signal);
  assert.deepEqual(events.map((x) => x.type), ['model_start', 'model_done']);
  assert.ok(events[0].detail.callId);
  assert.equal(events[0].detail.callId, events[1].detail.callId);
  assert.equal(events[1].detail.usage.total_tokens, 12);
});
