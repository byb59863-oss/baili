'use strict';
// 服务商不回 HTTP 429、只在内容里写「Request Rate Reaches Maximum Limit」时，也要当限流重试
const test = require('node:test');
const assert = require('node:assert');
process.env.TESTR_MAX_CONCURRENT = '4';
process.env.TESTR_RETRY_429 = '2';
const PL = require('../chat/provider-limiter');

test('报错文字像限流（HTTP 400 / 无状态码）：重试后成功', async () => {
  let n = 0;
  const r = await PL.run('testr', async () => {
    n++;
    if (n === 1) { const e = new Error('Request failed with status code 400'); e.response = { status: 400, headers: { 'retry-after': '0' }, data: { error: { message: 'Request Rate Reaches Maximum Limit (request_id: x)' } } }; throw e; }
    if (n === 2) { throw new Error('Request Rate Reaches Maximum Limit'); }
    return 'ok';
  });
  assert.strictEqual(r, 'ok'); assert.strictEqual(n, 3);
});

test('普通 400 错误不会被误判成限流', async () => {
  let n = 0;
  await assert.rejects(PL.run('testr', async () => { n++; const e = new Error('bad request'); e.response = { status: 400, data: { error: 'invalid json' } }; throw e; }));
  assert.strictEqual(n, 1);
});
