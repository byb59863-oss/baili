'use strict';
const test = require('node:test');
const assert = require('node:assert');

// 只认 token_usage 这张表那几条 SQL 的内存假数据库（模拟 MySQL 的 ON DUPLICATE KEY UPDATE）
function fakePool() {
  const rows = new Map(); let fail = false;
  return {
    rows, setFail(v) { fail = v; },
    async query(sql, a = []) {
      if (/^\s*CREATE TABLE/.test(sql)) return [[]];
      if (/^\s*SELECT/.test(sql)) return [[...rows.entries()].map(([sub, r]) => Object.assign({ sub }, r))];
      if (fail) throw new Error('db down');
      if (/INSERT IGNORE/.test(sql)) { if (!rows.has(a[0])) rows.set(a[0], { in_tokens: a[1], out_tokens: a[2], total_tokens: a[3], dev_tokens: a[4], calls: a[5], since: a[6] }); return [{}]; }
      if (/ON DUPLICATE KEY UPDATE/.test(sql)) {
        const r = rows.get(a[0]);
        if (!r) rows.set(a[0], { in_tokens: a[1], out_tokens: a[2], total_tokens: a[3], dev_tokens: a[4], calls: a[5], since: a[6] });
        else { r.in_tokens += a[1]; r.out_tokens += a[2]; r.total_tokens += a[3]; r.dev_tokens += a[4]; r.calls += a[5]; }
        return [{}];
      }
      throw new Error('假数据库不认识：' + sql);
    },
  };
}

test('累计 token 写进数据库，重启（重新 attach）后还在', async () => {
  const ts = require('../admin/tokenstore');
  const pool = fakePool();
  assert.equal(ts.attached(), false);
  await ts.attachDb(pool, 'baili_', {});
  ts.add('u1', 100, 50, false); ts.add('u1', 10, 5, true); ts.add('u2', 1, 1, false);
  assert.equal(ts.totalOf('u1'), 165);
  assert.equal(await ts.flush(), '');
  assert.equal(pool.rows.get('u1').total_tokens, 165);
  assert.equal(pool.rows.get('u1').dev_tokens, 15);
  assert.equal(pool.rows.get('u1').calls, 2);
  // 「重新部署」：内存清空，只剩数据库
  await ts.attachDb(pool, 'baili_', {});
  assert.equal(ts.totalOf('u1'), 165);
  assert.equal(ts.all().u2.total, 2);
});

test('老版本 usage 里的累计数只补进表里没有的账号，不重复累加', async () => {
  const ts = require('../admin/tokenstore');
  const pool = fakePool();
  pool.rows.set('old', { in_tokens: 1, out_tokens: 1, total_tokens: 2, dev_tokens: 0, calls: 1, since: 1 });
  const r = await ts.attachDb(pool, 'baili_', { old: { in: 999, out: 999, total: 1998, devKey: 0, calls: 9, since: 1 }, fresh: { in: 30, out: 20, total: 50, devKey: 0, calls: 3, since: 5 } });
  assert.equal(r.seeded, 1);
  assert.equal(ts.totalOf('old'), 2);
  assert.equal(ts.totalOf('fresh'), 50);
  assert.equal(pool.rows.get('fresh').total_tokens, 50);
});

test('数据库写失败：增量保留，恢复后补写，一个都不丢', async () => {
  const ts = require('../admin/tokenstore');
  const pool = fakePool();
  await ts.attachDb(pool, 'baili_', {});
  const warn = console.warn; console.warn = () => {};
  try {
    pool.setFail(true);
    ts.add('u3', 7, 3, false);
    assert.notEqual(await ts.flush(), '');
    pool.setFail(false);
    ts.add('u3', 1, 1, false);
    assert.equal(await ts.flush(), '');
  } finally { console.warn = warn; }
  assert.equal(pool.rows.get('u3').total_tokens, 12);
  assert.equal(pool.rows.get('u3').calls, 2);
});
