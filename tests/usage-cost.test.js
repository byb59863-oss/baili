 'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const UC = require('../core/usage-cost');

test('识别 DeepSeek 缓存命中和未命中字段', () => {
  assert.deepEqual(UC.cacheUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 30 }), {
    reported: true, input: 100, hit: 70, miss: 30, write: 0, hitRate: 0.7,
  });
});

test('识别 OpenAI / Qwen 的 cached_tokens，即使值为 0 也算供应商有报告', () => {
  const c = UC.cacheUsage({ prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 0 } });
  assert.equal(c.reported, true);
  assert.equal(c.hit, 0);
  assert.equal(c.miss, 80);
});

test('识别 Anthropic cache read / creation，正确还原总输入 token', () => {
  const c = UC.cacheUsage({ input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 });
  assert.deepEqual(c, { reported: true, input: 150, hit: 40, miss: 100, write: 10, hitRate: 40 / 150 });
});

test('未返回缓存字段时标记未报告，不伪造 0% 命中率', () => {
  const c = UC.cacheUsage({ prompt_tokens: 80, completion_tokens: 10 });
  assert.equal(c.reported, false);
  assert.equal(c.hitRate, null);
});

test('usage 汇总区分缓存覆盖率、命中率和未报告调用', async () => {
  const out = await UC.run(async () => {
    UC.record('deepseek', 'deepseek-chat', { prompt_tokens: 100, prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 50, completion_tokens: 5 });
    UC.record('other', 'model-x', { prompt_tokens: 80, completion_tokens: 5 });
    return UC.result();
  });
  assert.equal(out.cache.calls, 2);
  assert.equal(out.cache.reportedCalls, 1);
  assert.equal(out.cache.unreportedCalls, 1);
  assert.equal(out.cache.hit, 50);
  assert.equal(out.cache.hitRate, 0.5);
  assert.equal(out.cache.coverage, 0.5);
});
