'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baili-model-capabilities-'));
process.env.MODEL_CAPABILITIES_FILE = path.join(tmp, 'caps.json');
const caps = require('../chat/model-capabilities');
const catalog = require('../account/modelcatalog');
const limiter = require('../chat/provider-limiter');

test('normalize common provider catalog context/output and rate fields', () => {
  const got = caps.normalizeModel({
    id: 'vendor-model', context_length: '128k', max_completion_tokens: '16k',
    requests_per_minute: 120, tokens_per_minute: '300k'
  });
  assert.deepEqual(got, { contextTokens: 128000, maxOutputTokens: 16000, rpm: 120, tpm: 300000 });
});

test('normalize OpenRouter-style nested provider limits', () => {
  assert.deepEqual(caps.normalizeModel({ top_provider: { context_length: 200000, max_completion_tokens: 12000 } }), {
    contextTokens: 200000, maxOutputTokens: 12000, rpm: null, tpm: null
  });
});

test('normalize Gemini camelCase token metadata', () => {
  assert.deepEqual(caps.normalizeModel({ inputTokenLimit: 1000000, outputTokenLimit: 8192 }), {
    contextTokens: 1000000, maxOutputTokens: 8192, rpm: null, tpm: null
  });
});

test('model catalog preserves context and max output metadata', () => {
  const rows = catalog.build([{ id: 'qwen3-235b-a22b', context_length: 256000, max_output_tokens: 32768 }]);
  const row = rows.find(x => x.id === 'qwen3-235b-a22b');
  assert.ok(row);
  assert.equal(row.contextTokens, 256000);
  assert.equal(row.maxOutputTokens, 32768);
});

test('OpenAI-style RPM/TPM headers are recorded per API key, without storing raw keys', () => {
  const keyA = 'test-keyA-do-not-store';
  const keyB = 'test-keyB-do-not-store';
  caps.recordResponse('openai', 'gpt-test', { headers: {
    'x-ratelimit-limit-requests': '500', 'x-ratelimit-limit-tokens': '300000'
  } }, keyA);
  caps.recordResponse('openai', 'gpt-test', { headers: {
    'x-ratelimit-limit-requests': '100', 'x-ratelimit-limit-tokens': '50000'
  } }, keyB);
  assert.equal(caps.get('openai', 'gpt-test', keyA).rpm, 500);
  assert.equal(caps.get('openai', 'gpt-test', keyA).tpm, 300000);
  assert.equal(caps.get('openai', 'gpt-test', keyB).rpm, 100);
  const text = fs.readFileSync(process.env.MODEL_CAPABILITIES_FILE, 'utf8');
  assert.equal(text.includes(keyA), false);
  assert.equal(text.includes(keyB), false);
});

test('unknown model values are not fabricated when API returns no metadata or headers', () => {
  assert.deepEqual(caps.normalizeModel({ id: 'model-without-limits' }), {
    contextTokens: null, maxOutputTokens: null, rpm: null, tpm: null
  });
  assert.equal(caps.recordResponse('provider', 'model', { headers: {} }, 'key'), false);
});

test('Anthropic input/output token limits stay separate', () => {
  caps.recordResponse('anthropic', 'claude-test', { headers: {
    'anthropic-ratelimit-requests-limit': '50',
    'anthropic-ratelimit-input-tokens-limit': '40000',
    'anthropic-ratelimit-output-tokens-limit': '8000'
  } }, 'anthropic-key');
  const got = caps.get('anthropic', 'claude-test', 'anthropic-key');
  assert.equal(got.rpm, 50);
  assert.equal(got.itpm, 40000);
  assert.equal(got.otpm, 8000);
  assert.equal(got.tpm, undefined);
});

test('failed concurrency probe does not erase last verified safe value', () => {
  caps.recordConcurrency('scnet', 'SCNet-Test', 'key-1', { limit: 8, safe: 6, capped: false });
  caps.recordConcurrency('scnet', 'SCNet-Test', 'key-1', { error: 'temporary timeout' });
  const got = caps.get('scnet', 'SCNet-Test', 'key-1');
  assert.equal(got.concurrency, 6);
  assert.equal(got.concurrencyError, 'temporary timeout');
  assert.equal(caps.learnedConcurrency('scnet', 'SCNet-Test'), 6);
});

test('measured concurrency informs the provider limiter', () => {
  caps.recordConcurrency('capacitytest', 'model-1', 'key-1', { limit: 5, safe: 4 });
  assert.equal(limiter.capOf('capacitytest', 'model-1'), 4);
  assert.equal(limiter.hasLimit('capacitytest', 'model-1'), true);
});

test('concurrency aggregation uses the most conservative recent safe value', () => {
  caps.recordConcurrency('sharedprovider', 'shared-model', 'key-high', { limit: 12, safe: 9 });
  caps.recordConcurrency('sharedprovider', 'shared-model', 'key-low', { limit: 4, safe: 3 });
  assert.equal(caps.learnedConcurrency('sharedprovider', 'shared-model'), 3);
});

test('rate header observations from another key do not change this key scoped view', () => {
  caps.recordResponse('kimi', 'kimi-test', { headers: { 'x-ratelimit-limit-requests': '30' } }, 'key-x');
  caps.recordResponse('kimi', 'kimi-test', { headers: { 'x-ratelimit-limit-requests': '5' } }, 'key-y');
  assert.equal(caps.get('kimi', 'kimi-test', 'key-x').rpm, 30);
  assert.equal(caps.get('kimi', 'kimi-test', 'key-y').rpm, 5);
});
