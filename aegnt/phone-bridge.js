/* phone-bridge.js — 安卓客户端 WebSocket 桥接端点
 *
 * 协议（与 app-source/BridgeService.kt 对齐）：
 *   C→S  hello    { type:"hello", device:{model,brand,android,sdk,w,h,state}, ver:2 }
 *   C→S  ping     { type:"ping" }
 *   C→S  control  { type:"control", state:"start|pause|resume|stop", text? }
 *   C→S  result   { type:"result", id, ok, data?, error?, code?, fatal?, ms? }
 *   S→C  pong     { type:"pong" }
 *   S→C  notice   { type:"notice", text }
 *   S→C  task     { type:"task", active }   服务端有聊天任务在跑 = true（悬浮球据此亮光效，没任务显示红色）
 *   S→C  cmd      { type:"cmd", id, action, args }
 *
 * 鉴权：Bearer Token（Header Authorization / X-Baili-Token），Token 在 config.json 的 PHONE_TOKEN 里配置。
 *       不依赖浏览器 Cookie（手机端没有登录态）。
 *
 * 用法：
 *   const phoneBridge = require('./aegnt/phone-bridge');
 *   // 在 server.on('upgrade') 里调用：
 *   if (phoneBridge.handleUpgrade(req, socket, head)) return;
 *   // AI Agent 通过 phoneBridge.sendCommand(action, args) 下发指令
 */
'use strict';

const crypto = require('crypto');

// ---------- 配置 ----------
const WS_PATH = '/api/phone/ws';
const MAX_PAYLOAD = 2 * 1024 * 1024;     // 单条消息上限 2MB（屏幕文本 + 720px 截图的 base64，通常 100~250KB）
const CMD_TIMEOUT_MS = 30000;            // 指令超时 30 秒（open_app 冷启动要时间）
const HEARTBEAT_MS = 25000;             // WebSocket ping 间隔
const APP_HEARTBEAT_MS = 25000;         // 应用层心跳检测（客户端 20s 发一次 ping，25s 没收到就判定断线）
const MAX_PENDING_CMDS = 16;            // 等待中的指令上限

// ---------- 状态 ----------
let WS = null;        // ws 模块引用（延迟加载）
let wss = null;       // WebSocket.Server 实例
let phoneToken = '';  // 鉴权 Token
let logFn = console.log;

// 已连接的安卓设备（支持多设备，按 deviceId 区分）
// deviceId = device.brand + '_' + device.model + '_' + 连接时间hash
const devices = new Map();   // deviceId -> DeviceSession

class DeviceSession {
  constructor(ws, deviceInfo) {
    this.ws = ws;
    this.device = deviceInfo;
    this.id = this._makeId(deviceInfo);
    this.state = deviceInfo.state || 'stopped';   // running / paused / stopped
    this.connectedAt = Date.now();
    this.lastPong = Date.now();
    this.pendingCmds = new Map();   // cmdId -> { resolve, reject, timer, action }
    this.cmdSeq = 0;
    this.closed = false;
  }

  _makeId(dev) {
    const raw = (dev.brand || '') + '_' + (dev.model || '') + '_' + Date.now();
    return crypto.createHash('md5').update(raw).digest('hex').slice(0, 12);
  }

  /** 向手机发送 JSON 消息 */
  send(obj) {
    if (this.closed) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      logFn('[phone] ⚠️ 发送失败 [' + this.id + ']:', e.message);
      return false;
    }
  }

  /** 下发一条指令并等待结果（Promise） */
  sendCommand(action, args, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('设备已断开'));
    if (this.pendingCmds.size >= MAX_PENDING_CMDS) {
      return Promise.reject(new Error('指令队列已满（' + MAX_PENDING_CMDS + '），请稍后重试'));
    }

    this.cmdSeq++;
    const id = 'cmd_' + this.cmdSeq + '_' + Date.now().toString(36);
    const timeout = timeoutMs || CMD_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCmds.delete(id);
        reject(new Error('指令超时（' + timeout + 'ms）：' + action));
      }, timeout);

      this.pendingCmds.set(id, { resolve, reject, timer, action });

      const sent = this.send({ type: 'cmd', id, action, args: args || {} });
      if (!sent) {
        clearTimeout(timer);
        this.pendingCmds.delete(id);
        reject(new Error('发送失败：WebSocket 已关闭'));
      }
    });
  }

  /** 处理客户端返回的结果 */
  handleResult(msg) {
    const id = msg.id;
    if (!id) return;
    const pending = this.pendingCmds.get(id);
    if (!pending) {
      logFn('[phone] ⚠️ 收到未知 id 的结果 [' + this.id + ']:', id);
      return;
    }
    clearTimeout(pending.timer);
    this.pendingCmds.delete(id);

    if (msg.ok) {
      pending.resolve(msg.data || {});
    } else {
      const err = new Error(msg.error || '未知错误');
      err.code = msg.code || '';
      err.fatal = !!msg.fatal;
      err.data = (msg.data && typeof msg.data === 'object') ? msg.data : null;   // 失败时手机也会带上最新屏幕 / batch 已完成的步骤
      pending.reject(err);
    }
  }

  /** 关闭连接 */
  close(reason) {
    if (this.closed) return;
    this.closed = true;

    // 拒绝所有等待中的指令
    for (const [id, p] of this.pendingCmds) {
      clearTimeout(p.timer);
      p.reject(new Error(reason || '连接已关闭'));
    }
    this.pendingCmds.clear();

    try { this.ws.close(1000, reason || 'close'); } catch (_) { /* [P0] 故意忽略：aegnt/phone-bridge 辅助操作失败不影响主流程 */ }
    devices.delete(this.id);
    logFn('[phone] 📱 设备断开 [' + this.id + ']:', reason || 'normal');
  }
}

