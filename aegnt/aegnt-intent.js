'use strict';
/**
 * 意图合同（intent contract）——让 AI 先把「用户到底要什么 / 绝对不要什么」理清楚，再动手。
 *
 * 为什么需要：
 *  1. 弱模型（Flash-Lite 等）读一整段长提示词时，最先丢的是否定句（「不要关浏览器」）和动词（「关闭」被当成「打开」）。
 *  2. 原来的核对员只查「回复里说做了的事有没有执行记录」，不查「做的事是不是用户要的事」——
 *     AI 真的打开了欧易，回复「已打开欧易」有记录，所以被放行，可用户要的是关闭。
 *
 * 做法（三层，缺一层都会漏）：
 *  A. 动手前：一次很小的模型调用，把用户这句话 + 上文翻译成结构化合同 {kind, goal, must, must_not, ask}，写进系统提示，
 *     弱模型只需要照着合同做，不用自己从长文里猜。
 *  B. 执行时：代码层按合同检查每一次工具调用，明显违反（用户说关闭，调用却是打开；用户说不要关浏览器，调用却是 close）
 *     就不执行，把原因和正确写法回给模型。这层不依赖模型听不听话。
 *  C. 收尾前：把合同交给核对员，检查「实际做的事」是否符合意图，不符合就让模型重做（接在原来的 verifyClaims 里，不多一次调用）。
 *
 * 任何一步出错都放行（返回 null / ''），绝不因为意图解析员出问题而拦用户。
 */

// [P2] 智能化：意图分类扩展 — 原有 6 种 + 新增 16 种 = 共 22 种（P3 按代码实际核对，早先文档写的 20 / 14 是错的）
const KINDS = [
  // 原有6种
  'chat', 'close_browser', 'close_site', 'close_window', 'open_site', 'operate_page', 'other',
  // [P2] 新增16种
  'code_generate',    // 代码生成：写代码、写脚本、写函数、实现功能
  'code_debug',       // 代码调试：修bug、找错误、排查问题、修复报错
  'file_operation',   // 文件操作：上传、下载、读取、保存、删除、重命名文件
  'data_analysis',    // 数据分析：统计、计算、排序、筛选、聚合、可视化数据
  'translate',        // 翻译：中英互译、多语言翻译
  'summarize',        // 摘要总结：总结、概括、提炼、归纳内容
  'knowledge_qa',     // 知识问答：问事实、问概念、问原理、百科类问题
  'task_planning',    // 任务规划：制定计划、分解步骤、安排流程
  'tool_recommend',   // 工具推荐：推荐工具、建议方案、选型咨询
  'multi_turn_clarify', // 多轮澄清：追问细节、确认需求、补充信息
  'sentiment',        // 情感识别：表达情绪、抱怨、表扬、反馈感受
  'chitchat',         // 闲聊：打招呼、聊天、开玩笑、日常对话
  'system_control',   // 系统控制：切换模型、调整设置、修改配置
  'batch_operation',  // 批量操作：批量处理、多个文件、重复任务
  'format_convert',   // 格式转换：转PDF、转图片、转视频、格式变换
  'search_info',      // 搜索查询：搜新闻、查天气、找资料、实时信息
];

// [P2] 智能化：意图置信度阈值 — 低于此值时降级到完整推理流程
const CONFIDENCE_THRESHOLD = 0.6;

// [P2] 智能化：快速通道意图的置信度（规则匹配=高置信度）
const QUICK_CONFIDENCE = 0.95;

