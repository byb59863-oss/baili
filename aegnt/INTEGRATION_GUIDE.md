# 手机操控模块集成指南

本文档说明如何将 `phone-bridge.js`、`aegnt-phone-tool.js`、`phone-route.js` 集成到现有 EitCR 服务端。

## 新增文件清单

| 文件 | 位置 | 说明 |
|------|------|------|
| `phone-bridge.js` | `src/aegnt/` | WebSocket 端点，管理安卓设备连接 |
| `aegnt-phone-tool.js` | `src/aegnt/` | AI Agent 工具接口 |
| `phone-route.js` | `src/routes/` | HTTP API（调试用） |

## 配置项

在 `config.json` 中添加：

```json
{
  "PHONE_TOKEN": "your-secure-token-here"
}
```

或通过环境变量设置：`PHONE_TOKEN=your-secure-token-here`

此 Token 必须与安卓客户端 BridgeService 中配置的 Token 一致。

---

## 修改 1：server.js — 引入模块

在 server.js 顶部的 require 区域（约第 20-50 行），添加：

```javascript
const phoneBridge = require('./aegnt/phone-bridge');
const phoneTool = require('./aegnt/aegnt-phone-tool');
const phoneRoute = require('./routes/phone-route');
```

## 修改 2：server.js — 初始化 phone-bridge

在 `(async () => { ... })()` 初始化块内（约第 5672 行之后，`server.listen` 之前），添加：

```javascript
// 手机 WebSocket 桥接
phoneBridge.init({
  token: cfg('PHONE_TOKEN', ''),
  log: (...a) => console.log(...a),
});
```

## 修改 3：server.js — WebSocket upgrade 处理

找到现有的 `server.on('upgrade', ...)` 代码（约第 5605 行），修改为：

```javascript
server.on('upgrade', (req, socket, head) => {
  // 手机 WebSocket（Token 鉴权，不依赖 Cookie）
  try { if (phoneBridge.handleUpgrade(req, socket, head)) return; } catch (e) { console.warn('⚠️ 手机WebSocket握手失败：' + e.message); }
  // 实时浏览器（Cookie 鉴权）
  try { if (aegntLive.handleUpgrade(req, socket, head, { getSession })) return; } catch (e) { console.warn('⚠️ 实时浏览器握手失败：' + e.message); }
  try { socket.destroy(); } catch (_) {}
});
```

**注意**：phoneBridge.handleUpgrade 必须在 aegntLive.handleUpgrade **之前**调用，因为两者通过 URL path 区分（`/api/phone/ws` vs `/api/aegnt/live/ws`），顺序不影响正确性，但手机连接不应被浏览器逻辑拦截。

## 修改 4：server.js — HTTP 路由注册

在 `mainHandler` 函数内的路由分发链中（找到现有 HTTP 路由分发链），添加：

```javascript
// 手机操控 HTTP API（开发者专用）
const phoneHttpHandler = phoneRoute.init({ readBody, isDeveloperSession, getSession });
```

然后在请求处理链中合适位置调用：

```javascript
if (await phoneHttpHandler(req, res)) return;
```

## 修改 5：server.js — 关停清理

在 `process.on('SIGINT'/'SIGTERM')` 处理器中（约第 5731 行），添加：

```javascript
try { await phoneBridge.closeAll(); } catch (_) {}
```

## 修改 6：aegnt-helpers.js — 注册工具元数据

在 `AEGNT_TOOLS` 数组（约第 19 行）末尾添加：

```javascript
{
  name: 'phone_control', title: '安卓手机操控',
  description: '远程操控已连接的安卓手机。支持读屏(screen)、点击(tap)、长按(long_press)、滑动(swipe)、输入文字(input_text)、按键(key)、启动应用(open_app)、等待(wait)、列出应用(list_apps)。每次操作后自动返回最新屏幕内容。',
  file: 'aegnt-phone-tool.js', version: 1,
  capabilities: ['phone_automation', 'accessibility', 'mobile_control'],
  inputs: ['action', 'args']
},
```

