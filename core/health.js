/* core/health.js — /health 健康检查（模块F）。
 * 此前无健康端点，故障靠用户打开页面发现（DEEP-ANALYSIS 缺失能力 #2）。
 * 设计：浅检查默认公开（只回 ok/uptime/磁盘水位档位，不回路径/密钥/账号）；
 * deps.dbPing 注入时做带超时的 DB ping，失败回 503 —— 供 cron/监控探活。
 * 挂载（server.js，协调者接线，须在鉴权之前）：
 *   const health = require('./core/health');
 *   if (await health.handle(req, res, { dbPing: () => dbStore.pool.query('SELECT 1'), dataDir: DATA_DIR })) return;
 */
'use strict';
const fs = require('fs');

const startedAt = Date.now();

function diskOf(dir) {
  try {
    const st = fs.statfsSync(dir || '/');
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    if (!total) return null;
    return { usedPct: Math.round((1 - free / total) * 100), freeGB: Math.round(free / 107374182.4) / 10 };
  } catch (_) { return null; } // statfs 不可用时不挡健康检查本身
}

async function collect(deps) {
  const d = deps || {};
  const out = {
    ok: true,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    rssMB: Math.round(process.memoryUsage().rss / 1048576),
    disk: diskOf(d.dataDir),
    db: 'skipped',
  };
  if (out.disk && out.disk.usedPct >= 90) out.ok = false;
  if (typeof d.dbPing === 'function') {
    try {
      await Promise.race([
        Promise.resolve().then(() => d.dbPing()),
        new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('db ping timeout')), d.dbTimeoutMs || 2000); if (t.unref) t.unref(); }),
      ]);
      out.db = 'ok';
    } catch (e) {
      out.db = 'fail';
      out.ok = false;
      out.dbError = String((e && e.code) || (e && e.message) || e).slice(0, 80);
    }
  }
  return out;
}

/** 路径匹配 /health 或 /healthz 时处理并返回 true，否则 false。 */
async function handle(req, res, deps) {
  const p = String((req && req.url) || '').split('?')[0];
  if (p !== '/health' && p !== '/healthz') return false;
  const body = await collect(deps);
  res.writeHead(body.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
  return true;
}

module.exports = { handle, collect, diskOf };