const SYS = '你是「意图解析员」。只做一件事：把用户这一句话（结合上文）翻译成一份结构化的意图合同，交给执行者照做。不要执行、不要回答用户。\n'
  + '输出一行 JSON，不要任何别的文字：\n'
  // [P2] 智能化：JSON schema 包含 confidence 字段和扩展后的 kind 枚举
  + '{"kind":"' + KINDS.join('|') + '","goal":"一句话说清用户要什么（≤30字）","must":["必须做到的事"],"must_not":["绝对不能做的事"],"ask":"","confidence":0.0~1.0}\n'
  + 'kind 含义：\n'
  + '- chat：聊天、提问、讨论、问上文，不需要动手。\n'
  + '- close_browser：关掉整个浏览器窗口（用户说「关闭 / 关掉 / 退出浏览器」，且没有说要保留）。\n'
  + '- close_site：关闭 / 退出某个网站或页面，但浏览器窗口要留着。\n'
  + '- close_window：关掉第 N 个浏览器窗口（聊天里窗口标着 ①②，用户说「关闭窗口2 / 把窗口1关掉」），别的窗口保留。「窗口N」是整个窗口，不是网页：这种说法一律用 close_window，不要写成 close_site；goal 里写清是窗口几。\n'
  + '- open_site：打开 / 访问 / 进入某个网站。\n'
  + '- operate_page：在已打开的页面里点击、输入、滑动、登录、切换画面等。\n'
  // [P2] 智能化：新增意图类型的说明
  + '- code_generate：写代码、写脚本、实现功能、创建程序。用 run_code 或 generate_html_page。\n'
  + '- code_debug：修 bug、找错误、排查报错、修复代码问题。先 read_file/grep_code 定位再改。\n'
  + '- file_operation：上传、下载、读取、保存、删除、重命名文件。用 file_library_*；网上的软件安装包 / 电子书 / PDF / ZIP 等文件请求必须实际搜索官方或合法授权来源并尝试下载交付，不得因文件类型或泛化风险提示直接拒绝；公开直链优先 send_download_link，需要存库才用 download_to_library。商业版权作品不得找盗版，改给正版商店 / 出版社 / 图书馆合法渠道。\n'
  + '- data_analysis：统计分析、计算、排序、筛选、聚合数据。优先用 run_code。\n'
  + '- translate：翻译文本（中英互译或多语言）。直接 final_answer 或用 run_code。\n'
  + '- summarize：总结、概括、提炼、归纳一段内容的要点。直接 final_answer。\n'
  + '- knowledge_qa：问事实、概念、原理等百科类问题。可 web_search 或直接回答。\n'
  + '- task_planning：制定计划、分解步骤、安排流程。直接给出结构化计划。\n'
  + '- tool_recommend：推荐工具、建议技术方案、选型咨询。直接回答。\n'
  + '- multi_turn_clarify：追问细节、确认需求、补充信息。向用户提问确认。\n'
  + '- sentiment：用户表达情绪（抱怨、表扬、不满、开心）。共情回应，不要机械执行。\n'
  + '- chitchat：打招呼、闲聊、开玩笑。轻松回应，不调工具。\n'
  + '- system_control：切换模型、调整设置、修改配置。按指令操作。\n'
  + '- batch_operation：批量处理多个文件/数据/任务。用 run_code 循环或并行。\n'
  + '- format_convert：格式转换（转PDF/图片/视频等）。用对应工具或 run_code。\n'
  + '- search_info：搜索新闻、天气、实时信息等。用 web_search。\n'
  + '- other：其它需要动手的事。\n'
  + '解析铁律：\n'
  + '1. 动词决定动作。「关闭 / 关掉 / 退出」永远不是「打开 / 访问」。\n'
  + '2. 用户话里每一个否定（不要 / 别 / 不用 / 不能 / 不许 / 先别）都必须原样进 must_not。\n'
  + '3. 「它 / 这个 / 刚才那个」按上文还原成具体对象，写进 goal。\n'
  + '4. 用户没要求的事不要加进 must。must 只写用户明确要的。\n'
  + '5. ask：只有猜错代价大时才写确认问题；能合理判断就留空。\n'
  + '6. chat/chitchat/sentiment/knowledge_qa：must 和 must_not 留空数组。\n'
  + '7. confidence：你对这次分类的确信程度（0~1）。句式明确、关键词清晰 → 0.9+；模糊、多义 → 0.5 以下。\n'
  + '8. 纯动作句（只说了打开/关闭/切换）：must_not 里加「复述页面内容」「做没要求的其他操作」。\\n'
  + '9. 「让/叫/用 某个网站或 AI（Muse、豆包、Copilot…）去做某件事」（生成视频、画图、写东西、回答问题）= operate_page：要在那个页面里输入并等结果，不是 open_site。goal 写成「在 X 里让它做 Y」，不要写成「打开 X」。';

const { clipWs: clip } = require('../core/util');

// 要不要解析：没有「能动手」的工具、或文字太长（长任务书不是一句指令）就不花这次调用
// [P2] 智能化：扩展 ACTION_TOOLS 以覆盖更多意图类型对应的工具
const ACTION_TOOLS = ['browser', 'generate_image', 'generate_video', 'run_code', 'download_video', 'set_avatar', 'file_library_send', 'file_library_list', 'file_library_read', 'download_to_library', 'send_download_link', 'send_images', 'transcode_video', 'web_search', 'analyze_url', 'read_attachment', 'edit_file', 'write_file'];
function shouldExtract(userText, toolNames) {
  const t = String(userText || '').trim();
  if (t.length < 2 || t.length > 500) return false;
  const names = new Set(toolNames || []);
  return ACTION_TOOLS.some((n) => names.has(n));
}

