'use strict';
// 每分钟请求数闸门 + 动态任务并发（实测数据见 scnet-max--20261201.md：约 30 RPM、约 30 路并发、429 直接拒绝不排队）
process.env.LIMITER_RPM_WINDOW_MS = '400';
process.env.RPMTEST_RPM = '3';
process.env.RPMTEST_MAX_CONCURRENT = '20';
const os = require('os'), fs = require('fs'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lim-'));
process.env.CONCURRENCY_LIMITS_FILE = path.join(tmp, 'limits.json');
fs.writeFileSync(process.env.CONCURRENCY_LIMITS_FILE, JSON.stringify({ 'scnet/SCNet-Max': { safe: 2 } }));
const test = require('node:test');
const assert = require('node:assert');
const L = require('../chat/provider-limiter');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('RPM 闸门：窗口内超过上限的请求在本地排队，不会发出去吃 429', async () => {
  const starts = [], t0 = Date.now();
  await Promise.all(Array.from({ length: 6 }, () => L.run('rpmtest', async () => { starts.push(Date.now() - t0); return 1; })));
  starts.sort((a, b) => a - b);
  assert.ok(starts[2] < 150, '前 3 个立刻发：' + starts);
  assert.ok(starts[3] >= 300, '第 4 个要等窗口腾位：' + starts);
});

test('批量请求（low）只用 80% 的 RPM，剩下留给普通请求', async () => {
  await sleep(450);   // 等上一个测试的窗口过去
  process.env.RPMLOW_RPM = '5';
  const t0 = Date.now(), starts = [];
  await Promise.all(Array.from({ length: 5 }, () => L.run('rpmlow', async () => { starts.push(Date.now() - t0); }, { low: true })));
  starts.sort((a, b) => a - b);
  assert.ok(starts[3] < 150 && starts[4] >= 300, '5 个批量请求里第 5 个要等：' + starts);
  const t1 = Date.now();
  await L.run('rpmlow', async () => {});   // 普通请求：窗口里已有 4 个，还剩 1 个名额，不用等
  assert.ok(Date.now() - t1 < 150);
});

test('撞 429 之后：RPM 上限下调，并且 pressure() 报有压力', async () => {
  await sleep(450);
  const err = Object.assign(new Error('Request Rate Reaches Maximum Limit'), { response: { status: 429, data: {}, headers: {} } });
  await assert.rejects(L.run('rpmtest', async () => { throw err; }), /Rate/);
  const p = L.pressure();
  assert.equal(p.hot, true);
  assert.match(p.reason, /429/);
});

// ---- 任务引擎的动态并发 ----
let DatabaseSync = null; try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { /* 没有就跳过 */ }
const storeLib = require('../task/store');
const { createEngine } = require('../task/engine');
function fakePool() {
  const db = new DatabaseSync(':memory:');
  return { async query(sql, args = []) {
    if (/^\s*CREATE/.test(sql)) { db.exec(sql.replace(/ENGINE=.*$/s, '').replace(/,\s*KEY \w+\s*\([^)]*\)/g, '').replace('BIGINT AUTO_INCREMENT PRIMARY KEY', 'INTEGER PRIMARY KEY AUTOINCREMENT')); return [[]]; }
    const st = db.prepare(sql);
    if (/^\s*SELECT/.test(sql)) return [st.all(...args).map((r) => ({ ...r }))];
    return [{ affectedRows: Number(st.run(...args).changes) }];
  },
  async getConnection() { const self = this; return { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, query: (sql, a) => self.query(sql, a) }; } };
}
const PLAN = '[{"title":"做事"}]';
async function harness(opts) {
  const store = storeLib.create({ getPool: () => fakePool0 });
  return store;
}
let fakePool0;
test('任务并发：有压力时不再放新任务；没压力且有排队时一格一格升', { skip: !DatabaseSync }, async () => {
  fakePool0 = fakePool();
  const clock = { t: Date.now() };
  const gate = { hot: false, reason: '' };
  let running = 0, peak = 0; const releases = [];
  const store = storeLib.create({ getPool: () => fakePool0 });
  const engine = createEngine({
    store, now: () => clock.t, maxRunning: 2, maxRunningCeil: 4, maxRunningFloor: 1, perUser: 1, adaptMs: 1000, loadGate: () => gate,
    runModel: async (task, o) => {
      if (o.noTools) return { text: PLAN };
      running++; peak = Math.max(peak, running);
      await new Promise((r) => releases.push(r)); running--;
      return { text: '【步骤完成】' };
    },
  });
  for (let i = 0; i < 5; i++) await engine.create('u' + i, { prompt: '任务' + i, askBefore: false }, '{}', 'h');
  try {
    gate.hot = true;                       // 一开始就有压力：只放 1 个（floor）进来
    await engine.tick(); await sleep(60);
    assert.equal(running, 1, '有压力时只有 1 个在跑');
    clock.t += 1500; await engine.tick(); await sleep(60);
    assert.equal(running, 1, '压力还在：不增加');
    gate.hot = false;                      // 压力没了：每 adaptMs 最多升 1 格，升到 ceil=4 为止
    const seen = [running];
    for (let i = 0; i < 8; i++) { clock.t += 1500; await engine.tick(); await sleep(60); seen.push(running); }
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] - seen[i - 1] <= 1, '每次最多升 1：' + seen);
    assert.equal(seen[seen.length - 1], 4, '最终升到 ceil：' + seen);
    assert.equal(peak, 4, '不会超过 ceil');
  } finally {
    for (let k = 0; k < 20; k++) { releases.splice(0).forEach((r) => r()); await sleep(20); }
  }
  await engine.shutdown().catch(() => {});
});
