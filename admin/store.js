/* 控制台数据的存储：MySQL 连上了就全部存数据库（删项目目录、换新代码都不丢）；没有数据库时才写 DATA_DIR/admin/。
 * 读走内存缓存（同步，规则每个请求现查）；写先改内存立即生效，再按顺序落库，失败会一直重试。
 * 键：rules、usage、hook:<名字>；操作记录单独一张表。 */
'use strict';
const fs = require('fs');
const path = require('path');

let dir = '';
let pool = null, table = '', auditTable = '';
const cache = new Map();      // key -> JSON 字符串
const dirty = new Set();
let writing = Promise.resolve(), retry = null, lastError = '';

const fileOf = (k) => (k.startsWith('hook:') ? path.join(dir, 'hooks', k.slice(5) + '.js') : path.join(dir, k + '.json'));
function readFiles() {
  const keys = ['rules', 'usage', 'relay'];
  try { for (const f of fs.readdirSync(path.join(dir, 'hooks'))) if (f.endsWith('.js')) keys.push('hook:' + f.slice(0, -3)); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const out = new Map();
  for (const k of keys) {
    try {
      const raw = fs.readFileSync(fileOf(k), 'utf8');
      out.set(k, k.startsWith('hook:') ? JSON.stringify(raw) : JSON.stringify(JSON.parse(raw)));
    } catch (e) { if (e.code !== 'ENOENT') throw new Error('控制台数据文件损坏：' + fileOf(k) + '（' + e.message + '）'); }
  }
  return out;
}
function init(dataDir) {
  dir = path.join(dataDir, 'admin');
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  pool = null; cache.clear(); dirty.clear();
  for (const [k, v] of readFiles()) cache.set(k, v);
}
function writeFile(k) {
  const file = fileOf(k);
  if (!cache.has(k)) return fs.rmSync(file, { force: true });
  const v = JSON.parse(cache.get(k));
  fs.writeFileSync(file + '.tmp', k.startsWith('hook:') ? v : JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
async function drain() {
  for (const k of [...dirty]) {
    dirty.delete(k);
    try {
      if (cache.has(k)) await pool.query(`REPLACE INTO ${table} (k, v, updated_at) VALUES (?,?,?)`, [k, cache.get(k), Date.now()]);
      else await pool.query(`DELETE FROM ${table} WHERE k=?`, [k]);
      lastError = '';
    } catch (e) {
      dirty.add(k); lastError = e.message;
      console.warn('[admin] 写数据库失败，10 秒后重试：' + e.message);
      if (!retry) { retry = setTimeout(() => { retry = null; schedule(); }, 10000); if (retry.unref) retry.unref(); }
      return;
    }
  }
}
function schedule() { writing = writing.then(drain); return writing; }
// 等数据库写完；返回空串 = 全部存好了，否则是错误原因
async function flush() { if (pool) await schedule(); return lastError; }
function changed(k) {
  if (!pool) return writeFile(k);
  dirty.add(k); schedule();
}
const get = (k, fallback) => (cache.has(k) ? JSON.parse(cache.get(k)) : fallback);
function set(k, v) { cache.set(k, JSON.stringify(v)); changed(k); }
function remove(k) { cache.delete(k); changed(k); }
const keys = (prefix) => [...cache.keys()].filter((k) => k.startsWith(prefix));

async function attachDb(dbPool, prefix) {
  const t = prefix + 'admin_store', a = prefix + 'admin_audit';
  await dbPool.query(`CREATE TABLE IF NOT EXISTS ${t} (k VARCHAR(191) PRIMARY KEY, v MEDIUMTEXT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await dbPool.query(`CREATE TABLE IF NOT EXISTS ${a} (id BIGINT AUTO_INCREMENT PRIMARY KEY, entry MEDIUMTEXT NOT NULL, created_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [rows] = await dbPool.query(`SELECT k, v FROM ${t}`);
  const local = new Map(cache);   // 之前存在文件里的
  cache.clear();
  for (const r of rows) cache.set(String(r.k), String(r.v));
  pool = dbPool; table = t; auditTable = a;
  for (const [k, v] of local) if (!cache.has(k) && !rows.length) { cache.set(k, v); dirty.add(k); }   // 数据库还是空的：把文件里的搬进来（只发生一次）
  await flush();
}
// 从数据库（或文件）重新读一遍：外部直接改了库、或要在不重启的情况下让改动生效时用。
// 还没落库的本地改动（dirty）以内存为准，不会被覆盖。
async function reload() {
  if (!pool) { const fresh = readFiles(); cache.clear(); for (const [k, v] of fresh) cache.set(k, v); return; }
  await flush();
  const [rows] = await pool.query(`SELECT k, v FROM ${table}`);
  const seen = new Set();
  for (const r of rows) { const k = String(r.k); seen.add(k); if (!dirty.has(k)) cache.set(k, String(r.v)); }
  for (const k of [...cache.keys()]) if (!seen.has(k) && !dirty.has(k)) cache.delete(k);
}
function audit(entry) {
  const line = JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry));
  const toFile = () => { try { fs.appendFileSync(path.join(dir, 'audit.jsonl'), line + '\n', { mode: 0o600 }); } catch (e) { console.warn('[admin] 操作记录写入失败：' + e.message); } };
  if (!pool) return toFile();
  pool.query(`INSERT INTO ${auditTable} (entry, created_at) VALUES (?,?)`, [line, Date.now()]).catch((e) => { console.warn('[admin] 操作记录写库失败：' + e.message); toFile(); });
}
// 最近 n 条操作记录（新的在前）；数据库连上了读库，否则读文件
async function auditRecent(n) {
  n = Math.max(1, Math.min(200, Number(n) || 30));
  const parse = (l) => { try { return JSON.parse(l); } catch (_) { return null; } };
  if (pool) {
    const [rows] = await pool.query(`SELECT entry FROM ${auditTable} ORDER BY id DESC LIMIT ?`, [n]);
    return rows.map((r) => parse(String(r.entry))).filter(Boolean);
  }
  try { return fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-n).reverse().map(parse).filter(Boolean); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
module.exports = { init, attachDb, get, set, remove, keys, flush, reload, audit, auditRecent };
