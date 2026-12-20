/* core/phone-files-guard.js — 旧手机文件同步端点的止血守卫（模块F）。
 *
 * 根因（2026-12-14 实测）：手机 App（okhttp）每约 2 秒连 wss://baili.bond/api/phone-files/ws?token=<PHONE_TOKEN>，
 * 但服务端只有 /api/phone/ws（aegnt/phone-bridge.js WS_PATH，Header 鉴权），全仓无 phone-files 处理器。
 * server.js upgrade 处理器对未认领的升级直接 socket.destroy()，不回 HTTP 响应，
 * nginx 记 "upstream prematurely closed connection" 并回 502 —— access 日志已累计 32.6 万条 502，
 * error 日志 100MB，且 token 明文写进两份日志。
 *
 * 本守卫：认领该路径，回明确的 410 Gone + Retry-After（不再是无响应断连，nginx 不再记 502/error），
 * 日志限频且绝不带 query/token。App 侧正解：改连 /api/phone/ws、token 放 Authorization: Bearer 头，并轮换已泄漏的 PHONE_TOKEN。
 * 挂载（server.js upgrade 处理器最前面，协调者接线）：
 *   if (require('./core/phone-files-guard').handleUpgrade(req, socket)) return;
 */
'use strict';

const LEGACY_PATH = '/api/phone-files/ws';
let hits = 0;
let lastLogAt = 0;

function isLegacy(req) {
  try { return new URL(String((req && req.url) || ''), 'http://x').pathname === LEGACY_PATH; }
  catch (_) { return false; }
}

function noteHit() {
  hits++;
  const now = Date.now();
  if (now - lastLogAt >= 10 * 60 * 1000) {
    console.warn('[phone-files] 旧端点 ' + LEGACY_PATH + ' 仍被连接（累计 ' + hits + ' 次，已回 410）；请更新手机 App 改连 /api/phone/ws 并轮换 PHONE_TOKEN');
    lastLogAt = now;
  }
}

/** upgrade 请求：命中旧路径回 410 并返回 true。 */
function handleUpgrade(req, socket) {
  if (!isLegacy(req)) return false;
  noteHit();
  try {
    const body = 'endpoint moved: use /api/phone/ws with header auth\n';
    socket.write('HTTP/1.1 410 Gone\r\nConnection: close\r\nRetry-After: 3600\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  } catch (_) { /* 对端已断，忽略 */ }
  try { socket.destroy(); } catch (_) { /* 同上 */ }
  return true;
}

/** 普通 HTTP 请求（非 upgrade 时的兜底）：命中回 410 JSON 并返回 true。 */
function handleHttp(req, res) {
  if (!isLegacy(req)) return false;
  noteHit();
  res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '3600' });
  res.end(JSON.stringify({ ok: false, error: 'endpoint moved: use /api/phone/ws with header auth' }));
  return true;
}

module.exports = { handleUpgrade, handleHttp, LEGACY_PATH, _hits: () => hits };