## 修改 7：aegnt-agent.js — 工具分发

在 aegnt-agent.js 的工具执行分支中（搜索 `if (name === 'browser')` 附近，约第 1861 行），在其**前面**添加：

```javascript
if (name === 'phone_control') {
  const phoneToolMod = require('./aegnt-phone-tool');
  try {
    out = await phoneToolMod.run(args, { signal: state.signal, developer: !!state.developer });
  } catch (e) {
    out = JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
  return out;   // 注意：这里直接 return，不走后面的通用工具执行逻辑
}
```

**重要**：需要确认 agent 主循环中工具调用的返回值处理方式。如果是在一个 switch/if-else 链里，确保 `phone_control` 分支有正确的 return/break。

## 修改 8：aegnt-agent.js — System Prompt 注入

在构建系统提示词的函数中（搜索 `buildSystemPrompt` 或拼接 system message 的位置），添加手机操控说明：

```javascript
const phoneToolMod = require('./aegnt-phone-tool');
// 在 system prompt 末尾追加
systemPrompt += '\n\n' + phoneToolMod.PHONE_SYSTEM_PROMPT;
```

---

## 验证步骤

### 1. 启动服务器

```bash
cd src && node server.js
```

确认日志中出现：
```
[phone] ✅ 手机 WebSocket 端点已就绪：/api/phone/ws
```

### 2. 连接安卓客户端

在手机上打开百里手机助手，填入服务器地址和 Token，启动服务。

### 3. 检查设备在线

```bash
curl -b 'baili_sid=YOUR_SESSION_COOKIE' http://localhost:3000/api/phone/devices
```

应返回：
```json
{"ok":true,"devices":[{"id":"abc123","device":{"model":"Pixel 6","brand":"Google",...},"state":"running"}]}
```

### 4. 测试指令下发

```bash
curl -X POST -H 'Content-Type: application/json' \
  -b 'baili_sid=YOUR_SESSION_COOKIE' \
  -d '{"action":"screen"}' \
  http://localhost:3000/api/phone/command
```

### 5. Agent 对话测试

在聊天中对 AI 说："帮我看看手机上现在是什么界面"，Agent 应自动调用 `phone_control` 工具的 `screen` 动作。

---

## 协议对照表

| 安卓客户端 (BridgeService.kt) | 服务端 (phone-bridge.js) | 说明 |
|------|------|------|
| `normalizeUrl()` → ws/wss | `WS_PATH = '/api/phone/ws'` | 路径匹配 |
| `Header: Authorization: Bearer xxx` | `handleUpgrade()` 解析 Bearer | Token 鉴权 |
| `Header: X-Baili-Token` | `handleUpgrade()` 解析 X-Baili-Token | 备用 Token 头 |
| `sendHello()` → `{type:"hello", device:{...}}` | `attachDevice()` 处理 hello | 设备注册 |
| `heartbeatTask` → `{type:"ping"}` 每20s | `APP_HEARTBEAT_MS = 25000` | 应用层心跳 |
| `onMessage` → `{type:"cmd"}` | `sendCommand()` → `{type:"cmd", id, action, args}` | 指令下发 |
| `processCmd()` → `{type:"result", id, ok, data}` | `handleResult()` 匹配 id | 结果回传 |
| `control()` → `{type:"control", state}` | `attachDevice()` 更新 state | 状态同步 |
| `safeSend()` synchronized | `ws.send()` 单线程 | 发送安全 |

## 安全注意事项

1. **PHONE_TOKEN 必须足够长且随机**：建议 32 字节以上，用 `crypto.randomBytes(32).toString('hex')` 生成
2. **生产环境必须使用 wss://**：避免 Token 和操作数据明文传输
3. **HTTP API 仅限开发者**：phone-route.js 已内置 isDeveloperSession 校验
4. **指令超时保护**：每条指令默认 30 秒超时，防止僵尸指令堆积
5. **消息大小限制**：单条 WebSocket 消息上限 256KB，防止内存攻击
