'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../scripts/eval-3d');
const MET = require('../aegnt/eval3d-metrics');

test('3D 评测集：离线评测没有回退（路由全对，该过的建模用例都过）', () => {
  const res = E.runOffline();
  const badRoute = res.routing.filter((r) => !r.ok).map((r) => r.prompt);
  assert.deepEqual(badRoute, [], '路由误判：' + badRoute.join(' | '));
  const regress = res.builds.filter((b) => b.status === 'regress').map((b) => b.id + '：' + b.issues[0]);
  assert.deepEqual(regress, [], regress.join('\n'));
  assert.equal(res.summary.regress, 0);
});

test('3D 评测集：三类（有机 / 硬表面 / 场景）都有用例，且预期失败的用例都写明原因', () => {
  const { cases } = E.loadCases();
  for (const g of ['organic', 'hard', 'scene']) assert.ok(cases.some((c) => c.group === g), g);
  for (const c of cases.filter((x) => x.expect === 'xfail')) assert.ok(c.why && c.why.length > 5, c.id + ' 缺原因');
});

test('3D 评测集：预期失败的用例确实还在失败（修好了要有人把 expect 改成 pass）', () => {
  const res = E.runOffline();
  assert.deepEqual(res.builds.filter((b) => b.status === 'xpass').map((b) => b.id), []);
});

test('指标：按任务汇总成功率 / 重试 / token / 耗时', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-')), 'm.jsonl');
  process.env.BAILI_3D_METRICS_FILE = f;
  try {
    const t = (n) => new Date(Date.UTC(2026, 10, 21, 0, 0, n)).toISOString();
    MET.record({ runId: 'a', ts: t(1), task: '土豆', outcome: 'spec_invalid', ms: 5, tokens: { in: 1000, out: 200 }, sinceStartMs: 60000 });
    MET.record({ runId: 'a', ts: t(2), task: '土豆', outcome: 'ok', ms: 900, tokens: { in: 3000, out: 800 }, sinceStartMs: 180000, triangles: 49152 });
    MET.record({ runId: 'b', ts: t(3), task: '香蕉', outcome: 'spec_invalid', ms: 4, tokens: { in: 500, out: 100 }, sinceStartMs: 30000 });
    MET.record({ runId: 'b', ts: t(4), task: '香蕉', outcome: 'gave_up', ms: 1, sinceStartMs: 90000 });
    const runs = MET.groupRuns(MET.readAll(f));
    assert.equal(runs.length, 2);
    const s = MET.summarize(runs);
    assert.equal(s.runs, 2); assert.equal(s.successRate, 0.5); assert.equal(s.gaveUp, 1);
    assert.equal(runs.find((r) => r.runId === 'a').retries, 1);
    assert.equal(runs.find((r) => r.runId === 'a').tokens, 3800);
    const rep = E.runReport({ file: f });
    assert.equal(rep.total, 2);
  } finally { delete process.env.BAILI_3D_METRICS_FILE; }
});

test('指标：回退预警（成功率 / token / 耗时明显变差时标出来）', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-')), 'm.jsonl');
  const mk = (i, ok, tok, min) => ({ runId: 'r' + i, ts: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(), task: 'x', outcome: ok ? 'ok' : 'spec_invalid', tokens: { in: tok, out: 0 }, sinceStartMs: min * 60000, ms: 1 });
  const lines = [];
  for (let i = 0; i < 5; i++) lines.push(mk(i, true, 2000, 3));            // 之前：全成功，2k token，3 分钟
  for (let i = 5; i < 10; i++) lines.push(mk(i, i === 5, 9000000, 55));     // 之后：成功率 20%，9M token，55 分钟（CHANGELOG 里那次回退）
  fs.writeFileSync(f, lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const rep = E.runReport({ file: f, last: 5 });
  assert.equal(rep.warnings.length, 3, rep.warnings.join(' | '));
});

test('指标：node --test 下默认不写真实数据目录；BAILI_3D_METRICS=0 可关闭', () => {
  delete process.env.BAILI_3D_METRICS_FILE;
  assert.equal(MET.metricsFile(), null);
  assert.equal(MET.record({ runId: 'z', outcome: 'ok' }), false);
});
