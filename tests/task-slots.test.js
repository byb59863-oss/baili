// 2026-12-01：群聊任务和「生成插画」任务同用窗口 2，插画任务把群聊页面带走、结束时又把窗口关了
const test = require('node:test'); const assert = require('node:assert');
const { create, TTL_MS } = require('../aegnt/task-slots');

test('两个任务各拿各的窗口，同一个任务始终拿同一个', () => {
  const S = create({ maxSlot: 3 });
  assert.equal(S.lease('u', 'chat'), 2); assert.equal(S.lease('u', 'img'), 3);
  assert.equal(S.lease('u', 'chat'), 2); assert.equal(S.lease('u', 'img'), 3);
  assert.equal(S.lease('other', 'x'), 2, '别的账号互不影响');
});
test('窗口不够：返回 -1，而不是和别的任务挤同一个', () => {
  const S = create({ maxSlot: 2 });
  assert.equal(S.lease('u', 'chat'), 2); assert.equal(S.lease('u', 'img'), -1);
});
test('结束只归还自己的窗口号，别的任务不受影响', () => {
  const S = create({ maxSlot: 3 });
  S.lease('u', 'chat'); S.lease('u', 'img');
  assert.equal(S.release('u', 'img'), 3); assert.equal(S.slotOf('u', 'chat'), 2);
  assert.equal(S.release('u', 'img'), 0, '重复归还无副作用');
  assert.equal(S.lease('u', 'new'), 3, '空出来的号可以再分');
});
test('只有聊天窗口（上限 1）：沿用老逻辑返回 0；没有任务号按老逻辑给 2；租约一小时作废', () => {
  assert.equal(create({ maxSlot: 1 }).lease('u', 't'), 0);
  assert.equal(create({ maxSlot: 2 }).lease('u', ''), 2);
  let t = 1000; const S = create({ maxSlot: 2, now: () => t });
  assert.equal(S.lease('u', 'dead'), 2); assert.equal(S.lease('u', 'b'), -1);
  t += TTL_MS + 1; assert.equal(S.lease('u', 'b'), 2, '崩掉没归还的任务不会永远占着');
});


test('异步窗口申请 FIFO 排队，释放后接力分配', async () => {
  const S = create({ maxSlot: 2, waitMs: 1200, pollMs: 20 });
  assert.equal(S.lease('u', 'first'), 2);
  const waiting = S.leaseAsync('u', 'second');
  assert.equal(S.waiting('u'), 1);
  S.release('u', 'first');
  assert.equal(await waiting, 2);
  assert.equal(S.slotOf('u', 'second'), 2);
});

test('异步窗口等待可被暂停信号取消', async () => {
  const S = create({ maxSlot: 2, waitMs: 1200, pollMs: 15 });
  S.lease('u', 'holder');
  let stop = false;
  const waiting = S.leaseAsync('u', 'cancelled', { shouldStop: () => stop });
  stop = true;
  assert.equal(await waiting, -1);
  assert.equal(S.waiting('u'), 0);
  assert.equal(S.slotOf('u', 'holder'), 2);
});

test('没有实际 browser 调用前不需要申请窗口（leaseAsync 未调用时无占用）', () => {
  const S = create({ maxSlot: 3 });
  assert.equal(S.slotOf('u', 'task'), 0);
  assert.equal(S.lease('u', 'other'), 2);
});

test('adopt：同站窗口（含 slot1）租给任务复用，已被别的任务租着不抢', () => {
  const S = create({ maxSlot: 2 });
  assert.equal(S.adopt('u', 'taskA', 1), 1);
  assert.equal(S.adopt('u', 'taskB', 1), -1, '不抢别人的租约');
  assert.equal(S.lease('u', 'taskB'), 2);
  assert.equal(S.adopt('u', 'taskB', 1), -1);
  S.release('u', 'taskA');
  assert.equal(S.adopt('u', 'taskB', 1), 1, '迁移到复用窗口');
  assert.equal(S.slotOf('u', 'taskB'), 1);
  assert.equal(S.lease('u', 'taskC'), 2, '旧窗口已释放可再分');
});

test('leaseAsync 真 FIFO：先排先得，同步 lease 不插队', async () => {
  const S = create({ maxSlot: 2, waitMs: 2000, pollMs: 15 });
  S.lease('u', 'holder');
  const order = [];
  const p1 = S.leaseAsync('u', 'first').then((s) => { order.push('first:' + s); });
  const p2 = S.leaseAsync('u', 'second').then((s) => { order.push('second:' + s); });
  assert.equal(S.lease('u', 'jumper'), -1, '有人排队时同步申请不插队');
  S.release('u', 'holder');
  await p1;
  assert.deepEqual(order, ['first:2']);
  S.release('u', 'first');
  await p2;
  assert.deepEqual(order, ['first:2', 'second:2']);
});
