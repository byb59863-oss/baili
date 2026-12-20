# 安卓手机远程操控模块

## 架构概览

```
┌─────────────────┐     WebSocket      ┌──────────────────┐     HTTP/WS     ┌─────────────┐
│  百里手机助手     │ ◄═══════════════► │  phone-bridge.js  │ ◄═════════════► │  server.js  │
│  (Android App)   │   /api/phone/ws    │  (设备管理+协议)   │                 │  (EitCR)    │
│                  │                    │                   │                 │             │
│ • PhoneA11ySvc   │   cmd/result       │ • DeviceSession   │   deps注入      │ • Agent核心  │
│ • ActionRunner   │   hello/ping       │ • Token鉴权       │ ◄─────────────► │ • 工具分发   │
│ • ScreenReader   │   control/notice   │ • 心跳检测        │                 │ • System提示 │
│ • BridgeService  │                    │ • 指令超时        │                 │             │
└─────────────────┘                     └──────────────────┘                 └──────┬──────┘
                                                                                    │
                                                                     ┌──────────────▼──────┐
                                                                     │ aegnt-phone-tool.js│
                                                                     │ (Agent工具接口)     │
                                                                     │                    │
                                                                     │ • run(args, opts)  │
                                                                     │ • PHONE_SYSTEM_    │
                                                                     │   PROMPT           │
                                                                     │ • getFunctionDef() │
                                                                     └────────────────────┘
```

## 文件清单

| 文件 | 说明 |
|------|------|
| `phone-bridge.js` | WebSocket 端点，管理安卓设备连接、协议解析、指令转发 |
| `aegnt-phone-tool.js` | AI Agent 工具接口，参数校验、结果格式化、System Prompt |
| `phone-route.js` | HTTP API（调试用），列出设备、直接下发指令、广播通知 |
| `server-patch.js` | server.js 自动补丁脚本 |
| `helpers-patch.js` | aegnt-helpers.js 自动补丁脚本 |
| `agent-patch.js` | aegnt-agent.js 自动补丁脚本 |
| `INTEGRATION_GUIDE.md` | 详细集成指南 |

## 快速开始

### 1. 配置 Token

在 `config.json` 中添加：
```json
{ "PHONE_TOKEN": "用 crypto.randomBytes(32).toString('hex') 生成的随机字符串" }
```

### 2. 应用补丁

```bash
cd src/aegnt
node server-patch.js apply
node helpers-patch.js apply
node agent-patch.js apply
```

### 3. 手动完成 System Prompt 注入

编辑 `aegnt-agent.js`，在构建 system prompt 的位置追加：
```javascript
systemPrompt += '\n\n' + require('./aegnt-phone-tool').PHONE_SYSTEM_PROMPT;
```

### 4. 重启服务器

```bash
cd src && node server.js
```

### 5. 连接手机

在手机上打开百里手机助手 → 填入服务器地址和 Token → 启动服务。

## 支持的指令

| 指令 | 参数 | 说明 |
|------|------|------|
| `screen` | 无 | 读取当前屏幕，返回带编号的 UI 节点列表 |
| `tap` | `node` 或 `x,y` | 点击元素 |
| `long_press` | `node` 或 `x,y` | 长按元素 |
| `swipe` | `dir` 或 `x1,y1,x2,y2` | 滑动屏幕 |
| `input_text` | `text`, `node?`, `append?` | 输入文字 |
| `key` | `name` | 系统按键（back/home/recents等） |
| `open_app` | `pkg` 或 `name` | 启动应用 |
| `wait` | `ms` | 等待指定毫秒 |
| `list_apps` | `query?` | 列出已安装应用 |

## Agent 对话示例

用户："帮我打开手机上的微信"

Agent 内部流程：
1. 调用 `phone_control({ action: "open_app", args: { name: "微信" } })`
2. 收到结果：`{ ok: true, data: { pkg: "com.tencent.mm", name: "微信", switched: true, screen: "[1] EditText \"搜索\" [edit]\n[2] LinearLayout ... " } }`
3. 回复用户："已打开微信，当前显示主界面..."

用户："帮我搜索联系人张三"

Agent 内部流程：
1. 调用 `phone_control({ action: "tap", args: { node: 1 } })` — 点击搜索框
2. 调用 `phone_control({ action: "input_text", args: { text: "张三" } })` — 输入搜索词
3. 根据返回的屏幕内容继续操作...

## 安全设计

- **Token 鉴权**：WebSocket 握手时验证 Bearer Token，使用 timingSafeEqual 防时序攻击
- **开发者限定**：HTTP API 仅开发者账号可访问
- **指令超时**：默认 30 秒，防止僵尸指令
- **消息限大小**：单条 256KB 上限
- **心跳双保险**：WebSocket ping（25s）+ 应用层心跳（25s 检测客户端 20s ping）
- **无 Cookie 依赖**：手机端不需要浏览器登录态

## 与现有系统的关系

- **不替代 browser 工具**：browser 操控网页（Puppeteer），phone_control 操控手机原生 UI
- **互补使用**：Agent 可以在同一个任务中交替使用两个工具（如：浏览器下单 + 手机收验证码）
- **共享短信通道**：aegnt-sms.js 的短信转发仍然可用，phone_control 提供额外的原生 UI 操控能力
