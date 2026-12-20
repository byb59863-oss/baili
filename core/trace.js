/*
 * 服务端执行链路日志（审计 OBS-01）。
 *
 * 由服务器在执行点记录，不依赖前端回传。每次请求一个 trace：
 *   trace.run(meta, fn)  包住整个请求；内部任何位置调用 trace.record() 都归到这一条链路
 *   结束后得到汇总（各阶段耗时、最慢步骤、失败与未验证项）
 *
 * 只记名称、状态、耗时、数字类属性；不记工具参数和返回正文（避免密钥 / 隐私落盘）。
 * 落盘：DATA_DIR/.baili/trace/YYYYMMDD/<traceId>.jsonl，保留 BAILI_TRACE_DAYS 天（默认 7）。
 * BAILI_TRACE=0 关闭落盘（内存汇总仍然可用）。写盘失败不影响任务。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const swallow = require('./swallow');

const als = new AsyncLocalStorage();
const MAX_SPANS = 2000;
const ATTR_MAX = 160;
const STATUSES = new Set(['ok', 'soft_fail', 'hard_fail', 'timeout', 'aborted', 'skipped', 'unverified']);

const enabled = () => process.env.BAILI_TRACE !== '0';
const rootDir = () => process.env.BAILI_TRACE_DIR || path.join(require('./datadir').DATA_DIR, '.baili', 'trace');
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const hashOwner = (owner) => (owner ? crypto.createHash('sha256').update(String(owner)).digest('hex').slice(0, 12) : '');

function cleanAttrs(attrs) {
  const out = {};
  for (const [k, v] of Object.entries(attrs || {})) {
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && v) out[k] = v.slice(0, ATTR_MAX);
  }
  return out;
}

class Trace {
  constructor(meta) {
    const m = meta || {};
    this.id = 't_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    this.owner = hashOwner(m.owner);
    this.startedAt = Date.now();
    this.spans = [];
    this.dropped = 0;
    this._pending = [];
    this._chain = Promise.resolve();
  }

  record(stage, name, status, durMs, attrs) {
    const span = { ts: Date.now(), stage, name: String(name || '').slice(0, 80), status: STATUSES.has(status) ? status : 'ok', ms: Math.max(0, Math.round(Number(durMs) || 0)), attrs: cleanAttrs(attrs) };
    if (this.spans.length < MAX_SPANS) this.spans.push(span); else this.dropped++;
    this._write(span);
    return span;
  }

  _write(row) {
    if (!enabled()) return;
    this._pending.push(JSON.stringify(Object.assign({ traceId: this.id, owner: this.owner }, row)));
    if (this._pending.length > 1) return;   // 已经排了一次写盘，同一批一起写
    this._chain = this._chain.then(async () => {
      await new Promise((r) => setImmediate(r));
      const lines = this._pending.splice(0);
      const dir = path.join(rootDir(), dayOf(this.startedAt));
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.appendFile(path.join(dir, this.id + '.jsonl'), lines.join('\n') + '\n');
    }).catch((e) => swallow('trace.write', e));
  }

  /** 等排队的日志写完（测试和进程退出用） */
  flush() { return this._chain; }

  summary() {
    const byStage = {};
    const problems = [];
    for (const s of this.spans) {
      const g = byStage[s.stage] || (byStage[s.stage] = { count: 0, ms: 0, failed: 0 });
      g.count++; g.ms += s.ms;
      if (s.status === 'hard_fail' || s.status === 'timeout' || s.status === 'soft_fail') g.failed++;
      if (s.status !== 'ok' && problems.length < 20) problems.push({ stage: s.stage, name: s.name, status: s.status, reason: s.attrs.reason || '' });
    }
    const slowest = this.spans.slice().sort((a, b) => b.ms - a.ms).slice(0, 5).map((s) => ({ name: s.stage + '.' + s.name, ms: s.ms }));
    return { traceId: this.id, totalMs: Date.now() - this.startedAt, byStage, slowest, problems, dropped: this.dropped };
  }
}

const current = () => als.getStore() || null;

/** 记到当前链路；不在链路里时什么都不做 */
function record(stage, name, status, durMs, attrs) {
  const t = current();
  return t ? t.record(stage, name, status, durMs, attrs) : null;
}

/** 已经在链路里（子任务、嵌套调用）就复用，否则新开一条 */
function run(meta, fn) {
  if (current()) return fn(current());
  const t = new Trace(meta);
  return als.run(t, () => fn(t));
}

/** 计时执行 fn：成功记 ok，抛错记 hard_fail / timeout 后原样抛出 */
async function span(stage, name, fn, attrs) {
  const t0 = Date.now();
  try {
    const out = await fn();
    record(stage, name, 'ok', Date.now() - t0, attrs);
    return out;
  } catch (e) {
    const msg = String((e && e.message) || e);
    record(stage, name, /超时|timeout|timed out/i.test(msg) ? 'timeout' : 'hard_fail', Date.now() - t0, Object.assign({}, attrs, { reason: msg }));
    throw e;
  }
}

/** 删除超过保留期的日期目录；启动时调用一次 */
async function prune(now) {
  const days = Math.max(1, Number(process.env.BAILI_TRACE_DAYS) || 7);
  const oldest = dayOf((now || Date.now()) - days * 86400000);
  try {
    for (const d of await fs.promises.readdir(rootDir())) {
      if (/^\d{8}$/.test(d) && d < oldest) await fs.promises.rm(path.join(rootDir(), d), { recursive: true, force: true });
    }
  } catch (e) { swallow('trace.prune', e); }
}

module.exports = { run, span, record, current, prune, Trace };
