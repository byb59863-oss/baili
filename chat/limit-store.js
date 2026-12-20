// 「探测出来的并发上限」的存取：scripts/probe-concurrency.js 写，provider-limiter.js 读。
// 文件位置：环境变量 CONCURRENCY_LIMITS_FILE；否则 <DATA_DIR>/concurrency-limits.json（DATA_DIR 见 core/datadir.js）。
// 格式：{ "<provider>/<modelId>": { limit, safe, probedAt, note } }，safe 才是实际使用的值（已打过安全折扣）。
// 读取带 30 秒缓存：探测脚本在服务运行时写了新结果，最多 30 秒后生效，不用重启服务。
'use strict';
const fs = require('fs');
const path = require('path');

let cache = null, cacheAt = 0, cacheFile = '';
const TTL_MS = 30000;

function fileOf() {
  if (process.env.CONCURRENCY_LIMITS_FILE) return path.resolve(process.env.CONCURRENCY_LIMITS_FILE);
  try { return path.join(require('../core/datadir').DATA_DIR, 'concurrency-limits.json'); }
  catch (_) { return path.join(__dirname, '..', '..', 'baili-data', 'concurrency-limits.json'); }
}
function load(force) {
  const f = fileOf();
  if (!force && cache && f === cacheFile && Date.now() - cacheAt < TTL_MS) return cache;
  let obj = {};
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) obj = j; }
  catch (_) { /* 文件还没有 / 损坏：当作没探测过，用默认上限 */ }
  cache = obj; cacheAt = Date.now(); cacheFile = f;
  return obj;
}
// 取已探测的上限；没有就返回 0。exactOnly = 只认精确到这个模型的记录（用来决定要不要给它单独的名额池）
function learnedCap(provider, model, exactOnly) {
  const all = load();
  const hit = (model && all[provider + '/' + model]) || (exactOnly ? null : all[provider]);
  const n = hit && Number(hit.safe);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function save(provider, model, rec) {
  const f = fileOf();
  const all = Object.assign({}, load(true));
  all[provider + '/' + model] = rec;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, f);   // 原子替换：服务正好在读的时候不会读到半个文件
  cache = null;
  return f;
}
module.exports = { learnedCap, save, load, fileOf };
