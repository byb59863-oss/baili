// 聊天里的工具：给聊天模型挂工具时用的纯函数与常量（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。
const aegntLive = require('../aegnt/aegnt-live');
const { imgMemPeek } = require('./chat-image-helpers');

// （闲聊 / 提问 / 动手是同一次判断，不再有单独的「分流」一步。画图 / 改图仍由上面调好的「绘图导演」处理，不在这里。）
// 聊天 = Agent 同一套工具（browser / 读项目代码 / 下载视频 / 生成网页 / 量化数据 / 自造工具 …）。只排除下面几个：
//   final_answer：聊天直接回复，不需要（纯画图请求仍由聊天里的「绘图导演」处理；画图只是任务中的一步时，模型用 generate_image 工具）；
//   edit_file / write_file / restore_file：会改服务器上的量化文件，只有开发者账号在聊天里能用。
// 前端带来的小窗尺寸（CSS 像素）：只收合理范围内的数字；没带 = 前端不支持实时小窗，浏览器工具照旧只截图
function liveViewOf(v) {
  if (!v || typeof v !== 'object' || !aegntLive.available()) return null;
  const w = Math.round(Number(v.w)), h = Math.round(Number(v.h));
  return (w >= 200 && w <= 4000 && h >= 200 && h <= 4000) ? { w, h } : { w: 390, h: 844 };
}

const CHAT_TOOL_DENY = new Set(['final_answer', 'read_attachment']);

const CHAT_TOOL_DEV_ONLY = new Set(['edit_file', 'write_file', 'restore_file', 'phone_control', 'server_ops', 'api_settings', 'console_ops', 'douyin_login', 'list_files', 'read_file', 'grep_code', 'project_map', 'check_syntax']);

// 倒数第 2 / 最后 1 轮：把提示塞进最后一条工具结果里（不插新角色，避免各家接口对消息顺序的限制）
const CHAT_PRE_LAST_HINT = '\n\n【系统提示】工具调用只剩 2 轮。能收尾就收尾；还需要的数据一次取全，不要再拆成很多次。';

const CHAT_LAST_HINT = '\n\n【系统提示】工具调用次数已用完，下一轮是最后一轮：不要再调用任何工具，也不要输出任何工具调用格式的文字，直接用已经拿到的结果给用户结论；结果不够就如实说还缺什么。';

const CHAT_NO_MORE_TOOLS = '【系统】不要再调用工具，也不要输出任何工具调用格式的文字。请直接用已经拿到的结果给用户结论；结果不够就如实说还缺什么。';

// 用户没指定网站时的常用起始页（只作为事实告诉模型，不再由代码替模型改 url）
const CHAT_BING_URL = 'https://www.bing.com/';

// 回复里声称做完了浏览器操作（已点击 / 已关闭 / 已退出 / 已切换…），并且用户这句话确实是在说浏览器：用来核对「没调用工具却声称做完」（只做事后核实，不做事前路由）
const BROWSER_CLAIM_RE = /(已经?|帮你|给你|刚才?).{0,6}(关闭|关掉|关了|退出|点击|点了|点开|切换|换成|滑动|滑了|滚动|刷新|登录了|打开了)|(关闭|关掉|退出|切换|点击|滑动|滚动|刷新)(好|完成|成功)了|(浏览器|窗口).{0,6}(已经|已).{0,4}(关|退出|切换|换)/;

// 回复里声称图已经画好 / 生成好（用于核对「没调用 generate_image 却说画好了」）
const IMAGE_CLAIM_RE = /(图|图片|插画|配图|海报|封面|横幅)[^。\n，,；;]{0,8}(已经?)?(画|生成|做|出)(好|完|完成|出来)了?|(已经?|帮你|给你)[^。\n，,；;]{0,6}(画|生成)(好|出|了|完成)[^。\n，,；;]{0,8}(图|图片|插画|配图|海报|封面|横幅)|(画|生成)(好|完|完成)了[^。\n，,；;]{0,6}(图|图片)/;
// 以前这条正则里有单独的「做好了 / 出了」：模型说「网页做好了」就被当成「图画好了」，系统强制它调用 generate_image，
// 于是用户明明规定「生图只能用浏览器调微软 AI」，它却偷偷用了自带生图补封面（这就是截图里「用生图工具补了一张封面和横幅」的来源）。

