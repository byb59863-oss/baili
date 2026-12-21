# 2026-12-21 成人主题内容处理修正

- 服务条款不再仅因内容属于成人主题就一概禁止；仍明确禁止涉及未成年人、未经同意的私密影像、偷拍、性剥削、胁迫及隐私侵害，并受适用法律和上游模型服务商规则约束。
- 生图代理按用户原文提交提示词，不再自动删除成人相关词语或替换成委婉的时尚描述。
- 移除内容审核拒绝后的自动换模型、删词改写、压缩上下文重试及换浏览器入口等规避式重试路径；额度、限流、网络故障的正常故障转移保持不变。
- 服务商返回 `content_filter` / `sensitive` 时，明确提示这是上游审核结果；Baili 项目不伪装为已生成，也不自动换服务商再次请求。
- 新增 `tests/adult-content-policy.test.js` 回归测试。

# 2026-12-02 只用「模型 API」页导入的 Key（v105）

- 服务器文件（.env / config.json）里的 DeepSeek、Kimi、智谱、移动云 Key 不再生效，模型只来自控制台「模型 API」页导入的 Key；`USE_FILE_KEYS=1` 可恢复旧行为。
- 联网搜索去掉 Kimi（和之前去掉的智谱一起）：搜索源只剩 SearXNG → 浏览器兜底。
- 小模型（标题 / 搜索词改写）兜底链只剩百炼 Qwen Turbo，去掉智谱 Air 和 DeepSeek。

# 2026-12-02 联网搜索不再用智谱（v105）

- 搜索源只剩 SearXNG → Kimi → 浏览器兜底（`runWebSearchRaw` 与快速搜索 `fastSearchOnce` 都去掉了智谱）；Kimi 的对冲时间从 3×SEARCH_HEDGE_MS 提前到 SEARCH_HEDGE_MS。选用智谱模型聊天不受影响。

# 2026-12-02 对话员流式输出（v105）

- 修复：对话员回复慢、一直转圈。原因：对话员这条路径没有流式——要等「模型决定搜 → 搜索 → 模型写完整段」全部结束才一次性显示（工具循环有 `onDelta` 推送，`chat/front-search.js` 没接）。现在正文边写边推给前端（`delta` 事件，约 60ms 一批），第一个字出来就能看到。
- 内部指令标记（【派活：…】【停止：#…】等）在预览里不露出来，哪怕被切成几段；最终内容仍以 done 为准。
- 搜索那几秒保留上一轮已经写出的话（比如「我查一下」），新一轮真出字时才先清再写，不会空白。
- 日志：`🧵 对话员第 N 轮：模型 xxxms（首字 xxxms） → 要搜索 n 个`，可以直接看出慢在模型、搜索还是第二次回复。
- tests：`front-search.test.js` 新增 5 个用例。

# 2026-12-02 对话员联网搜索 / 搜索提速（v104）

- 修复：对话员（Muse 前台）以前是「一次不带工具的回复」，手里没有搜索工具，提示词又让它简单问答直接答，所以「巴菲特死了」这类消息只能凭训练记忆回答，记忆过期就答成「没这回事、是谣言」。现在对话员带 `web_search` 一个工具，由正在聊天的模型自己决定查不查（`chat/front-search.js`）：没搜就是一次普通回复，搜了就是 搜索 → 把结果交回 → 再回复一次，最多 3 轮。不用关键词、不另起小模型做路由。
- 对话员提示词只加了一条原则：现实世界会变的事先查再答，查到的和记忆冲突以查到的为准，没查过不要说「没这回事」。
- 聊天口吻的采样参数（temperature 1.1 / presence 0.8 / frequency 0.3）原来只在 `callDeepSeek` 里设置，现在经 `chatOnce` 的 `copts.sampling` 带过去（仅 deepseek 且关思考时生效）；手里有搜索资料后降到 0.4，照资料说。
- 搜索提速（`chat/search-race.js`，`runWebSearch`）：以前是 SearXNG（最多 8 秒，空结果再重搜一次）→ 无头浏览器搜 Google/Bing/百度（每个引擎最长 25 秒）→ 智谱 → Kimi，前一个失败才试下一个，最慢的排在最快的前面。现在 SearXNG 立刻开跑，`SEARCH_HEDGE_MS`（默认 1500 毫秒）还没出结果就把智谱也放出来一起跑，再过两倍时间放出 Kimi；任何一个失败 / 空结果，下一个立刻上；谁先拿到非空结果用谁；无头浏览器只在前面全部失败后才跑。
- 搜索结果缓存：同一个搜索词 `SEARCH_CACHE_MS`（默认 60 秒）内直接用上次的，同时在跑的相同搜索词共用一次请求，失败不缓存。
- 交回模型的搜索结果截到 `FRONT_SEARCH_CHARS`（默认 3500 字）以内、在一条结果的边界上截；同一轮的几个搜索并发跑。
- 日志：`🔎 search ok：来源 耗时ms`、`🧵 对话员联网搜索：「搜索词」 耗时ms`。
- tests：新增 `search-race.test.js`、`front-search.test.js`（共 28 个用例）。

# 2026-12-01 并发与限流（按 SCNet-Max 实测）

- 限流器：新增每分钟请求数（RPM）闸门（超算默认 27/分钟，`<PROVIDER>_RPM` 可调，0=不限）。429 是按请求速率直接拒绝、不排队，所以先在本地排队、窗口腾出再发；批量请求只用 80%，其余留给聊天。撞 429 后 RPM 上限降 15%，一分钟没有 429 再回升。
- 超算并发默认 24→26；探测值最低按 8 用（短请求探测会先撞 RPM，把 RPM 误读成并发上限）。
- 修复：并发上限未知的服务商上，批量（3D 分部件）请求会永远排队不发（`Infinity - Infinity = NaN`）。
- 任务引擎：全站并发动态增减（`TASK_MAX_RUNNING` 起步 / `_CEIL` 上限 / `_FLOOR` 下限）。有压力（刚撞 429 / 排队过长 / RPM 快满）时不再放新任务，没压力且有排队时每 15 秒升 1。已经在跑的不会被打断。
- `.env`：`AEGNT_PARTS_BATCH` 8→4（批更小，同时开的路数更多、最慢一批更短）。

## v90：任务标题 / 问进度
- 没带标题的任务在拆步骤时顺带起短标题，不再直接用原话。
- 问进度不再被补派成新任务。

## v89：下载默认实时中转 / 任务步骤日志
- 任何格式的网上文件默认点了才实时中转；明说存到文件库、或直链验证不过才先下到服务器。
- 任务页点某一步可展开日志（参数、过程、思考与代码最新一段、结果）。

## v88：卡片配色
- VPN / 通用 / API / 权限 / 应用 / 直链卡片统一为白底、灰蓝描边、黑色主按钮，去掉紫色。

## v87：下载卡片重做 / VPN 请求 / 找书
- 下载卡片：一行式（类型、文件名、大小、细线下载图标），去掉「查看内容」和紫色。
- 有 VPN 授权的账号提到 VPN / 客户端时走带工具的流程，不再被对话员拒绝。
- 找书：先查文件库，公版 / 开放授权才下载；版权期内的书不找盗版。

## v86：任务附件丢失 / 删文件 / 任务进展
- 对话里说发了安装包却没有卡片：任务结果把下载卡片、直链卡片、应用卡片过滤掉了，前端还丢掉普通文件卡片。现在都带到对话里；没有任何附件时不允许说「在附件里」。
- 删垃圾 zip 一直做不成：文件库没有删除工具。新增 file_library_delete（只按 id；云盘那份进回收站）。
- 长任务像没反应：任务页现在显示生成中的实时进展。
- 任务标题不再带「【对话背景】」。

## 文件删除：服务器和云盘一起彻底删
- 手动删除：服务器记录和本体、云盘里这份和所有同内容副本一起永久删除（不进回收站）；云盘没删完会提示并自动重试。
- 删过的内容按 sha256 记下（新表 wj_deleted，启动自动建），重启对账、补库脚本不再带回来；重新上传同一份照常。
- 缓存到期等自动清理保持原样（云盘里进回收站）。

## v42：字号对照 Claude app 截图校准
- v41 手机字号 15px 比 Claude 大（字宽 32px vs 29px），改为 13.5px；行距 1.7 → 1.6；段落间距 .5em、列表项间距 .25em，与截图一致

## v41：聊天排版对齐大厂（字号 / 行距 / 列表悬挂缩进）
- 手机上正文字号实际只有 14px（被 max-width:720px 那条规则压到下限），改为约 16px（Material body 16sp、iOS body 17pt）；行距 1.6 → 1.7（中文偏高一点更舒服）
- 回复逐行成块、块间留间距；「1. xxx」「- xxx」做成悬挂缩进列表（换行后对齐正文）；列表和前后段落之间有间距；```代码``` 按等宽显示
- 中文断行：text-wrap:pretty + line-break:strict，减少单字孤行、标点开头

## v40：普通问答秒回 / 只有动手任务才出执行日志 / 回复排版
- 慢的原因：默认强度「中」= 先思考再答，且每个问题都带 30 个工具说明书（约 3 万 token）。新增纯问答快速通道（chat/plain-question.js）：短的「为什么 / 是什么 / 区别」类问题不带工具、不开思考；有搜索 / 实时 / 文件 / 链接 / 图片 / 动手迹象的照旧走完整流程；手动选「高」或深度思考不降级
- 超算（callCompat）显式传 enable_thinking，普通问答不再默认思考
- 执行日志卡片：只有真的调工具 / 写文件 / 开浏览器等才出现；纯问答的 start / analyze / trace 元信息先暂存，动手后再补进卡片
- 回复排版：提示词改成「第一句给结论、分点、关键词加粗、不超过 6~8 行、不加客套结尾」；前端不再把段落间空行压掉，支持 **加粗** / `代码` / # 标题

## 审计整改（第二批，2026-11-29）
**安全**
- SEC-06 / ARCH-04：新增 `core/net-guard.js`，「内网 / 本机 / 元数据地址」判断全站一份实现（补上 CGNAT、基准测试段、多播、6to4、NAT64、IPv4 映射）；helpers / live / browser / video 都改用它。
- SEC-07：新增 `core/keys.js`，会话 / 链接 / 云盘按用途 HKDF 派生密钥，可用 `BAILI_KEY_<用途>` 单独轮换；旧签名、旧密文过渡期内仍认（`BAILI_LEGACY_KEYS=0` 关闭）；云盘令牌启动后自动迁到新密钥。
- SEC-04：开发者会话默认 30 天过期（`BAILI_DEV_SESSION_DAYS`）；`BAILI_REVOKE_SESSIONS_BEFORE` 应急作废；任务表不再存会话号 sv，运行时按账号重建。
- SEC-10：统一安全响应头（SAMEORIGIN / nosniff / Referrer-Policy / HSTS），`BAILI_SECURITY_HEADERS=0` 可关。
- SEC-11：yt-dlp 只拿到干净的环境变量。
- SEC-09：任务附件链接按协议白名单渲染（站内路径 / http(s) / data:image），服务端也过滤。
- SEC-02：发布包不再带 `.env`（改 `.env.example`，只有键名）；`scripts/pack-check.js` 检查目录或 zip；启动时警告过短的密钥（`BAILI_STRICT_SECRETS=1` 时拒绝启动）。
- SEC-05 / SEC-03（server_ops）：按你的决定保持现状，不改。
**可靠性 / 正确性**
- STAB-01：未捕获异常默认「紧急保存 → 退出」交给进程管理器重启（`BAILI_UNCAUGHT_POLICY=continue` 回旧行为）；Promise 拒绝 60 秒内 ≥10 次也退出。
- QA-04 / QA-05：置信度不再因模型说「已验证」加分；全部工具成功不再自动到最高档；历史通过率按任务类型统计并参与校准；网页生成结果带结构化 `verification`，soft_fail 计入失败。
- QA-02 / TEAM-01：目标核对员出错记为未核对；员工状态深拷贝；前置任务失败则依赖它的任务不执行（`TEAM_RUN_AFTER_FAIL=1` 回旧行为）；员工 20 分钟时限（`TEAM_WORKER_MS`）；审核员 PASS/FAIL 结构化，读不出来标「未审核」。
- QA-03：任务多一个 `verification` 字段（完成 = unverified「模型自查」，失败但做完一部分 = partial），前端显示。
- REL-03：批量动作逐项执行、逐项返回 `done / failed`。
- STORE-01 / 02：文件覆盖单条语句完成；删除任务走事务；动作记录最多每 1.5 秒写一次；刷新会话只改未结束任务。
- BR-01：浏览器名额由 release 直接移交，不再出现 active 超限。
- MODEL-01：系统 key 的额度 / 限流 / 临时失效记录，不再连累用户自己的 key。
- META-01：`escalate`（第二次强制换策略后升档）和目标漂移检测真正实现。
- PLAN-01：熔断接入主循环（连续 5 步失败提示换思路或如实汇报）。
- REFL-01：经验带 owner 只给本人用；残留锁 30 秒清除，拿不到锁就跳过这次写入；被淘汰的条目不再从磁盘复活；记录命中后的成败，长期没用的清掉。
- CAP-01：中转接口额度「预占」，并发请求不能越过日额度；Key → 用户建索引。
- MEM-01：三张按用户 / 主机增长的表封顶并定时清理。
- LOW-01 / 03 / 04 / 05、TEST-01：去掉用异常做控制流、悬空 Promise 加 catch、集合封顶、测试还原环境变量。
**结构**
- ARCH-01 / 03：确认无人引用的 error-handler、knowledge-graph、三个一次性补丁脚本移到 `_archive/`（见 `_archive/README.md`）。
**未做 / 部分**
- REL-01：并行预取的只读工具在提前结束时仍无法中途取消（工具层没有统一的取消信号）；其余取消路径沿用上一批。
- OBS-01：只有执行链路日志；全库 console 迁移未做。ARCH-02（三套循环合并）、TEST-02（依赖缺失）、COMP-01（产品决策）未改。

## 提速第一批（执行速度）

- 前置准备不再被规划拖住：规划默认 low 思考强度并设 10s 上限（`AEGNT_PLAN_EFFORT` / `AEGNT_PREP_PLAN_MS`），经验检索设 3s 上限（`AEGNT_PREP_RX_MS`）；超时直接开工。设为 0 / high 即回到旧行为。
- 复核员（Critic）默认 medium 强度并设 60s 上限（`AEGNT_CRITIC_EFFORT` / `AEGNT_CRITIC_TIMEOUT_MS`）。
- runAgent 同一轮里的出图 / 出视频 / 下载可并行（`AEGNT_PARALLEL_HEAVY=0` 关闭）；聊天循环不受影响。
- 内容审核/拒答重试等待 3s×n → 0.8s×n，断连重试 5s×n → 2s×n（`AEGNT_RETRY_FILTER_MS` / `AEGNT_RETRY_TRANSIENT_MS`）。
- 修：`withTimeout` / `withMs` 的定时器现在会清除，超时文案按真实秒数显示。
- 新增 `core/deadline.js`、`tests/speed-deadline.test.js`；`tests/agent-upgrade.test.js` 里一条与代码设计不一致的旧断言已对齐。

## 审计整改（2026-11-29）
- 验收状态 passed / partial / unverified / failed：复核没跑成不再显示「通过」
- 服务端执行链路日志 core/trace.js（DATA_DIR/.baili/trace，BAILI_TRACE=0 关闭落盘），执行日志开头带服务端耗时汇总
- 会话快照按账号隔离、接口要求登录、异步写盘
- 登录会话服务端过期；浏览器工具对非开发者拦内网；任务附件链接限制协议
- World Model 参数错位、规划器依赖 id、整轮超时后后台继续跑、编程任务重试超时限 修复
- 任务目标未达成的等待由固定 10 分钟改为 15 秒 / 1 分 / 3 分 / 10 分递增

