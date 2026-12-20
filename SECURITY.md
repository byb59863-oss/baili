# Security Policy

## 报告漏洞

发现安全问题请私下联系部署者/仓库维护者，不要先公开细节。报告请包含复现步骤与影响范围。

## 安全设计要点（可审计）

- **密码**：scrypt 哈希；注册密码至少 8 位；登录失败锁定（邮箱+IP / 邮箱 / IP 三维限流）；
  邮箱不存在时也做等时校验，防枚举。
- **会话**：HMAC 签名 Cookie（HttpOnly / SameSite=Lax / HTTPS 下 Secure）；普通账号
  手机+电脑各一台设备会话号，顶下线即失效；开发者会话单独 30 天有效期、无 iat 的旧
  Cookie 一律拒绝，可用 `BAILI_REVOKE_SESSIONS_BEFORE` 应急作废此前全部会话。
- **开发者账号**：由 `.env` 的 `OWNER_EMAIL` 指定，只能 Google 登录；邮箱注册/验证码/
  密码登录对开发者邮箱硬封；开发者 UID 只认第一个，不被后来登录覆盖。
- **CSRF**：带登录 Cookie 的写请求校验同源（Origin/Referer/Sec-Fetch-Site）。
- **密钥存储**：用户 API Key、Google 令牌、账号保险库、登录态 Cookie 均 AES-256-GCM
  加密；vault/cookies 主密钥放 `.env`（`VAULT_KEY`/`COOKIES_KEY`），不与密文同库；
  短信插件连接标识只存哈希，App 请求 HMAC 签名 + 时间窗 + 防重放。
- **SSRF**：服务器抓取任意 URL 统一走 net-guard 安全通道（每跳校验公网地址、
  已校验 IP 建连防 DNS rebinding、封私网/CGNAT/链路本地/元数据/6to4/NAT64/Teredo 等段）。
- **沙箱**：AI 生成的部件/网页代码在 vm 沙箱（`codeGeneration:{strings:false,wasm:false}`
  + null 原型全局）或 sandbox CSP iframe（无 allow-same-origin）中运行，不能带登录态
  调本站 API。
- **日志**：console 输出统一脱敏（token/secret/api_key/Bearer/sk- 等形态抹除）；
  500 错误不回内部细节。
- **删号清理**：注销统一清理各模块数据（含 Google 令牌撤销、短信历史、长期记忆）。
- **发布检查**：`node scripts/pack-check.js <目录>` 扫描私有文件与真实密钥/手机号形态。

## 部署者须知

- `.env` 权限 600；所有密钥各自随机生成、不要复用；`PHONE_TOKEN` 等弱口令会被启动检查警告。
- 数据目录权限 700；进程 umask 077。
- 反代须传 `X-Forwarded-Proto` 并开启 HSTS；`TRUST_PROXY_HOPS` 按实际代理层数设置。
- 定期 `npm audit` 并升级依赖；依赖清单以 package.json + package-lock.json 为准。
