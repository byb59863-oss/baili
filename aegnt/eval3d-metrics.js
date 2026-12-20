'use strict';
/**
 * 3D 建模指标记录：每次 build_3d_model 调用追加一行 JSON（成功 / 规格不合格 / 渲染检查不过 / 放弃），
 * scripts/eval-3d.js report 汇总成「成功率、平均重试数、token、耗时」。
 * 目的：流程一改（提示词、校验、模型），回退（例如「55 分钟 / 9213k token」）能马上在数字上看出来，而不是靠感觉。
 *
 * 文件：<DATA_DIR>/metrics/3d-builds.jsonl（环境变量 BAILI_3D_METRICS_FILE 可改路径；BAILI_3D_METRICS=0 关闭）。
 * 记录失败绝不影响建模；node --test 运行时默认不写（除非显式指定 BAILI_3D_METRICS_FILE）。
 */
const fs = require('fs');
const path = require('path');

function metricsFile() {
  if (process.env.BAILI_3D_METRICS === '0') return null;
  if (process.env.BAILI_3D_METRICS_FILE) return process.env.BAILI_3D_METRICS_FILE;
  if (process.env.NODE_TEST_CONTEXT) return null;   // 单元测试不往真实数据目录写
  try { return path.join(require('../core/datadir').DATA_DIR, 'metrics', '3d-builds.jsonl'); } catch (_) { return null; }
}

/** entry: { runId, task, outcome, attempt, ms, sinceStartMs, tokens, triangles, bytes, threeInlined, issues, model } */
function record(entry) {
  try {
    const file = metricsFile();
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const e = Object.assign({ ts: new Date().toISOString(), v: 1 }, entry);
    if (Array.isArray(e.issues)) e.issues = e.issues.slice(0, 3).map((x) => String(x).slice(0, 160));
    if (e.task) e.task = String(e.task).slice(0, 80);
    fs.appendFileSync(file, JSON.stringify(e) + '\n');
    return true;
  } catch (_) { return false; }
}

function readAll(file) {
  const f = file || metricsFile();
  if (!f) return [];
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of txt.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch (_) { /* 坏行跳过 */ } }
  return out;
}

const sum = (a) => a.reduce((x, y) => x + y, 0);
const avg = (a) => (a.length ? sum(a) / a.length : 0);

/** 把逐次调用汇总成「每个任务一条」：成功与否、尝试次数、总耗时、token。 */
function groupRuns(entries) {
  const m = new Map();
  for (const e of entries) {
    const k = e.runId || ('x' + e.ts);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  return [...m.values()].map((list) => {
    list.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const ok = list.some((e) => e.outcome === 'ok');
    const last = list[list.length - 1];
    const tok = list.map((e) => e.tokens && (e.tokens.in || 0) + (e.tokens.out || 0)).filter((x) => x > 0);
    return {
      runId: list[0].runId, ts: list[0].ts, task: list[0].task, ok,
      gaveUp: list.some((e) => e.outcome === 'gave_up'),
      attempts: list.filter((e) => e.outcome !== 'gave_up').length,
      retries: Math.max(0, list.filter((e) => e.outcome !== 'gave_up').length - 1),
      sinceStartMs: last.sinceStartMs || 0,
      buildMs: sum(list.map((e) => e.ms || 0)),
      tokens: tok.length ? Math.max(...tok) : 0,
      triangles: (list.find((e) => e.outcome === 'ok') || {}).triangles || 0,
    };
  });
}

function summarize(runs) {
  const n = runs.length;
  const okRuns = runs.filter((r) => r.ok);
  return {
    runs: n, successRate: n ? okRuns.length / n : 0,
    avgRetries: avg(runs.map((r) => r.retries)),
    avgTokens: Math.round(avg(runs.map((r) => r.tokens).filter((x) => x > 0))),
    avgMinutes: +(avg(runs.map((r) => r.sinceStartMs).filter((x) => x > 0)) / 60000).toFixed(2),
    gaveUp: runs.filter((r) => r.gaveUp).length,
  };
}

module.exports = { metricsFile, record, readAll, groupRuns, summarize };
