'use strict';
// 限流器：高优先（普通聊天）不被批量请求（3D 分部件并发写作）挤在后面
const test = require('node:test');
const assert = require('node:assert');
process.env.TESTP_MAX_CONCURRENT = '4';
process.env.TESTP_RETRY_429 = '0';
const PL = require('../chat/provider-limiter');

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const tick = () => new Promise((r) => setImmediate(r));

test('批量请求最多占 cur - 预留名额，聊天请求马上就能跑', async () => {
  const g = gate(); let running = 0, maxLow = 0;
  const lows = Array.from({ length: 10 }, () => PL.run('testp', async () => { running++; maxLow = Math.max(maxLow, running); await g.p; running--; }, { low: true }));
  await tick();
  assert.strictEqual(maxLow, 3, '上限 4、预留 1：批量最多同时 3 个');
  let chatRan = false;
  const chat = PL.run('testp', async () => { chatRan = true; });
  await tick();
  assert.strictEqual(chatRan, true, '聊天请求不用排队');
  await chat; g.open(); await Promise.all(lows);
  assert.strictEqual(PL.queued('testp'), 0);
});

test('名额满了以后，高优先排队者先于批量排队者', async () => {
  const g = gate(); const order = [];
  const hold = Array.from({ length: 4 }, () => PL.run('testp', () => g.p));   // 4 个高优先占满
  const low = PL.run('testp', async () => { order.push('low'); }, { low: true });
  const hi = PL.run('testp', async () => { order.push('hi'); });
  await tick(); assert.strictEqual(order.length, 0);
  g.open(); await Promise.all(hold.concat([low, hi]));
  assert.deepStrictEqual(order, ['hi', 'low']);
});

test('批量请求全部排完不会卡死（交接名额不丢）', async () => {
  let done = 0;
  await Promise.all(Array.from({ length: 30 }, () => PL.run('testp', async () => { await tick(); done++; }, { low: true })));
  assert.strictEqual(done, 30);
  assert.strictEqual(PL._state('testp').active, 0);
});

test('上限未知的模型撞到 429：用当时实际在跑的路数当上限降下来，不再一直是无限', async () => {
  const err429 = () => Object.assign(new Error('x'), { response: { status: 429 } });
  assert.strictEqual(PL.hasLimit('unkprov', 'm1'), false, '没探测没配置 = 未知');
  const g = gate(); const hold = Array.from({ length: 6 }, () => PL.run('unkprov', () => g.p, { model: 'm1' }));
  await tick();
  await assert.rejects(PL.run('unkprov', async () => { throw err429(); }, { model: 'm1' }));
  assert.strictEqual(PL.hasLimit('unkprov', 'm1'), true, '撞过 429 后变成已知上限');
  const cap = PL.currentCap('unkprov', 'm1');
  assert.ok(Number.isFinite(cap) && cap >= 2 && cap <= 7, '上限是有限值：' + cap);
  g.open(); await Promise.all(hold);
});


test('取消排队中的模型请求会立即移出队列，不会在稍后拿到名额后执行', async () => {
  process.env.TESTABORT_MAX_CONCURRENT = '1';
  const g = gate(); let secondRan = false;
  const first = PL.run('testabort', () => g.p);
  await tick();
  const ctl = new AbortController();
  const second = PL.run('testabort', async () => { secondRan = true; }, { signal: ctl.signal });
  await tick();
  assert.equal(PL.queued('testabort'), 1);
  ctl.abort();
  await assert.rejects(second, (e) => e && e.code === 'ERR_CANCELED');
  assert.equal(PL.queued('testabort'), 0);
  g.open(); await first;
  await tick();
  assert.equal(secondRan, false);
  assert.equal(PL._state('testabort').active, 0);
});

test('请求在 RPM 等待期间取消时不会继续睡眠到窗口结束或发送请求', async () => {
  process.env.TESTRPM_RPM = '1';
  let count = 0;
  await PL.run('testrpm', async () => { count++; });
  const ctl = new AbortController();
  const pending = PL.run('testrpm', async () => { count++; }, { signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 20));
  ctl.abort();
  await assert.rejects(pending, (e) => e && e.code === 'ERR_CANCELED');
  assert.equal(count, 1);
  assert.equal(PL._state('testrpm').active, 0);
  assert.equal(PL._state('testrpm').rpmWaiting, 0);
});