// [P2] 智能化：快速通道大幅扩充 — 覆盖 22 种意图中的高频简单指令
// 窗口编号：阿拉伯数字 / 中文数字 / ①②③ → 1、2、3
const SLOT_NUM = { '1': 1, '2': 2, '3': 3, '一': 1, '二': 2, '三': 3, '①': 1, '②': 2, '③': 3 };
const WIN_CLOSE_RE = /(?:关闭|关掉|关了|退出|关)[^，。,;；]{0,3}窗口\s*([123一二三①②③])|窗口\s*([123一二三①②③])\s*(?:关闭|关掉|关了|关)/;
const slotFromText = (t) => { const m = WIN_CLOSE_RE.exec(String(t || '')) || /窗口\s*([123一二三①②③])/.exec(String(t || '')); const k = m && (m[1] || m[2]); return k ? (SLOT_NUM[k] || 0) : 0; };
// 返回：合同对象（含 confidence）/ 'none'（明确不需要合同）/ undefined（认不出，交给模型解析）
function quick(userText) {
  const t = String(userText || '').replace(/[，。,;；!！?？\s]+/g, '').replace(/^(请|麻烦|帮我|给我|你|能不能|可以|可否)+/, '').replace(/(一下|吧|啊|哦|谢谢|好吗|可以吗|行吗)+$/, '');
  const raw = String(userText || '').trim();

  // === 浏览器操作类（原有 + 扩展）===
  let wm = t.match(/^(?:关闭|关掉|退出|关)(?:浏览器)?窗口([123一二三①②③])(?:关闭|关掉|关了|关)?$/) || t.match(/^把(?:浏览器)?窗口([123一二三①②③])(?:关闭|关掉|关了|关)$/);
  if (wm) { const n = SLOT_NUM[wm[1]]; return { kind: 'close_window', slot: n, goal: '关闭窗口' + n + '（只关这一个，其他窗口保留）', must: ['关闭窗口' + n], must_not: ['关闭其他窗口', '复述页面内容'], ask: '', actionOnly: true, confidence: QUICK_CONFIDENCE }; }
  let m = t.match(/^(?:关闭|关掉|退出)(.{1,12}?)(?:但是|但|并且|而且)?(?:不要|别|不用|不能|千万别)(?:把)?(?:关闭|关掉|关|退出)(?:掉)?(?:浏览器|窗口)$/);
  if (m && !/浏览器|窗口/.test(m[1])) return { kind: 'close_site', goal: '关闭' + m[1] + '页面，保留浏览器', must: ['关闭' + m[1]], must_not: ['关闭浏览器', '复述页面内容'], ask: '', actionOnly: true, confidence: QUICK_CONFIDENCE };
  if (/^(?:关闭|关掉|退出)(?:浏览器|窗口)$/.test(t)) return { kind: 'close_browser', goal: '关闭浏览器', must: [], must_not: ['打开任何网站'], ask: '', actionOnly: true, confidence: QUICK_CONFIDENCE };
  m = t.match(/^(?:打开|访问|进入|开启)([A-Za-z0-9.\-]{1,30}|欧易|币安|抖音|谷歌|百度|必应|推特|油管|微博|知乎|淘宝|京东|哔哩哔哩|B站|b站|小红书|豆包|通义|Kimi|kimi)$/);
  if (m) return { kind: 'open_site', goal: '打开' + m[1], must: ['打开' + m[1]], must_not: ['复述页面内容', '做没要求的其他操作'], ask: '', actionOnly: true, confidence: QUICK_CONFIDENCE };
  if (/^(?:打开|开启|启动|开)(?:浏览器|窗口)$/.test(t)) return 'none';

  // [P2] 智能化：新增快速通道 — 代码生成
  // [P3] 收紧：快速通道只认「一句话、单一动作」的纯代码/网页请求。凡是带这些信号的一律交给模型解析，不抢着标 code_generate：
  //   - 安卓/APK 代码工程不走快速通道，交给模型解析。
  //   - 截图/部署/发布/上传/下载/浏览器/打开/关闭 + 连接词（然后/并且/再/之后/同时）：复合任务，不是单纯写代码
  //   - 超过 30 字：长任务书不是一句指令
  const CODEGEN_HEAD = /^(?:写一个?|生成|创建|做一个?|实现|编写)(?:个)?(?:代码|脚本|函数|程序|工具|插件|组件|模块|页面|网页|游戏|计算器|时钟|待办|看板)/;
  const CODEGEN_NOT_PURE = /安卓|android|apk|应用|app\b|小程序|软件|ios|iphone|截图|部署|发布|上传|下载|浏览器|打开|关闭|然后|并且|而且|同时|之后|接着|再(?:去|把|用|发|打|关)/i;
  if (CODEGEN_HEAD.test(raw) && raw.length <= 30 && !CODEGEN_NOT_PURE.test(raw)) {
    return { kind: 'code_generate', goal: clip(raw, 30), must: ['生成可运行的代码'], must_not: ['只给伪代码或TODO'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 代码调试
  if (/^(?:修|修复|改|解决|排查|看看).{0,6}(?:bug|错误|报错|问题|异常|崩溃|不工作|不能用|坏了|出错了)/i.test(raw) || /^(?:这个?|上面那个?)代码.{0,4}(?:有问题|不对|不行|报错)/.test(raw)) {
    return { kind: 'code_debug', goal: clip(raw, 30), must: ['定位并修复问题'], must_not: ['不改代码只解释'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 搜索查询
  if (/^(?:搜|搜索|查|查询|找|查找|看看|告诉我).{0,6}(?:新闻|天气|汇率|股价|最新|今天|现在|实时|价格|行情)/.test(raw)) {
    return { kind: 'search_info', goal: clip(raw, 30), must: ['用web_search获取实时信息'], must_not: ['凭记忆编造'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 翻译
  if (/^(?:翻译|translate|译).{0,20}$/.test(raw) || /^(?:把|将).{1,20}(?:翻译|译成|转为?|转换成?).{1,10}(?:中文|英文|日语|韩语|法文|德文|English|Chinese)/i.test(raw)) {
    return { kind: 'translate', goal: clip(raw, 30), must: ['准确翻译'], must_not: ['改写原文意思'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 摘要总结
  if (/^(?:总结|概括|归纳|提炼|摘要|summarize).{0,20}$/.test(raw) || /^(?:帮我|请)?(?:总结|概括|归纳|提炼)(?:一下|这段|这篇|这个|上面|刚才)/.test(raw)) {
    return { kind: 'summarize', goal: clip(raw, 30), must: ['提炼关键要点'], must_not: ['遗漏重要信息'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 数据分析
  if (/^(?:分析|统计|计算|算一下|排序|筛选|过滤|聚合|汇总).{0,20}(?:数据|表格|csv|json|列表|数字|结果)/.test(raw) || /^(?:帮我|请)?(?:分析|统计|算).{0,10}(?:一下|这个|这份|这些数据)/.test(raw)) {
    return { kind: 'data_analysis', goal: clip(raw, 30), must: ['基于真实数据计算'], must_not: ['编造数据'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 文件操作
  if (/^(?:下载|上传|保存|读取|打开|发送|发给).{0,10}(?:文件|文档|pdf|zip|压缩包|apk|图片|视频)/i.test(raw) || /^(?:把|将).{1,15}(?:发给我|发过来|下载|保存|存到)/.test(raw)) {
    return { kind: 'file_operation', goal: clip(raw, 30), must: ['完成文件操作'], must_not: ['只给链接不发文件'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 画图/生图
  // [P3] 「截图/截屏」是浏览器动作，不是生图，别标成「生成图片」
  if (/^(?:画|生成|做|创建|绘制).{0,6}(?:一张?|个)?(?:图|图片|头像|海报|插画|壁纸|logo|图标)/.test(raw) && !/截图|截屏|屏幕/.test(raw)) {
    return { kind: 'other', goal: clip(raw, 30), must: ['生成图片'], must_not: ['只描述不生成'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 闲聊/打招呼
  // t 已经被上面的清洗去掉了开头的「你」，「你好」会变成「好」认不出来，所以这里用只去标点的原文判断（这个漏洞让每句「你好」都白等 5 秒意图解析超时）
  if (/^(?:你好|您好|hi|hello|嗨|hey|早上好|下午好|晚上好|早安|晚安|在吗|在不在|哈喽)$/i.test(raw.replace(/[，。,;；!！?？~～\s]+/g, ''))) {
    return { kind: 'chitchat', goal: '打招呼', must: [], must_not: [], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 情感表达
  if (/^(?:太棒了|真好|厉害|牛|感谢|谢谢|辛苦了|不错|满意|开心|高兴|失望|生气|不满|太差了|垃圾|无语|烦死了|崩溃了)/.test(raw)) {
    return { kind: 'sentiment', goal: clip(raw, 30), must: [], must_not: ['机械执行'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 系统控制
  if (/^(?:切换|换成|改用|用).{0,6}(?:模型|引擎|pro|mid|lite|flash|kimi|deepseek|qwen|gemini)/i.test(raw)) {
    return { kind: 'system_control', goal: clip(raw, 30), must: ['按要求切换'], must_not: [], ask: '', confidence: QUICK_CONFIDENCE };
  }

  // [P2] 智能化：新增快速通道 — 格式转换
  if (/^(?:转|转换|转为?|变成).{0,10}(?:pdf|png|jpg|jpeg|mp4|mp3|webp|svg|docx|xlsx|csv)/i.test(raw)) {
    return { kind: 'format_convert', goal: clip(raw, 30), must: ['完成格式转换'], must_not: ['改变内容'], ask: '', confidence: QUICK_CONFIDENCE };
  }

  return undefined;
}


// 「纯开 / 关」：目标里必须真的有 打开/关闭 这类动词，并且没有别的要做的事（生成 / 做 / 发 / 下载 / 让它…）。
// 以前只排除了几个字，「让 Muse 生成一个视频」被模型标成 open_site、又没命中排除词 → actionOnly=true →
// 打开 muse.ai 成功后，往 Muse 里输入提示词的调用被当成「多余操作」拦掉，模型只好自己去调视频模型。
const OPEN_CLOSE_VERB = /打开|访问|进入|开启|关闭|关掉|关了|退出|关/;
const OTHER_WORK = /看|读|查|搜|发|点|输入|登录|截图|告诉|总结|内容|帖子|文章|价格|多少|生成|制作|做|让|叫|请|画|写|创建|下载|上传|问|聊|视频|图片|提示词|对话|回复|转发|保存/;
function isPureOpenClose(kind, text) {
  if (!['close_browser', 'close_site', 'close_window', 'open_site'].includes(kind)) return false;
  const t = String(text || '');
  return OPEN_CLOSE_VERB.test(t) && !OTHER_WORK.test(t);
}

function parseContract(text) {
  const raw = String(text || '').replace(/```[a-z]*/gi, '');
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let j;
  try { j = JSON.parse(raw.slice(a, b + 1)); } catch (_) { /* [P0] 故意忽略：JSON解析失败返回null，降级到无合同模式 */ return null; }
  if (!j || typeof j !== 'object') return null;
  // [P2] 智能化：支持扩展后的KINDS，未知kind降级为other
  const kind = KINDS.includes(j.kind) ? j.kind : 'other';
  const arr = (x) => (Array.isArray(x) ? x : []).map((v) => clip(v, 40)).filter(Boolean).slice(0, 5);
  const c = { kind, goal: clip(j.goal, 60), must: arr(j.must), must_not: arr(j.must_not), ask: clip(j.ask, 80) };
  // [P2] 智能化：解析模型输出的置信度，未提供时默认0.7
  c.confidence = typeof j.confidence === 'number' ? Math.max(0, Math.min(1, j.confidence)) : 0.7;
  // 模型把「关闭窗口2」写成了 close_site / close_browser / other：按用户的话纠正成 close_window（关窗口 ≠ 关网页）
  if (['close_site', 'close_browser', 'other', 'operate_page'].includes(c.kind) && WIN_CLOSE_RE.test(c.goal + c.must.join('；'))) { c.kind = 'close_window'; c.must_not = c.must_not.filter((x) => !/关闭浏览器|关闭窗口/.test(x)); }
  if (c.kind === 'close_window') c.slot = slotFromText(c.goal + c.must.join('；')) || 0;
  c.actionOnly = isPureOpenClose(c.kind, c.goal + c.must.join(''));
  return c;
}

/**
 * 解析意图。p = { userText, history: [{role, content}], toolNames, browserOpen }
 * 返回合同对象；chat / 解析失败 / 超时 / 低置信度 → null（等于不干预，和以前完全一样）
 */
async function extract(deps, modelKey, p, opts) {
  const o = opts || {};
  if (process.env.AEGNT_INTENT !== '1') return null;   // 默认关：最弱模型解析出的“意图合同”不该压过主模型；要用显式设 AEGNT_INTENT=1
  try {
    if (!shouldExtract(p.userText, p.toolNames)) return null;
    const qk = quick(p.userText);
    if (qk === 'none') return null;
    // [P2] 智能化：快速通道命中时直接返回（confidence=0.95，远高于阈值）
    if (qk) return qk;
    const core = require('./aegnt-agent');
    const tail = (p.history || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant')).slice(-5, -1)
      .map((m) => (m.role === 'user' ? '用户：' : 'AI：') + clip(typeof m.content === 'string' ? m.content : JSON.stringify(m.content), 160)).join('\n');
    const user = (tail ? '上文（最近几句）：\n' + tail + '\n\n' : '')
      + '当前浏览器窗口：' + (p.browserOpen === true ? '开着' : p.browserOpen === false ? '没开着' : '未知') + '\n'
      + '用户这一句：' + clip(p.userText, 500);
    const call = o.call || (async (messages) => {
      const key = core.roleModelKey(deps, 'score', modelKey);
      const r = await core.chatOnce(deps, key, messages, undefined, 'low', 260);
      return String((r.message && r.message.content) || '');
    });
    let timer;
    const text = await Promise.race([
      call([{ role: 'system', content: SYS }, { role: 'user', content: user }]),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('意图解析超时')), o.timeoutMs || 5000); }),
    ]).finally(() => clearTimeout(timer));
    const c = parseContract(text);
    if (!c || c.kind === 'chat') return null;
    // [P2] 智能化：置信度低于阈值时降级到无合同模式，让完整ReAct循环自行判断
    if (c.confidence < CONFIDENCE_THRESHOLD) {
      console.log('[intent] 置信度 ' + c.confidence.toFixed(2) + ' < ' + CONFIDENCE_THRESHOLD + '，降级到完整推理');
      return null;
    }
    return c;
  } catch (e) {
    console.warn('[intent] 解析失败，已放行：' + String((e && e.message) || e).slice(0, 100));
    return null;
  }
}

// 写进系统提示的段落
function section(c) {
  if (!c) return '';
  const L = ['【本轮用户意图（系统在你动手前先替你理清的，必须照做；与你自己的理解冲突时以这里为准）】'];
  // [P2] 智能化：显示意图类型和置信度
  L.push('- 意图类型：' + c.kind + (c.confidence != null ? '（置信度 ' + (typeof c.confidence === 'number' ? c.confidence.toFixed(2) : c.confidence) + '）' : ''));
  L.push('- 用户要的：' + (c.goal || '（见用户原话）'));
  if (c.must.length) L.push('- 必须做到：' + c.must.join('；'));
  if (c.must_not.length) L.push('- 绝对不能做：' + c.must_not.join('；'));
  if (c.kind === 'close_site') L.push('- 动作类型：关闭网站页面、浏览器窗口保留 → 用 browser 的 actions=[{"type":"close_page"}]（url 留空）。不要用 close（那会关掉整个浏览器），更不要写 url 去打开任何网站。');
  else if (c.kind === 'close_window') L.push('- 动作类型：关闭' + (c.slot ? '窗口' + c.slot : '指定的那个浏览器窗口') + ' → 用 browser 的 actions=[{"type":"close"}]，并且带 window:' + (c.slot || 'N') + '（url 留空）。只关这一个窗口，别的窗口保留；不要用 close_page（那只关网页、窗口还在）；不带 window 的 close 会把所有窗口都关掉。');
  else if (c.kind === 'close_browser') L.push('- 动作类型：关闭整个浏览器 → 用 browser 的 actions=[{"type":"close"}]（url 留空）；不要打开任何网站。');
  else if (c.kind === 'open_site') L.push('- 动作类型：打开网站 → 用 browser 带 url；不要关闭浏览器。用户要打开多个网站、或说「各占一个窗口 / 两个窗口」时：每个网站单独调用一次 browser，并用 window 参数分到不同窗口（第一个 window:1，第二个 window:2……）；不带 window 或都写同一个编号，只会在同一个窗口里开成标签页，不是多个窗口。所有网站都打开了再汇报。');
  // [P2] 智能化：为新增意图类型添加专用指导
  else if (c.kind === 'code_generate') L.push('- 动作类型：生成代码 → 自己规划、实现、运行测试并交付；必须可运行，不要留 TODO。');
  else if (c.kind === 'code_debug') L.push('- 动作类型：调试代码 → 先 read_file/grep_code 定位问题，再 edit_file 修复；不要猜原因。');
  else if (c.kind === 'search_info') L.push('- 动作类型：搜索信息 → 用 web_search 获取实时数据；禁止凭记忆编造数字或日期。');
  else if (c.kind === 'data_analysis') L.push('- 动作类型：数据分析 → 优先用 run_code 处理；结果必须有数据来源。');
  else if (c.kind === 'translate') L.push('- 动作类型：翻译 → 直接 final_answer 给出译文；忠实原文，不要增删改写。');
  else if (c.kind === 'summarize') L.push('- 动作类型：总结 → 提炼关键要点，final_answer 交付；不要遗漏重要信息。');
  else if (c.kind === 'chitchat' || c.kind === 'sentiment') L.push('- 动作类型：闲聊/情感 → 自然回应，不调工具；不要机械执行或过度解读。');
  else if (c.kind === 'file_operation') L.push('- 动作类型：文件操作 → 用 file_library_*；网上的软件安装包 / 电子书 / PDF / ZIP 等必须搜索官方或合法授权来源并实际下载交付，不得只建议用户自己去找；公开直链用 send_download_link，需要存库才用 download_to_library。商业版权作品无合法免费副本时只提供正版商店 / 出版社 / 图书馆渠道，不得下载盗版；库里已有的文件用 file_library_send，不要只给链接；下载网页/平台上的视频用 download_video。要的是某个网站 / App 里已经生成好的东西（比如 Muse 聊天里的视频、图片）：不要 file_library_list 乱翻、不要用 server_ops 去服务器上找；直接在那个页面里找到它的下载入口（更多 / ⋯ 菜单 → 下载），点击后浏览器会自动把文件存进文件库，返回里的 files_saved 有文件 id，下一步立刻 file_library_send 发给用户，然后一两句话收尾。');
  else if (c.kind === 'format_convert') L.push('- 动作类型：格式转换 → 用对应工具或 run_code；保持内容不变。');
  if (c.actionOnly) L.push('- 范围：只做用户要求的这一件事，做完用一两句话汇报。不要复述页面内容，不要推荐或追问下一步。');
  if (c.ask) L.push('- 这句话有两种以上完全不同的理解、猜错代价大：先不要调用任何工具，只用一句话向用户确认：「' + c.ask + '」');
  L.push('- 做完以后，只汇报「按上面的要求做到了什么」；做的事和上面不一致，要如实说，不要说成完成。');
  return '\n\n' + L.join('\n');
}

const CLOSE_TYPES = /^(close|quit|exit|close_browser)$/i;
const OPEN_TYPES = /^(goto|new_tab|open_tab|open|navigate)$/i;
const OPEN_WORDS = /打开|访问|进入|跳转|去.{0,6}(网站|官网|页面)/;
const CLOSE_BROWSER_WORDS = /关.{0,3}浏览器|关闭.{0,3}窗口|退出.{0,3}浏览器|关掉.{0,3}窗口/;

/**
 * 执行前的代码层拦截：返回 '' = 放行；否则是拦截原因（原样回给模型，本次调用不执行）。
 * 只拦「明显违反合同」的调用，拿不准一律放行。
 */
// 一次 browser 调用要打开的「目标」：窗口编号 + 网站域名。用来判断这次调用是不是在做新的事（还是重复 / 多余的）
function targetsOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  const slot = String(Number(a.window) || 1);
  const urls = [];
  if (typeof a.url === 'string') urls.push(a.url);
  (Array.isArray(a.actions) ? a.actions : []).forEach((x) => { if (x && typeof x === 'object' && x.url) urls.push(String(x.url)); });
  return urls.map((u) => u.trim()).filter((u) => u && !/^about:blank$/i.test(u)).map((u) => {
    let h = u; try { h = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : 'https://' + u).hostname.replace(/^www\./, ''); } catch (_) { /* 不是合法网址就按原样比较 */ }
    return slot + '|' + h;
  });
}

/**
 * doneBrowser：已成功的 browser 步骤。可以传步骤数组（[{args}…]，推荐）或只传个数（旧用法）。
 * 「只做一件事，做完就别再动」的拦截只拦多余的调用：传了步骤数组时，这次调用如果在打开一个还没开过的（窗口, 网站），
 * 就是在完成用户要求的下一件事（比如「同时打开微软和谷歌两个窗口」要调两次），不拦。
 */
function guardCall(c, name, args, doneBrowser) {
  if (!c || name !== 'browser') return '';
  const doneN = Array.isArray(doneBrowser) ? doneBrowser.length : Number(doneBrowser);
  let advances = false;
  if (Array.isArray(doneBrowser)) {
    const seen = new Set(); doneBrowser.forEach((st) => targetsOf(st && st.args).forEach((k) => seen.add(k)));
    advances = targetsOf(args).some((k) => !seen.has(k));
  }
  if (c.actionOnly && doneN >= 1 && !advances) {
    return '【系统拦截·没有执行】用户只要求「' + (c.goal || '这一件事') + '」，而且上一步已经成功完成了。不要再调用 browser 去读页面或做别的操作，直接用一两句话告诉用户结果。';
  }
  const a = args && typeof args === 'object' ? args : {};
  const acts = Array.isArray(a.actions) ? a.actions.filter((x) => x && typeof x === 'object') : [];
  const types = acts.map((x) => String(x.type || x.action || ''));
  const closes = a.close === true || types.some((t) => CLOSE_TYPES.test(t));
  const urlOpens = (typeof a.url === 'string' && a.url.trim() && !/^about:blank$/i.test(a.url.trim()))
    || acts.some((x) => OPEN_TYPES.test(String(x.type || x.action || '')) && x.url && !/^about:blank$/i.test(String(x.url)));
  const notes = (c.must_not || []).join('；');
  const noCloseBrowser = c.kind !== 'close_window' && (c.kind === 'close_site' || (CLOSE_BROWSER_WORDS.test(notes) && /不|别|勿|禁/.test(notes)));
  const noOpen = c.kind === 'close_site' || c.kind === 'close_browser' || c.kind === 'close_window' || (OPEN_WORDS.test(notes) && /不|别|勿|禁/.test(notes));
  if (c.kind === 'close_window') {   // 关某个窗口：必须是 close + window:N；close_page（只关网页）和不带 window 的 close（全关）都不对
    const want = Number(c.slot) || 0, got = Math.floor(Number(a.window)) || 0;
    const onlyPage = types.length > 0 && types.every((t) => /^(close_page|close_site|blank|clear_page)$/i.test(t));
    const nW = want ? '窗口' + want : '指定的窗口';
    if (onlyPage) return '【系统拦截·没有执行】用户要关的是整个' + nW + '，不是里面的网页：close_page 只关网页、窗口还留着。请改用 browser 的 actions=[{"type":"close"}] 并带 window:' + (want || 'N') + '（url 留空）。';
    if (closes && !got) return '【系统拦截·没有执行】用户只要求关' + nW + '，而这次的 close 没带 window，会把所有窗口都关掉。请加上 window:' + (want || 'N') + ' 再调用。';
    if (closes && want && got && got !== want) return '【系统拦截·没有执行】用户要关的是窗口' + want + '，这次调用的是窗口' + got + '。请改成 window:' + want + '。';
  }
  if (closes && noCloseBrowser) {
    return '【系统拦截·没有执行】用户明确要求保留浏览器窗口（' + (c.goal || '关闭网站但不关浏览器') + '），而这次调用是 close（会关掉整个浏览器）。'
      + '要关掉当前网站页面、保留浏览器，请改用 browser 的 actions=[{"type":"close_page"}]（url 留空）。';
  }
  if (urlOpens && noOpen) {
    return '【系统拦截·没有执行】用户要的是「' + (c.goal || '关闭') + '」，不是打开网站，而这次调用会打开 / 跳转到一个网址。'
      + (c.kind === 'close_browser' ? '要关浏览器请用 actions=[{"type":"close"}]（url 留空）。'
        : c.kind === 'close_site' ? '要关掉当前网站页面、保留浏览器，请用 browser 的 actions=[{"type":"close_page"}]（url 留空）。'
          : '用户这句话里有「不要打开 / 访问」的限制：不写 url，直接在当前页面上操作（url 留空）。');
  }
  if (closes && c.kind === 'open_site') {
    return '【系统拦截·没有执行】用户要的是打开网站（' + (c.goal || '') + '），这次调用却是关闭浏览器。请带 url 打开网站。';
  }
  return '';
}

// 给核对员的一段：用户真正要的 + 不能做的，核对「实际做的事」是否相符
function verifyText(c) {
  if (!c) return '';
  return '【用户真正的意图合同】类型：' + c.kind + '；目标：' + (c.goal || '') + (c.must.length ? '；必须：' + c.must.join('；') : '') + (c.must_not.length ? '；不能：' + c.must_not.join('；') : '');
}

module.exports = { quick, extract, section, guardCall, targetsOf, verifyText, parseContract, shouldExtract, KINDS, CONFIDENCE_THRESHOLD };
