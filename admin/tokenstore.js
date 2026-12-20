/* 每个账号累计消耗的 token：单独一张 MySQL 表（<前缀>token_usage），一个账号一行。
 * 和控制台规则/限额用的 admin_store 分开，原因：
 *   1. 以前整个用量是一个 JSON，每次整块覆盖写；现在每次只加增量（col = col + ?），不会被别的写入盖掉；
 *   2. 删项目、重新部署、换服务器，只要连的还是这个数据库，累计数就还在；
 *   3. 多个进程同时跑也不会互相覆盖（加法在数据库里做）。
 * 读走内存（同步）；写先改内存立刻生效，攒 2 秒的增量一起落库，失败会保留增量一直重试，退出时 flush() 一次写完。
 * 没连数据库时 attached() 为 false，policy.js 仍用原来的文件方式。 */
'use strict';

let pool = null, table = '';
const mem = new Map();        // sub -> { in, out, total, devKey, calls, since }
const pending = new Map();    // sub -> 还没落库的增量
let timer = null, retry = null, writing = Promise.resolve(), lastError = '';

const num = (v) => Math.max(0, Math.floor(Number(v) || 0));
const blank = () => ({ in: 0, out: 0, total: 0, devKey: 0, calls: 0, since: Date.now() });
const attached = () => !!pool;

async function attachDb(dbPool, prefix, legacyStats) {
  const t = String(prefix || '') + 'token_usage';
  await dbPool.query(`CREATE TABLE IF NOT EXISTS ${t} (
    sub VARCHAR(191) PRIMARY KEY,
    in_tokens BIGINT NOT NULL DEFAULT 0,
    out_tokens BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    dev_tokens BIGINT NOT NULL DEFAULT 0,
    calls BIGINT NOT NULL DEFAULT 0,
    since BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [rows] = await dbPool.query(`SELECT sub, in_tokens, out_tokens, total_tokens, dev_tokens, calls, since FROM ${t}`);
  const loaded = new Map();
  for (const r of rows) {
    loaded.set(String(r.sub), { in: num(r.in_tokens), out: num(r.out_tokens), total: num(r.total_tokens), devKey: num(r.dev_tokens), calls: num(r.calls), since: num(r.since) || Date.now() });
  }
  // 老版本把累计数存在 admin_store 的 usage 里：只给表里还没有的账号补一行（只会搬一次，不会重复累加）
  const seed = [];
  for (const [sub, s] of Object.entries(legacyStats || {})) {
    if (loaded.has(sub) || !s) continue;
    const row = { in: num(s.in), out: num(s.out), total: num(s.total), devKey: num(s.devKey), calls: num(s.calls), since: num(s.since) || Date.now() };
    loaded.set(sub, row); seed.push([sub, row]);
  }
  for (const [sub, r] of seed) {
    await dbPool.query(`INSERT IGNORE INTO ${t} (sub, in_tokens, out_tokens, total_tokens, dev_tokens, calls, since, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
      [sub, r.in, r.out, r.total, r.devKey, r.calls, r.since, Date.now()]);
  }
  // 挂上之前（启动那几秒）已经记在内存里的增量也别丢：叠到刚读出来的数上，等下一次落库
  for (const [sub, d] of pending) {
    const s = loaded.get(sub) || (loaded.set(sub, blank()), loaded.get(sub));
    s.in += d.in; s.out += d.out; s.total += d.total; s.devKey += d.devKey; s.calls += d.calls;
  }
  mem.clear(); for (const [k, v] of loaded) mem.set(k, v);
  pool = dbPool; table = t;
  if (pending.size) schedule(0);
  return { accounts: mem.size, seeded: seed.length };
}

function add(sub, tokensIn, tokensOut, devKey) {
  const id = String(sub || '_system');
  const i = num(tokensIn), o = num(tokensOut), n = i + o;
  const s = mem.get(id) || (mem.set(id, blank()), mem.get(id));
  s.in += i; s.out += o; s.total += n; s.calls++; if (devKey) s.devKey += n;
  const d = pending.get(id) || (pending.set(id, { in: 0, out: 0, total: 0, devKey: 0, calls: 0 }), pending.get(id));
  d.in += i; d.out += o; d.total += n; d.calls++; if (devKey) d.devKey += n;
  if (pool) schedule(2000);
}

function schedule(ms) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; writing = writing.then(drain); }, ms);
  if (timer.unref) timer.unref();
}

async function drain() {
  if (!pool) return;
  for (const [sub, d] of [...pending]) {
    pending.delete(sub);   // 先取走：写的时候又有新增量会进新的一份，不会丢也不会重复
    const since = (mem.get(sub) || {}).since || Date.now();
    try {
      await pool.query(`INSERT INTO ${table} (sub, in_tokens, out_tokens, total_tokens, dev_tokens, calls, since, updated_at) VALUES (?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE in_tokens=in_tokens+VALUES(in_tokens), out_tokens=out_tokens+VALUES(out_tokens), total_tokens=total_tokens+VALUES(total_tokens),
        dev_tokens=dev_tokens+VALUES(dev_tokens), calls=calls+VALUES(calls), updated_at=VALUES(updated_at)`,
      [sub, d.in, d.out, d.total, d.devKey, d.calls, since, Date.now()]);
      lastError = '';
    } catch (e) {
      const back = pending.get(sub) || (pending.set(sub, { in: 0, out: 0, total: 0, devKey: 0, calls: 0 }), pending.get(sub));   // 写失败：增量放回去，下次一起写
      back.in += d.in; back.out += d.out; back.total += d.total; back.devKey += d.devKey; back.calls += d.calls;
      lastError = e.message;
      console.warn('[token] 累计 token 写数据库失败，10 秒后重试：' + e.message);
      if (!retry) { retry = setTimeout(() => { retry = null; schedule(0); }, 10000); if (retry.unref) retry.unref(); }
      return;
    }
  }
}

// 立刻把没写的都写进数据库；返回空串 = 全部存好，否则是失败原因（退出前调用）
async function flush() {
  if (!pool) return '';
  if (timer) { clearTimeout(timer); timer = null; }
  writing = writing.then(drain);
  await writing;
  return pending.size ? lastError || '还有未写入的增量' : '';
}

const copy = (s) => ({ in: s.in, out: s.out, total: s.total, devKey: s.devKey, calls: s.calls, since: s.since });
const all = () => Object.fromEntries([...mem].map(([k, v]) => [k, copy(v)]));
const totalOf = (sub) => { const s = mem.get(String(sub || '')); return s ? s.total : 0; };

module.exports = { attachDb, attached, add, flush, all, totalOf };
