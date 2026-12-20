/* 极简 .env 加载器（不依赖 dotenv）：把 src/.env 里的 KEY=VALUE 读进 process.env。
 * 规则：已经存在且非空的环境变量不覆盖（systemd / 面板里设置的优先）；# 开头为注释；值两端的引号会去掉。
 * 必须在其他模块之前 require，这样 cfg() 和各处 process.env.XXX 都能读到。 */
'use strict';
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  const f = file || path.join(__dirname, '..', '.env');
  let n = 0;
  let text;
  try { text = fs.readFileSync(f, 'utf8'); }
  catch (e) { if (e && e.code !== 'ENOENT') console.warn('[env] .env 读取失败（' + (e.code || e.message) + '），将以空配置启动'); return 0; }
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    const k = s.slice(0, i).trim().replace(/^export\s+/, '');
    let v = s.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    if (process.env[k] !== undefined && process.env[k] !== '') continue;
    process.env[k] = v;
    n++;
  }
  return n;
}

const loaded = loadEnv();
if (loaded) console.log('[env] 已从 src/.env 载入 ' + loaded + ' 项配置');
module.exports = { loadEnv };
