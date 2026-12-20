'use strict';
const test = require('node:test');
const assert = require('node:assert');
const create = require('../chat/chat-external-tools');

function mk(handler) {
  const calls = [];
  const axios = { post: async (url, body, opts) => { calls.push({ url, body, opts }); return handler(url, body, opts); } };
  const uk = {
    COMPAT: new Set(['openrouter']), BASES: { openrouter: 'https://or.test/v1' },
    PROVIDERS: { openrouter: { label: 'OpenRouter' } }, keyFor: (p) => (p === 'openrouter' ? 'k-or' : ''),
  };
  const t = create({ axios, wrapErr: (p, e) => new Error(p + e.message), uk, OPENAI_BASE: 'https://oa.test/v1', ANTHROPIC_BASE: 'https://an.test/v1', getOpenAIKey: () => 'k-oa', getAnthropicKey: () => 'k-an' });
  return { t, calls };
}
const TOOLS = [{ type: 'function', function: { name: 'list_files', description: 'd', parameters: { type: 'object', properties: { prefix: { type: 'string' } } } } }];

test('isExternal', () => {
  const { t } = mk(() => ({}));
  assert.ok(t.isExternal({ provider: 'openai' }) && t.isExternal({ provider: 'anthropic' }) && t.isExternal({ provider: 'openrouter' }));
  assert.ok(!t.isExternal({ provider: 'deepseek' }));
});

test('openai: tools sent, extra fields stripped, tool_calls returned', async () => {
  const { t, calls } = mk(() => ({ data: { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] } }));
  const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'list_files', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'x', content: 'r' }];
  const r = await t.callToolsExternal({ provider: 'openai', id: 'gpt-x' }, msgs, TOOLS, 32768, false);
  assert.strictEqual(r.message.tool_calls[0].function.name, 'list_files');
  const b = calls[0].body;
  assert.strictEqual(b.max_completion_tokens, 16384);
  assert.ok(b.tools && b.tool_choice === 'auto');
  assert.strictEqual(b.messages[2].refusal, undefined);
  assert.strictEqual(b.messages[2].content, '');
});

test('compat: max_tokens capped, no tools on last step', async () => {
  const { t, calls } = mk(() => ({ data: { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] } }));
  const r = await t.callToolsExternal({ provider: 'openrouter', id: 'm' }, [{ role: 'user', content: 'u' }], TOOLS, 32768, true);
  assert.strictEqual(r.message.content, 'ok');
  assert.strictEqual(calls[0].body.max_tokens, 8192);
  assert.strictEqual(calls[0].body.tools, undefined);
  assert.strictEqual(calls[0].opts.headers.Authorization, 'Bearer k-or');
});

test('anthropic: conversion of tool round trip', async () => {
  const { t, calls } = mk(() => ({ data: { stop_reason: 'tool_use', content: [{ type: 'text', text: '先看看' }, { type: 'tool_use', id: 'tu1', name: 'list_files', input: { prefix: 'a/' } }] } }));
  const msgs = [
    { role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'list_files', arguments: '{"prefix":"x"}' } }, { id: 'p2', type: 'function', function: { name: 'list_files', arguments: 'bad' } }] },
    { role: 'tool', tool_call_id: 'p1', content: 'R1' }, { role: 'tool', tool_call_id: 'p2', content: 'R2' },
  ];
  const r = await t.callToolsExternal({ provider: 'anthropic', id: 'claude-x' }, msgs, TOOLS, 32768, false);
  const b = calls[0].body;
  assert.strictEqual(b.system, 'SYS');
  assert.strictEqual(b.max_tokens, 8192);
  assert.deepStrictEqual(b.messages.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.strictEqual(b.messages[1].content.length, 2);
  assert.deepStrictEqual(b.messages[1].content[0].input, { prefix: 'x' });
  assert.deepStrictEqual(b.messages[1].content[1].input, {});
  assert.strictEqual(b.messages[2].content.length, 2);          // 两个 tool_result 合并在同一条 user 消息里
  assert.strictEqual(b.messages[2].content[0].type, 'tool_result');
  assert.strictEqual(b.tools[0].input_schema.type, 'object');
  assert.strictEqual(b.tool_choice.type, 'auto');
  assert.strictEqual(r.message.tool_calls[0].function.arguments, '{"prefix":"a/"}');
  assert.strictEqual(r.finish, 'tool_calls');
  assert.strictEqual(calls[0].opts.headers['x-api-key'], 'k-an');
});

test('anthropic: last step uses tool_choice none; refusal -> filtered; 400 max_tokens retry', async () => {
  let n = 0;
  const { t, calls } = mk(() => {
    n++;
    if (n === 1) { const e = new Error('bad'); e.response = { status: 400, data: { error: { message: 'max_tokens too large' } } }; throw e; }
    return { data: { stop_reason: 'end_turn', content: [{ type: 'text', text: '结论' }] } };
  });
  const r = await t.callToolsExternal({ provider: 'anthropic', id: 'c' }, [{ role: 'user', content: 'u' }], TOOLS, 100000, true);
  assert.strictEqual(calls[1].body.max_tokens, 4096);
  assert.strictEqual(calls[1].body.tool_choice.type, 'none');
  assert.strictEqual(r.message.content, '结论');
  assert.strictEqual(r.finish, 'stop');
  const { t: t2 } = mk(() => ({ data: { stop_reason: 'refusal', content: [] } }));
  await assert.rejects(() => t2.callToolsExternal({ provider: 'anthropic', id: 'c' }, [{ role: 'user', content: 'u' }], TOOLS, 10, false), (e) => e.filtered === true);
});

test('missing key gives readable error', async () => {
  const axios = { post: async () => ({}) };
  const t = create({ axios, wrapErr: (p, e) => e, uk: { COMPAT: new Set(), keyFor: () => '', BASES: {}, PROVIDERS: {} }, OPENAI_BASE: 'x', ANTHROPIC_BASE: 'y', getOpenAIKey: () => '', getAnthropicKey: () => '' });
  await assert.rejects(() => t.callToolsExternal({ provider: 'anthropic', id: 'c' }, [{ role: 'user', content: 'u' }], TOOLS, 10, false), /Claude 的 API Key/);
  await assert.rejects(() => t.callToolsExternal({ provider: 'openai', id: 'c' }, [{ role: 'user', content: 'u' }], TOOLS, 10, false), /OpenAI|GPT/);
});
