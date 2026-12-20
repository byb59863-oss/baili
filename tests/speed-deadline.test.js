'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { raceDeadline, withTimeoutMs } = require('../core/deadline');

const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

test('raceDeadline: 超时返回 fallback，不等慢调用', async () => {
  const t0 = Date.now();
  const r = await raceDeadline(sleep(2000, 'slow'), 50, 'fb');
  assert.strictEqual(r, 'fb');
  assert.ok(Date.now() - t0 < 500);
});
test('raceDeadline: 按时返回原值；出错返回 fallback；ms=0 不设上限', async () => {
  assert.strictEqual(await raceDeadline(sleep(10, 'ok'), 500, 'fb'), 'ok');
  assert.strictEqual(await raceDeadline(Promise.reject(new Error('x')), 500, 'fb'), 'fb');
  assert.strictEqual(await raceDeadline(sleep(30, 'ok'), 0, 'fb'), 'ok');
});
test('withTimeoutMs: 超时抛错；成功后不残留定时器', async () => {
  await assert.rejects(withTimeoutMs(sleep(1000), 30, () => new Error('超时')), /超时/);
  const before = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  await withTimeoutMs(Promise.resolve(1), 60000);
  const after = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  assert.ok(after <= before, '定时器应已清除');
});

test('agent-policy: 重工具并行只在 heavy=true 时生效（聊天循环默认不开）', () => {
  const AP = require('../aegnt/agent-policy');
  const eff = (n) => (['generate_image', 'browser'].includes(n) ? 'write' : 'read');
  const calls = ['web_search', 'generate_image', 'generate_image', 'browser', 'web_search']
    .map((name, i) => ({ id: 'c' + i, function: { name } }));
  assert.deepStrictEqual(AP.pickParallelReadIndices(calls, 8, eff), [0]);
  assert.deepStrictEqual(AP.pickParallelReadIndices(calls, 8, eff, { heavy: true }), [0, 1, 2]);
});
