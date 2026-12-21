# Baili

Baili 是一个自托管的 AI 聊天 + Agent 任务平台（Node.js / CommonJS，单进程，MySQL 存储）。
它把「像真人一样聊天」和「能真正动手干活的执行员」放在同一个网页里：

- **主聊天**：单主聊天 + 长期记忆（USER/MEMORY/PEOPLE 三文件，按账号隔离），流式回复，TTS 语音朗读。
- **任务执行员**：派活后在后台用浏览器/文件/代码工具把事情做完，结果发回聊天；任务可断点续跑。
- **文件库**：上传、预览（图片/视频原画质、Range 分段播放）、缓存与 Google Drive 云盘互转。
- **插件**：Gmail / Google Drive（各自独立授权）、短信（手机 App 转发，见下）。
- **多模型**：用户在「模型 API」页填自己的 API Key、自己选模型；Key 加密存储，服务器不写死任何 Key。

## 自部署

要求：Node.js ≥ 22、MySQL 8（或 MariaDB）、一台能跑 Chrome 的 Linux 服务器（任务浏览器需要）。

生产服务必须以 `www` 用户运行，且只绑定 `127.0.0.1:3000`；`server.js` 会拒绝 root 启动。建议使用仓库里的 systemd 单元，见 [`docs/deployment.md`](docs/deployment.md)。systemd 会在进程意外退出后自动重启。

```bash
git clone <this-repo> baili && cd baili
npm ci --ignore-scripts        # 依赖装在项目目录；生产环境也可装在上层目录
cp .env.example .env           # 本地开发用；生产建议把环境变量放在 /etc/baili/baili.env
# 必填：DB_*（MySQL）、SESSION_SECRET、OWNER_EMAIL（你的 Google 邮箱 = 开发者账号）
node server.js                 # 仅作为非 root 的 www 用户运行；默认监听 127.0.0.1:3000
```

数据目录默认在项目同级的 `baili-data/`（不在源码目录里），打包/更新源码不会带上用户数据。
`.env` 绝不要提交到任何仓库；发布前可跑 `node scripts/pack-check.js <目录>` 做密钥/私有文件扫描。
生产环境设置独立 32 字节十六进制 `COOKIES_KEY`，避免数据库中保存解密密钥；已有登录态的迁移与备份说明见部署文档。

上下文控制会在每轮 `[ctx]` 日志中记录工具定义、历史/返回字数及提供商回报的实际输入 token；日志同时显示按需延迟加载工具定义前后的字符差值。token 数以模型接口实际 usage 为准，不把字符换算冒充实测 token。

优化依据：ReAct（推理与行动交替，Yao et al., 2022, [arXiv:2210.03629](https://arxiv.org/abs/2210.03629)）、Reflexion（基于反馈的自我修正，Shinn et al., 2023, [arXiv:2303.11366](https://arxiv.org/abs/2303.11366)）、MemGPT（分层上下文/记忆管理，Packer et al., 2023, [arXiv:2310.08560](https://arxiv.org/abs/2310.08560)）、WebArena（浏览器任务评估，Zhou et al., 2023, [arXiv:2307.13854](https://arxiv.org/abs/2307.13854)）及 NIST AES-GCM 规范（[SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)）。引用用于说明设计依据，不代表本次已运行这些论文的完整基准。

## 模型输入量化

`node scripts/measure-context.js --demo` 可用给定的 35 工具 / 31.4k 工具字符 / 10.3k 系统字符构造可复现的合成样本（不是线上采样）。量化本地原始快照时，使用 `node scripts/measure-context.js --input request.json`，JSON 至少包含 `taskText`、`messages` 和未裁剪的 `tools`；脚本仅本地读取，不输出提示词内容。token 估算仅用于趋势比较，准确输入 token 以模型接口返回的 `usage.prompt_tokens` / `usage.input_tokens` 为准，图片 token 不计入字符估算。

## 数据安全声明（重要）

Baili 是**自托管**软件：谁部署，谁就是运营者，数据都在运营者自己的服务器上。本项目没有
任何把用户数据发给项目作者的通道——源码全部公开，可自行审计（见 SECURITY.md / PRIVACY.md）。

但使用者必须知道运营者的可见性边界：

- **运营者（开发者账号）可以看到**：注册用户的邮箱、昵称、注册时间、用量统计（控制台账号列表）。
- **运营者默认看不到、但技术上在服务器上**：聊天记录、长期记忆、文件、任务记录都存在运营者
  服务器的 MySQL / 数据目录里。运营者如果直接查数据库，是能看到的——这是所有自托管聊天
  服务的共同事实，使用前请确认你信任运营者，或自己部署一份。
- **加密存储的**：用户填的模型 API Key、Google 授权令牌、账号保险库、浏览器登录态 Cookie
  均 AES-256-GCM 加密落盘，主密钥在 `.env` / 数据目录密钥文件，不进数据库。
- **短信插件**：装了配套 App 并主动连接后，手机收到的短信会转发到服务器：新短信只存内存
  30 分钟；历史短信（App 同步收件箱）明文存服务器数据目录（0600 权限，每人 ≤500 条、
  保留 90 天），卸载插件即删除。每个用户用自己的连接标识，互不可见。**不想让服务器看到
  短信，就不要装这个插件。**
- **手机桥接**：开发者可通过手机 App 桥接操控自己绑定的手机（点击/输入/截图等），
  仅开发者账号、需手机端主动连接，普通用户不受影响。
- **Google 授权**：Gmail 插件申请 gmail.readonly + gmail.send（发信需用户在聊天里确认）；
  Drive 插件申请 drive.readonly + drive.file + drive.appdata。令牌加密存储，卸载即向
  Google 撤销并删除本地令牌。
- **对话档案（convmem）**：对话过程记录明文存数据目录，默认保留约 45 天后自动清理。
- **内容会发给模型厂商**：聊天内容、任务指令、你让 AI 看的文件/图片，会发送到你所选模型
  的厂商 API（如 DeepSeek、Gemini 等）。用谁的模型，就受谁的隐私政策约束。
- **删号**：注销账号会统一清理资料、对话、任务、文件、API Key、短信设备与历史、
  Google 令牌（向 Google 撤销）、长期记忆、对话档案、登录态 Cookie、账号保险库与
  API 中转密钥。

## 协议

AGPL-3.0-only，见 LICENSE。修改后对外提供网络服务，须按 AGPL 公开修改后的源码。