// 用户在任务里规定了「生图只能走浏览器 / 微软 AI」：generate_image 不许用，也不要因为「没调用 generate_image」去逼模型
const ONLY_BROWSER_IMG_RE = /(生图|画图|出图|配图|图片)[^。\n；;]{0,24}(只能|只许|只可以|仅能|仅|必须)[^。\n；;]{0,12}(浏览器|微软|copilot|bing)|(只能|只许|仅)(使用|用)[^。\n；;]{0,10}(浏览器|微软|copilot)[^。\n；;]{0,10}(生图|画图|出图)/i;
function imagesOnlyViaBrowser(userText, history) {
  if (ONLY_BROWSER_IMG_RE.test(String(userText || ''))) return true;
  const hs = Array.isArray(history) ? history.filter((m) => m && m.role === 'user').slice(-20) : [];
  return hs.some((m) => ONLY_BROWSER_IMG_RE.test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')));
}
const ONLY_BROWSER_IMG_BLOCK = '【系统拦截·没有执行】用户在任务里明确规定：生图只能使用浏览器调用微软 AI（Copilot）。generate_image 是服务器自带的别的生图模型，这一轮不许用。请改用 browser：打开 https://copilot.microsoft.com/ → 在输入框写提示词（一次可出多张）→ 末尾加 {"type":"wait_done","timeout":60000} 等出图 → 用 {"type":"download_image"}（可加 index / min_size）把图取回来。要出视频的首帧图也一样走微软 AI。';

const BROWSER_TALK_RE = /浏览器|窗口|页面|网页|画面|点击|点一下|点开|关闭|关掉|退出|登录|滑动|滑一下|滚动|刷新|手机模式|电脑模式|baili|谷歌|google/i;

// 核对员给出的条目，是否真的对应草稿回复里的文字：取条目里任意一个连续 3 字在草稿里出现即算。
// 「违背意图」「未交付」两类是对执行记录的判断、不是摘录回复原话，不做这个检查。
const RECORD_GAP_RE = /(记录|返回|摘要|读取结果).{0,8}(被?截断|被?截取|不完整|缺失|看不到)|被截断|截断了/;
function claimItemInDraft(item, draft) {
  const t = String(item || '').replace(/[\s，。、；：:;,.「」"'“”（）()]/g, '');
  if (/^(违背意图|未交付)/.test(t) || t.length < 3) return true;
  if (RECORD_GAP_RE.test(t)) return false;   // 「读取记录里被截断 / 记录不完整」是核对员自己没看全执行记录，不是回复在说谎，不拦用户
  const d = String(draft || '').replace(/[\s，。、；：:;,.「」"'“”（）()]/g, '');
  for (let k = 0; k + 3 <= t.length; k++) if (d.includes(t.slice(k, k + 3))) return true;
  return false;
}

// 用户只是在提问（是不是 / 为什么 / 怎么 / 什么…）、没有任何「要网页」的意思时，不许自作主张调用生成网页（日志里「图片是不是代码」被做成了网页，烧了 70 万 token）
const QUESTION_LIKE_RE = /是不是|是否|为什么|为啥|怎么|怎样|如何|什么|哪个|哪种|吗|么[？?]|呢[？?]|[？?]\s*$|原理|区别|意思/;
const PAGE_INTENT_RE = /网页|页面|html|站点|官网|落地页|主页|游戏|计算器|看板|仪表盘|图表|可视化|演示页|做(一|个|成|出)|写(一|个)|生成|制作|设计|给我.{0,6}(看|演示)|做出来|演示一下|画出来/i;
// 「想怎么写怎么写」「你看着办」这类是放手让它做，不是提问（里面的「怎么 / 什么」不算疑问词）
const FREE_HAND_RE = /(想|爱|喜欢|愿意)[^，。,.？?！!\s]{0,2}?(怎么|怎样|什么)[^，。,.？?！!\s]{0,4}?\2|(怎么|怎样|什么)[^，。,.？?！!\s]{0,3}就[^，。,.？?！!\s]{0,2}\3|(怎么|怎样|什么|啥)(样)?(都行|都可以|都好)|随便|随你|任你|你看着(办|来|写|做)|你(自己)?(决定|发挥|做主|定)|自由发挥/;
const CODE_ORDER_RE = /(写|敲|搞|整|弄)[^，。,.？?！!]{0,4}代码/;   // 「写代码」「写点代码」
const ASK_ABOUT_RE = /为什么|为啥|是不是|是否|原理|区别|意思|([吗呢]|(?<![什怎这那多要])么)\s*$|[？?]\s*$/;
function pageBlockedForQuestion(userText) {
  const t = String(userText || '');
  if ((FREE_HAND_RE.test(t) || CODE_ORDER_RE.test(t)) && !ASK_ABOUT_RE.test(t)) return false;
  return QUESTION_LIKE_RE.test(t) && !PAGE_INTENT_RE.test(t);
}
const PAGE_QUESTION_BLOCK = '【系统拦截·没有执行】用户这句话是在提问，没有要求做网页/页面。不要生成网页，直接用文字回答（需要的话可以举例、打比方、列简短示意），回答完再问一句「要不要我做成可交互的网页演示」即可。';

const CHAT_MANUAL_HINT = '并告诉他：文件库里的文件要他自己在右侧「文件」面板里删除（「缓存」和「当前页面」是两层，由他自己选）';

// 给聊天模型的「事实」：当前状态 + 工具说明 + 站点参考 + 诚实底线。这里只陈述事实，不写「遇到 X 就 Y」。
const CHAT_TOOL_FACTS = `

【工具说明（事实，不是流程要求）】
你和 Baili Aegnt 智能体共用同一套工具，通过函数调用使用，参数见各工具的定义。用户只是聊天、提问、讨论、问上文时直接回答；用户明确下命令就动手做，做不到再如实说明原因。
- browser：真实 Chrome。一次调用里可以带多个 actions；写 url 会重新打开页面（已填的表单会丢），不写 url = 接着操作当前页面。截图会自动发给用户。单次 wait 最多 60 秒、一次调用总上限约 85 秒；回复一结束你就什么都做不了，所以要等某个时间或内容出现，必须在工具里真的等。
  · 普通网页操作失败时最多尝试 5 次不同策略：重新读取 screenshot / elements、等待页面稳定、改用可见文字或备用选择器、滚动到目标后再试，并核对结果；不要原样盲目重复。后台对可重复的读取、等待、填值及普通按钮点击也会有限重试。支付、购买、删除、提交、发送、短信码等不可逆动作不自动重复；CAPTCHA 需要人工接管，不属于普通操作重试。
  · 关闭有三种，别混：关整个浏览器 = actions=[{"type":"close"}]；关某个网站/网页但保留浏览器（如「关闭欧易不要关浏览器」）= actions=[{"type":"close_page"}]（不写 url，窗口和登录态保留）；关多标签页里的一个 = close_tab。「关闭」不是「打开」，网站名是被关的对象；用户话里的「不要/别」必须遵守。
  · 切手机/电脑尺寸：actions=[{"type":"viewport","mode":"mobile"或"desktop"}]（不写 url，保留当前网页）。
  · 传文件：{"type":"upload","selector":"文件框或按钮的选择器","source":"upload|generated|library|url|screenshot"}：upload=用户上传的图，generated=刚用 generate_image 生成的图，library=文件库，screenshot=浏览器自己截的图（先用 {"type":"screenshot","label":"起个名"} 或 full_page=true 拍一张，再用 "name":"同一个名" 指定它；不写 name 取最近一张主动截的）。浏览器没法操作系统的选择文件窗口，所以用 upload 动作。不要编造图片网址，读不到就换办法或如实告诉用户。
  · 返回里 verify.changed=false 表示页面没变化；closed:true 表示窗口确实关了、closed:false 表示本来就没有开着的浏览器。
- 用户没指定网站时可用必应 https://www.bing.com/ 当起始页；baili.bond 是开发者自己的网站，不是通用起始页。
- 常见 AI 网站：微软 AI / Copilot = https://copilot.microsoft.com/；ChatGPT = https://chatgpt.com/；Gemini = https://gemini.google.com/；Grok = https://grok.com/；豆包 = https://www.doubao.com/chat/。这类聊天网站上传图片的入口通常是输入框旁边的「+」或回形针，不确定就先截图看一眼再点。
- generate_image：服务器自带的生图模型（画图、改图、要 N 张图）。你自己用文字描述一张图不会产生任何图片，用户也看不到。但如果用户规定了别的出图方式（比如「生图只能用浏览器调微软 AI」），就严格照用户的，不要用它。用户上传的图、上一张生成的图都能当参考图（见工具参数）；返回里的 visual_check 是视觉模型真的看过这张图之后的描述。
- 发文件：文件库里已有的文件用 file_library_send 一步发出（任意格式 / 大小都是文件附件，不是链接；随机发一个传 random_kind）；网上公开的 epub / pdf / zip / apk 等有直链就优先用 send_download_link（只验证链接、秒回，给用户一张你自己写的下载卡片（title / body / button / tip 都由你写），点了由服务器边拉边发，不用等下完、不跳转原网址，国内打不开的站点也能下；用户说「发软件 / 发安装包 / 发 App」就是要这张下载卡片，不是 VPN 订阅卡片，别调 vpn_subscription）；只有用户明确要存进文件库、或要登录才能下时才用 download_to_library（服务器下载 + 存库 + 发送）。不要自己重写文件内容、不要只回链接。
- send_images：把服务器上已有的图（网页 <img> 的 src，形如 /web-images/xxxx.png）原样发给用户；src 可用 browser 的 eval 读 document.images，或用 analyze_url 读网页源码取得。
- download_video / video_status：下载视频链接（video_status 查进度）。下好的视频会自动附在回复里播放，也存进「文件 → 视频」（7 天后自动删除）；还在下载时告诉用户好了会自动发到聊天里，不要让用户问进度；图文作品（kind=images）存进「文件 → 照片 → 缓存」，回复里单独一行的完整图片地址（站点域名 __ORIGIN__ 加 play_paths 里的路径）界面会自动显示成图片。抖音登录要在专用页面扫码：__ORIGIN__/api/douyin/login（仅开发者；用手机抖音 App 扫码 / 刷脸确认，登录状态会一直保留；你自己不能截图或扫码）。generate_html_page / generate_view 生成的网页也会自动附在回复里，不用再贴代码。
- 做网页（展示页 / 官网 / 写真页）的完整流程：①用 browser 去 https://copilot.microsoft.com/ 生图（提示词写完整：主体、服饰、场景、光线、构图、画幅、风格、不要什么；一次可出多张，或要求一张 2×2 四宫格）→ wait_done 等出图 → download_image 取回（文件名 download-1.jpg…；一次出多张用 {\"type\":\"download_image\",\"count\":4} 全取回，也可用 index 取第 N 张大图，min_size 忽略小图）；②需要视频就 generate_video（图生视频可 use_last_image 或 image_urls），拿到 artifact.filename；③generate_html_page 生成网页：prompt 写清结构与风格，use_images 写图片文件名，use_videos 写视频文件名（页面里自动换成真图 / 真视频，你不用写路径）；④验收：browser 的 url 写 "artifact:文件名.html" 打开刚生成的网页（别的地址打不开它；直接写在回复里的网页文件没有地址、没法预览，所以做网页要用 generate_html_page），先 viewport=desktop 再 viewport=mobile 各看一次，看返回里 layout.horizontalOverflow（必须 false）、brokenImages、consoleErrors，并用 look 参数让看图模型检查排版；有问题优先用 edit_html_page 做局部修复：先用 view（grep 关键词或小范围 from/to）查看原文，再按原文填写唯一 old_str；改完再用 browser 打开 artifact:文件名验收。只有工具结果明确标记 verification=failed / quality.passed=false，且系统允许有限重试时，才再次调用 generate_html_page；预览地址不可达属于 PREVIEW_ORIGIN / SITE_URL 网络配置问题，不要靠重写网页解决。⑤交付：只交最后一份通过验收的网页，不要再把同一个页面用别的文件名多发一份。
- 【网页直链与服务器功能】聊天里的网页卡片点「链接」就能得到一个可直接访问的网址（缓存里到期自动删，用户移到文件库后长期有效），链接里不用你写后端：网页打开后可用 window.site（所有访问者共享，方法都返回 Promise）：site.upload(File)→{id,name,size}、site.files()、site.download(id)、site.fileUrl(id)、site.deleteFile(id)；site.get(key)/set(key,值)/remove(key)/push(key,项)/incr(key,n)/all()；site.onChange((data,files)=>{…}) 多人实时同步（留言板、投票、网盘、联机对战用它）。单个文件 ≤20MB、整站 ≤100MB、单项数据 ≤200KB。需要上传 / 下载 / 多人互动时就用它，不要自己编 /api/upload 之类不存在的接口；window.site 只在链接里有，用前先判断，没有就提示「点卡片上的链接打开后可用」；个人进度 / 设置用 window.baili.save/load（链接里同样可用）。不支持自定义后端代码。
- run_code：每次独立运行，变量不会保留到下一次。set_avatar：只改你自己的账号（网站测试账号），改不了聊天用户的头像。
- 凭证占位符 {{TEST_EMAIL}}、{{TEST_PASSWORD}}、{{GOOGLE_EMAIL}}：只写占位符，真实值由系统替换，你看不到。

【baili.bond 站点参考（事实，按需使用）】
- 登录：browser url=https://baili.bond/，actions 可以只写 [{"type":"login"}]（内置登录动作，用系统配置的测试账号；返回「已确认登录账号」即完成，只要求登录时直接回复，不要再点头像或菜单核对）。手动登录的元素：#acctBtn → #goLogin → #mailInput 填 {{TEST_EMAIL}} → #passInput 填 {{TEST_PASSWORD}} → #mailLogin。判断是否成功：eval 返回 {formOpen, acctBtn}，formOpen 为 false 且 acctBtn 文字不再是「登录」才算成功，eval 代码如 const p=document.querySelector('#passInput');const b=document.querySelector('#acctBtn');return {formOpen:!!(p&&p.offsetParent),acctBtn:(b&&b.innerText||'').trim()}。无头浏览器新开一次就是没有登录态的新会话，登录后要接着操作，需放在同一次调用的 actions 里。
- 注册：「你的邮箱」指谷歌邮箱 {{GOOGLE_EMAIL}}；{{TEST_EMAIL}} 是已经注册过的测试账号，用它会报「该邮箱已经注册」。注册页必须设头像（不设点「注册」会提示「请先点击头像，设置你的头像」），用 upload 动作把图塞给 #regFile：generated=先 generate_image 生成的图，library=文件库图片（不写 name 取最新一张，也可先 file_library_list 挑）。set_avatar 改不到正在注册的账号。
  1) url=https://baili.bond/，actions=[{"type":"click","selector":"#acctBtn"},{"type":"click","selector":"#goReg"},{"type":"upload","selector":"#regFile","source":"generated"},{"type":"type","selector":"#nameInput","text":"昵称(最多10字,重名要换)"},{"type":"type","selector":"#mailInput","text":"{{GOOGLE_EMAIL}}"},{"type":"type","selector":"#passInput","text":"{{TEST_PASSWORD}}"},{"type":"type","selector":"#pass2Input","text":"{{TEST_PASSWORD}}"},{"type":"click","selector":"#sendCodeBtn"},{"type":"wait","ms":1500},{"type":"eval","code":"return document.body.innerText.slice(-300)"}]（同一邮箱 60 秒内只能发一次验证码）。此后每次 browser 调用都不写 url，否则页面重开、已填表单全丢。
  2) 不写 url，actions=[{"type":"new_tab","url":"https://mail.google.com/"},{"type":"wait","ms":2500},{"type":"eval","code":"return document.body.innerText.slice(0,1500)"}]，从邮件列表找最新一封 Baili 验证码邮件，必要时 click 打开再 eval 读正文，取 6 位码。
  3) 不写 url，actions=[{"type":"switch_tab","match":"baili"},{"type":"type","selector":"#codeInput","text":"6位码"},{"type":"click","selector":"#mailReg"},{"type":"wait","ms":2000},{"type":"eval","code":"const b=document.querySelector('#acctBtn');return {acctBtn:(b&&b.innerText||'').trim(),body:document.body.innerText.slice(0,200)}"}]，acctBtn 不再是「登录」才算注册成功。在注册页上直接 goto 去邮箱会丢掉已填的表单。
  · 谷歌弹出验证码、手机确认、短信或「此浏览器不安全」：不要自己识别或反复重试，用 handoff 请用户接管。
  · 注册成功后给开发者发消息：右侧栏「消息」→「开发者」标签 → 输入框发送用户交代的内容；消息出现在列表里才算成功。
- 做注册、登录、取验证码这类网页操作时，不要去 grep_code / read_file / project_map 读网站自己的源码找绕过办法；失败了只看页面上的真实提示。

【诚实底线】
- 结论只基于工具返回的真实内容；没验证过的不说「已确认 / 已完成」；接口返回 200 只说明服务器收到了，不说明效果对。
- 描述图片长什么样，只能依据 visual_check；它指出缺陷、或说没核对过，就如实说，必要时重画。
- 没真的调用工具，就不说自己做过；工具调用只能走函数调用通道，不要写成文字。
- 工具失败时读错误换参数或换路，不原样重试。
- 被用户质疑时先用工具核对再回答，核对结果一致就说明一致，真的错了才认错。
- 用户问刚才的图用了哪个模型，只按对话里【系统记录】写的说，没有记录就说不清楚。
- 调完用你的人设口吻把结果说给用户，不要贴工具原始输出。`;

function buildChatToolFacts(owner, origin) {
  const live = !!(owner && aegntLive.byOwner(String(owner)));
  const mem = imgMemPeek(String(owner || ''));
  const lines = ['【当前状态（事实）】'];
  lines.push('- 浏览器窗口：' + (live ? '已经开着（browser 不写 url 就是接着操作当前页面）。' : '没有开着（browser 带 url 才会新开一个）。'));
  lines.push('- 服务器上存着的用户上传图：' + (mem && mem.upload && mem.upload.length ? mem.upload.length + ' 张。' : '没有。'));
  lines.push('- 上一张生成的图：' + (mem && mem.result ? '有（实际用的提示词：' + String(mem.prompt || '').slice(0, 300) + '；出图模型：' + (mem.model || '未知') + '）。' : '没有。'));
  return CHAT_TOOL_FACTS.split('__ORIGIN__').join(origin || '') + '\n\n' + lines.join('\n');
}

// 回复结尾在「承诺马上去做」（我下一张就按这个方向出 / 出来直接发给你看 / 我这就去做…），但这一步没有调用任何工具：
// 只说不做。用户看到的就是「它说了要做，然后就停了」。只看回复末尾，以问句结尾（在问用户）或明确说做不了的不算。
const PROMISE_ACT_RE = /(我|这就|马上|立刻|立即|现在就|下一[张步条版个次]|接下来|稍后|等下|随后)[^。\n！!？?]{0,14}(就|会|来|去|将|要|先)?[^。\n！!？?]{0,6}(出|做|画|生成|发给你|重新(出|做|画|生成|来)|开始|执行|打开|去试|调用|按这个|按这个方向)|出来(就)?直接(发|给)(给)?你|(做完|出完|画完|好了)(就|后|之后)?(直接)?(发|给)(给)?你|(我先|我来|让我)[^。\n]{0,4}(去|来)?(做|试|画|出|生成|打开|查|改)/;
const PROMISE_NEG_RE = /(不会|不能|没法|无法|做不到|不可以|不用我)[^。\n]{0,6}(出|做|画|生成|发|执行|打开)/;
// 同一句里出现这些，说明是「已经做完」的汇报（我已经打开了 / 刚才生成了 / 画好了两张），不是承诺
const PROMISE_DONE_RE = /(已经?|刚才?|刚刚|早就|曾经?|才刚)|(打开|生成|画|做|发|出|执行|调用|试|截)(了|过|成功)/;
// 同一句里出现这些，说明是「条件式邀请」（需要的话我可以继续…），在等用户点头，不是承诺
const PROMISE_OFFER_RE = /(需要的话|如果|要是|想的话|你(要|想|需要|可以)|随时|可以(继续|再|随时)?|能(继续|再)?|愿意)/;
function promisesWithoutAction(text) {
  const t = String(text || '').trim();
  if (t.replace(/\s+/g, '').length < 6) return false;
  if (/[？?]\s*$/.test(t)) return false;   // 以问句结尾：是在等用户回答，不是在承诺
  const tail = t.slice(-140);
  if (PROMISE_NEG_RE.test(tail)) return false;
  // 逐句看：只有「将来时的承诺」才算。拦错的代价（擦掉已经显示给用户的回复、多等一整轮）比漏拦大得多：漏了用户说一声「做吧」就行。
  return tail.split(/[。\n！!？?；;]/).some((s) => PROMISE_ACT_RE.test(s) && !PROMISE_DONE_RE.test(s) && !PROMISE_OFFER_RE.test(s));
}

module.exports = {
  liveViewOf,
  pageBlockedForQuestion,
  PAGE_QUESTION_BLOCK,
  CHAT_TOOL_DENY,
  CHAT_TOOL_DEV_ONLY,
  CHAT_PRE_LAST_HINT,
  CHAT_LAST_HINT,
  CHAT_NO_MORE_TOOLS,
  CHAT_BING_URL,
  BROWSER_CLAIM_RE,
  IMAGE_CLAIM_RE,
  PROMISE_ACT_RE,
  promisesWithoutAction,
  ONLY_BROWSER_IMG_RE,
  imagesOnlyViaBrowser,
  ONLY_BROWSER_IMG_BLOCK,
  BROWSER_TALK_RE,
  claimItemInDraft,
  CHAT_MANUAL_HINT,
  CHAT_TOOL_FACTS,
  buildChatToolFacts,
};
