/* phone-route.js — 手机操控 HTTP API 路由
 *
 * GET  /api/phone/devices     - 列出在线设备
 * POST /api/phone/command     - 直接下发指令（调试用，Agent 走工具接口）
 * POST /api/phone/notice      - 向所有设备广播通知
 *
 * 鉴权：需要登录 Cookie（isDeveloperSession 校验）
 */
'use strict';

const phoneBridge = require('../aegnt/phone-bridge');

function init(deps) {
  const { readBody, isDeveloperSession, getSession } = deps;

  return async function phoneHandler(req, res) {
    const u = req.url.split('?')[0];

    // 只处理 /api/phone/ 前缀
    if (!u.startsWith('/api/phone/')) return false;

    // /api/phone/ws 只该走 WebSocket 升级（server.on('upgrade')）。走到这里 = 反向代理没有转发 Upgrade 头
    if (u === '/api/phone/ws') {
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8', 'Upgrade': 'websocket' });
      res.end('Upgrade Required：请求没带 WebSocket 升级头。多半是 nginx 没给 /api/phone/ws 配 WebSocket 转发（Upgrade / Connection 头）。');
      return true;
    }

    // 开发者权限校验
    const sess = getSession(req);
    if (!sess || !isDeveloperSession(sess)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '仅开发者可用' }));
      return true;
    }

    // GET /api/phone/devices
    if (req.method === 'GET' && u === '/api/phone/devices') {
      const devices = phoneBridge.getDevices();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, devices }));
      return true;
    }

    // POST /api/phone/command
    if (req.method === 'POST' && u === '/api/phone/command') {
      let body;
      try { body = await readBody(req); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'bad body' }));
        return true;
      }
      const action = String(body.action || '').trim();
      const args = body.args || {};
      const deviceId = body.deviceId || null;
      const timeout = body.timeout || undefined;

      if (!action) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '缺少 action 参数' }));
        return true;
      }

      try {
        const result = await phoneBridge.sendCommand(action, args, { deviceId, timeout });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, data: result }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e), code: e.code || '' }));
      }
      return true;
    }

    // POST /api/phone/notice
    if (req.method === 'POST' && u === '/api/phone/notice') {
      let body;
      try { body = await readBody(req); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'bad body' }));
        return true;
      }
      const text = String(body.text || '');
      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '缺少 text 参数' }));
        return true;
      }
      phoneBridge.broadcastNotice(text);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }

    return false;
  };
}

module.exports = { init };
