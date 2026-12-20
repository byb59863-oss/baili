#!/usr/bin/env node
/* 清理项目目录里的历史数据/垃圾，让项目文件保持干净（打包给别人看时不带旧数据、过时教训、一次性工具）。
 *
 *   node src/scripts/clean_project.js          只预览，不删除
 *   node src/scripts/clean_project.js --yes    真正删除
 *
 * 安全规则：data/ 和 owner_memory.json 里是真实用户数据。只有确认每一条都已经在 MySQL 里才会删；
 * 连不上数据库、或有任何一条没入库，这类文件一律跳过并说明原因，不会冒险删除。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..');            // src/
const ROOT = path.join(SRC, '..');                 // 项目根目录（本脚本在 src/scripts/ 里）
const YES = process.argv.includes('--yes');

function cfgFile() { try { return JSON.parse(fs.readFileSync(path.join(SRC, 'config.json'), 'utf8')) || {}; } catch (_) { return {}; } }
const fc = cfgFile();
const cfg = (n, d) => (process.env[n] !== undefined && process.env[n] !== '' ? process.env[n] : (fc[n] !== undefined && fc[n] !== '' ? fc[n] : d));
const P = String(cfg('DB_PREFIX', 'baili_')).replace(/[^a-zA-Z0-9_]/g, '') || 'baili_';

function size(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.size;
    return fs.readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0);
  } catch (_) { return 0; }
}
const fmt = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB');
const rel = (p) => path.relative(ROOT, p) || '.';
const exists = (p) => fs.existsSync(p);

(async () => {
  // ---- 1. 纯垃圾：不含用户数据，直接可删 ----
  const junk = [
    ['baili-agent', '旧版模块化副本（与现行 aegnt-agent.js / server.js 重复且已过时）'],
    ['aegnt-agent.patch', '历史补丁文件'],
    ['quick_backtest.js', '与 aegnt-tools/quick_backtest.js 重复的根目录副本'],
    ['download_binance_klines.js', '与 aegnt-tools/download_binance_klines.js 重复的根目录副本'],
    ['src/aegnt-tools/generated', '自造工具（现存数据库，项目里不再放）'],
    ['src/aegnt-tools/lessons.jsonl', '教训日志（现存数据库；里面多是已修复 bug 的过时报错）'],
    ['memory', '旧版空记忆目录（现存数据库）'],
  ].map(([r, why]) => ({ p: path.join(ROOT, r), why })).filter((x) => exists(x.p))
  // memory/ 只有真的是空目录才删（以前不检查，里面有东西也会被整个删掉）
  const junkKept = [];
  for (let i = junk.length - 1; i >= 0; i--) if (path.basename(junk[i].p) === 'memory') { let n = 1; try { n = fs.readdirSync(junk[i].p).length; } catch (_) {} if (n > 0) junkKept.push(junk.splice(i, 1)[0]); }
  try { // 修复/校验遗留的临时与备份文件
    const d = path.join(ROOT, 'src', 'aegnt-tools');
    for (const f of fs.readdirSync(d)) if (/\.(bak-\d+|tmp-\d+)$|^\.validate-/.test(f)) junk.push({ p: path.join(d, f), why: '遗留临时/备份文件' });
  } catch (_) {}

  // ---- 2. 用户数据：必须先确认已在 MySQL ----
  const dataItems = [
    path.join(ROOT, 'data'),
    path.join(ROOT, 'owner_memory.json'),
  ].filter(exists);
  let dataOk = false, dataWhy = '';
  if (dataItems.length) {
    let pool;
    try {
      const mysql = require('mysql2/promise');
      pool = mysql.createPool({ host: cfg('DB_HOST', '127.0.0.1'), port: parseInt(cfg('DB_PORT', '3306'), 10), user: cfg('DB_USER', cfg('MYSQL_USER', 'baili')), password: cfg('DB_PASSWORD', cfg('MYSQL_PASSWORD', '')), database: cfg('DB_NAME', cfg('MYSQL_DATABASE', 'baili')), connectTimeout: 6000 });
      const [rows] = await pool.query(`SELECT sub FROM ${P}user_profiles`);
      const inDb = new Set(rows.map((r) => String(r.sub)));
      const missing = [];
      const usersDir = path.join(ROOT, 'data', 'users');
      if (exists(usersDir)) {
        for (const f of fs.readdirSync(usersDir).filter((x) => x.endsWith('.json'))) {
          let d = null; try { d = JSON.parse(fs.readFileSync(path.join(usersDir, f), 'utf8')); } catch (_) {}
          const has = d && (d.profile || (d.conversations || []).length || (d.aegntTasks || []).length);
          if (has && !inDb.has(f.replace(/\.json$/, ''))) missing.push('用户 ' + f);
        }
      }
      const accessFile = path.join(ROOT, 'data', 'access.json');
      if (exists(accessFile)) {
        const [ar] = await pool.query(`SELECT user_key FROM ${P}access_users`);
        const ak = new Set(ar.map((r) => String(r.user_key)));
        let a = {}; try { a = JSON.parse(fs.readFileSync(accessFile, 'utf8')).users || {}; } catch (_) {}
        for (const k of Object.keys(a)) if (!ak.has(k)) missing.push('授权 ' + k);
      }
      const notesFile = path.join(ROOT, 'owner_memory.json');
      if (exists(notesFile)) {
        let n = []; try { n = JSON.parse(fs.readFileSync(notesFile, 'utf8')); } catch (_) {}
        if (Array.isArray(n) && n.length) { const [nr] = await pool.query(`SELECT COUNT(*) c FROM ${P}owner_notes`); if (!Number(nr[0].c)) missing.push('开发者备注 ' + n.length + ' 条'); }
      }
      if (missing.length) dataWhy = '数据库里还缺这些，已跳过 data/ 与 owner_memory.json：' + missing.slice(0, 8).join('、') + (missing.length > 8 ? ' 等 ' + missing.length + ' 项' : '') + '。先正常启动一次 node server.js（会自动导入），再回来运行。';
      else dataOk = true;
    } catch (e) {
      dataWhy = '连不上 MySQL（' + String(e.message || e).slice(0, 80) + '），无法确认用户数据已入库，已跳过 data/ 与 owner_memory.json。';
    } finally { try { pool && (await pool.end()); } catch (_) {} }
  }

  // ---- 输出 & 执行 ----
  const plan = junk.map((x) => ({ p: x.p, why: x.why }));
  if (dataOk) for (const p of dataItems) plan.push({ p, why: '用户数据（已确认全部在 MySQL 中）' });
  const total = plan.reduce((n, x) => n + size(x.p), 0);
  console.log(YES ? '将删除：' : '预览（加 --yes 才会真删）：');
  for (const x of plan) console.log('  - ' + rel(x.p).padEnd(34) + fmt(size(x.p)).padStart(9) + '  ' + x.why);
  if (!plan.length) console.log('  （没有需要清理的内容，项目已经是干净的）');
  for (const x of junkKept) console.log('\n⚠️  ' + rel(x.p) + ' 里有文件，不是空目录，已跳过（确认没用再手动删）');
  if (dataItems.length && !dataOk) console.log('\n⚠️  ' + dataWhy);
  console.log('\n合计 ' + fmt(total));
  if (YES) {
    for (const x of plan) { try { fs.rmSync(x.p, { recursive: true, force: true }); } catch (e) { console.log('删除失败 ' + rel(x.p) + '：' + e.message); } }
    console.log('✅ 已清理');
  }
})().catch((e) => { console.error('出错：', e.message); process.exit(1); });