// ---------- WebSocket 握手 ----------

/**
 * 处理 HTTP upgrade 请求。
 * 返回 true = 这个请求是手机 WebSocket（已处理）；false = 不是，交给下一个处理器。
 */
function handleUpgrade(req, socket, head) {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (_) { return false; }
  if (u.pathname !== WS_PATH) return false;

  const deny = (code, msg) => {
    try { socket.write('HTTP/1.1 ' + code + ' ' + msg + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (_) { /* [P0] 故意忽略：aegnt/phone-bridge 辅助操作失败不影响主流程 */ }
    try { socket.destroy(); } catch (_) { /* [P0] 故意忽略：aegnt/phone-bridge 辅助操作失败不影响主流程 */ }
    return true;
  };

  if (!WS) return deny(503, 'Service Unavailable');

  // Token 鉴权：从 Header 取（与 BridgeService.kt 的 doConnect 对齐）
  const authHeader = req.headers.authorization || '';
  const xToken = req.headers['x-baili-token'] || '';
  let token = '';
  if (authHeader.startsWith('Bearer ')) token = authHeader.slice(7).trim();
  else if (xToken) token = String(xToken).trim();

  if (!phoneToken) return deny(503, 'Phone bridge not configured');
  if (!token || !safeEq(token, phoneToken)) return deny(401, 'Unauthorized');

  if (!wss) wss = new WS.Server({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  wss.handleUpgrade(req, socket, head, (ws) => attachDevice(ws));
  return true;
}

function safeEq(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- 设备连接管理 ----------

function attachDevice(ws) {
  let session = null;
  let appHeartbeatTimer = null;

  // WebSocket 层心跳
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const pingInterval = setInterval(() => {
    if (!ws.isAlive) { try { ws.terminate(); } catch (_) { /* [P0] 故意忽略：aegnt/phone-bridge 辅助操作失败不影响主流程 */ } return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* [P0] 故意忽略：aegnt/phone-bridge 辅助操作失败不影响主流程 */ }
  }, HEARTBEAT_MS);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(String(data)); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'hello': {
        // 设备注册
        const dev = msg.device || {};
        session = new DeviceSession(ws, dev);
        // 同一台手机（品牌+型号）重连：旧连接多半已经是断了没发现的僵尸，先踢掉，免得指令发到死连接上
        for (const [, old] of Array.from(devices)) {
          if (!old.closed && old.device && (old.device.brand || '') === (dev.brand || '') && (old.device.model || '') === (dev.model || '')) {
            old.close('replaced by new connection');
          }
        }
        devices.set(session.id, session);
        logFn('[phone] 📱 设备连接 [' + session.id + ']:', dev.brand, dev.model, 'Android', dev.android, 'SDK', dev.sdk, '状态:', dev.state);
        // 回复 pong 表示握手成功
        session.send({ type: 'pong' });
        session.send({ type: 'task', active: taskCount > 0 });
        // 启动应用层心跳检测
        startAppHeartbeat();
        break;
      }
      case 'ping': {
        if (session) {
          session.lastPong = Date.now();
          session.send({ type: 'pong' });
        }
        break;
      }
      case 'control': {
        // 手机端主动变更状态（用户在悬浮球上点了启动/暂停/停止）
        if (session) {
          session.state = msg.state || session.state;
          logFn('[phone] 🔄 状态变更 [' + session.id + ']:', msg.state, msg.text || '');
        }
        break;
      }
      case 'result': {
        if (session) session.handleResult(msg);
        break;
      }
      default:
        logFn('[phone] ⚠️ 未知消息类型:', msg.type);
    }
  });

  function startAppHeartbeat() {
    if (appHeartbeatTimer) clearInterval(appHeartbeatTimer);
    appHeartbeatTimer = setInterval(() => {
      if (!session) return;
      const elapsed = Date.now() - session.lastPong;
      if (elapsed > APP_HEARTBEAT_MS) {
        logFn('[phone] 💀 应用层心跳超时 [' + session.id + ']:', elapsed + 'ms');
        cleanup();
      }
    }, APP_HEARTBEAT_MS);
  }

  function cleanup() {
    clearInterval(pingInterval);
    if (appHeartbeatTimer) clearInterval(appHeartbeatTimer);
    if (session) session.close('heartbeat timeout');
    session = null;
  }

  ws.on('close', (code, reason) => {
    logFn('[phone] 📴 WebSocket 关闭 [' + (session ? session.id : '?') + ']:', code, String(reason || ''));
    cleanup();
  });

  ws.on('error', (err) => {
    logFn('[phone] ❌ WebSocket 错误 [' + (session ? session.id : '?') + ']:', err.message);
    cleanup();
  });
}

// ---------- 对外 API ----------

/** 获取所有在线设备列表 */
function getDevices() {
  const list = [];
  for (const [id, s] of devices) {
    if (!s.closed) {
      list.push({
        id: s.id,
        device: s.device,
        state: s.state,
        connectedAt: s.connectedAt,
        pendingCmds: s.pendingCmds.size,
      });
    }
  }
  return list;
}

/** 获取指定设备会话（不传 id 则返回第一个在线设备） */
function getDevice(id) {
  if (id) return devices.get(id) || null;
  let best = null;
  for (const [, s] of devices) {
    if (!s.closed && (!best || s.connectedAt > best.connectedAt)) best = s;   // 多台时取最新连上的
  }
  return best;
}

/**
 * 向手机下发指令并等待结果。
 * @param {string} action - 指令名（screen/tap/swipe/input_text/key/open_app/wait/list_apps）
 * @param {object} args   - 指令参数
 * @param {object} opts   - 可选：{ deviceId, timeout }
 * @returns {Promise<object>} 指令执行结果
 */
async function sendCommand(action, args, opts) {
  const o = opts || {};
  const session = getDevice(o.deviceId);
  if (!session) throw new Error('没有在线的安卓设备');
  return session.sendCommand(action, args, o.timeout);
}

/** 向所有在线设备广播通知 */
function broadcastNotice(text) {
  for (const [, s] of devices) {
    if (!s.closed) s.send({ type: 'notice', text });
  }
}

// 服务端「执行任务中」计数：聊天任务开始 +1、结束 -1；0→1 / 1→0 时通知所有手机
let taskCount = 0;
function broadcastTask() {
  const active = taskCount > 0;
  for (const [, s] of devices) {
    if (!s.closed) s.send({ type: 'task', active });
  }
}
function taskBegin() { taskCount++; if (taskCount === 1) broadcastTask(); }
function taskEnd() { if (taskCount > 0) taskCount--; if (taskCount === 0) broadcastTask(); }

/** 初始化模块 */
function init(opts) {
  opts = opts || {};
  phoneToken = String(opts.token || process.env.PHONE_TOKEN || '');
  logFn = opts.log || console.log;

  // 延迟加载 ws 模块（server.js 已经安装了）
  try { WS = require('ws'); } catch (e) {
    logFn('[phone] ❌ ws 模块未安装，请运行 npm install ws');
    return;
  }

  if (!phoneToken) {
    logFn('[phone] ⚠️ PHONE_TOKEN 未配置，手机 WebSocket 端点将不可用。请在 config.json 中设置 PHONE_TOKEN。');
  } else {
    logFn('[phone] ✅ 手机 WebSocket 端点已就绪：' + WS_PATH);
  }
}

/** 关闭所有连接（服务器关停时调用） */
async function closeAll() {
  for (const [, s] of devices) s.close('server shutdown');
  devices.clear();
}

module.exports = {
  WS_PATH,
  init,
  handleUpgrade,
  getDevices,
  getDevice,
  sendCommand,
  broadcastNotice,
  taskBegin,
  taskEnd,
  closeAll,
};
