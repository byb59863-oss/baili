'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { raceSearch, createSearchCache } = require('../chat/search-race');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 假的搜索源：ms 毫秒后返回 result（Error 则抛出）；started 记录是否被启动过
function src(name, ms, result, extra) {
  const s = Object.assign({ name, started: 0 }, extra);
  s.run = async () => { s.started++; await sleep(ms); if (result instanceof Error) throw result; return result; };
  return s;
}

describe('raceSearch：对冲着跑，谁先出结果用谁', () => {
  test('第一个源很快出结果：后面的源根本不会启动（不白用额度）', async () => {
    const a = src('A', 10, '结果A');
    const b = src('B', 10, '结果B', { hedgeMs: 100 });
    const r = await raceSearch([a, b]);
    assert.equal(r.source, 'A'); assert.equal(r.text, '结果A');
    await sleep(150);   // 过了 B 的对冲时间也不该启动
    assert.equal(b.started, 0);
  });

  test('第一个源很慢：到了对冲时间第二个源上场，先到先得', async () => {
    const a = src('A', 600, '慢A');
    const b = src('B', 20, '快B', { hedgeMs: 50 });
    const t0 = Date.now();
    const r = await raceSearch([a, b]);
    assert.equal(r.source, 'B');
    assert.ok(Date.now() - t0 < 300, '应在 ~70ms 返回，而不是等 A 的 600ms');
  });

  test('第一个源直接报错：下一个立刻上，不等对冲时间', async () => {
    const a = src('A', 5, new Error('boom'));
    const b = src('B', 10, '结果B', { hedgeMs: 5000 });
    const t0 = Date.now();
    const r = await raceSearch([a, b]);
    assert.equal(r.source, 'B');
    assert.ok(Date.now() - t0 < 300);
  });

  test('空结果也算失败，立刻换下一个（以前智谱返回「没搜到」就直接收工了）', async () => {
    const a = src('A', 5, '没有搜到相关结果。');
    const b = src('B', 5, '有内容', { hedgeMs: 5000 });
    const r = await raceSearch([a, b]);
    assert.equal(r.source, 'B');
  });

  test('hedgeMs = Infinity 的源（无头浏览器）：前面成功就绝不启动；前面全失败才启动', async () => {
    const heavy1 = src('浏览器', 5, '浏览器结果', { hedgeMs: Infinity });
    const ok = await raceSearch([src('A', 5, 'A结果'), src('B', 5, new Error('x'), { hedgeMs: 10 }), heavy1]);
    assert.equal(ok.source, 'A'); await sleep(50); assert.equal(heavy1.started, 0);

    const heavy2 = src('浏览器', 5, '浏览器结果', { hedgeMs: Infinity });
    const r = await raceSearch([src('A', 5, new Error('a挂了')), src('B', 5, new Error('b挂了'), { hedgeMs: 10 }), heavy2]);
    assert.equal(r.source, '浏览器'); assert.equal(heavy2.started, 1);
  });

  test('源挂住不返回：单源超时算失败，后面的源接上', async () => {
    const hang = { name: '挂住', timeoutMs: 40, run: () => new Promise(() => {}) };
    const r = await raceSearch([hang, src('B', 5, '结果B', { hedgeMs: Infinity })]);
    assert.equal(r.source, 'B');
  });

  test('hedgeMs 为 0 / 不写：和第一个同时开跑', async () => {
    const a = src('A', 80, 'A'), b = src('B', 10, 'B'), c = src('C', 10, 'C', { hedgeMs: 0 });
    const r = await raceSearch([a, b, c]);
    assert.equal(a.started + b.started + c.started, 3);
    assert.ok(['B', 'C'].includes(r.source));
  });

  test('run 同步抛错也算失败，不会让整个搜索崩掉', async () => {
    const bad = { name: '同步炸', run: () => { throw new Error('sync boom'); } };
    const r = await raceSearch([bad, src('B', 5, 'ok', { hedgeMs: 1000 })]);
    assert.equal(r.source, 'B');
  });

  test('全部失败：报错里带每个源的原因；全是「没结果」时 allEmpty = true', async () => {
    await assert.rejects(raceSearch([src('A', 5, new Error('额度用完')), src('B', 5, new Error('401'), { hedgeMs: 10 })]),
      (e) => /搜索全部失败/.test(e.message) && /A：额度用完/.test(e.message) && /B：401/.test(e.message) && e.allEmpty === false);
    await assert.rejects(raceSearch([src('A', 5, ''), src('B', 5, '没有搜到相关结果。', { hedgeMs: 10 })]),
      (e) => e.allEmpty === true);
  });

  test('没有任何搜索源：直接报错', async () => {
    await assert.rejects(raceSearch([]), /没有可用的搜索源/);
  });

  test('onStart / onFail 回调被调用，回调自己出错不影响搜索', async () => {
    const started = [], failed = [];
    const r = await raceSearch([src('A', 5, new Error('x')), src('B', 5, 'ok', { hedgeMs: 1000 })], {
      onStart: (n) => { started.push(n); throw new Error('日志炸了'); },
      onFail: (n, why) => { failed.push(n + ':' + why); },
    });
    assert.equal(r.source, 'B'); assert.deepEqual(started, ['A', 'B']); assert.deepEqual(failed, ['A:x']);
  });
});

describe('createSearchCache：同一个搜索词短时间内不重复搜', () => {
  test('同时在跑的相同搜索词共用一次请求（大小写 / 空白不敏感）', async () => {
    const c = createSearchCache({ ttlMs: 1000 });
    let n = 0;
    const fn = async () => { n++; await sleep(20); return '结果'; };
    const [x, y, z] = await Promise.all([c.wrap('巴菲特 去世', fn), c.wrap('  巴菲特   去世 ', fn), c.wrap('巴菲特 去世', fn)]);
    assert.equal(n, 1); assert.equal(x, '结果'); assert.equal(y, '结果'); assert.equal(z, '结果');
  });

  test('ttl 内命中缓存，过期后重新搜', async () => {
    let t = 1000;
    const c = createSearchCache({ ttlMs: 500, now: () => t });
    let n = 0; const fn = async () => ++n;
    assert.equal(await c.wrap('q', fn), 1);
    t += 400; assert.equal(await c.wrap('q', fn), 1);
    t += 200; assert.equal(await c.wrap('q', fn), 2);
  });

  test('失败不缓存：下一次会重新搜', async () => {
    const c = createSearchCache({ ttlMs: 10000 });
    let n = 0;
    const fn = async () => { n++; if (n === 1) throw new Error('网络错误'); return 'ok'; };
    await assert.rejects(c.wrap('q', fn), /网络错误/);
    await sleep(5);
    assert.equal(await c.wrap('q', fn), 'ok'); assert.equal(n, 2);
  });

  test('ttlMs = 0 等于关闭缓存；条目超过上限时淘汰最旧的', async () => {
    const off = createSearchCache({ ttlMs: 0 });
    let n = 0; const fn = async () => ++n;
    await off.wrap('q', fn); await off.wrap('q', fn); assert.equal(n, 2);
    const small = createSearchCache({ ttlMs: 10000, max: 2 });
    await small.wrap('a', async () => 1); await small.wrap('b', async () => 2); await small.wrap('c', async () => 3);
    assert.equal(small.size(), 2);
  });
});
