'use strict';
// 同一账号多窗口：实时会话按「账号 + 窗口编号」记录，互不替换、互不串
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// 没装 ws 的环境里给个假的（只要 require 得到就行，测试不建 WebSocket 连接）
const origLoad = Module._load;
Module._load = function (req, ...rest) { if (req === 'ws') return { WebSocketServer: class {}, Server: class {} }; return origLoad.call(this, req, ...rest); };
process.env.AEGNT_WINDOWS_PER_OWNER = '2';
process.env.AEGNT_LIVE_MAX = '4';
const LIVE = require('../aegnt/aegnt-live');

// 假页面：任何方法都是什么也不做的异步函数
const noop = () => Promise.resolve();
const mkPage = () => new Proxy({}, {
  get(t, k) {
    if (k === 'then') return undefined;
    if (k === 'viewport') return () => ({ width: 1280, height: 800 });
    if (k === 'url') return () => 'https://example.com/';
    if (k === 'isClosed') return () => false;
    if (k === 'on' || k === 'off' || k === 'once') return () => {};
    if (k === 'evaluate') return () => Promise.resolve('UA');
    return noop;
  },
});
const mkCtx = () => ({ on() {}, off() {}, close: noop, pages: () => [] });
const openSlot = (owner, slot) => LIVE.open({ owner, slot, developer: false, page: mkPage(), ctx: mkCtx(), vw: 1280, vh: 800, touch: false });

describe('live 多窗口', () => {
  after(async () => { await LIVE.closeAll(); Module._load = origLoad; });

  test('normSlot：不合法 / 超出上限的编号落在 1 ~ 上限之间', () => {
    assert.equal(LIVE.PER_OWNER_MAX, 2);
    assert.equal(LIVE.normSlot(undefined), 1);
    assert.equal(LIVE.normSlot('abc'), 1);
    assert.equal(LIVE.normSlot(0), 1);
    assert.equal(LIVE.normSlot(2), 2);
    assert.equal(LIVE.normSlot(9), 2);
  });

  test('同一账号开 2 个窗口：各自独立，按编号找得到，不给编号找编号最小的', async () => {
    const a = await openSlot('u1', 1), b = await openSlot('u1', 2);
    assert.ok(a && b && a.id !== b.id);
    assert.equal(a.slot, 1); assert.equal(b.slot, 2);
    assert.equal(LIVE.byOwner('u1', 1), a);
    assert.equal(LIVE.byOwner('u1', 2), b);
    assert.equal(LIVE.byOwner('u1'), a);
    assert.deepEqual(LIVE.listByOwner('u1').map((s) => s.slot), [1, 2]);
    assert.equal(LIVE.byOwner('u2'), null);
  });

  test('再开同一个编号默认复用已有窗口不关它，显式 replace 才替换', async () => {
    const before2 = LIVE.byOwner('u1', 2);
    const old1 = LIVE.byOwner('u1', 1);
    const again = await openSlot('u1', 1);
    assert.equal(again.id, old1.id, '默认不 close 已有同 slot（结账页不能被带走）');
    assert.equal(old1.closed, false);
    const new1 = await LIVE.open({ owner: 'u1', slot: 1, replace: true, developer: false, page: mkPage(), ctx: mkCtx(), vw: 1280, vh: 800, touch: false });
    assert.notEqual(new1.id, old1.id);
    assert.equal(old1.closed, true);
    assert.equal(before2.closed, false);
    assert.equal(LIVE.byOwner('u1', 2), before2);
    assert.equal(LIVE.listByOwner('u1').length, 2);
  });

  test('同站查找/深层页/保留期保护', async () => {
    const s1 = LIVE.byOwner('u1', 1);
    s1.url = 'https://example.com/checkout';
    assert.equal(LIVE.findSameSite('u1', 'https://example.com/'), s1);
    assert.equal(LIVE.findSameSite('u1', 'https://other.org/'), null);
    assert.equal(LIVE.isDeepPage('https://example.com/checkout'), true);
    assert.equal(LIVE.shouldSkipGoto('https://example.com/checkout', 'https://example.com/'), true);
    assert.equal(LIVE.shouldSkipGoto('https://example.com/', 'https://example.com/checkout'), false);
    s1.retain(30 * 60 * 1000);
    assert.equal(s1.isProtected(), true, '保留期内不淘汰');
    assert.ok(s1.retainUntil > Date.now() + 29 * 60 * 1000);
  });

  test('关掉其中一个：另一个还在；按编号找不到已关的', async () => {
    await LIVE.byOwner('u1', 2).close('ai');
    assert.equal(LIVE.byOwner('u1', 2), null);
    assert.equal(LIVE.listByOwner('u1').length, 1);
    assert.equal(LIVE.listByOwner('u1')[0].slot, 1);
  });

  test('不同账号互不影响；takeLost 按「账号#编号」分开记', async () => {
    const x = await openSlot('u2', 2);
    assert.equal(LIVE.byOwner('u2', 1), null);
    assert.equal(LIVE.byOwner('u2'), x);
    assert.equal(LIVE.listByOwner('u1').length, 1);
    await x.close('dead');
    assert.equal(LIVE.takeLost('u2', 1), null);
    assert.ok(LIVE.takeLost('u2', 2));
    assert.equal(LIVE.takeLost('u2', 2), null);
  });
});