## 删掉「工作台」「控制台」页面；白莉查看 / 修改额度数值优化
- 底部导航 5 个按钮都保留；点「工作台」「控制台」和「任务」一样只提示「还没做」。删除 public/quota-ui.js 及它在 server.js 静态文件名单、index.html 里的引用。/api/quota/* 接口不动（「我的 API」卡片还在用）。
- 原来只在「控制台」页里的 今日额度 / 签到，并进「我的 API」卡片（今日剩余 / 已用 + 签到按钮）。
- api_settings 修复：参数 value 的 type 是数组（['integer','string','null']），Kimi / Gemini 这类严格校验工具 schema 的模型会拒绝整次请求，开发者登录时聊天因此出错；改成单个 string。
- api_settings 优化：新增 user_get（看某个账号今天用了多少 / 上限 / 单独额度 / 累计 / 签到 / Key 数）；get 加上账号数、已发 Key 数、停用数；数字认 300万 / 3m / 1.5亿 / 带逗号；写错的数字整次不改；改动返回「改前 → 改后」，写进控制台「改动记录」，并等落库完成再回复。
- chat/cards.js：开发者系统提示补一段「看 / 改额度数值用 api_settings，权限 / 封号 / 规则用 console_ops」；chat-agent.js 补 console_ops 的显示名。
- 新增 tests/api-settings.test.js（7 项）。

## 新增 api_settings（开发者专用）
- 工作台页面里删掉的 API 数值，改为让白莉在聊天里改：每人可申请几个 / 全站最多发几个 / 每天免费 token / 签到赠送 / 全站每日上限 / 暂停申请；另可停用·恢复账号额度、给账号单独设每天 token、作废某账号 Key（作废需开发者确认）。
- aegnt/aegnt-api-settings.js 只调 account/apirelay.js 新导出的 adminAct / adminPeek，规则与存储没动；账号列表不回给模型。

## API 改成聊天卡片
- 控制台删掉「我的 API」栏；工作台删掉 API 相关项（每人可申请几个 / 全站最多发几个 / 暂停申请 / 每个用户的 API 数与「作废 Key」），其余额度设置保留（卡片改名「额度设置」）。
- 新增工具 api_card（chat/apicard.js）：用户问 API / 接口 / Key 时，聊天里弹出「我的 API」卡片（复制地址 / 申请 API / 重置 Key）。新 Key 只在点按钮那一次显示，不经过模型、不进聊天记录；申请上限、暂停申请、额度仍由 account/apirelay.js 的 /api/quota/* 判断（后端没改）。

## 安全修复：非开发者账号不能读项目源码
- list_files / read_file / grep_code / project_map / check_syntax：只对开发者账号注册，执行层再校验一次（state.developer）。
- edit_file / write_file / restore_file（量化文件）：只对开发者账号注册，执行层再校验。
- 项目文件索引不再注入非开发者的系统提示；提示词里「去读源码」的指令对非开发者移除（保留回测铁律其余条款）。
- chat-tool-helpers：CHAT_TOOL_DEV_ONLY 补上读源码工具。

## API 中转通用化（2026-11-28）
- /v1 接口按 OpenAI 通用格式适配各种平台和开源智能体：支持 OPTIONS 预检和 CORS（浏览器里的纯前端客户端也能直连）；路径认 /v1、/api/v1、/chat/completions、/models；Key 认 Authorization: Bearer / x-api-key / api-key；model 随便填；developer 角色自动转 system。
- 上游 429 走 chat/provider-limiter 退避重试，用完仍被限流才返回 429（带 Retry-After）；错误体改成 OpenAI 格式（code / type）。
- 对外只叫 Baili：响应里去掉上游模型名、system_fingerprint，并在请求最前面补一句身份（环境变量 BAILI_API_IDENTITY 可改，设成 off 关闭）。
- 「我的 API」：别人填本站申请的 sk-baili- Key 时，不再被当成超算（SCNet）去检测，改为识别成「Baili」，模型清单只有 Baili 一个；模型弹窗里不重复列（内置 Baili 用的是同一份额度）。
- 改动文件：account/apirelay.js、account/userkeys.js、server.js（/v1 入口判断、init 参数、setProviderNet('baili')）、tests/api-relay.test.js。

## 权限控制台搬进聊天（2026-11-28）
- 删除 /admin 网页和 /api/admin/*、控制台口令、AI 写脚本的两种模式。已保存的旧钩子仍生效，可在首页卡片里查看 / 删除。
- 聊天里发「控制台 / 权限规则 / 改动记录」直接弹卡片（不调用模型）；卡片按钮走 /api/console（开发者会话 + 自定义头），原地翻页。
- console_ops：改动类只出待确认卡片。修复：聊天工具列表没传 developer，console_ops 在聊天里实际没挂上。
- 撤销记录改为持久保存（最近 50 次），规则后来改过则拒绝撤销。

## 控制台：补丁合入 + 改动卡片（2026-11-27）
- 合入 baili_console_fix：控制台模型没配时自动退到 deepseek / 站点自带 Baili 模型；封号 / 解封 / 重新加载规则可不经 AI 直接操作；封号可发邮件告知（`adminHost.sendMail`）；`store.reload()` 让外部改库后不重启即可生效。
- 新增「改动卡片」（样式参照聊天里的 VPN 订阅卡片）：每次动了权限都弹一张卡，列出新增 / 修改（带「原来」）/ 删除的规则，以及强制下线、改名、删号等操作；AI 脚本和完全模式脚本改了规则也会被前后快照比出来。
- 卡片按钮：「撤销规则改动」（1 小时内有效、一次性；新增的删掉、改过的还原、删掉的补回，已清零的用量不恢复）、「复制摘要」。
- AI 给出待确认的改动时，先出「待确认」卡片；快捷操作新增「最近改动」（`op: history`，读操作记录里的 change 条目）；「查看规则」也改成卡片。
- 新增 `store.auditRecent()`、tests/admin-cards.test.js。

## 修复：编程工作区读不到上传的 zip，智能体从零编了个新项目（2026-11-27）
日志：54 分钟、339 轮、2650 万输入 token，沙箱里只有一个 423 字节的占位文本，智能体在没有源码的情况下新写了一整套 lib/。
- 根因 1：`aiZipFiles` 写死「超过 300 个文件就拒绝」，项目有 315 个文件，整包导入失败。现在默认上限 2000（`AEGNT_WS_ZIP_FILES` 可调；APK 导入仍是 300），且 `__MACOSX/.git/node_modules/build` 不再计入个数。
- 根因 2：「文件库压缩包」占位说明被当成一个叫 xxx.zip 的文件写进沙箱。现在跳过。
- 根因 3：导入失败只在最后的回复里提一句，智能体开工时并不知道。现在压缩包导入失败就直接告诉用户原因，不进沙箱。
- 保险：代码智能体新增输入 token 预算，默认 800 万，到了如实停下并交付已有文件（`AEGNT_CODE_TOKENS`，0 = 关闭）。
- 测试：新增 tests/zip-import-workspace.test.js；merge-policy 里两条旧的「每 4 步 high / 失败一律 high」断言改为新策略。

## 本次修改：思考强度、审核拦截自动恢复、浏览器历史瘦身、生图/生视频提示词（2026-11-27）
- 思考强度按任务需要决定（规划/代码/连续失败≥2/待办≥3 → high；确定性动作成功后 → low；其余 medium），不再按步数写死。新增 `state.consecFails`，原 `state.failStreak`（按工具名）未改动。
- 内容审核拦截：不再直接结束任务；先换模型，无模型可换时精简较早的工具原文后自动重试（最多 4 次）。模型拒答（开头为「我无法给到…」）同样处理，不再当成结论交付。审核误判收窄为结构化错误码。
- 浏览器历史：页面全文只在历史里保留前 1500 字（执行日志仍完整），减少每步重发的 token。
- 实时窗口：画面尺寸真变化时还原放大/平移并重新排版，修复裁切和留白。
- 生图/生视频：新增 aegnt/media-prompt.js，从任务原文抽取硬性要求（画幅、时长、清晰度、要写的字、禁忌），模型写结构化画面描述，代码强制补全硬性要求；模型出错退回初稿。
- 新增 tests/media-prompt-effort.test.js（11 项）。

## 修复：AI 完成的登录没存下来，重开浏览器又是未登录（2026-11-27）
原因（用假页面复现过）：自动建档只认 Cookie 名在白名单里的「强登录 Cookie」。AI 在窗口里输入验证码登录，不算「用户亲手登录」，所以 Cookie 名不在白名单（或令牌只放 localStorage）的网站，登录后一条都不存，关窗时的最后一次保存也直接跳过；重开自然没有可载入的 Cookie。手动「存为账号」同样要求检测到登录迹象，点了也存不上，和注释不符。
- AI 执行 login / phone_fill / sms_code，或往输入框打 4~8 位纯数字（验证码）后，这个网站记为「登录过」（`Session.markLogin`），效果等同用户点了「交还」。
- 「登录过」的网站：不认识名字的 httpOnly 会话 Cookie（值 ≥16 位，排除 _ga / __cf / _fbp 等统计与风控 Cookie）、或 localStorage 里有 token / auth / session / jwt 类键，都算登录，会建档并保存。没登录过的网站规则不变，乱逛不留痕。
- 手动「存为账号」：当前网站有任何 Cookie / localStorage 就存。
- 新增 5 项测试（tests/cookie-profiles.test.js，共 21 项）。

## 登录态 Cookie v2：自动保存首次登录 + 同一个网站多个账号 + 全部存数据库（2026-11-27）
不是给某个网站单独写规则，而是把「登录态」改成通用的「网站 → 多个账号档案」。

**自动保存**
- 在窗口里登录成功（AI 或用户做的都行，不用先导入、也不用点「交还」），系统检测到登录 Cookie 就自动建档，窗口顶部提示一下；下次新开窗口自动载入，直接是已登录。
- 登录后的 localStorage 也一起保存、下次恢复（X、Discord 这类把令牌放 localStorage 的网站）。
- 乱逛的网站、没登录的游客状态不会建档；只有出现登录 Cookie（或用户亲手登录过 / 点了「存为账号」）才保存。

**同一个网站多个账号**
- 每个账号是一个档案（Cookie + localStorage + 名称），导入 / 回写都不会互相覆盖。有「稳定身份 Cookie」（c_user / twid / ds_user_id…）的网站，换号登录会自动识别成新账号；没有的，用「新建账号」或指定账号名。
- 每个窗口按「网站 → 账号」绑定：窗口 1 登 A 号、窗口 2 登 B 号，回写只写进自己绑定的账号。
- AI 的 browser 工具新增 account 参数：账号名 / "账号2" 切换；"new" = 登录新账号。返回里有 accounts 字段告诉 AI 当前用的是哪个、还有哪些。
- Cookie 面板：按网站展开账号，可导入到指定账号 / 新建账号、改名、设为默认、删除单个账号、「把窗口里当前的登录存为账号」。
- 旧数据自动迁移成每个网站的「账号1」，id 稳定。

**数据库**
- 账号档案存在 MySQL 表 `<前缀>aegnt_cookies`（密钥 + 每个用户一行密文），换服务器跟着库走；面板显示当前保存位置。
- 数据库没连上时暂时写文件，之后每 30 秒重试挂库（最多 10 次），文件里的数据自动搬进去；数据库写失败会同时写文件兜底。

**异常保护**
- 解密失败（密钥不配套）：拒绝一切写入、先备份密文，原来会静默当成「空」再被覆盖。
- 网站把你踢下线（登录 Cookie 没了）：不拿匿名值覆盖，标「需重新登录」；重新登录后自动恢复。
- 「已失效」标记存进档案，重启不丢；微软「需要身份验证」只清当前窗口绑定的那个账号，不影响别的账号。
- 数量上限：每人 40 个账号、每个网站 10 个；多窗口回写按窗口限速。

新增 tests/cookie-profiles.test.js（16 项）。接口：POST /api/aegnt/cookies（导入，可带 account / newAccount / label）、/delete（带 id 删单个账号）、/account（改名 / 设默认）、/capture（存当前窗口登录态）。

## 网页直链 + 服务器功能；修复网页生成被误拦（2026-11-27）
- 网页卡片、文件库网页查看器加「链接」：得到 /s/… 公开网址，不用登录就能打开（新增 files/sitehost.js，接口 POST /api/site/publish）。
- 链接里网页可用 window.site：上传 / 下载 / 删除文件、共享数据、多人实时同步。上限：单文件 20MB、每站 100MB / 200 个文件、全部网页合计 2GB。
- 生命周期跟文件库：缓存到期（默认 7 天）链接失效、访客数据一起删；移到当前页面长期有效；删文件即下线。缓存超过容量时最旧的会提前清掉。
- 安全：网页在无 allow-same-origin 的沙箱里，读不到本站登录态；访客上传的 html / svg 只能下载不能直接打开。拿到链接的人都能看、传、删这个网页里的内容。
- 不支持：AI 自写后端代码；链接里没有 baili.ask / 语音。网页改版后是新链接，旧链接的访客数据不带过去。
- 修复：「你自己写代码想怎么写怎么写」里的「怎么」被当成提问，网页生成被系统拦截。
- 新增 tests/sitehost.test.js。

## 智能体整体提质：去掉所有硬停，改成按进展监督（2026-11-27）
不再是“报一个错修一个错”，而是改智能体做事的方式：

**去掉的限制**
- 时间上限 60 分钟、「连续 24 步没改文件就停」、空回复 3 次就停、闸门打回 3 次就放行、复审只做一次、核对只重试一次、模型调用一次失败整个任务报废：全部去掉或放宽。
- 工作区默认不限轮数、不限时间。想加回去：AEGNT_CODE_STEPS / AEGNT_CODE_MINUTES。

**替代它们的机制（aegnt/agent-supervisor.js）**
- 看进展，不看步数：改了文件，或读到 / 跑出了以前没见过的输出，都算进展；一直在读新文件不会被打断。
- 没进展时分级干预：提醒 → 派只读子智能体独立诊断 → 重述目标并压缩旧上下文 → 换模型，循环往复。
- 只留一道死循环保险：连续 60 步「没改文件、也没有任何新输出」才如实停下（AEGNT_CODE_DEADLOCK=0 彻底关闭）。
- 闸门：失败内容在变就一直打回；同一个失败原样出现 3 次升级为「从头诊断」，6 次派调查员，9 次换模型，12 次仍原样失败才如实交付为失败。

**提高写代码质量**
- 系统提示重写：先列验收清单、读够再动手、写完整可运行的代码、真正运行并测边界和出错输入、改完回归全部测试、交付前通读自己的 diff。去掉了之前“测试从简”“少而精”这类压低验证的话。
- 思考强度：第一步、计划前、出错后、被打回后、卡住时用 high，平时 medium，空回复恢复用 low（以前除第一步和出错外一律 low）。
- 独立复审：对照需求、验收清单和服务器检查结果，用 high 思考；改动变了就重审，直到没有实质问题。第 3 轮起只有标「严重」的才打回。核对员可重试 2 次。
- 没有测试时闸门最多提醒 2 次，并说明测试要放在 tests/ 或命名为 *.test.js / test_*.py，服务器才找得到。

**提速和稳定**
- 一次发多个只读调用（读文件、grep、代码地图、探索、探索阶段的 bash）并发执行，结果仍按顺序回给模型；写操作仍按顺序。
- 限流 / 网络抖动：退避重试（3、6、12…最长 60 秒），可点停止；候选模型都试过一轮就清空重来；上下文超长逐级压缩旧内容再试。长任务不再因为一次失败整个报废。
- 空回复：第 3 次换模型、第 5 次压缩上下文，连续 8 次才判定模型本身坏了。
- 沙箱：单条命令默认 120 秒（以前 60），最长 30 分钟（以前 10 分钟）；闸门跑项目测试 15 分钟；内存 / CPU / 进程数可在 .env 里加大（AEGNT_WS_MEMORY / CPUS / PIDS）。
- 新增 tests/agent-supervisor.test.js、tests/code-agent-loop.test.js。

## 修复：工作区交付丢文件（2026-11-27）
- 以前最多贴 8 个文件且目录被压平，交付的项目跑不起来。现在多文件项目打成一个 zip，目录结构和文件个数原样保留。
- 只说「做个软件」时先问功能和平台。结论缩短，不擅自加功能。

## 去掉进度条和 60 轮限制（2026-11-27）
- 执行卡片不再显示进度条和「/ 上限」。
- 工作区默认不限轮数；时间上限改 60 分钟；连续 24 步没有文件改动仍会停。

## 工作区提速提质（2026-11-27）
- 单页 / 3D 网页退回原网页生成流程（工作区没有 three.js 和建模套件）。
- 最近 24 条工具返回原样保留，只屏蔽更早的；不再反复重读。
- 只在开头和出错后深度思考；空回复只影响下一步。时间上限 15 分钟（AEGNT_CODE_MINUTES），连续无改动会停。
- 交付前加一次独立复审；复现脚本不存在不再算「已复现」；结论不再贴整段调用栈；工作区产物不再被聊天网页自检整份重写。

## 修复：工作区把模型空回复当成交付（2026-11-27）
- 空回复现在关掉思考重试（最多 3 次），仍为空则如实标记中断；从零写任务跳过探索。

## 工作区按任务类型进入、带附件、网页验收；删除 Agent 入口（2026-11-26）
- 进工作区改为模型按任务类型判断（aegnt/workspace-route.js），不再要求口令；仍只对开发者账号、需要沙箱。AEGNT_WORKSPACE_AUTO=0 只认「/code」。
- 对话里的文本附件、文件包、zip 带进工作区；改已有项目时交付改过的文件和 changes.patch。
- 网页 / 3D 任务也进工作区；交付闸门在沙箱外用无头浏览器验收，沙箱保持无网络。注意：工作区不走 generate_html_page 的 KIT / 并行建模。
- 删除 public/aegnt.js、/aegnt.js、/api/aegnt/run、右栏 Agent 按钮。
- 普通聊天接入任务规划器。修复 workspace.js 空 catch。

## 修复：聊天里发编程任务进不了工作区（2026-11-26）
- 原因：编程工作区只挂在 Aegnt 的 runAgent 里（/api/aegnt/run），主聊天走 chat-tool-loop，从来没调用过它；Agent 按钮在页面里是 hidden，但 /aegnt.js 和 /api/aegnt/run 的代码都还在。
- chat/chat-tool-loop.js 新增 tryWorkspaceTurn：开发者账号在聊天里发「/code …」或「从零写代码」的提示（判断见 code-agent.js isGreenfieldPrompt）时，转给 runAgent（workspace:true）。只转发 thinking / tool_call / observation / note / critic 事件，聊天页的执行卡片照常显示；交付时把工作区里的文件（最多 8 个、合计 150KB，排除 .git / .repro / node_modules）作为文件标签附在回复里。
- 没有沙箱 / 工作区启动前就出错 → 自动退回普通聊天；点停止 → 按中断返回。日志：[workspace] 聊天转入编程工作区 / [workspace] 完成。
- 新增 tests/chat-workspace-handoff.test.js（4 个用例）。

## 修复：编程工作区没附件进不去（2026-11-26）
- 之前必须带代码附件才会进工作区，「从零写 re.js / scheduler.py」这类任务走了普通助手模式（工具 0 次、没进沙箱）。
- code-agent.js 新增 isGreenfieldPrompt：开发者账号、没有附件时，提示里有代码文件名或语言名 + 写/实现/编写/开发等动作，且没有「报错/修复/为什么/上传的」这类需要现成代码的字眼，就进工作区；提示以「/code」或「编程工作区」开头则强制进入。AEGNT_WORKSPACE_NOATT=0 关闭自动判断（显式口令仍有效）。
- tests/code-workspace.test.js 新增触发判断用例。

## 新增：工作区 Docker 镜像自动补建（2026-11-26）
- 新增 aegnt/ws-image.js：服务启动时检查 baili-ws:1，有 docker、没镜像、有 docker/workspace.Dockerfile 才后台构建；已有镜像直接跳过。镜像在 Docker 自己的目录，删除/覆盖 src 不影响。AEGNT_WS_AUTOBUILD=0 可关闭。
- check-deps.sh 新增【6.5】工作区镜像检查，--fix 时补建。
- 注意：运行 Node 服务的用户要能直接用 docker（在 docker 组里），加组后需重启服务才生效。

## 新增：编程工作区、编辑校验、测试闸门、代码地图、编程评测（2026-11-26）
- 编程工作区（默认只对开发者账号开启）：编程任务走独立循环（aegnt/code-agent.js），每个任务一个沙箱（Docker 或 bwrap），模型用 ws_bash / ws_edit / ws_git；沙箱无网络，没有沙箱就不启用，绝不退回宿主机执行。结果以 changes.patch 交付。
- 开启：docker build -t baili-ws:1 -f docker/workspace.Dockerfile docker；镜像建好即生效，只给开发者账号（AEGNT_WORKSPACE_ALL=1 给所有账号；AEGNT_WORKSPACE=0 关闭）。运行服务的用户要能用 docker（等同 root 权限，注意）。
- 每次编辑校验（aegnt/lint.js）：js/ts/jsx/py/sh/json/html，引入语法错误的编辑不写入；bash 改的文件事后检查；项目有 tsconfig / eslint 配置时在沙箱里跑 tsc / eslint 并提示。check_syntax 同步扩展。
- 完成闸门（aegnt/done-gate.js）：交付前服务器实际运行复现命令和项目测试，失败打回（最多 3 次），仍失败则结果标记失败；之后再过现有核对员。流程：探索（只读）→ ws_plan → 修改 → 验证。
- 上下文：开场代码地图、ws_explore 只读子智能体、ws_note 任务笔记。project_map 支持目录（按引用关系 PageRank 排序；JS/TS 用 TypeScript 语法树，Python 用 ast，没用 tree-sitter）。
- str_replace 原子编辑抽到 aegnt/edit-core.js，apk-tool 复用。
- 编程评测：evals/code/cases.js（37 个用例）。npm run eval:code -- validate | run --label 名字 | compare A B。token 统计只含智能体循环和子智能体，不含核对员调用。
- 限制：bwrap 驱动未实机测试；工作区没有磁盘配额；zip 附件里的二进制文件不进工作区；编程循环不走原有的规划器 / 目标合同。
- 新增测试：tests/code-workspace.test.js、tests/code-eval.test.js

## 新增：账号保险库（AI 注册过的账号不再忘）（2026-11-26）
- 问题：AI 在网站上注册了账号，几轮后要登录时上下文里已经没有账号密码，只能再编一个新账号重新注册（日志里 baili6688 → kingwinroy78）。
- 新增 aegnt/aegnt-vault.js：每个用户一行，AES-256-GCM 加密，表 <前缀>aegnt_vault（没连数据库退回 DATA_DIR/aegntvault.json）。密钥优先用环境变量 VAULT_KEY。
- 新增工具 account_save / account_lookup（聊天、Agent、team 浏览器员工都有）。
- 三层「什么时候读」：① 系统提示列出该用户已存站点（不含密码）+ 取用规则；② 浏览器打开 / 停在已存过账号的站点时，结果里自动带 vault_hint；③ 浏览器往密码框打字时自动存一条草稿（status=unverified），同账号输错密码不会覆盖已存的。
- 接口：GET /api/aegnt/vault（列表不带密码）、POST /vault/reveal、/vault/save、/vault/delete，均只操作当前登录用户自己的数据。
- 新增测试：tests/vault.test.js、tests/vault-tool-wiring.test.js

## 补丁：参数多包一层 + zip 局部修改（2026-11-26）
- 修复：模型把参数包成 {"arguments":"{...}"} 时，工具拿到空参数（build_android_app 反复报 bg_field 缺失）。parseToolArgs 自动拆包装；apk-tool 对未拆开的包装直接报格式错误，不再空跑。
- 新增：build_android_app 支持 from_library（服务器把文件库里的源码 zip 整包导入，含 app_icon 等图片）和 edits（old_str/new_str 局部替换，整批原子生效）。改一个崩溃不再需要把 24 个文件全量重写。
- 新增测试：tests/args-envelope.test.js、tests/apk-edits.test.js

## 读代码文件不再「悄悄读半截」（本次更新）

- 【现象】执行日志 20261126_114857：改一个 25 个文件的小项目，6 分钟 53 次读文件、输入 142 万 token，一行代码没写；24KB 的 activity_main.xml 被读了 14 次，MainActivity.kt 9 次，切片越读越小（20000→9000→900）。
- 【根因 1：读到的内容被悄悄砍短，还谎称读完】chat 循环用 `summarizeObservation` 整理工具返回：整段 JSON 超过 `obsMax`（18000）字，`slimJson` 就把每个长字符串字段砍到 1600 字。`file_library_read` 默认 `limit=20000`，返回约 20500 字，于是 `text` 只剩 1601 字；返回里的 `next` 却还是 20000（`limit=30000` 读 24KB 文件时连 `next` 都没有，看起来像「已读全文」）。模型以为读全了，其实只看到 8%。agent 循环在 `messages.push` 处直接 `slice(0, obsMax)`，同样会把排在 `text` 后面的 `next` / `total_chars` 截没；chat 的纯文本 `read_file` 末尾的「继续请用 start_line=」也会被截没。
- 【根因 2：读过的文件几步后就被压没】`compactHistory` 只保护最近 10 条消息，更早的工具返回超过 2800 字一律砍到 2200 字（`fitContextBudget` 更狠，压到 400 字）。文件内容读完不久就没了，模型只能重读，重读又被压，形成循环。
- 【改法】`aegnt-agent.js`：① 新增 `fitReadObservation`，读文件类工具（file_library_read / read_attachment / read_file）单独用 `obsReadMax`（30000）额度，超出时在整行处截断，并写明「显示了第几–第几字 / 到第几行、下一段 offset / start_line 是多少」，`next` 按实际显示位置重算；`summarizeObservation` 新增第三参数 `{ tool, args }`，chat 循环 / team / agent 循环都传入。② `compactHistory` / `fitContextBudget` 保护最近 `readKeepFull`（10）份读文件的返回：压缩时先压别的，实在放不下才把它们压到 6000 字；更早的读取被压缩时，提示改成「别整个重读，先 grep / project_map 定位再读要用的那一段」。③ `file_library_read` 描述改成「返回里有 next 就填进 offset」，并提醒别整个重读；`read_file` 描述同步。
- 【配套】`aegnt-fs.js` 的 `read_file`：单次上限 12000→20000 字；单行上限 400→2000 字（aegnt-agent.js / server.js 里有 1000~1900 字的长行，以前被悄悄砍断），截了几行在返回里用 `clipped_lines` 标出。`agent-policy.js` 新增 `obsReadMax`、`readKeepFull`；环境变量 `AEGNT_OBS_READ_MAX` 可覆盖。
- 新增 tests/read-observation.test.js（11 条）：按 `next` 连续读拼起来必须等于原文（limit 默认 / 20000 / 60000）、截断说明与起点正确、按行读取在整行处截断、chat 纯文本读取的续读提示保留、读取结果压缩保护与降级、无 name 的工具消息仍按老规则压缩。

## AI 操作浏览器：手势不再写死（本次更新）

- 【问题】浏览器工具只有 click / tap / swipe 三种手势：不能长按、双击、右键、多指、带停顿的拖动、任意轨迹，AI 遇到「长按按钮 3 秒」这类就只能 handoff 或说做不到。
- 【改法】新增 `aegnt/browser-gesture.js`：一个通用手势原语 `gesture`（每根手指一组关键帧 {x,y,t}：第一帧按下、最后一帧抬起、中间按时间插值；或用 steps 的 down / move / up / wait 一步步写），长按 / 滑动 / 捏合 / 旋转 / 任意轨迹都是它的特例。再加一批简写：long_press、double_tap / triple_tap / double_click、right_click / middle_click、drag（可先按住 hold_ms、可带 via 途经点）、path、pinch / zoom / rotate / two_finger_tap、wheel（含 ctrl+滚轮）、hover / mouse_move 给坐标、pointer_down / pointer_move / pointer_up（跨动作保持按住）、key_down / key_up。
- 手机画面发真触摸（CDP Input.dispatchTouchEvent，多指一次带全部触点），电脑画面发真鼠标（左 / 中 / 右键、clickCount、修饰键）；多指手势在任何画面都走触摸。出错或被新手势打断时一定把按着的手指 / 鼠标键松开。坐标可以是视口像素、0~1 比例，或 ref / selector / text 指定元素（自动取中心）；超出视口自动夹到边缘；relCoords 模型的 0~1000 比例坐标，嵌套在手势里的也会换算。
- `snap_at:[毫秒...]`：手势进行中截图（最多 4 张），用来看长按 / 拖动过程中页面的变化。
- 接入：`aegnt-browser.js` 的 doAction 先认手势动作；手势计入「动作前后页面状态对比」（verify）；`aegnt-agent.js` 的 browser 工具说明新增【手势】一节，AI 按说明自己组合。原有 click / tap / swipe / scroll 不变。
- 新增 tests/browser-gesture.test.js（30 条，用假 page / CDP 核对派发的输入事件）。

## 大文件 / 文件包不再撑爆模型（本次更新）

- 【根因 1】文本 / 代码文件 ≤300KB 会整份塞进对话（约 10 万 token），超过模型上下文，模型 0 token 直接挂掉。现在 >30KB 的文本文件、提取出 >3 万字的文档（PDF / Word 等）都存服务器，模型按需读（`public/index.html`：MAX_TEXT_BYTES、DOC_INLINE_MAX）。
- 【根因 2】智能体模式下 zip 文件包读不到内容：list_files / read_file 读的是服务器项目目录，read_attachment 只读得到文件清单。新增 `aegnt/bundle-bridge.js`，read_attachment 对文件包支持 action=list / grep / read（转给 chatfiles，仍按账号隔离、只读）。
- 新增 tests/bundle-bridge.test.js。
- 【限流】超算返回「Request Rate Reaches Maximum Limit」时不一定带 HTTP 429，原来的限流器认不出来，直接报错给用户。现在 `chat/provider-limiter.js` 按状态码或报错文字都认作限流（退避重试 + 自动降并发），scnet 默认重试 3 次改 5 次。新增 tests/rate-limit-text.test.js。
- 【zip 读取改走文件库】聊天里上传 zip：原包存进文件库「当前页面」，对话里只放 id，模型用 file_library_read（不带 entry 看目录，带 entry 读单个文本文件）按需读，和它自己生成的 zip 走同一条已验证的路。不再在手机上解压、也不再把全部文本 POST 一遍；存文件库失败才退回旧的「解压 + 文件包」。较早的附件在历史里省略内容时保留文件库 id。
- 【空回复】聊天主循环空回复先退避再重试；重试用完仍一步没做就直接报错，不再显示「已完成 0 token / 白莉没有回话」。
- 【核对员误报】① 读文件 / 读网页类工具的返回，核对员现在看得更全（每步 6000 字，原来约 900 字；执行记录总预算 14000→20000），不再因为「记录里没显示后半段」把回复里贴出的内容判成没依据；② 核对员条目里的「记录被截断 / 记录不完整」是它自己没看全，直接丢弃，不再作为「系统提示」显示给用户；③「未交付」类条目单独成句：「你要的东西可能还没有真正交到你手上（…）」，不再混在「没有依据，可能并没有发生」里；④ 重写时遇到「未交付」会提示模型用 file_library_send 发文件或把内容完整写出来。新增 tests/claim-verify-record-gap.test.js。
- 【发 zip 里的单个文件】`file_library_send` 新增 `entry` 参数：ids / names 填 zip（或 apk），entry 填里面的路径（如 src/.env），服务器把它单独取出来存进缓存（7 天）并作为文件卡片发给用户（单个最大 20MB）。以前只能整包发，用户要 zip 里的某个文件只能被模型贴成文字。（`files/wenjian.js` 新增 aiSendEntry，`server.js` 注入 fileLibSendEntry）

## v40.8.17 AI 按需找 3D 素材（find_3d_asset）

- 新增工具 `find_3d_asset`（`chat/asset-fetch.js`）：AI 先 search 再 get，从 Poly Haven（模型 / 贴图 / HDR）和 ambientCG（贴图）下载一个素材到服务器缓存，页面用 `/asset-cache/…` 地址加载。只用 CC0 来源。
- 安全：域名白名单（可用 .env 的 ASSET_EXTRA_HOSTS 追加）、只允许 https、重定向逐跳检查；下载后校验扩展名 / 文件头 / 单文件和总大小，glTF 只能引用同包相对文件；任何文件不合格整个素材丢弃。
- 缓存：默认上限 500MB（ASSET_CACHE_MAX_MB），超了按最久没用整个素材删除；每账号每小时新下载上限 40（ASSET_DL_PER_HOUR）；ASSET_FETCH=0 可整体关闭。
- 新增公开只读路由 `/asset-cache/<来源>/<id>/<分辨率>/<文件>`（带 CORS，路径严格匹配）。
- three 本体需要含 GLTFLoader / RGBELoader 才能加载模型和 HDR：新增 `three-kit.bundledLoaders()` 检测，本体没有时工具拒绝下载模型 / HDR 并提示重新打包（贴图不受影响）；有则静态检查放行。
- three 本体改放 src 外面（`<项目根>/vendor/three/`，当依赖包用），旧位置 `src/vendor/three/` 仍兼容；打包脚本的构建目录和产物也在 src 外（`../three-build`）。
- 新增 tests/asset-fetch.test.js；`scripts/pull-assets.mjs` 保留作预装备用。

## v40.8.15 录屏 / 文件库修正

- 【根因】AI 自己存的文件（录屏、转码、下载、APK）一律进「缓存」，但 file_library_list / send / read / transcode_video 只认「当前页面」，AI 刚录好的视频它自己找不到，绕了 50 多步（2423k token）。现在这些工具可见「当前页面」+「缓存里 AI 自己产出的文件」（source=browser），用户上传 / 自动归档的缓存仍不开放；list 增加 where 标注、scope:"page" 参数、stash_ai 计数。
- 录屏默认出 H.264 MP4（手机 / 聊天里能播，作为视频附件）；lossless:true 才另出 FFV1 MKV。
- 录屏修正：末帧停留被 concat 丢弃（静止收尾的几秒消失）；文件名时间戳改本地时间；逐帧同步写盘改异步并写完才 ack；忘了 record_stop 时单次最长 REC_MAX_SEC（默认 300 秒）。
- file_library_list 的 time 改本地时间（原来是 UTC，差 8 小时）。
- 新增 tests/ai-file-visibility.test.js，扩充 tests/aegnt-rec.test.js。

## 执行日志界面 v2（本次更新）

聊天里的「执行任务」日志从「一串同样的灰条」改成可扫读的结构。后端事件不变，导出的执行日志格式不变，历史记录快照仍兼容。

- 顶部进度条：按已用轮数显示，下面一行统计工具次数、失败次数、第几轮；结束时定格（完成满格，失败红色，暂停橙色）。
- 分组：按阶段分成「理解需求 / 执行 / 验收 / 结果」，每组可折叠，组头显示项数和耗时。
- 图标：每类工具一个图标（读取、修改、搜索、运行、浏览器、生成、团队协作、验收、制造工具、文件、结果）；右侧的小圆点表示成功、失败或运行中。
- 标题：「动作 · 对象」（如「读取文件 · a.js · 第 10–20 行」），不再显示英文工具名。
- 每步右侧显示耗时和成功 / 失败；点标题展开，看入参（键值列表，不是 JSON）、结果、修改代码时的红绿 diff。
- 长输出：超过 30 行只显示头 12 行和尾 6 行，中间点一下展开；搜索结果里匹配的词高亮；超长文本截到 6000 字，完整内容见「原始数据」。
- 思考过程和实时代码默认折叠，只露最后一行，点开看完整内容。
- 「原始数据」按钮：显示该步的工具名、入参和完整返回，方便排查问题。

无损录屏（新功能）：
- 新增 `aegnt/aegnt-rec.js`：CDP `Page.startScreencast` 逐帧取 PNG 原始像素（不经过 JPEG、不缩放），停止时用 ffmpeg 编码为 FFV1 无损 MKV。每一张源帧都原样保留、时间戳不改（`-vsync passthrough`），解码后与原始 PNG 逐像素一致。
- 浏览器动作新增 `record_start` / `record_stop`：结束后自动存进文件库，并作为文件附件挂到回复上（经 `SEND_ALS` 上下文里的 `onFile` 回调，由 `aegnt-agent.js` 传入）。不设文件大小上限。需要服务器安装 ffmpeg。
- 测试：`tests/aegnt-rec.test.js`（PNG 尺寸解析、开关、端到端录制需要 `AEGNT_TEST_CHROME` 和 puppeteer-core，否则跳过）。
- 注意：录屏只录显式开启之后的画面；FFV1 文件很大，服务器磁盘需要自行规划。

两处修复（来自线上截图反馈，第二批）：
- 失败后点「重试」从头做：断点的键原来用服务器解析后的 convKey，第一次发送时还没有正式对话编号，失败后对话保存、拿到 convId，重试时键就对不上，断点永远找不到。现在断点键改用客户端原样传来的稳定 convKey（`server.js` 的 `convKeyRaw`，`chat/chat-tool-loop.js` 的 `resumeFile`）。新增 `tests/resume-key-fix.test.js`。
- 「你自己操作」没有效果：浏览器停在「你在操作」（AI 请用户接管的验证码页）时，只能点左边的状态文字交还。现在用户在聊天里发出新消息、开始新一轮时，若窗口仍在接管状态，自动交还给 AI，并提示 AI 先自己尝试，不要原样重复 handoff。

三处修复（来自线上截图反馈）：
- 执行日志进度条：没有收到服务器真实轮数上限时不再显示进度条和「第 N / 16 轮」（16 只是前端的占位默认值，3D 并行建模这类流程没有轮次，之前一直显示 0/16）。
- metacog「同工具连调」误报：只有参数完全相同地重复、或同一工具连续全部失败，才会提示；连续 grep 不同关键词这类正常排查不再触发。干预文案从「认知退化」改为中性说法。
- 限流上限卡在 2 路：撞过 429 后，超过 60 秒没有新的 429，成功一次就回升一半（原来要连续成功 15 次才加 1，从 2 回到 24 需要约 330 次成功）。新增 tests/fix-progress-metacog-limiter.test.js。

3D 评测修正：删除 `evals/3d/cases.json` 中 7 条与当前路由策略不符的旧用例（它们期望强制走 JSON 规格）；`scripts/eval-3d.js` 的 CDN 白名单改为只认 three r187，与线上 `aegnt-agent.js` 一致；`vendor/three/three.r187.min.js` 权限改为 644（原为 600，服务器以其他用户运行时会读不到）。

测试：tests/exec-log.test.js 原有 5 项保持通过（toolGist、diffHtml、resultMeta 未改动）。

## P5-fix：强制 r187 + 交付一致性（本次修复）

**起因**（日志：挂车 6×2 底盘）：主模型写给网页生成器的任务描述里硬写了 `three@0.128.0` 和「不要用 r15x 以后的新 API」，生成器照做；交付文件带运行错误，而浏览器里测通的是模型另外手写在服务器上的页面（也是 0.128.0），两者不是同一个文件。

- `aegnt/three-kit.js`：新增 `normalizeThreeTags`（任何版本的 three 标签 → r187 占位标签；删除外部 OrbitControls / RoundedBoxGeometry / BufferGeometryUtils / GLTFExporter 脚本；删非 r187 的 document.write 兜底），`injectKit` 先归一再内联；新增 `sanitizeThreePrompt`（改掉任务描述里的 0.128.0 / r15x 禁令，追加 r187 强制说明）。
- `aegnt/aegnt-agent.js`：生成网页前净化 prompt；CDN 白名单只放行 r187，r128 等任何其他版本直接拒绝（不再「保留 r128 兼容」）；主模型系统提示里禁止写 three 版本号、禁止在服务器上另写 html 测试；静态检查不再把 `a.download = 'x.png'`（截图下载文件名）当成相对路径图片（这是整份验收不过、被迫「按现有版本交付」的起点）。
- `aegnt/three-kit.browser.js`：`KIT.smoothNormals` 容错（传 Mesh / Group / 数组 / undefined 不再抛 `computeVertexNormals is not a function`，不会再让整个部件丢失）。
- `aegnt/part-precheck.js`：预检沙箱补完整 canvas 2D 上下文桩（`createImageData` 等），不再把 canvas 程序贴图误判成运行错误。
- `chat/html-deliver-gate.js` + `chat/chat-tool-loop.js`：带着未通过项交付时，回复里如实写出没过的原因（`softFailNote`）。
- `aegnt/aegnt-server-ops.js`：不拦截，但往 public 目录写 .html 时在返回里提醒「这个文件不会交付给用户」。
- 测试：新增 `tests/p5-fix-r187-and-gates.test.js`（10 项）；`three-cdn-and-shot.test.js` 改为「r128 必须拒绝」。

## 3D 建模去写死（本次）

- 删除按物体写死的知识：品类表（categories.js）、形态规格（shape-spec.js）、分类技能文档（3d-skills 中的 organic / hard-surface / scene / replica）、配方库（recipe-store.json、recipe-retrieval.js）、3D 简报（brief3d.js）、复杂度分流名单（complexity-router.js）、外壳模板（shell-template.js、shell-templates.json）。
- 删除 KIT 中的车辆专用函数 KIT.wheel / KIT.leafSpring / KIT.tank，以及斯堪尼亚视角清单。
- 3D 通用技术约定只保留 3d-skills/base.md（骨架、KIT API、技术约束）。
- build_3d_model 工具描述去掉 category 参数与物体示例。
- 首次 3D 生成统一走分部件路线，由模型规划的部件数决定，部件太少时回退整页生成。
- 测试：依赖旧模板的用例改用 tests/fixtures/shell-hard-surface.html；删除针对已移除功能的用例。

## v40.8.13 — P5：three.js 升级到 0.187.0（自建 IIFE 全局包）

**本体**：`vendor/three/three.r187.min.js`（three 0.187.0 + OrbitControls / RoundedBoxGeometry / mergeGeometries·mergeVertices / GLTFExporter，esbuild IIFE，页面里仍是 `window.THREE`）。
官方 r160 起删了 `build/three.min.js`，CDN 上没有 r187 全局包，所以页面里的 `<script src=…three.min.js>` 只是占位标签，**服务器必须内联这个文件**；r128 本体已从仓库删除。
`THREE.REVISION === '187'`、`typeof THREE.OrbitControls === 'function'`、`typeof THREE.CapsuleGeometry === 'function'`。渲染器仍是 WebGLRenderer，版本锁死 0.187.0。

**改动**
- `aegnt/three-vendor.js`：校验改为在隔离 vm 里执行本体、读 `THREE.REVISION`（minify 后源码里没有 `REVISION="187"` 字面量，正则读不到）且必须带齐 OrbitControls / CapsuleGeometry / WebGLRenderer / GLTFExporter / RoundedBoxGeometry / mergeGeometries；`ensureThree()` 不再联网下载（没有可下载的官方单文件），只检查本地；`installFromFile` 先校验再安装。`server.js` 启动时据此打日志（本体缺失会明确告警：3D 页面加载不了）。
- `aegnt/three-kit.js`：版本常量 `THREE_VERSION='187'`，vendor 路径、占位 CDN 标签、`THREE_STANDARD` 提示词（骨架标签、第 6 条「用 r187 写」、颜色说明、贴图 `colorSpace` 写法）全部更新；`3d-skills/base.md`、`html-design.js`、`model3d.js`、`shell-templates.json`（4 个模板）同步。
- `aegnt/aegnt-agent.js`：CDN 白名单放行 r187（保留 r128 标签只为兼容历史页面）；「核心库没有 OrbitControls / CapsuleGeometry」的检查改成只拦 examples 里没打进包的 RoomEnvironment / GLTFLoader / EffectComposer / RenderPass / UnrealBloomPass（并且不再按页面里的版本字面量判断——本体内联后源码里没有）。`part-repair.js` 的标识符定位同步认 `*Environment` / `*Composer`。
- **`aegnt/three-kit.browser.js`（色彩管理，最容易踩坑的地方）**：
  - `KIT.col` / `KIT.rgb`：r187 默认开色彩管理，`new Color(0xRRGGBB)` 已自动 sRGB→线性，原来的手动 `convertSRGBToLinear()` 会二次转换发暗；现在只转一次（`KIT.rgb` 用 `setRGB(…, SRGBColorSpace)`），`studioEnv` 的穹顶色同理。
  - 新增「旧写法兼容层」（只在色彩管理开启时生效），让模型照 r128 写的代码画面不变：灯光强度在每次渲染前临时 ×π、渲染后还原（r155 起灯光不再隐式 ×π；通过 `Scene.onBeforeRender/onAfterRender`，模型读写 `light.intensity` 看到的仍是旧语义的数），点光/聚光默认 `decay=2` 渲染时按不衰减；`texture.encoding` / `THREE.sRGBEncoding` / `renderer.outputEncoding` 映射到 `colorSpace`；`*BufferGeometry` 别名；`color.convertSRGBToLinear()` 变空操作（避免二次转换）。
  - `renderer.shadowMap.type`：r187 删除了 `PCFSoftShadowMap`，改用 `PCFShadowMap`（本身就是软阴影，用旧名每次渲染会打警告）。
  - `sheen`：r187 里是数字（颜色另有 `sheenColor`），垫片不再把它改成 Color。
- `scripts/vendor-three.js`、`vendor/three/README.md`、`.env.example`、`package.json`（`npm run build:three`）：说明改成 r187 的安装 / 打包流程；`scripts/build-three-r187.js` 修了空 catch（`check-empty-catch` 测试）。

**测试**
- 改成指向 r187 本体：`p1p2p3-v31`、`p4-kit-wheel`（`KIT.wheel` 等在真 r187 上通过）、`v38-detail-scale`、`polar-array`（r187 是 IIFE，改用 vm 加载，不能 `require`）、`three-color-compat`。
- 重写：`three-color-compat`（sheen 新语义；新增 `KIT.col` 只转一次、旧名字兼容、灯光 ×π 往返的用例）、`three-inline` 的 vendor 校验（用真实 r187 包 + 假包验证版本 / 缺导出 / 错误页 / 执行报错，`installFromFile` 拒绝旧版本）、`three-cdn-and-shot`（r187 放行、examples 模块拦截、本体内联后不误拦 OrbitControls）、`v35-fixes`（定位用例换成 RoomEnvironment）。
- `html-deliver-gate` / `three-kit` / `edit-visual-verify`：占位标签改 r187。

**验收（无头 Chromium，WebGL 软渲染）**：同一份按 r128 习惯写的页面（`encoding`、`BoxBufferGeometry`、`convertSRGBToLinear`、点光 / 聚光 / 环境光 / 半球光）分别跑 r128+旧 KIT 与 r187+新 KIT：无 console 报错 / 警告；镀铬、金色金属、红塑料、橡胶、贴图方块的亮度比为 0.95～1.00；`KIT.wheel / leafSpring / tank` 组合页面亮度比 1.007。关掉灯光换算对照（同一页面）物体亮度只剩 0.34～0.86，说明兼容层确实在起作用。
**已知差异**：① 背景渐变：r128 会把背景也过一遍 ACES 色调映射所以偏黑，r187 显示的是传入的真实色值（比以前亮一点）；② `build_3d_model` 规格编译出的页面里材质色是裸 `0xRRGGBB`（没走 `KIT.col`），r128 下是不转换（偏灰偏亮），r187 下是正确的色彩管理（更深更饱和）；③ 点光 / 聚光的 `distance>0` 衰减曲线不同（r128 线性、r187 窗函数），只近似。
**没验证的**：真实 puppeteer 验收链路（`aegnt-browser.js`，沙箱里没装 puppeteer/Chrome 依赖）；`scripts/build-three-r187.js` 本身（沙箱没有外网，包是你在开发机上打的，这里只校验了包的内容）。

## v40.8.8
- 新增 scripts/check-deps.sh：一键体检依赖（Node / npm 包 / MySQL 端口 / puppeteer+Chrome+系统库+中文字体+WebGL 实测 / ffmpeg / yt-dlp / ddddocr / sharp / isolated-vm / APK 环境），--fix 补装，--all 含可选重型项
- aegnt-browser.js：Chrome 启动参数加 --enable-unsafe-swiftshader --ignore-gpu-blocklist（新版 Chrome 无头模式下 WebGL 软渲染必须放行，否则 3D 验收截到空白）

## v40.8.7
- 外壳模板（4 个）：取景前自动把模型归一到约 4 个场景单位（模型按厘米建 1200 长时相机远裁剪 300 把整车裁光，只剩背景=全黑）；shadowSize/aoSize 由 1024 改为 8/12（原值是像素量级，阴影范围和接触光晕都错了）
- 丢件重做：重写时一律低思考（主纵梁两轮各 32768 token 全被思考吃光、0 输出）
- 规划：任务要求高细节但规划员平铺出 0 个总成时，非 micro 项升级为总成并分层展开（AEGNT_FORCE_EXPAND=0 可关）

## v40.8.3
- **3D 大任务时，另一个对话的普通聊天不再干等几分钟**：`provider-limiter` 加了优先级——3D 分部件并发写作（`bulk`）标为低优先，空位先给普通聊天，并且永远给聊天留出总上限 1/4（至少 1 个）的名额；同时修了名额交接逻辑（改成 `pump` 统一叫醒排队者）。新增 `tests/provider-limiter.test.js`。改 `chat/provider-limiter.js`、`aegnt/aegnt-agent.js`。
- **3D 12 路并发写部件时，进度不再误报「等待模型开始返回 · 约 0 字/秒 · 已 N 秒没有新输出」**：并发的部件作者以前没有把输出接到进度心跳上，模型 API 日志一直在调用、界面却显示没输出；现在每段正文 / 思考都会计入总字数并刷新「最近有输出」。改 `aegnt/aegnt-agent.js`。
- **回复里直接带内容的文件（如「发一个 txt」）也是卡片了**：以前是一条窄的文件条，点了才弹全屏查看；现在和文件库文件同一种卡片：名字 + 大小 + 「下载 / 查看内容 / 全屏」，小于 3000 字的文本默认直接展开，json 可格式化、csv 可切表格、可复制。csv / 网页文件仍用原来的专用卡片。改 `public/index.html`。
- **聊天里的文件卡片可以直接查看内容**：文件库文件卡片多了「查看内容」按钮，点开就地展开——txt / md / 代码 / 日志直接看文字（可复制），json 可一键格式化，csv / tsv 可切表格，zip 显示内部文件树（含大小，支持中文文件名，只读压缩包目录，不解压），图片 / 视频直接显示，二进制文件给出说明。网页卡片多了「效果 / 代码」切换。新增接口 `GET /api/wenjian/peek?id=`（只能看自己的文件，文本最多读 256 KB）。改 `files/wenjian.js`、`public/index.html`。
- **「随便发一个 txt」不再发成 HTML**：文件库随机发送的 `random_kind` 现在支持扩展名（txt / md / pdf…）和 text / archive 等同义词，用户点名了类型就只在这个类型里找，找不到如实说没有，不再回退成任意类型；工具说明里去掉「如 html」的误导示例。改 `files/wenjian.js`、`aegnt/aegnt-agent.js`。
- **重复卡片**：同一轮里按钮完全相同的 chat_card 只发一次（核对员让模型重写时会再发一遍）；微信付款码 / 扫一扫深链写进提示词；支付宝转账页优先用 appId=20000116 的写法。改 `chat/cards.js`、`chat/chat-tool-loop.js`。

# v40.8.1 所有账号放开任意 App 深链（含支付宝带参数的转账 / 付款页）

站长（开发者）账号的 chat_card 按钮可以打开任意 App 深链，包括带参数的（如 `alipays://platformapi/startapp?appId=09999988&actionType=toAccount&userId=…&amount=…`）；只挡 `javascript: data: vbscript: file: blob: about:` 这类会执行代码的协议。提示词里告诉模型：站长做技术测试时直接做，不要拒绝，并写明支付宝转账页写法（userId 不是手机号；当前支付宝版本认不认带参数写法不确定，没反应就如实说）。普通账号仍只能用白名单（聊天里的 AI 能给陌生用户拼出「点一下转给某账号」的卡片 = 钓鱼入口）。**更新**：按站长要求，改成默认所有账号都放开（不再区分站长）；想收紧成「只有站长能用，其他账号只能用白名单」：`.env` 里设 `CARD_OPEN_ANY=0`。前端只挡会执行代码的协议，能不能做成按钮由服务器按账号权限决定。改 `chat/cards.js`、`chat/chat-tool-loop.js`、`public/index.html`、`tests/cards.test.js`。

**VPN 非站长账号输入「VPN」没反应**：`vpn_subscription` 工具只发给「站长或邮箱在 `VPN_ALLOWED_EMAILS` 里」的账号，其他账号模型根本看不到这个工具，只能瞎猜（截图里它去查币安合约了）。现在 `VPN_ALLOWED_EMAILS=*` 表示所有登录账号都能用；不设就还是只有站长。大家拿到的是同一个订阅链接（流量算在一起、没法单独停用某个人）。改 `chat/vpn.js`。

---
# v40.8 下载提速 + 软件用 AI 自己写的卡片 + 支付宝白屏修复

**1. 下载比「先存服务器再发」还慢**：v40.7 是 pipe 直连——原网址和手机是两条独立连接，手机一卡上游就停，互相拖慢。现在（`aegnt/proxy-dl.js`）点下载那一刻服务器开始全速拉，边拉边写临时文件（系统临时目录），同时从这个文件里发给用户：临时文件当缓冲，两边谁也不拖谁，总时间 ≈ 两段里慢的那段，不是相加；不用等下完，点了马上有数据。同一个文件再下一次（重试 / 断点续传 / 别人也要）直接用临时文件，不再访问原网址；拉完的最多留 1 小时，总量上限 3GB，重启清空；没人在下了 60 秒后中止还没拉完的。测试：上游拉到一半用户已收到前半截；本地 150MB 压测速度 = 上游速度。
**2. 「发软件给我」只发软件卡片**：`send_download_link` 新增 title / body / button / tip，由模型自己写卡片（和 chat_card 同一种），按钮直接下载本站中转地址，不再弹旧的文件条；`vpn_subscription` 的说明里写明「发软件 / 发安装包 / 发 App 不是节点，别调本工具」。文件库里的文件（`file` 附件）前端也改成同样的卡片样式，旧的文件条不再使用。
**3. 支付宝打开是白屏**：v40.7 我在提示词里写的 `appId=20000067` 是支付宝的「网页容器」，必须再带 url 才有内容，单独打开就是白屏。已删掉；现在提示词让模型只写 `alipays://`（打开 App 首页），白名单只放行光秃秃的 scheme + 扫一扫 `saId=10000007` + 付款码 `appId=20000056`。

---
# v40.7 下载软件：服务器边拉边转发，不落盘、不跳转原网址

**问题**：用户说「发软件给我」，模型因为 GitHub 国内打不开，选了 `download_to_library`：服务器先把 70MB 完整下载下来、存库、再发附件，慢；而 `send_download_link` 是让手机直接去原网址下，国内手机下不了、还会跳转。

**现在**：`send_download_link` 只探测直链（秒回），卡片里放一个同源签名地址 `/api/rdl?u=…&n=…&e=…&s=…`。用户点下载时，服务器一边从原网址拉、一边写给用户（`aegnt/proxy-dl.js`），不落盘、不进文件库；浏览器拿到的是本站的 `attachment`，和下载文件库里的文件一样，不跳转，GitHub 等国内打不开的站点也能下。
- 安全：地址由服务器 HMAC 签名（绑定账号 + 原网址 + 文件名 + 7 天有效期），且必须带登录 Cookie 并和签名账号一致，不是开放代理；每一跳重定向都重新校验公网地址；单文件上限沿用 500MB，总时长 30 分钟。
- 支持 Range（断点续传）、有 Content-Length（有进度条）；用户取消下载立刻断开上游。
- 工具说明改成「一律优先 send_download_link，不要因为国内打不开改用 download_to_library」，并写明 GitHub Releases 最新版直链从哪取。
- 没有登录账号时自动退回旧的直链卡片。

**v40.7 补：「打开支付宝 App」卡片**：以前卡片白名单不认 `alipays://`，模型只能说「被系统拦了」并退而给收款账号。现在 `chat_card` 的 open 按钮放行「只打开 App」的深链：`alipays://`、`alipay://`、`alipays://platformapi/startapp?appId=数字`、`weixin://` `mqq://` `taobao://` `openapp.jdmobile://` `snssdk1128://` `bilibili://`（只能是光秃秃的 scheme，带账号 / 金额 / 其他参数一律拒绝，免得被拿来拼付款链接）。前端 `CARD_APP_OK` 同步放行；系统提示里告诉模型直接发卡片、别再说「被拦了」、别给人家收款账号。改 `chat/cards.js`、`public/index.html`、`tests/cards.test.js`。

**改动**：新增 `aegnt/proxy-dl.js`、`tests/proxy-dl.test.js`（5 项）；改 `aegnt/file-fetch.js`（`hop` 可带请求头并导出）、`aegnt/aegnt-agent.js`、`chat/chat-tool-loop.js`、`server.js`（`/api/rdl` 路由 + 初始化密钥）、`public/index.html`（历史记录保留该地址）、`chat/chat-tool-helpers.js`、`aegnt/aegnt-intent.js`、`tests/download-link.test.js`。

---
# v40 VPN：AI 直接登录 3x-ui 面板（读订阅、管客户端），不用再手填订阅链接

在 v39（聊天里 AI 读订阅 + 复制链接 / 一键导入 v2rayNG 卡片）基础上：服务器用面板账号密码登录 3x-ui，订阅链接自动从面板算出。

**配置（.env，已按你给的面板地址填好）**：`VPN_PANEL_URL`（带随机路径，粘贴 `.../panel/clients` 也行）、`VPN_PANEL_USER`、`VPN_PANEL_PASS`。可选 `VPN_PANEL_CLIENT`（站长自己订阅用的客户端名，不填取第一个启用的）。不再需要 `VPN_SUB_URL`（填了则仍优先用它）。

**新增 `chat/vpn-panel.js`（面板客户端）**：登录、会话过期自动重登、读入站 / 客户端 / 流量 / 在线、新增 / 修改 / 重置流量 / 删除客户端、按面板「订阅」设置算订阅链接（subURI / 域名 / 端口 / 路径 / https）。列表接口找不到时退回老版本路径。

**新增工具 `vpn_panel`（只给开发者）**：overview 查看；add_client 新增（流量、天数、IP 数；成功后弹该客户端的订阅卡片）；update_client 启停 / 改流量 / 改到期；reset_traffic、delete_client。
- 删除、重置流量要二次确认：第一次只返回「待确认」，必须站长再发一条新消息并且是肯定回答，才放行；模型自己带 confirm=true 不行。
- 站长自己订阅在用的客户端不能通过聊天删除 / 停用。
- 面板账号密码、uuid、subId 不进模型上下文、不进日志、不进聊天记录；错误信息不带密码。

**`vpn_subscription` 改走面板**：节点数、节点名、已用流量、到期都来自面板（更准）；开发者可传 `client` 指定发某个客户端的订阅卡片，非开发者传了也无效。`GET /api/vpn/link?client=` 同样只有开发者能指定。

**改动**：新增 `chat/vpn-panel.js`、`tests/vpn-panel.test.js`（14 项，进程内假 3x-ui 面板）；改 `chat/vpn.js`、`chat/chat-tool-loop.js`、`server.js`（接口）、`public/index.html`（卡片带 client）、`public/chat-agent.js`、`.env`、`config.json`、`config.example.json`。

**v40.1（面板登录 HTTP 403）**：登录改成更像浏览器（Origin / Referer / UA，先取登录页拿 CSRF 令牌并带上）；登录失败时报错带上面板返回的原话；新增可选 `VPN_SUB_HOST`（面板地址写 127.0.0.1 时指定订阅链接里的公网主机）。\n\n**v40.2（取订阅设置 404）**：新版面板里 `/panel/setting/all` 不存在。现在按顺序试 5 个已知位置（含前端自己用的 defaultSettings，里面有现成的订阅地址）；路径不存在时先确认会话还活着再报错，不再无谓地反复重新登录；全都读不到时报清楚试过哪些，并提示直接填 `VPN_SUB_URL`。\n\n**没验证的**：沙箱连不上你的服务器，面板接口按 3x-ui 2.x 的 `/panel/api/inbounds/*` 写，只对着假面板测过；你的面板版本若接口不同，会在工具返回里报「接口没有返回 JSON：路径…」。面板开了两步验证（2FA）不支持。

---
# v39 聊天里的 VPN 订阅：AI 能读订阅 + 弹「复制订阅链接」「一键导入 v2rayNG」卡片

用户在聊天里说「发 VPN 给我」，以前模型没有任何工具，只能凭提示词拒绝。现在给授权账号一个 `vpn_subscription` 工具。

**怎么工作**
- 新文件 `chat/vpn.js`：服务器自己拉 3x-ui 的订阅（节点数、节点名 / 协议、已用流量、到期），整理成文字给模型看；模型想让用户拿链接时，回复里带一张 `vpn_sub` 卡片。
- 完整订阅链接带密钥，**不进模型上下文、不进聊天记录**：模型只看到打码的 `http://IP:2096/sub/abcd…`；卡片里只存名字 / 节点数 / 流量 / 到期；用户点按钮时前端才向 `GET /api/vpn/link` 现取（每次重新校验登录和授权，`Cache-Control: no-store`）。
- 一键导入用 v2rayNG 的 URL Scheme：`v2rayng://install-sub?url=<编码后的订阅链接>#<名字>`；没装 / 没反应时 1.6 秒后提示，并保留「复制订阅链接」。
- 谁能用：开发者，或邮箱在 `VPN_ALLOWED_EMAILS` 里；没配 `VPN_SUB_URL` 就整个功能不启用（不给工具、不加系统提示、接口 403）。

**配置（config.json）**
- `VPN_SUB_URL`：用户导入用的订阅地址（3x-ui 面板「设置 → 订阅」里开启订阅服务后，客户端的订阅链接，默认 `http://服务器IP:2096/sub/<subId>`）
- `VPN_SUB_FETCH_URL`：可选，3x-ui 和本站在同一台机器时填 `http://127.0.0.1:2096/sub/<subId>`
- `VPN_NAME`：可选，卡片和客户端里的名字，默认 Baili VPN
- `VPN_ALLOWED_EMAILS`：可选，除开发者外谁能用，逗号分隔

**改动的文件**：新增 `chat/vpn.js`、`tests/vpn.test.js`、`tests/vpn-chat.test.js`；改 `chat/chat-tool-loop.js`（11 行：挂工具 / 执行 / 带卡片）、`server.js`（15 行：创建模块、传授权、一个接口）、`public/index.html`（卡片渲染 + 本地历史保留卡片摘要）、`public/chat-agent.js`（工具中文名）、`config.example.json`。

**没做（下一步再说）**：Agent 页面（`aegnt.js` 那条链路）还没接这个工具；还没把「VIP / VPN 授权」按钮和这里的授权名单打通。

---
# v38 3D 建模：放大后细节站得住 + 部件数不设上限 + 提速 + 修运行 bug

目标：智能体做 3D 模型慢、做得不好；要求放大后每个部件都有细节、没有模糊和噪点；部件数量按物体需要来（整车几千上万个零件也接受）。

**为什么放大后会糊：流水线设计上的上限，不是某个 bug**
- 部件数硬上限 12：小件（螺栓、铭牌、接缝、散热孔）只能挤进大部件的一段说明里。
- 提示词自相矛盾：同时要求「放大后细节站得住」和「首帧前 ≤ 2 秒、分段 ≤ 256×192、贴图 ≤ 1024、Mesh ≤ 150」，模型按硬数字走，细节被压掉。
- 验收只拍正 / 侧 / 俯 / 斜四张全景，放大才出现的毛边、低面数、噪点、闪面没有任何环节检查。

**新机制（通用，不针对某个物体写规则）**
- **细节预算**（`aegnt/detail-budget.js`）：每个部件有档位 hero / major / minor / micro，每档一张预算表（圆周段数、倒角段数、贴图最小边长、相邻面夹角上限）。部件作者拿到的是自己这个部件的预算，不再是一堆互相冲突的全局数字；规划员只能把某个部件的预算调严，不能调松。
- **近景体检**：验收截图页里跑一遍近景探针（只在验收页跑，不拖慢用户自己打开的页面），读回每个部件的真实指标——曲面棱面感（相邻面夹角，按面积加权的 90 分位）、圆周段数、逐面着色、贴图太小 / 像素噪点、共面闪烁、高光颗粒——按同一张预算表翻译成「部件 id + 修法」，交给原有的「只修这个部件」。六角螺栓这类有意的硬边不误报，96 段圆柱不误报。
- **近景看图验收**：对最显眼的几个部件各拍一张特写（KIT 新增 `focus:<部件id>` 视角），视觉模型专找模糊 / 噪点 / 多面体感 / 闪面 / 光秃秃五类问题；与全景验收并行，不多花一次串行等待。近景修复最多 2 轮（`AEGNT_DETAIL_ROUNDS`），之后不再挡交付，但最终说明里如实写出哪些部件放大后仍没达标。
- **部件数不设上限 + 分层拆分**：一次规划不可能列完几千个零件，所以顶层只列总成，每个总成再由独立调用展开成子总成 / 零件（并行，最多 3 层，`AEGNT_PLAN_DEPTH`），一直拆到螺栓、卡扣这一级；展开失败的总成退化成单个部件，整体仍能出图。作者只拿到自己需要的那部分清单（几千个零件时提示不随总数膨胀）。`AEGNT_MAX_PARTS` 可设保险丝，默认 0 = 不限。
- **小件成批写**：同一总成的 minor / micro 小件一次调用写一批（默认 6 个，`AEGNT_PARTS_BATCH`），大件和会动的部件单独一次；并发默认 12 路（上限 32）。几千个零件不再是「一个零件一次调用」。批量格式不对时自动拆成单个重试。
- **自动合批**（`KIT.mergeStatic`）：部件多时，把不会动的部件里外观完全一致的材质的网格烘进大网格，绘制调用从几千降到几十；按总成分桶（视锥剔除仍有效），会动的部件（规划里标 dynamic）、InstancedMesh、多材质、自定义着色器一律不碰，镜像网格自动翻转绕序。首次写好后在 1500 个零件的规模测试里实测抓到：材质若按 uuid 归桶，每个部件各 new 一份材质，实际一个都合不起来——改成按外观签名归桶。

**修的运行 bug**
- 验收读回数据被硬截在 30000 字符：部件几百个时 JSON 被截断、解析失败，几何检查整体静默跳过（没有任何报错）。读回上限提到 800000；包围盒探针部件 > 1500 个时只带有问题的 + 最大的 300 个。
- 部件修复一轮最多只修 3 个：几百个部件时永远修不完。现在一轮最多 40 个（`AEGNT_REPAIR_MAX_PARTS`），主视觉大件优先，没轮到的如实记录。
- 几何检查两两比较是 O(n²)：部件超过 2500 个时只做 NaN / 空 / 出界检查。
- 验收问题几百条整份塞给模型 / 推给前端会撑爆上下文：统一只带前 12 条 + 总数。
- 页面超过 30 万字符时不再整份回传给模型（几十 MB 会撑爆上下文），改用 edit_html_page 按部件 id 查看。
- 预览页内存：验收每轮生成好几份页面变体，只按「最多 40 页」会吃掉上 GB；加总量上限（`PREVIEW_MAX_MB`，默认 400）。

**提示词**
- `3d-skills/base.md`：去掉「首帧 2 秒 / 分段 ≤ 256×192 / 贴图 ≤ 1024 / Mesh ≤ 150」这类与细节冲突的硬上限，改成「按部件预算；重复件用 InstancedMesh；页面自动合批；掉帧由 KIT 自动降档」。
- 主视觉大件（hero）写部件时打开思考（`AEGNT_HERO_EFFORT`，默认 medium），其余仍 low。

**已知代价（如实说明）**
- 部件越多越慢、越贵：耗时随零件数大致线性增长（成批 + 并发只是压低斜率）。
- 几千个零件的页面可达几十 MB，保存进对话记录、传给浏览器验收都会变慢。
- 没有真实浏览器的沙箱里，近景看图验收（截图）和真实 GPU 渲染没有跑过；探针、合批、整条流水线是在真实 three.r128 的 vm 里测的（不含 WebGL）。

`tests/v38-detail-scale.test.js` 新增 13 项（含 1500 个零件的规模测试）；`tests/parallel-build.test.js` 的「部件上限 12」改为「默认不限」。

# v37 鹈鹕骑车 28 分钟：核查后的 2 处工具 bug

执行日志：第一次生成 7 分钟后判失败（实际已出图）→ 模型空想 7 分 41 秒、手写整页源码塞回 generate_html_page → 规划器看不懂只好整页重写 → 每轮看图复验 95 秒，三轮后仍在继续。

- **「已出图」被说成「生成失败」**：只剩 [视觉] / 几何提示 / NaN 警告时，工具一边说「按现状交付」，一边返回 ok:false + 「页面仍缺少可运行脚本，视为生成失败」。现在这类情况返回 ok:true，并明确写「页面可打开，不足如下，请立即 final_answer，不要自己手写整页再塞给工具」；真失败时也区分「没有脚本」和「验收没过」两种说法。
- **NaN 顶点定位不到部件**：探针用 Box3 判 NaN，但 Box3 比较 NaN 恒为假，包围盒仍是有限数，E_NAN 永远不触发，只剩一条定位不到部件的控制台警告（鹈鹕任务里的 computeBoundingSphere 半径 NaN）。探针现在直接扫描顶点，有 NaN 就标 bad，判 E_NAN 并交给「只修这个部件」。
- 未改：run_code 的沙箱禁止 new Function / eval（有意的安全设计），模型拿它做语法检查必然失败，没有放宽。
- `tests/v36-fixes.test.js` 增加 1 项。

# v36 怀表任务 15 分钟没出结果：核查后的 4 处工具 bug

执行日志：generate_html_page 两轮共 45 次模型调用、598k token，最后还是没出可用页面。核查结论：不是单一原因，主要是工具自己的 4 处缺陷，加上模型偶发的写错变量名。

- **部件写错变量名要等浏览器验收才发现**：dial 里把 `D` 写成 `d`（ReferenceError），部件整个变空（E_EMPTY），每轮验收 25~90 秒才暴露。新增 `PB.referenceCheck`：部件写完后在 vm 里用「万能替身」试跑一遍，只抓未声明变量，写部件和修部件时都检查，不过就当场重写。
- **明显不可能的尺寸被当「提示」忽略**：表盘 917×963 单位（整表才 4 单位，应是把 canvas 像素当几何尺寸），一块深色大平面挡住镜头 = 整页全黑；但它只被记成 `[W_BOUNDS]` 提示，修复步骤过滤掉提示后「没有问题能定位到部件」。新增 `E_SCALE`（任一维 > 全部契约上限最大值的 30 倍）：判错误、带部件 id，会触发「只修这个部件」。倍数 30 是为了不碰「契约估小 2~16 倍」那类已有测试覆盖的情形；刻意不做朝向判断，免得把半开的表盖改成平躺。
- **契约被自己的提示词教坏**：规划提示词的示例键就是中文（「挂接点名」「颜色名」「名字」），校验器却只收英文标识符，实测 6 处被丢，挂接点变 0。提示词改成英文键示例并写明规则；校验器对中文键不再丢弃，而是改名（mount_1、color_1…）并把原名附在说明里；bounds / mounts.part 的部件 id 与 parsePlan 用同一套归一规则（`PB.normId`），避免 `Case-Main` 对不上 `case_main`。
- **browser 工具对 data: 地址的报错不给出路**：模型因此在日志里试图用 data: 地址测 CDN，被拒后触发 metacog 中断。报错信息现在说明不支持 data:/file: 并告诉该怎么做（安全限制本身没放宽）。
- `tests/v36-fixes.test.js`（5 项）。全量测试：原版 13 项失败（环境相关，与本次无关），本版同为 13 项，无新增。

# v35（按 11:37 怀表任务的执行日志修）

实测：27 分钟、972k token、103 次模型调用，最后还没交付。时间去向：三次 generate_html_page 各自前面空等 142～228 秒（查参考资料）；三轮「修复 + 复验」共约 12 分钟，每一轮复验都报「页面停在加载提示上」；主模型最后放弃生成器、自己手写整页，思考 6 万字。

- **「停在加载提示上」是误报**：KIT 隐藏加载浮层只设 `opacity:0`，文字「正在生成模型…」还留在 DOM 里；验收读 `document.body.innerText`（opacity:0 的文字也算），正则命中，已经画好的页面被判没渲染，连带触发整轮部件修复、重新生成。修了三处：KIT 隐藏浮层时清掉文字；`diagnoseInPage` 新增 `ready`（body[data-ready]）和只含看得见文字的 `visibleText`；验收只在「没有画出第一帧」且「看得见的文字里有加载提示」时才判失败。
- **部件修复不再被几何提示带偏**：`[几何提示]` / `[W_BOUNDS]` / `[W_OVERLAP]`（包围盒上限是规划时估的，日志里 dial 超限 17.6 倍、lid 超限 6 倍，明显是估错）不再当修复目标。只剩这类提示时直接返回 null，不调用模型。
- **按标识符定位部件**：问题里点名 `CapsuleGeometry` 之类 three.js 标识符、但没写部件 id 时，到各部件代码里找谁用了它，只修那个部件（日志第 4 轮因为定位不到，整页放弃）。
- **参考资料每个任务只查一次**：同一任务里 generate_html_page 被调多次（模型每次换一段 prompt），以前每次重新搜图、看图、描述，每次 2～4 分钟。现在第一次查完存进任务状态，之后复用（含验收清单和参考照片）。
- 测试：`tests/v35-fixes.test.js`（7 个）。
- **没改**：主模型放弃生成器后手写整页时的超长思考（日志里 61.8k 字、已等 4～5 分钟）。要压它可以降低该轮推理强度，会影响手写页面质量，先不动。

# v34 补充 2：手机视口 / 并发

- **手机视口真切换**：复用实时窗口时，模型传 `viewport:'mobile'` 以前被忽略（直接沿用窗口模式），eval 仍返回 `w:1280`，所以验证不了手机。现在模式不同就真的切换（`applyView`，有 12 秒上限），切完用页面真实视口核对，切不过去如实报错并要求交付时说明未在手机视口验证。
- **部件并发**：`AEGNT_PARTS_CONCURRENCY` 默认 4 → 8，上限 8 → 16。
- **浏览器并发**：`AEGNT_BROWSER_CONC` 不设置时按 CPU 核数自动选（>=4 核用 3，否则 2）；显式设置仍优先。
- 测试：`tests/v34-wiring.test.js`。
- 说明：`halfW is not defined` 是模型写的页面里的变量，仓库源码里没有，没有对应代码可改；这类 ReferenceError 由改完后的运行验收拦截。

# v34 补充：限制盲改 + 不再整页抄源码

- **没有看图验收时限制连续微调**：3D 页面改了脚本、但看图验收没做成（截图失败 / 熔断 / 被关）时，允许批量改一次，之后 `edit_html_page` 直接拦下并要求交付、如实说明「未经看图验收」（不占修改预算）。看图验收真的做成了（通过或不通过）就清零。`BAILI_BLIND_EDIT_LIMIT` 调整，0 = 不限。
- **并行建模页面修复不再让主模型「原样复制整页」**：部件修复定位不到时，不再把整页源码交给模型抄 old_str（实测要想 4 分钟，之后仍回退整页重写），直接走整页回退（默认不重写，按现状交付并如实标注；`AEGNT_PB_ALLOW_REWRITE=1` 可恢复重写）。其他页面的整段修补改为低思考强度 + 限时 `AEGNT_EDIT_REPAIR_MS`（默认 90 秒）。
- 测试：`tests/blind-edit.test.js`。

## v31.2（不再误杀长思考）

- **根因**：模型调用有三层超时叠在一起——总时长 5 分钟（`X.hardMs || 300000`，聊天主循环没人传就落到它）、静默 90 秒、axios 的 socket 超时（高强度思考 180 秒、普通 60 秒）。推理模型安静思考几分钟本来就正常，被当成卡住，还会连带报「所有候选模型都不可用」。
- **做法（参考 Codex / Qwen Code / Strix 等 agent 的流式超时设计）**：
  - 不用总时长判卡住：总时长只留宽松兜底，`AEGNT_HARD_MS` 默认 60 分钟，设 0 = 不设；
  - 用静默时长判卡住：收到任何数据块（思考增量、正文、保活包）计时清零，`AEGNT_IDLE_MS` 默认 5 分钟（原 90 秒）；
  - axios 的 socket 超时不再比静默看门狗短（高强度思考 = 静默时长 + 15 秒；非流式回退 29 分钟）；
  - 静默超时和首字超时一样，先在同一模型上透明重发一次，再换模型。
- 测试：保活包不误杀、真静默才中断、`hardMs: 0` 不设上限、默认值与接线（`tests/p1p2p3-v31.test.js`）。
- **没改**：网页 / 3D 生成自己的看门狗（`AEGNT_HTML_HARD_MS` 20 分钟、`AEGNT_HTML_STALL_MS` 3 分钟无进展）和工具执行超时 90 秒（`AEGNT_STEP_TIMEOUT_MS`）——前者是生成页面时思考和正文都没增长才触发，后者是工具不是模型。如果还被它们掐，对应环境变量调大即可。
- **服务器外面的层**：反向代理（nginx 的 `proxy_read_timeout` 默认 60 秒）、CDN 对长连接的限制，代码里管不了；聊天界面能实时显示思考增量，说明数据在流动，一般不会触发，但如果换成不流式返回思考的服务商要留意。

## v31.1（实测暴露的问题）

- **包围盒上限不再判失败**：契约里的 `bounds` 是规划员随手估的。实测 6 个轮子的 `wheel_groups` 被写成单轮尺寸（0.36），部件实际 5.75，差 16 倍，部件没错、契约错了，却被当成硬缺陷反复「修复」4 轮、白耗时间。现在超限一律只给 `W_BOUNDS` / `W_GLOBAL_BOUNDS` 提示，只有空部件、NaN、运行时报错才触发部件修复。
- **修复后问题完全没变就停止**：按问题签名比较，没有进展不再空转。
- **进度文案**：并行建模页面显示「只修有问题的部件」，不再写成「整份重写」。
- **空闲超时可配置**：`AEGNT_IDLE_MS`（默认 90000）。实测聊天主循环里 SCNet-Max 高强度思考时连续 90 秒无字节被判超时；这是 v29 就有的看门狗，不是 v31 引入，调大即可缓解。
- **仍未处理**：聊天主循环的普通调用没有传 `hardMs`，默认 5 分钟；高强度思考超过它会被中断。建议后续加「思考超时降档重试」。

## v31（P1 / P2 / P3 真正接入主流程）

- **v30 的实际状态**：只新增了 12 个模块和一个测试，现有文件一个字节没改，**没有任何一处接入主流程**；其中 `shell-template.js` 有语法错误（注释里的部件标记提前结束了块注释），连它自己的测试都加载不了；外壳模板没定义部件函数用的 `scene`，套上去所有部件会静默失败；`part-patch` 按「第一个行首右花括号」匹配，会截在部件函数中间把页面改坏；`deterministic-geo` 把「部件在原点以下」当悬空，几乎每个部件都会误报；「首字超时」实际是整体超时。v31 逐项修复并接入。
- **P1 契约先行**：规划多要 `palette`（色板）/ `mounts`（挂接点）/ `bounds`（包围盒上限）；部件函数新增第 5、6 个参数 `C`、`M`；契约只保留指向真实部件 id 的项。
- **P1 确定性几何检查**：拼装时每个部件放进自己的子组（名字 = 部件 id），所有部件之后跑探针，把每个部件的包围盒写进 `data-part-boxes`；浏览器验收读回后做空部件 / NaN / 尺寸严重超界（error）与悬空 / 穿模（warn，不挡交付）检查，不调模型。
- **P1 只改片段**：部件带头尾标记，`part-patch` 按标记替换；新增 `part-repair.js`：问题 → 定位部件（控制台 `[part id]`、几何、看图 `部件id：`、中文名）→ 让模型在**原代码上改** → 语法检查 → 只替换该部件。并行建模页面验收失败时优先走它；定位不到时不再整页重写（`AEGNT_PB_ALLOW_REWRITE=1` 可恢复）。
- **P1 复杂度分流**：`generateHtml` 先分流，简单物体（苹果、杯子）单次生成，复杂物体并行；`AEGNT_COMPLEXITY_ROUTER=0` 关闭。修了「笔记本电脑」被「笔」误判为简单物体等问题。
- **P2 配方库**：检索改为按得分排序（原来先命中先返回，「轮胎 lathe」会先给苹果配方），只有通用词命中不返回；自动注入每个部件作者和部件修复的提示。
- **P2 评审**：并行建模页面看图评审改为正 / 侧 / 俯 / 斜四角度，问题要求写成「部件id：问题」；评审量表并入几何问题；定位到部件的硬缺陷（空部件、报错）不看总分一律修；修完用 `verifyFix` 复验并写进进度。
- **P3**：真正的首字超时（`firstTokenMs`，思考 / 正文 / 工具调用任一增量都算收到首字；默认 30 秒，`AEGNT_FIRST_TOKEN_MS=0` 关闭，只用于规划 / 外壳 / 部件这类短调用），同一模型先重发一次再换模型；外壳改用预置模板（`AEGNT_SHELL_TEMPLATE=0` 关闭），省一次模型调用；并行建模结束输出分阶段耗时与思考占比。
- **没接的**：`context-slim.js`——v29 已有 `summarizeObservation` / `compactHistory` / `fitContextBudget`，再叠一层会重复截断模型需要的内容，保留为未接入的工具模块；`ref-compare.js`——已有的 `judge3d` 已把真实参考照片和渲染图放进同一次提问，没有图像库可拼图，保持原状。
- **测试**：新增 `tests/p1p2p3-v31.test.js`（19 项，含用仓库里真实 three.r128 在 vm 里跑拼装后的页面）；修正旧 `p1p2p3.test.js`、`parallel-build.test.js` 里对旧格式的断言。全量对比 v29 基线无新增失败（基线本身 chat-resume / 3D 评测集 / stream-chat 共 5 项失败，沙箱里没装 axios 用桩替代）。
- **没验证过**：全部只在假模型、假 SSE 流、vm 里的真 three 下测过；没有在真实服务器、真实模型、真实浏览器里跑过。外壳模板会让所有 3D 页面的外壳统一（少了模型现写的专属交互），如果效果不满意先关 `AEGNT_SHELL_TEMPLATE`。

## 未发布（3D：改完页面必须看图验收 + 真实参考照片直接对照）

- **根因（比上一条记录的更深）**：`isThreePage` 只认 CDN 写的 `<script src=…three.js>`，而页面生成完成后 `K3.injectKit` 会把 three 内联进页面（`<script id="baili-three">`）。结果所有生成出来的 3D 页面都被当成**普通页面**：`visual3dCheck`（三视图看图验收）直接跳过，`edit_html_page` 改页面也没有三视图可比，才会出现「语法与结构检查（不含渲染）」和 `judged:false「没有可比较的截图」`。现在内联 three 的页面也算 3D 页面（`isThreePage` 同时看 `K3.hasInlineThree`）。
- **① 改完页面要看图验收**：`edit_html_page` 改了 3D 页面的脚本后，和生成时一样截正面 / 侧面 / 斜上方三张（失败重试一次），先对着验收清单和真实参考照片判断（`judge3d`），再用「新旧版各三视图 + 参考照片」两两比较（交换顺序各判一次，`judgeCandidateViews`）；变差丢弃、没变化允许推进、连续无进展停止。三视图随每个保存版本存进守卫，下一次修改直接比；旧页面（没有基线三视图）补拍一次。
  - 返回里新增 `visual: {status, problems, reason, compared}`：`pass` / `fail`（附具体问题）/ `skipped`（没浏览器、截图两次失败、没有看图模型，附原因）/ `not_needed`（只改了标记、样式、文字，脚本没动，形状没变，不再拿另一种取景的单张截图比出假差别）。`skipped` 与 `fail` 时 note 明确要求回复如实说「未经看图验收」并禁止写「完整」「1:1」。
  - `BAILI_3D_EDIT_VISUAL=0` 可关闭改页面后的看图验收（更快，但不再验收）。
- **② 真实参考照片直接对照**：`createVisualReference().detailed()` 除了文字描述，还保留每个已查证部件的真实照片（`refImages`，最多 6 张、单张约 1.3MB、总量 7MB 上限，按任务原话记住最近 5 个任务）。
  - 生成：能看图的模型在整页生成、分部件规划时直接收到全部照片；每个部件作者收到与自己部件最相关的 ≤3 张（`pickRefImagesForPart`，对不上就给前 2 张整体视角）。不能看图的模型照旧只拿文字（chatOnce 自动转文字）。续写被截断的源码时不重复发图。
  - 验收：`judge3d` 先放真实照片再放三张渲染图，要求逐项对照整体轮廓、比例、零件数量、关键部件形状；颜色 / 光照差异不算问题，照片里没拍到的不能判错。
- 测试：新增 `tests/edit-visual-verify.test.js`（13 项，含假浏览器跑通 `edit_html_page` 三条路径：脚本改了 / 只改标记 / 截图失败）。
- **仍未解决 / 没做**：③ 细节特写取景（大灯内部、螺栓排列在三张全景图里仍看不清）；以上全部只在假浏览器 + 假看图模型下测过，没在真实服务器、真实模型上跑过，实际效果要实测；每次改 3D 脚本多 3 次截图 + 1 次验收 + 2 次比较，单次修改会更慢、更费 token。

## 未发布（3D 还原：实测斯堪尼亚暴露的问题修复）

- 实测（执行日志 47 分钟 / 327 万 token）发现：走的是「分部件并行」（10 个部件、4 路并发），每个部件作者只看到自己的一小段 brief，**看不到视觉参考**；驾驶室被写成近似方盒、挡风玻璃竖直、大灯缩在保险杠角上，和真车差距大。
- 修复：参考块传给每个部件作者（`ctx.refBlock`，最多 7000 字）；规划提示要求每个部件的 brief 原样抄入参考里的数量/形状/比例并标「参考图 / 推断」；驾驶室等整体大部件必须给出侧面轮廓折线，按折线用 ExtrudeGeometry / 自定义顶点建模，挡风玻璃按参考倾角做斜面，不许竖直平板或单个 BoxGeometry。
- 还原对照表不再允许模型自评「完整」（实测它把明显不对的驾驶室标成「完整」）：完成度只能写 已做 / 简化 / 缺失，没经系统看图验收一律不许写「完整」或「1:1」。
- **仍未解决**：① 编辑工具改页面后 `judged:false「没有可比较的截图」`，改完没有看图验收；② 参考照片只被转成文字，生成和验收都没有拿真图对比；③ 没有细节特写取景。

## 未发布（3D 真实物体还原：任意物体查图 / 验收清单 / 诚实交付）

- 问题：「查资料 1:1 还原」只有斯堪尼亚卡车和挂车有写死的搜图清单（`visual-reference.js` 的 `VIEW_SETS`），其他物体（保时捷、挖掘机、手表…）没有任何按部件查图的流程，模型只能凭印象写。
- **任意物体都先查图**：`resolveViews` 三级选视角——① 精选清单（卡车，新增蓝图、车顶导流罩、前脸下部三项）；② 让模型规划 6~8 个视角（要求含整体正面、侧面、三视图/蓝图，以及至少 3 个最复杂的细节特写，搜图词必须带具体型号）；③ 规划失败用通用视角（正面 / 侧面 / 蓝图 / 细节 / 背面 / 俯视）。`parsePlan` 丢弃字段不全、搜索词过短、id 重复的项，最多 9 项。
- **看图描述要数数**：描述问题改为「数量能数的一定要数出来 + 相对整体的比例」，不再只适用于车辆。
- **覆盖率与未查证标注**：参考块里每个部件标「已查证 / 未查证」，末尾给「覆盖：已查证 X/Y」；有未查证部件时，要求回复不许说「1:1 还原」。新增 `createVisualReference(...).detailed()` 返回 `{block, parts, checklist}`；原来的直接返回文字块的调用方式不变。
- **验收清单（参考 CADCodeVerify 的逐项是/否核对）**：查证过的部件整理成清单，页面生成后的视觉验收（`judge3d`）逐项对照截图，截图里看得见而不符的写进 `[视觉]` 问题让模型修改；没查到的部件不进清单（没有真图可对照，不能判对错）。清单按任务原话记在内存里，只留最近 20 个。
- **还原铁律**：新增 `aegnt/3d-skills/replica.md`（R1~R9），所有 3D 页面生成时附加：先写 DIMS 尺寸表、能数的必须数对、由整体到局部、对称件镜像、禁止大盒子冒充驾驶室、文字标志只放参考里有的位置、交付回复必须带「还原对照表」（部件｜来源｜完成度）。作为独立文件由 `loadReplica()` 加载，不参与类型章节选择，`THREE_STANDARD` 拆分对照测试不受影响。
- **没做**：视觉验收仍是正面 / 侧面 / 斜上方三张全景图，小细节（大灯内部、螺栓排列）在全景图里看不清，清单里这类项目只能判「看得见的部分」；要做细节特写验收需要给 KIT 加按部件取景的相机，留待后续。
- 测试：`visual-reference.test.js` 新增 4 项，新增 `judge3d-checklist.test.js`（缺依赖时跳过）。
- 已知：`eval3d.test.js` 的路由断言在改动前就失败（评测集仍按旧的规格路线断言，「3D 默认直写」之后未同步），与本次改动无关。

## 未发布（实时显示模型思考内容）

- 推理（思考）文字不再只统计字数：`bailianStream` 把每段 `reasoning_content` 一并回调；网页生成与聊天主循环都以 `reason` 事件节流推送末尾 1500 字。
- 聊天界面显示「正在思考」框，内容实时滚动，标题显示已思考字数；新的工具调用开始时换新的一框。Aegnt 页面同样显示。
- 思考内容不写入持久化日志、不进导出的执行日志（体积太大），只在执行中实时显示。
- 测试：`tests/gen-progress.test.js` 新增 1 项。

## 未发布（执行日志全面补全）

- 工具执行期间每 2 秒推「正在执行 X · 已用 N 秒」（聊天模式 `hbTool`、Aegnt 模式 `_timed`），搜索 / 浏览器 / 团队协作久了界面不再像卡死。
- 工具摘要改为说清在做什么：搜什么、读哪段行、改哪个文件、写了多少字；`edit_file` 显示红绿 diff。
- 每个工具结果显示返回多少行、多少字，grep 给出大约匹配条数。
- 主循环里模型自动切换的记录（`choice.switches` / `r.switches`）输出到执行日志。
- 补全缺失的工具中文标签（修改代码、写入代码、恢复代码文件、发送图片、打包安卓应用）。
- Aegnt 页面（`public/aegnt.js`）：显示心跳与实时代码；心跳/实时代码只保留最新一条，不再堆进事件列表。
- 测试：`tests/exec-log.test.js`（5 项）。整套测试 400 项中 14 项失败与改动无关（原版同样失败，缺少 node_modules）。

## Unreleased — 3D 直写 + 手机进度不黑屏

- 3D 默认直接写 three.js（`generate_html_page`，带 KIT 工具库），不再先走 JSON 规格反复重写。只有明确要求导出 glb / 导入 Blender 等软件时才提供 `build_3d_model`（`aegnt/route3d.js` 的 `isSpecRoute` / `wantsGlb`）。`BAILI_3D_FORCE_SPEC=1` 可恢复旧行为。
- 直写 three.js 的页面新增看图验收：通过浏览器验收后截正面 / 侧面 / 斜上方三张图交给视觉模型对照需求（`visual3dCheck`）；`BAILI_3D_VISUAL=0` 关闭。没有浏览器时标记为未做视觉验收，不假装看过。
- 规格路线连续失败的放弃阈值从 5 次降到 2 次。
- 修复「执行任务中」长时间空白：`/api/chat/stream` 以前要等第一条进度才回响应头，手机网络半死时请求会一直挂着。现在立即切 SSE 并发出第一个字节。
- 手机端 12 秒没有响应头就只中断这一次请求，按 jobId 续上任务进度（`fetchT` / `followJob`）。
- 每条进度事件带服务端时间 `_t`，补拿进度时执行日志的时间仍然准确；导出日志以最早一条事件为零点。
- 测试：`tests/route3d.test.js` 增加 GLB 路由断言；`tests/model3d-agent.test.js` 改为新阈值，并增加默认直写的路由测试。

## 未发布（v3.12.2 候选）— 网页生成进度可见 + 提速开关

- 问题：生成 3D / 网页时，执行日志只剩「生成网页」一行，中间几分钟没有任何反馈；验收不过时整页重写，看不出在干什么。
- `aegnt/aegnt-agent.js`：`generate_html_page` 分阶段推送执行日志（写网页源码 → 首轮验收 → 第 N 次修复 → 复验），每 2 秒心跳一次（已用时、已写字数，走流式回调计数）。新增 `genProgress` 助手，异常时自动停止心跳。
- 新增环境变量 `AEGNT_HTML_EFFORT`（如 `medium`）：覆盖网页生成的思考强度，默认值不变（3D 仍为 high）。想快一点可以设成 medium，细节会略降。
- `public/chat-agent.js`：心跳（working）不进「执行日志」导出，避免日志被刷满。
- 测试：`tests/gen-progress.test.js`（3 项）。

## 合并升级版 + 网页质量与速度

- 修复：升级版把默认数据目录从项目同级 ../baili-data 改成了项目内 ./data，导致已保存的用户 API Key（userkeys.json / userkeys.key）读不到，页面提示「没有你能用的模型」。已恢复为 ../baili-data（core/datadir.js、core/paths.js）。
- 以升级版（agent-policy.js、四轨 html-design.js、agent-upgrade 测试）为底座合并。
- 速度修正（agent-policy.js effortForStep）：HTML 工具跟进步骤不再强制 high；只有规划、代码规划、已有错误、失败后用 high；其余每 4 步深想一次，其余 medium。
- 真实浏览器验收扩展到所有网页（之前只有 3D）：捕获运行时报错、资源失败、桌面横向溢出（aegnt-agent.js verifyHtmlFull / browserVerifyHtml）。`AEGNT_HTML_BROWSER_VERIFY=0` 可关闭。
- 「正在加载」类文字检查只对 3D 页面生效，避免误伤普通游戏。
- 新增 tests/merge-policy.test.js。

## 未发布（3D 问题修复：曲线管 / 视觉验收 / 诚实结果 / 取景）
- **细长弯曲物体（香蕉、法棍）**：新增 `kind:"tube"` 曲线管（`aegnt/spine.js`）：`path` 给中心线（2～32 点），`radius` 给粗细变化（一个数或与 path 等长的数组）。网页和 glb 共用同一份网格数据，形状保证一致。椭球 `body` 用于细长物体（`category:"elongated"` 且长短轴比超过 3）会被拒绝，并提示改用 tube。曲线管的长度 ÷ 直径会与 `realSizeCm` 的 最长边 ÷ 次长边 比对（25% 以内）。
- **表面切口（法棍）**：`scores:{count, width, color}` 在管身表面压出切口补丁（贴合管身，不是后贴的方块），切口不算穿模。
- **视觉验收**：渲染成功后，对正面、侧面、斜上方三个视角各截一张图（`captureViews`），交给视觉模型（`judge3d`，复用 `visionAsk`）对照名称、真实尺寸和形态要点判断。不通过时问题以 `[视觉]` 开头返回，模型据此修改规格重试。视觉模型没有配置或出错时记为「未判断」，不当作通过。
- **诚实的结果**：`build_3d_model` 的返回新增 `verified` 字段（`render` / `views` / `vision`）。没有浏览器时 `render=false`，质量文字写「规格校验通过；未做渲染与视觉验收」，回复被要求如实说明。之前没有浏览器时也写「渲染检查通过」，这是误导，已修正。
- **聊天里的「网页自检通过」**：实际只做语法与结构检查，不渲染页面。提示文字改为「语法与结构检查（不含渲染）」，不再写「模拟运行」。
- **自动取景**：页面按模型包围盒计算镜头距离并对准中心（`S.controls.frame`，KIT 新增），台灯、瓶子等不再被切掉或贴脸。
- **透明材质**：`material:"glass"` 等透明材质关闭深度写入并双面渲染，瓶子内侧可见。
- **移除 `features`**：这个字段只被记录、从未参与建模，却让模型在回复里编造「弯曲」「斜切口」。已从工具参数中移除；回复只能描述规格里确实有的形状（工具描述里写明）。
- **KIT 截图视角**：`window.__BAILI_VIEW` 支持 front / side / oblique / top，只用于截图验收。
- **评测集**：banana、baguette 改为曲线管规格（原椭球版本已被新规则拒绝，属于预期变化）。
- **代码卫生**：`files/wenjian.js` 最后一处空 `catch` 改为 `swallow`，`check-empty-catch` 通过。
- **未做**：参考图轮廓 IoU（需要抠图对比，留待后续）；Android AR、iOS USDZ。视觉验收和真实截图需要在服务器有无头浏览器的环境下才会运行，这个环境里无法验证。
- 测试：新增 `spine-tube.test.js`（12 条）、`three-kit-view.test.js`（2 条）、`model3d-vision.test.js`（8 条，需要 axios）；`model3d-p1.test.js` 的 elongated 用例改为新规则。

## 未发布（3D P1 下半：glb 导出 / 画质方案按需加载）
- **画质方案按需加载**（P1-7，新增 `aegnt/3d-skills/` 与 `aegnt/three-skills.js`）：原来约 3600 字的 `THREE_STANDARD` 每次整份塞进提示词。现在拆成 `base.md`（骨架、造型铁律、接地与相机、KIT 说明，常驻）、`organic.md`、`hard-surface.md`、`scene.md`。选择顺序：规格路径判出的品类（tuber / elongated → 有机体）→ 文件头 `triggers` 正则匹配原话 → 都没命中则全部加载（和拆分前一样）。拆分逐行核对过：全部章节拼起来与原文一致。节省的长度有限：土豆约省 13%，相机约省 22%，村庄约省 29%，因为 KIT 说明（约 1000 字）每次都要带。`K3.THREE_STANDARD` 仍然导出。
- **glb 导出**（P1-6，新增 `aegnt/glb-export.js`）：`build_3d_model` 新增可选参数 `export_glb: true`，同一份规格在服务器上重新生成几何，写成 glTF 2.0 二进制（.glb），存进文件库，作为文件附件挂到回复里（和其他文件产物同一条通道）；导出失败不影响网页交付。几何：有机主体复用 KIT 的噪声函数（同一套位移和芽眼公式，在 vm 里加载，不需要 three.js），网格较粗（96×64，网页是 192×128），附着物不导出；圆角盒导出为直角盒，挤出忽略倒角。阵列、镜像展开，旋转按 three 的 XYZ 欧拉顺序烘焙，整体放到地面上。颜色：有机体用顶点色 COLOR_0，硬质零件用材质，sRGB 已转线性，透明度写入 BLEND。
- 修复（导出器开发中发现）：圆环三角形绕序与外法线相反，已修正。
- **未做**：Android 的 AR 预览（需要 model-viewer 之类的网页组件，artifact 预览的 CSP 不允许加载；只能在已发布的页面里做，且需要真机验证）；iOS 的 USDZ 格式；P1-4 的四视图拼图与参考图 IoU。
- 测试：新增 `tests/three-skills.test.js`（7 条）、`tests/glb-export.test.js`（11 条）、`tests/model3d-glb-agent.test.js`（3 条，需要 axios，和其他 agent 测试一样）。

## 未发布（3D P1 上半：验收空间检查 / 规格泛化）
- **规格泛化（品类表）**：新增 `aegnt/categories.js`。规格可声明 `category`（`tuber` 块茎 / `elongated` 细长有机体），长短轴比上限按品类给（块茎 1.8，细长体 8），不再一刀切 2.0——香蕉、法棍这类细长体能做了。`realSizeCm` 写真实厘米尺寸：最长边要在品类的常见范围内，`axes` 的长短轴比必须和真实比例一致（误差 25% 以内），以真实尺寸为准。未声明品类时仍是原来的 2.0 上限。
- **新形体**：`cone`（圆锥）、`capsule`（胶囊，母线生成的旋转体，r128 没有 CapsuleGeometry）、`torus`（圆环）、`lathe`（旋转体，给 profile 点列）、`extrude`（挤出，给 outline 和 depth/bevel）。
- **阵列 / 镜像 / 材质**：`array: {count, step, alt}` 沿方向排列，`alt` 给奇数个上色（棋盘格）；`mirror: "x" | "z"` 在对称面另放一份（对称面上的不重复放）；`material` 预设 metal / plastic / rubber / wood / ceramic / glass / fabric；`opacity` 0.05～1。展开后的网格总数上限 256，零件声明数上限仍是 40。
- **颜色接受 #rgb**（如 #eee、#a33），编译前展开成 #rrggbb。模型常这么写，之前会白白多一轮重试。
- **贴地（修 bug）**：有机主体以原点为中心，y 方向一半埋在地面下（土豆、鹅卵石都是）。页面现在把整个模型抬到地面上（底边 y=0）。注意：原本悬空设计的模型也会被放到地面上。
- **空间检查**（新增 `aegnt/spatial-check.js`）：页面读回每个网格的包围盒、相机位置、画面距离。错误（拦截、退回重试）：`E_GROUND` 没有贴地、`E_CAMERA_INSIDE` 相机在模型里面。警告（不挡交付，随结果返回）：`W_OVERLAP` 零件互相穿模（标明是哪两个零件，贴合不算）、`W_FRAME` 模型可能超出初始画面。读不到数据时跳过，不误判。
- **评测集**：6 条 xfail 全部转为 pass（香蕉、法棍、台灯、玻璃瓶、村庄、棋盘）。棋盘由 64 个零件改写为 8 个阵列，已验证展开后与原来 64 个零件逐个一致。当前离线评测 14/14 通过、无预期失败。
- **未做（P1 下半）**：四视图拼图（正 / 侧 / 顶 / 透视）、参考图轮廓 IoU、规格的 glb 导出与 AR、Skill 按需加载。
- 测试：新增 `tests/model3d-p1.test.js`（23 条）；`shape-spec.test.js` 的键名 potato 改为 tuber，新增细长体用例。

## 未发布（3D P0：路由修正 / three 本体内联 / 评测集）
- **路由只留一份规则**（新增 `aegnt/route3d.js`）：之前同一张关键词表抄在 `shape-spec.js` / `model3d.js` / `aegnt-agent.js` 三处，且含「渲染」「立体」及「车 / 果 / 石 / 瓶 / 杯…」这类泛词和单字——「优化 React 渲染效果」会被强制走 3D 规格并隐藏网页工具，名单外的物体（香蕉、长颈鹿）又走不到规格路径。现在：① 是不是 3D 请求只看明确的 3D 词（3D / 三维 / 建模 / three(.js) / webgl / 三渲二 / 立体模型），「数据建模、金融建模、量化建模」不算；② 要不要强制走规格 = 是 3D 请求 + 不是游戏 / 网页 / 场景 / 交互类 + 不是维护类动作（优化 / 修复 / 重构 / 升级…）。物体是什么不参与判断。`generateHtml` 里的 `is3d` 也改用同一份。总开关：`BAILI_3D_FORCE_SPEC=0` 不再强制（build_3d_model 仍提供）。
- **规格路径的兜底**：规格还表达不了的物体（目前细长体、车削体、圆锥等，见评测集里的 xfail），`build_3d_model` 连续 5 次不通过后标记 `spec3dGiveUp`，下一轮起 `buildTools` 不再隐藏手写网页工具、不再提供本工具，让模型回到手写页面，不会卡死。工具缓存键加入路由结果（以前 3D / 非 3D 请求共用同一份缓存）。
- **three 本体内联，真正的单文件离线**：`injectKit` 现在除了 KIT，还把 CDN 的 `<script src>` 和 jsDelivr 兜底换成内联的 `<script id="baili-three">`（本体里的 `</script` 已转义）；`stripKit` 反向换回标准 CDN 写法，所以给模型看的源码、edit_html_page 的 old_str、静态检查都不会碰到 600KB 的本体，inject → strip → inject 逐字一致。本体放在 `vendor/three/three.r128.min.js`（`BAILI_THREE_PATH` 可改路径）：缺失时服务器启动后在后台自动下载一次（cdnjs → jsDelivr，严格校验体积 / 版本 / 非 HTML，可用 `BAILI_THREE_SHA256` 固定哈希，`BAILI_THREE_AUTODOWNLOAD=0` 关闭）；也可手动 `npm run vendor:three`，没有外网就 `node scripts/vendor-three.js --from <文件>`。本体不在时页面仍走 CDN，不会坏。验收：内联页面同样交给真实浏览器；媒体路径检查改在去掉 KIT / three 本体的源码上做。
- **3D 评测集**（`evals/3d/cases.json` + `scripts/eval-3d.js`，`npm run eval:3d`）：26 条路由用例（含旧版误判的「优化 React 渲染效果」「量化建模」）+ 14 条建模用例（有机 5 / 硬表面 6 / 场景 3），每条有预期 pass / xfail / route-only；该过的没过 = 回退（退出码 1），预期失败的过了会提示改成 pass。当前 6 条 xfail 就是 P1「规格泛化」要补的能力清单。
- **线上指标**（`aegnt/eval3d-metrics.js`）：每次 `build_3d_model` 调用追加一行到 `<DATA_DIR>/metrics/3d-builds.jsonl`（成功 / 规格不合格 / 渲染不过 / 放弃，重试次数、本任务累计 token、耗时、三角面数、three 是否已内联）；`npm run eval:3d -- report` 汇总成功率 / 平均重试 / token / 分钟数，并对比最近 10 个任务和之前 10 个，成功率掉 20 个点以上、token 或耗时涨 50% 以上会标出警告（上面「55 分钟 / 9213k token」那种回退以后一眼看得出）。`BAILI_3D_METRICS=0` 关闭，`node --test` 下默认不写。
- 测试：新增 `tests/route3d.test.js`、`tests/three-inline.test.js`、`tests/eval3d.test.js`，`tests/model3d-agent.test.js` 补 1 条放弃后回退网页工具。

## 未发布（3D 修复：KIT.run 提前调用崩溃）
- 修 bug（上一版引入）：`KIT.boot` 为了先画出「加载中」会延后两帧才执行，而页面里 `KIT.run()` 写在 boot 后面、同步就执行，此时场景还没建好，读到 `KIT._ctx` 为 undefined → 每帧报 `Cannot read properties of undefined (reading 'controls')`，验收连续失败 3 次后整份重写。现在 `KIT.run` 在场景没建好时空转等待，update 抛错只打印一次、不停循环。补 2 条测试。
- 3D 页面的「只进不退」裁判：单张截图（还在自转）分不出细微差别，「没区别」不再当成变差丢弃，只拒绝明确变差的。
- 纠正文档：r128 的 `bumpScale` 单位很敏感，建议值从 1.5~6 改为 0.03~0.2（原建议会让表面像砂纸）。
- 提示词：新增「造型铁律」——主体必须是连续平滑网格，禁止圆柱 / 方块 / 半球等基本体拼装；主智能体调用 generate_html_page 做 3D 时不得自己指定几何拆分、three 版本、材质数值。
- `edit_html_page` 的 view 每轮最多 15 次。

## 未发布（3D 建模：又快又好）
- 根因（实测「3D 土豆」跑 55 分钟 / 9213k token）：① 模型手里没有页面源码（旧工具返回被压缩），edit_html_page 的 old_str 凭记忆写，空白或数字稍有出入就「在页面里找不到」，改一次败一次，还绕去用 browser eval 读脚本；② 3D 每次小改要开两次浏览器（验收一次、截图比较一次）+ 一次看图裁判；③ 3D 画质提示词是按「相机」写死的（镜头、机身、≥15 个零件），对有机物体没用，质感全靠模型每次从零手写噪声 / 贴图 / 环境光，再反复调数值逼近；④ 没有「该交付了」的刹车。
- 新增 `aegnt/three-kit.js` + `three-kit.browser.js`（three.js r128 通用 3D 工具库 KIT）：渲染器 / ACES / 软阴影 / 摄影棚环境反射 / 三灯 / 阴影地面 + 接触阴影 / 手写轨道控制 / 噪声（simplex、fBm、ridged、Worley）/ 无缝程序 PBR 贴图（颜色 + 凹凸 + 粗糙度）/ 位移 + 平滑法线 / 顶点色 / 表面散布 / 圆角盒 / 旋转体 / sRGB 颜色转换。生成后由服务器内联进页面（仍是单文件、可离线下载）；给模型看的源码和 edit 用的源码里它只是一行 `<!--KIT-->`，不占上下文。
- `aegnt/aegnt-agent.js`：3D 提示词换成通用方案（有机体 / 硬表面 / 场景三类，不针对具体物体）+ KIT 用法；`generateHtml` / `repairHtmlByEdits` / `continueHtml` 接上注入 / 剥离。
- 新增 `aegnt/html-edit-helpers.js`：edit_html_page 的 old_str 只有空白不同时自动容错；仍找不到时把页面里最接近的几行（带行号）回给模型；新增 `view`（按关键词 / 行号看源码，不算修改次数）。
- 3D 验收时顺手拿到的截图直接给「只进不退」比较和基线使用，不再重开浏览器（每次改动少一次 3D 页面加载）。
- `HTML_EDIT_BUDGET`（默认 12，0 = 不限）：单轮任务里 edit_html_page 最多改几次，超了就让模型交付当前版本并说明还能优化什么。失败（没有任何一处改成功）不算次数。
- 主智能体提示词：3D 任务一次生成、最多看一眼、问题一次改完，禁止用 browser eval 读页面脚本。
- 测试：新增 `tests/three-kit.test.js`、`tests/html-edit-helpers.test.js`（20 条）。

## 未发布（证书过期按可重试处理）
- 「certificate has expired」归为上游可重试错误：对方负载均衡后面有一台后端证书过期时，自动重试会连到好的那台。
- 新增可选应急开关 SCNET_TLS_INSECURE=1（只对超算，默认关）。

## 未发布（断点续跑补强）
- 聊天循环里不管错出在哪一步（模型调用 / 工具 / 收尾）都存断点；证书 / TLS / 网络类报错会带出问题的地址，并在日志里打印 [chat] 网络/证书错误。

## 未发布（断点续跑）
- 聊天循环（chat/chat-tool-loop.js）里模型调用失败不再丢进度：上游断连先原地重试 2 次；仍失败则把已完成的消息、工具结果、网页产物、步骤存到 DATA_DIR/chat-resume（12 小时有效），同一对话点「重试」从断点接着做，不从头重来。

## 未发布（续）
- 上游「连接中途关闭 / 响应不完整」识别为断连：自动重试（单次调用 2 次 + 同一步再试 2 次），已完成步骤和进度保留，不设步数/时间上限。
- 任务出错 / 中断后不再删除「已执行 N 步」执行记录卡片，并存进聊天记录，刷新后还在，可点「重试」。

## 未发布
- 新增「Baili」模型：用开发者的超算互联网 Key（SCNET_API_KEY），所有登录用户可用，界面只显示 Baili，不显示超算 / SCNet；非开发者只能用这一个模型；开发者列表不变。

# Baili Aegnt v3.12 — 全阶段改造变更日志

> 改造周期：2026-10-31
> 改造范围：Phase 0 → Phase 1 → Phase 2 → Phase 3
> 标记约定：`[P0]` 紧急修复 | `[P1]` 性能深化 | `[P2]` 智能化升级 | `[P3]` 架构重构

---

## v3.13.0 — 浏览器多窗口并行

### 同一账号同时开多个独立浏览器窗口（默认 2 个，`AEGNT_WINDOWS_PER_OWNER` 调，最多 3）
- `aegnt/aegnt-live.js`：会话从「每账号 1 个」改成「每账号每个窗口编号 1 个」。`byOwner / byOwnerAsync / takeLost` 加可选 `slot` 参数；不给 `slot` 时返回编号最小的窗口（原来「有没有开着浏览器」的调用方行为不变）。新增 `listByOwner`、`normSlot`、`PER_OWNER_MAX`。再开同一个编号只替换它自己。
- `aegnt/aegnt-browser.js`：`browser` 工具加 `window` 参数（1 ~ 上限，不写 = 1）；不同窗口各自的无痕上下文，互不串登录态（新窗口照常载入该账号导入的 Cookie）。只说「关闭浏览器」= 关该账号全部窗口，写了 `window` = 只关那一个。`upload` 的图片来源改成跟着每次调用走（原来是全局变量，两个窗口同时跑会被后启动的覆盖）。页面并发上限可用 `AEGNT_BROWSER_CONC` 调（默认 2）。
- `chat/team.js`：浏览器员工按顺序分到窗口 1、2…，不同窗口的浏览器任务同时跑，同一窗口的仍然排队（锁从「用户」细化为「用户#窗口」）。窗口数为 1 时和原来完全一样。新增 `looksMultiTask`：用户话里列了多件事（「1,… 2,…」「①②③」「同时 / 一边…一边 / 分别」）时，提示总管先判断依赖、互不依赖的一次 delegate 派出（比 `batch_operation` 的强制提示软）。
- `chat/chat-tool-loop.js`：接上上面的多件事提示。
- `server.js`：导入 Cookie 后对该账号所有窗口生效并刷新。
- `public/chat-agent.js`：前端同时显示多个实时窗口，每个编号一个悬浮窗。2 个以上时每个缩到默认宽度 72%、按编号上下叠放、标题栏显示 ①②；⌄ 一次收起 / 展开全部；自己拖过的窗口不会被自动排版挪动；只剩 1 个时还原默认位置和大小。
- `aegnt/aegnt-intent.js`（实测发现的问题）：用户说「关闭窗口2」时，意图被判成 `close_site`（只关网页），AI 用了 `close_page`，窗口本身没关，接着第二次调用又被「已完成」的拦截挡住。新增意图 `close_window`：快速通道识别「关闭 / 关掉窗口N、把窗口N关掉」（支持 2 / 二 / ②）；模型把它判成 close_site / close_browser 时按原话纠正；`guardCall` 只放行 `close` + `window:N`，`close_page`、不带 window 的 close（会全关）、窗口号对不上的都会被拦并告诉模型该怎么调用。`aegnt-agent.js` 的 browser 工具说明里也补了这条。意图种类 22 → 23。
- 测试：`tests/team.test.js` 增加多窗口并行 / 排队 / 多件事判断；新增 `tests/live-slots.test.js`；`tests/intent.test.js` 增加 close_window。

---

## v3.12.1 — 聊天发送错误 / 文件库 / 限制放开

### 聊天「发送错误」根因修复
- `aegnt/aegnt-agent.js`：`compactHistory` 用了全进程共享的 `_lastCompactLen`，另一条并发对话写入的长度会让本对话跳过还没压缩的旧工具返回，输入 token 越滚越大直至报错。现在每次从头扫，已压缩的消息靠 WeakSet 跳过（按消息对象记，不会串）。
- 新增 `fitContextBudget` / `contextChars`：每次调用模型前按字数预算（默认 240000，`CHAT_CONTEXT_CHARS`）压缩最旧的工具返回、旧正文、旧图片（一张图按 3000 字计）。最近 6 条不动。
- `chat/chat-tool-loop.js`：模型接口因「上下文超长」拒绝时，压缩后自动重试（最多 2 次），不再直接把错误丢给用户。
- `server.js`：发给模型的历史从写死的 40 条改为 80 条（`CHAT_HISTORY_MSGS`）。
- `ws/handler.js`：「停止」以前把整条连接永久标成中止，之后的消息全被丢弃；现在只结束当前这一轮。

### 文件库
- 聊天 / Agent 任务产生的文件（下载、转码、编译 APK、浏览器下载）以前写死进「当前页面」，连了谷歌云盘就被同步上去。现在一律进「缓存」（7 天后自动删）。
- 删除后又出现：云盘文件移入回收站失败时被静默吞掉，下次对账当成新文件补回。现在用墓碑表记录，失败会重试，对账跳过墓碑。上传期间删除记录的竞态也已处理。
- 「暂存」统一改名「缓存」；展开按钮改为简约的 V 形箭头，去掉紫色。

### 限制放开（用户自己的 API）
- 普通用户每天对话次数：不限（以前 100 次，未登录 20 次）。
- 手动上传单文件：50MB（以前 30MB）。未连云盘的页面容量仍为 100MB（`WENJIAN_QUOTA_MB`）。
- 每账号同时运行任务：10 个（以前 6 个）。
- 任务事件缓冲：不限（以前 1500 条 / 3MB，超出后刷新会丢进度）。
- 文件列表：不限条数（以前 3000）。
- APK 编译：1000 个文件、单文件 2MB、源码合计 20MB、素材 100 张 / 单张 8MB / 合计 40MB、队列 10、每人同时 3、每小时 60。编译仍然一次只跑一个（2 核 4G 同时跑两个 Gradle 会爆内存）。
- 输出上限：默认 131072，实际发给厂商的数字按模型上限取（DeepSeek chat 8192 / reasoner 65536）；厂商拒绝时自动降到 8192 / 4096 重试，并记住该模型的上限。
- 对话档案（convmem）：目录放最近 30 轮（原 14）；每轮工具步骤目录 120 步（原 40）；搜索每页 40 处并支持 `offset` 翻页（原 15 处、不能翻页）；单文件上限 30MB（原 6MB）；单对话 400MB 后只停止存文件本体，文字档案照常记录（原 80MB 后连文字都被压缩）。

---

## Phase 0 — 紧急修复

### convmem 异步化
- `chat/convmem.js`：全部14处同步IO改为 `fs.promises` 异步版本，Conv类所有方法async化，新增 `_writeQueue` Promise链保证并发写入顺序（73处[P0]标记）
- `core/db-helpers.js`：12处legacy同步IO全部异步化，函数签名改为async（41处[P0]标记）
- `aegnt/reflexion-loop.js`：_ensureStore/_acquireLock/_releaseLock/_saveStore全部异步化（23处[P0]标记）
- `aegnt/knowledge-graph.js`：init/save异步化（7处[P0]标记）
- `aegnt/tool-forge-v2.js`：4个IO函数异步化，init改为async（20处[P0]标记）

### 密码外部化
- 新建 `src/.env.example`：60+环境变量定义及用途说明
- 改造 `src/config.json`：清除全部明文密码/API Key/Secret，敏感值改为从环境变量读取

### 空catch治理
- 后端全部 **521处** 空catch替换为带 `[P0]` 注释的版本，覆盖50个文件
- 每处均说明忽略原因或添加 `console.error` 日志

---

## Phase 1 — 性能深化

### buildTools 缓存 + 增量构建
- `aegnt/aegnt-agent.js`：新增 `_toolCache` Map + `_toolSnapshotVersion` 版本号 + `_toolCacheKey()` 指纹函数
- 简易LRU（max=32）淘汰最旧条目
- 导出 `invalidateToolCache()` 供外部显式失效
- **预期收益**：20步任务从20次完整构建降为1次+19次缓存命中

### reviewStepsJson JSON 序列化优化
- 重写为5步策略：独立序列化缓存长度 → 直接拼接或数学计算缩放因子 → 最多2次序列化
- 消除原while循环反复stringify热点（原最坏10次）
- **预期收益**：每次runCritic/verifyClaims节省~10-50ms

### LRU 淘汰策略
- 新建 `core/lru-map.js`：通用LRUMap类，O(1) get/set/delete，支持maxSize + ttlMs + onEvict + stats()
- 8处全局Map替换为LRUMap：
  - `convmem.OPEN` (maxSize:200, TTL:4h)
  - `aegnt-agent._sessionCompactState` (maxSize:200, TTL:2h)
  - `aegnt-agent._sessionImgBad` (maxSize:200, TTL:2h)
  - `metacog-monitor._sessions` (maxSize:200, TTL:2h)
  - `world-model._sessions` (maxSize:100, TTL:2h)
  - `chat-image-helpers.imgMem` (maxSize:500, TTL:6h)
  - `aegnt-fs.lineCache` (maxSize:800, TTL:30min)
  - `embedding-service._cache` (maxSize:configurable)
- 附带清理：移除imgMem手动TTL遍历、lineCache全量clear、embedding _cacheKeys数组操作

---

## Phase 2 — 智能化升级

### 意图识别扩展
- `aegnt/aegnt-intent.js` 完全重写：
  - KINDS从6种扩展到 **22种**（原有6种 + 新增16种：code_generate/code_debug/file_operation/data_analysis/translate/summarize/knowledge_qa/task_planning/tool_recommend/multi_turn_clarify/sentiment/chitchat/system_control/batch_operation/format_convert/search_info）
  - 快速通道从4条扩充到 **16条** 规则
  - 新增置信度机制：CONFIDENCE_THRESHOLD=0.6，低于阈值自动降级
  - section()为每种新意图添加专用指导文本

### 中文语义检索升级
- `aegnt/reflexion-loop.js` relevanceScore升级为混合检索：
  - embedding可用时：向量(0.4) + bigram(0.15) 融合
  - embedding不可用时：bigram权重从0.2提升到0.45补偿
  - 两种信号互补：向量捕获语义相似性，bigram捕获精确关键词匹配

### 自适应规划触发优化
- `aegnt/adaptive-planner.js`：
  - 复杂度阈值从80降到 **50**
  - 新增3个补充触发条件：连续失败≥3步、上下文消息≥50条、连续无有效输出≥4步
  - 新增复杂度关键词检测（分析/审计/研究/优化/重构等）
  - 添加30秒频率限制防止过度触发
- `aegnt/aegnt-agent.js`：循环内重规划条件扩展为 `_planFails≥2 || stepsWithoutOutput≥4`

---

## Phase 3 — 架构重构

### executeTool 策略模式重构
- 新建 `aegnt/tool-handlers/` 目录，含8个文件：
  - `index.js`：处理器注册表（registerHandler/execute/listHandlers/clearHandlers）
  - `search-handlers.js`：web_search, analyze_url
  - `file-handlers.js`：read_attachment, download_to_library, file_library_*, send_images
  - `media-handlers.js`：generate_image, generate_video, media_special
  - `html-handlers.js`：generate_view, generate_html_page, edit_html_page
  - `browser-handlers.js`：browser, set_avatar, phone_control
  - `control-handlers.js`：final_answer, goal_wait/done, forge_tool, repair_tool, run_code
  - `misc-handlers.js`：douyin_login, transcode_video, build_android_app, 量化/文件/视频/交易工具
- 35+个独立处理函数，每个工具可独立测试和扩展

### server.js 拆分
- 新建 `server/` 目录：
  - `server/index.js` (~150行)：新入口，模块加载+HTTP/WS启动
  - `server/utils/config.js`：配置管理（cfg/saveFileConfig）
  - `server/routes/index.js`：路由索引
  - `server/routes/chat.js`：聊天API路由
  - `server/routes/admin.js`：管理API路由
  - `server/routes/tools.js`：工具API路由
- 向后兼容：原server.js仍可正常工作

### 测试体系建设
- 新建 `jest.config.js`：覆盖率目标 lines/statements≥70%
- 新建 `src/__tests__/` 目录，含5个测试文件、54个测试用例：
  - `lru-map.test.js`：9个用例（容量淘汰/TTL/onEvict/命中率/迭代器）
  - `intent.test.js`：16个用例（22种KINDS/12条新增快速通道/置信度）
  - `tool-registry.test.js`：8个用例（注册/执行/清除/ctx传递）
  - `adaptive-planner.test.js`：9个用例（触发条件/频率限制/附件复杂度）
  - `agent-core.test.js`：12个用例（历史压缩/参数解析/观察摘要/步骤JSON）

---

## 改动统计总览

| 阶段 | 新建文件 | 修改文件 | 标记数 | 核心指标 |
|------|---------|---------|--------|----------|
| P0 | 1 (.env.example) | 50+ | 521 | 同步IO→异步，空catch→0 |
| P1 | 1 (lru-map.js) | 7 | 22 | buildTools缓存命中率~95% |
| P2 | 0 | 3+1 | 18 | 意图22种，混合检索，规划触发率↑ |
| P3 | 12 | 0 | 34 | 35+处理器，54测试用例 |
| **总计** | **14** | **60+** | **595** | |

---

## 运行方式

```bash
# 原有方式（不变）
node server.js

# 新入口（Phase 3 渐进式）
node server/index.js

# 运行测试
npm install --save-dev jest
npx jest

# 环境变量配置
cp .env.example .env
# 编辑 .env 填写敏感配置
```

## 手机任务「提交关卡」+ 执行日志完整导出
- aegnt-phone-tool.js：点「提交任务 / 确认提交 / 立即提交 / 提交审核」前，代码强制检查 ①任务详情读到最底（见到「提交截图」段，或在任务页滑动 ≥3 次；最多拦 2 次防死锁）②note 里有以「【提交前核对】」开头、至少一个 ✅、没有 ❌ 的逐项核对（不放行）。系统截屏后旧核对作废；回到列表再点进新任务时重置。新增提示词规则 23。
- aegnt-agent.js / chat/chat-tool-loop.js：工具返回在事件流里保留 20000 字（原 400），「执行日志」导出能看到手机读屏的完整内容；界面卡片仍只显示前 600 字。
- 新增 tests/submit-gate.test.js。
