/* aegnt-phone-tool.js — AI Agent 手机操控工具
 *
 * 让 AI Agent 像使用 browser 工具一样操控安卓手机。
 * Agent 调用 phone_control 工具，传入动作和参数，本模块将其转发到 phone-bridge，
 * 等待安卓客户端执行后返回结果（含最新屏幕文本）。
 *
 * 支持的动作（与 ActionRunner.kt 对齐）：
 *   screen       - 读取当前屏幕（返回带编号的节点文本）
 *   tap          - 点击（node 编号或 x/y 坐标）
 *   long_press   - 长按
 *   swipe        - 滑动（dir: up/down/left/right 或 x1/y1/x2/y2）
 *   input_text   - 输入文本（支持 append 追加模式）
 *   key          - 全局按键（back/home/recents/notifications/quick_settings/lock_screen/take_screenshot）
 *   open_app     - 启动应用（pkg 包名或 name 应用名）
 *   wait         - 等待指定毫秒
 *   list_apps    - 列出已安装应用
 *   screenshot   - 截整屏画面（MediaProjection）发给模型看；任何动作的 args 里加 shot:true 也会附带一张
 *
 * 集成方式：
 *   1. 在 aegnt-helpers.js 的 AEGNT_TOOLS 数组中注册 phone_control 工具元数据
 *   2. 在 aegnt-agent.js 的工具分发逻辑中添加 phone_control 分支
 *   3. 在 system prompt 中注入手机操控说明
 */
'use strict';

const fs = require('fs');
const phoneBridge = require('./phone-bridge');
const { matchTemplate, getTemplateHint } = require('./task-templates');   // ★ 任务模板库
let SMS = null;
try { SMS = require('../files/smsplugin'); } catch (_) { SMS = null; }   // 短信插件：手机转发来的短信（sms_code / sms_read 取码用）
const { sleep } = require('../core/util');
function readCfg() { try { return JSON.parse(fs.readFileSync(require('../core/paths').CONFIG_FILE, 'utf8')) || {}; } catch (_) { return {}; } }

const MAX_BATCH = 25;        // batch 一次最多几步（要和 ActionRunner.kt 的 MAX_BATCH 一致）★ 从15提升到25
const SCREEN_MAX = 12000;    // 返回给模型的屏幕文本上限（和手机端 ScreenReader.MAX_CHARS 一致，别再二次截断）

// ---------- 工具元数据（注册到 AEGNT_TOOLS） ----------
const TOOL_META = {
  name: 'phone_control',
  title: '安卓手机操控',
  description: '远程操控已连接的安卓手机：读屏、点击（可直接按文字点）、滑动、输入、按键、启动应用，以及 batch 一次执行多步。除 screen 外每个动作（失败时也一样）都会自动返回最新屏幕内容，不需要单独读屏。',
  version: 2,
  capabilities: ['phone_automation', 'accessibility', 'mobile_control', 'batch'],
  inputs: ['action', 'args', 'actions'],
};

// ---------- 动作参数校验规则 ----------
const ACTION_SCHEMAS = {
  screen: {
    desc: '读取当前屏幕内容，返回带编号的 UI 节点列表',
    args: {},
    timeout: 10000,
  },
  tap: {
    desc: '点击。优先用 text 按屏幕文字点（{"text":"发送"}，先找完全相同的再找包含的，找不到会自动等界面出现最多 2 秒；同名多个用 nth；在长列表里找用 scroll:"up" 自动翻找）；也可用 node 编号（只对最近一次屏幕有效）或 x/y 坐标',
    args: {
      text: { type: 'string', desc: '要点的文字或描述（子串匹配，不区分大小写）' },
      nth: { type: 'number', desc: '有多个匹配时点第几个（从 1 开始，默认 1）' },
      scroll: { type: 'string', desc: '找不到时边滑边找的方向：up/down（最多 6 次）' },
      wait_ms: { type: 'number', desc: '找不到时最多等多久（默认 2000，最大 8000）' },
      node: { type: 'number', desc: '节点编号（来自最近一次返回的屏幕）' },
      x: { type: 'number', desc: '点击 X 坐标（与 y 配合使用）' },
      y: { type: 'number', desc: '点击 Y 坐标（与 x 配合使用）' },
      rel: { type: 'boolean', desc: 'true = x/y 是按截图 0~1000 的比例（左上 (0,0)，右下 (1000,1000)），点截图里看到的位置时用' },
    },
    timeout: 10000,
  },
  long_press: {
    desc: '长按。参数同 tap（text / nth / node / x,y）',
    args: {
      text: { type: 'string', desc: '要长按的文字' },
      nth: { type: 'number', desc: '第几个匹配' },
      node: { type: 'number', desc: '节点编号' },
      x: { type: 'number', desc: 'X 坐标' },
      y: { type: 'number', desc: 'Y 坐标' },
      rel: { type: 'boolean', desc: 'true = x/y 按截图 0~1000 比例' },
    },
    timeout: 10000,
  },
  swipe: {
    desc: '滑动屏幕。用 dir 指定方向（up/down/left/right），或用 x1/y1/x2/y2 指定起止坐标',
    args: {
      dir: { type: 'string', desc: '滑动方向：up/down/left/right' },
      x1: { type: 'number', desc: '起点 X' },
      y1: { type: 'number', desc: '起点 Y' },
      x2: { type: 'number', desc: '终点 X' },
      y2: { type: 'number', desc: '终点 Y' },
      duration: { type: 'number', desc: '滑动时长(ms)，默认300，范围100-3000' },
      rel: { type: 'boolean', desc: 'true = x1/y1/x2/y2 按截图 0~1000 比例' },
    },
    timeout: 15000,
  },
  input_text: {
    desc: '向输入框填写文字。用 node 指定目标输入框编号，不指定则写入当前焦点输入框',
    args: {
      text: { type: 'string', required: true, desc: '要输入的文字' },
      node: { type: 'number', desc: '输入框节点编号' },
      append: { type: 'boolean', desc: '是否追加到已有文字后面（默认 false 覆盖）' },
    },
    timeout: 10000,
  },
  key: {
    desc: '按下系统按键',
    args: {
      name: { type: 'string', required: true, desc: '按键名：back/home/recents/notifications/quick_settings/lock_screen/take_screenshot（系统截屏，图片存进相册，用于任务要求上传的截图）' },
    },
    timeout: 8000,
  },
  open_app: {
    desc: '启动一个应用。用 pkg 指定包名或 name 指定应用名（支持模糊匹配）',
    args: {
      pkg: { type: 'string', desc: '应用包名（如 com.tencent.mm）' },
      name: { type: 'string', desc: '应用名称（如 微信）' },
    },
    timeout: 15000,   // 冷启动要时间
  },
  wait: {
    desc: '等待指定毫秒数（用于等待页面加载等场景）',
    args: {
      ms: { type: 'number', desc: '等待毫秒数，默认1000，最大10000' },
    },
    timeout: 15000,
  },
  // ★ 新增：条件等待动作
  wait_for_text: {
    desc: '等待屏幕上出现指定文字（用于等待加载完成、等待回复等场景）。每500ms检查一次，出现即返回成功',
    args: {
      text: { type: 'string', required: true, desc: '要等待出现的文字' },
      timeout_ms: { type: 'number', desc: '最多等待毫秒数，默认30000，最大120000' },
    },
    timeout: 130000,
  },
  batch: {
    desc: '一次执行多步（最多 ' + MAX_BATCH + ' 步），顺序执行、某步失败立刻停下并返回失败原因和当时的屏幕；每步之后自动等界面稳定。第 2 步起不能用 node 编号，请用 text 或坐标。actions 形如 [{"action":"open_app","args":{"name":"微信"}},{"action":"tap","args":{"text":"搜索"}},{"action":"input_text","args":{"text":"张三"}}]',
    args: {
      actions: { type: 'array', required: true, desc: '步骤数组，每项 {action, args}，action 不能是 batch' },
    },
    timeout: 15000,   // 实际按步骤累加，见 timeoutFor
  },
  screenshot: {
    desc: '截取手机整屏画面发给你看（同时返回屏幕文本）。只在需要看画面时用：读屏文本很空（游戏 / 视频 / WebView / 自绘界面）、点击后界面没变化、要看图片 / 验证码 / 颜色布局。每次约 1~2 秒，别每步都截；其他动作的 args 里加 "shot":true 也能顺便附带一张。用户要你把截图发给他看（执行流程 / 结果 / 证明）时，在 args 里加 send:true，这张图才会出现在聊天里',
    args: {},
    timeout: 25000,
  },
  sms_code: {
    desc: '在服务器取手机转发来的最新短信验证码（不操作手机屏幕）：返回短信全文和验证码，不会自动填框，取到后用 input_text 填进验证码输入框。先在任务软件里点「获取验证码」，再立刻调用。tag 可省（短信【】里的来源）；wait_sec 最多等多少秒（默认 60，最大 120）。一条验证码只能取一次',
    args: {
      tag: { type: 'string', desc: '短信来源（可选）' },
      wait_sec: { type: 'number', desc: '最多等待秒数' },
    },
    timeout: 130000,
    server: true,
  },
  sms_read: {
    desc: '读取最近一条转发来的短信全文（不限验证码短信）。参数同 sms_code，consume:false 可重复读',
    args: {
      tag: { type: 'string', desc: '短信来源（可选）' },
      wait_sec: { type: 'number', desc: '最多等待秒数' },
      consume: { type: 'boolean', desc: '默认 true 取走；false 可重复读' },
    },
    timeout: 130000,
    server: true,
  },
  note: {
    desc: '任务笔记（存在服务器，不下发手机；之后每次 phone_control 的返回里都会带上 task_notes，历史被压缩也不会丢）。做任务软件的活之前，先把任务步骤、每张示例图要交什么、目标应用 / 搜索词、已完成到哪一步写进来。op=add 追加一行（默认）/ set 整体替换 / get 读取 / clear 清空（一个任务交完后清空）。点「提交任务」之前必须先 add 一条以「【提交前核对】」开头的逐项核对（每条 ✅/❌），否则提交会被拦截',
    args: {
      op: { type: 'string', desc: 'add / set / get / clear，默认 add' },
      text: { type: 'string', desc: '要记的内容（add / set 必填），尽量短：一行一条' },
    },
    timeout: 1000,
    server: true,
  },
  list_apps: {
    desc: '列出手机上已安装的应用（支持按名称筛选）',
    args: {
      query: { type: 'string', desc: '搜索关键词（可选）' },
    },
    timeout: 10000,
  },
};

// ---------- System Prompt（放进 phone_control 自己的工具描述里） ----------
const PHONE_SYSTEM_PROMPT = `
【安卓手机操控】用 phone_control 远程操控已连接的安卓手机。
核心：每调用一次工具 = 多一轮模型思考，比手机上的操作本身慢得多。所以尽量少调用、一次做完一段流程。
1. 用 batch 一次写完整段流程（最多 ${MAX_BATCH} 步）：{"action":"batch","actions":[{"action":"open_app","args":{"name":"微信"}},{"action":"tap","args":{"text":"搜索"}},{"action":"input_text","args":{"text":"张三"}},{"action":"tap","args":{"text":"张三"}}]}。某步失败会立刻停下，告诉你第几步为什么失败，并附当时的屏幕；每步之后自动等界面稳定，不要自己加 wait。
2. 点击优先按文字：{"action":"tap","args":{"text":"发送"}}。先找文字或描述完全相同的，再找包含的；找不到会自动等界面出现（最多 2 秒）；同名有多个用 nth 指定第几个；目标在长列表里就加 "scroll":"up"（边向上滑边找，最多 6 次）。没有 [click] 标记的文字也能点，会自动点到它所在的可点击区域。已经知道要点什么就直接点，不要先读屏。
3. input_text 不指定 node 时写入当前焦点输入框，没有焦点就写入屏幕上第一个输入框。要发送 / 搜索就再 tap 对应文字。
4. node 编号只对最近一次返回的屏幕有效，界面一变就作废；batch 里只有第 1 步能用 node，后面的步骤用 text 或坐标。
5. 除 screen 外，每个动作的返回（失败时也是）都带最新屏幕（形如 [3] Button "确定" id=ok [click] (l,t,r,b)）和屏幕尺寸 size，不需要单独读屏。screen 只在任务开始、不知道手机在哪个界面时用一次。
6. 其他动作：swipe（dir 或坐标）、long_press、key（back/home/recents/notifications/quick_settings/lock_screen/take_screenshot）、open_app（pkg 或 name，已经在目标应用里就不用再开）、list_apps。
7. 屏幕末尾出现「可读节点很少」说明是游戏 / 视频 / WebView / 自绘界面，读不到文字：调用 screenshot 看一眼画面再决定（截图会在下一条消息里给你）。
7a. 看图规则：默认不带截图，文字能搞定就不要截（每次 1~2 秒）。要点截图里看到的位置：tap / long_press / swipe 的坐标按截图 0~1000 比例给，并加 \"rel\":true（左上 (0,0)，右下 (1000,1000)）；能按文字点就优先按文字点。任何动作的 args 里加 \"shot\":true，返回时会顺便附带动作后的画面。
7b. 返回里 shot_blank=true 表示截出来整屏全黑：多半是支付 / 密码等安全页面（系统禁止截屏），或者手机息屏 / 锁屏，改用屏幕文本，不要凭黑图乱点。code=NO_CAPTURE 表示手机还没授权截屏，告诉用户在手机主界面点「④ 截屏授权」，期间继续用文字操作。
8. 失败了先看返回的屏幕再调整：NO_MATCH 换个文字 / 加 scroll / 先 back；同一办法连续失败 2 次就换思路，不要原地重试。
9. code=STOPPED：手机悬浮球处于「已停止」，让用户点「启动」；code=PAUSED / 指令超时：用户暂停了，等用户点「继续」。这两种都不要反复重试。没有在线设备（NO_DEVICE）时请用户先连接手机。
10.【给任务软件交截图】要上传截图时：先真的做完任务要求的那一步，停在要截的那个页面 → key take_screenshot（系统截屏，存进相册，和你用 screenshot「看」是两回事；screenshot 看到的图不在相册里，不能拿去上传）→ 回到平台点上传图片 → 在选图器里选最新的一张。
11.【上传前必须核对，不符合就不要提交】先用 screenshot 看清任务要求（需要哪个页面、哪个账号/昵称/ID、是否要带时间或金额、是否多张、是否要求原图不能有悬浮窗）。选图后再 screenshot 看一眼选中的图，逐条对照：内容是任务要的页面、要求的元素都在、没有被悬浮窗/弹窗/通知挡住、不是旧图或别的任务的图、张数够。有任何一条对不上：不要点提交，重新做 / 重新截；同一个任务试 2 次仍不符合就放弃这一单并告诉用户原因。绝不编造、拼接、修改或重复使用别的图片，也不要为了过审随便交图——交错图会被判违规、封号。
12.【清后台防卡】开始一批任务前、以及连续做了约 5 个任务后，清一次后台：key recents 进多任务页 → screenshot 看清卡片 → 对每张要清的卡片，从卡片中间向上滑出屏幕（swipe，rel:true，例如 x1=卡片中心X y1=500 x2=同X y2=50）。只清不需要的应用；必须保留：「百里手机助手」（com.baili.phone，绝对不能清）、当前做任务的软件、带小锁图标的卡片。不要点底部的「全部清除」(X) 按钮，除非确认其他要保留的卡片都有锁。清完 key home 或点回任务软件，再 screen 确认。每清一张后界面会重排，要重新 screenshot 再清下一张，别按旧位置盲滑。
13.完成后以最后一次返回的屏幕为准确认结果再回答用户；没有真的执行过，不要说「已完成」。open_app 返回里 switched=false 或带 warn 字段时，说明没真正切过去或有遗漏，要按提示核实，不要当成功。
14.【手机号和验证码】任务要手机号时，input_text 的 text 写占位符 {{PHONE}}（系统自动替换成开发者的手机号，你看不到真实号码，不要猜、不要说出口）。要短信验证码：先在任务软件点「获取验证码」，紧接着调 sms_code（tag 填短信里【】里的来源，可省），拿到验证码后用 input_text 填进输入框再提交。不要去读手机的短信 App 或通知栏。
15.【放弃，不要等用户】用户在睡觉，不会来接管。遇到下面三类页面：人机验证（滑块 / 点选 / 拼图 / 图形验证）、身份证 / 实名 / 人脸 / 活体、支付 / 转账 / 支付密码，一律放弃当前这一单：key back（或 home）退出，换下一个任务。系统在这些页面上会拦住点击和输入（返回 code=ABANDON，你只能 key / screen / screenshot / swipe / open_app / wait）。注意：返回里 ABANDON 只代表屏幕文字像这类页面，如果 screenshot 看清楚其实只是任务列表里带这些字样，key back 退出后重新 screen 再继续。不要尝试破解验证、不要重试、不要等用户。
16.【绝对不做】不输入支付密码、不转账、不付款、不用身份证信息；不卸载不是你自己下载的应用（系统会拦）。
17.一个任务放弃后，简短记下原因（哪个任务、遇到什么），继续下一个；全部做完或没有可做的任务了，再一次性总结汇报。
 18.【Toast提示处理】返回的屏幕文本末尾如果出现 ⚠️ [TOAST] "..." 字样，说明系统弹出了临时提示（如"今天已提过现""操作过于频繁"）。这类提示2~4秒后自动消失，但表示当前操作被拒绝了。看到TOAST后：不要重复点击同一个按钮；如果是限制类提示（今天已提过现、次数用完），直接跳过这个操作去做别的；如果是临时错误（网络异常、系统繁忙），等几秒再试一次，仍不行就跳过。
 20.【把截图发给用户】用户说「截图发给我 / 发我看看」时，必须在 screenshot（或带 shot 的动作）的 args 里加 "send":true，图才会出现在聊天窗口；返回里有 sent_to_user:true 才算真的发出。没有 send:true 就是没发，绝不能口头说「我发了」。每个关键页面（任务详情、示例图、关键操作后的结果页）各发一张，别发重复的。系统截屏（key take_screenshot）只存进手机相册，用户在聊天里看不到。
 21.【先看示例图再动手】任务软件里的「图文说明 / 示例图 / 参考图 / 提交截图示例」是任务的验收标准：缩略图要点进去放大（tap 那张图，必要时先 swipe 到它），再 screenshot 看清大图，记下要交的是哪个页面、必须出现哪些元素（例如「已关注」「关注成功」弹窗、账号名、时间 / 金额）；任务说明文字里写的 ID / 关键词也逐字记下。没看过示例图不要动手做、更不要凭猜测汇报流程。看完用 key back 回到任务页再继续。当前模型看不了图时，如实告诉用户要换成能看图的模型，不要猜。
 22.【做任务软件的活：先研究、再执行、最后一次提交】领取任务后，按这个顺序，不要来回跳：
   ①研究（在任务软件里）：swipe 往上滑把任务详情从头读到最底（最底下是「提交截图」：要交几张、每张是什么页面），「任务说明 / 任务步骤」每一条都不漏；每张配图（图文说明、提交截图示例）都点开放大，用 screenshot 看图——配图里写的是要找的入口、要交的页面、必须出现的元素，只读文字看不到，必须看图。需要给用户看的用 send:true。
   ②记下来：调用 note（op=add）写清：任务编号、总共几步、每一步要交的截图是什么（第几张 = 哪个页面 / 必须出现什么）、要去哪个应用做、搜索词 / 入口路径。之后每次返回都会带 task_notes，别再重新读。
   ③执行（去目标应用，比如微信 / 小程序）：按笔记一步步做；每到需要截图的页面，立刻 key take_screenshot 存相册，并 note 记「第N张已截=哪个页面」。目标应用读屏常是「没有可读节点」（微信 / 小程序 / 自绘界面正常现象，不是放弃理由）：改用 screenshot 看图，坐标按截图 0~1000 的整数给（rel:true；0.5 这种小数是错的，屏幕中间是 500）。
   ④提交：回任务软件，按顺序逐张上传（相册里最新的在最前，第 N 张要交的按截图顺序选；选完 screenshot 看一眼对照示例图），全部对得上，先按规则 23 写好核对笔记，再点提交。
   中途不要因为一时没找到入口就回平台「换一个」；只有 rule 15 的三类页面才放弃，放弃前先 note 记原因。用户说「交了第一个就告诉我」就在第一个任务提交成功后停下汇报。
 19.【操作验证】点击关键按钮后如果返回里带 verify:"unchanged"，说明屏幕几乎没有变化，操作可能未生效。此时应 screenshot 确认当前画面，再决定下一步。
 23.【提交关卡（代码强制，绕不过去）】在任务详情页点「提交任务」之前，必须同时满足：①任务详情已读到最底（swipe 往上滑到「提交截图」段）；②用 note（op=add）写过一条以「【提交前核对】」开头的逐项核对：把任务要求（每一步 + 每张要交的截图）逐条列出，每条后面写 ✅已做（证据）或 ❌没做，所有上传格都 screenshot 确认真的有图。有任何 ❌ 就先补做，不要提交。做完新的系统截屏后旧核对作废，要重新核对。被「提交被拦截」时按提示补，不要反复重试同一个提交。

24.【永不结束的赚钱任务（只开着一个 App 反复做，例如快手极速版 / 看视频 / 看广告领金币）】规则 15「放弃这一单换下一个」在这里改成：遇到人机验证 / 实名 / 人脸 / 支付页面，key back（必要时 home 再 open_app 重进），换一个入口继续（看视频 ↔ 看广告 ↔ 签到 ↔ 其他活动）；整个 App 都被验证挡住了，就 goal_wait 睡 120~300 秒再回来，不要结束任务、不要等用户。看到「今天已达上限 / 冷却中」同理：先做别的入口，全都到上限了就 goal_wait 到下一轮。绝不碰提现 / 支付 / 实名；弹窗里的「提现」「立即领取」若会跳到提现或实名页面，关掉它。屏幕全黑 / 息屏时先 key 唤醒（点亮屏幕），仍是锁屏就 goal_wait 等一会儿再试，不要乱点。每做完一轮在 goal_wait 的 memo 里记累计做了什么。
`.trim();



// [P9] 永不结束任务：等手机就绪（在线 + 悬浮球不是「已停止/已暂停」）。返回 'ready' | 'stopped_by_user' | 原因文字
const FOREVER_WAIT_MS = Number(process.env.PHONE_FOREVER_WAIT_MS) || 90000;
function deviceReadiness() {
  const ds = phoneBridge.getDevices();
  if (!ds.length) return '没有在线设备（手机断网 / 息屏被杀 / App 被系统回收）';
  if (ds.some((d) => d.state !== 'stopped' && d.state !== 'paused')) return 'ready';
  return ds.every((d) => d.state === 'paused') ? '悬浮球处于「已暂停」' : '悬浮球处于「已停止」';
}
async function waitForDevice(opts, maxMs) {
  const end = Date.now() + maxMs;
  let why = deviceReadiness();
  while (why !== 'ready') {
    if ((opts.shouldStop && opts.shouldStop()) || (opts.signal && opts.signal.aborted)) return 'stopped_by_user';
    if (Date.now() >= end) return why;
    await new Promise((r) => setTimeout(r, 3000));
    why = deviceReadiness();
  }
  return 'ready';
}

// ---------- 安全护栏（代码层强制，不靠提示词） ----------
const PAY_RE = /支付密码|输入密码.*支付|确认支付|立即支付|收银台|付款|转账给|请输入.{0,6}支付|指纹支付|银行卡号|CVV/;
const ID_RE = /请.{0,8}(上传|拍摄|拍照|输入|填写|核对).{0,6}(身份证|证件)|(身份证|证件).{0,4}(正面|反面|号码)|人脸(识别|验证|认证)|刷脸|活体(检测|认证)|请.{0,6}(完成|进行).{0,4}实名|face\s*id/i;
const CAPTCHA_RE = /滑块|拖动.{0,8}(拼图|滑块)|向右滑动完成|依次点击|按顺序点击|点击.{0,6}(图中|图片中)|人机验证|安全验证|图形验证|请完成.{0,4}验证|captcha|are you human/i;
const UNINSTALL_RE = /卸载|uninstall|删除应用|清除数据|清除存储/i;
// ★ 新增：Toast 拦截提示正则
const TOAST_BLOCK_RE = /今天已提过现|今日已达上限|请稍后再试|明天再来|已达上限|次数已用完|操作过于频繁|请先完成|暂不支持|维护中|系统繁忙/i;
const SAFE_WHILE_BLOCKED = new Set(['screen', 'screenshot', 'key', 'wait', 'open_app', 'list_apps', 'sms_code', 'sms_read', 'swipe']);   // swipe 放行：任务列表/多任务页要靠滑动退出，否则被拦后回不来
const LEAVE_ACTIONS = new Set(['key', 'open_app']);   // 这两类动作会离开当前页面：之后的步骤不能再按旧页面拦

let lastScreenText = '';
let blockedKind = null;   // 'pay' | 'id' | 'captcha' | 'toast_block' | null

function classifyScreen(text) {
  const t = String(text || '');
  if (!t) return null;
  if (PAY_RE.test(t)) return 'pay';
  if (ID_RE.test(t)) return 'id';
  if (CAPTCHA_RE.test(t)) return 'captcha';
  // ★ 新增：Toast 拦截提示检测
  if (TOAST_BLOCK_RE.test(t)) return 'toast_block';
  return null;
}
const KIND_NAME = { pay: '支付 / 转账 / 支付密码页', id: '身份证 / 实名 / 人脸页', captcha: '人机验证页', toast_block: '系统提示当前操作不可用' };

/** ★ 新增：从屏幕文本中提取 Toast 消息 */
function extractToastMsg(screenText) {
  const m = /\[TOAST\]\s*"([^"]+)"/.exec(String(screenText || ''));
  return m ? m[1] : '操作受限';
}

// ---- 任务笔记 / 任务页记忆 / 「先看示例图」护栏 ----
const NOTES_MAX = 3500;
let phoneNotes = '';        // 模型自己记的任务笔记（note 动作）
let taskPageText = '';      // 最近一次看到的「任务详情页」读屏原文（自动记，防止旧观察被压缩后丢步骤）
let curTaskKey = '';        // 当前任务编号（读不到编号就用 'task'）
let visionShotsOnTask = 0;  // 看到任务页之后，用 screenshot 真正「看图」的次数
let guardFiredFor = '';     // 已经提醒过「先看示例图」的任务（只拦一次，防死锁）
const TASK_PAGE_RE = /任务步骤/;
const TASK_IMG_RE = /(图文说明|提交截图|示例)/;

// ---- 「提交关卡」：点「提交任务」前，必须①把任务详情读到底 ②写过逐项核对笔记且没有 ❌ ----
// 起因：AI 漏领新人红包、漏截「我的」页，只传了一张图就点了提交。只靠提示词拦不住，所以在代码里硬拦。
const SUBMIT_TEXT_RE = /^(提交任务|确认提交|立即提交|提交审核)$/;
const TASK_DETAIL_RE = /任务详情/;                         // 任务详情页的标题（读屏里总能读到，不依赖「任务步骤」是否滚到屏幕里）
const TASK_LIST_RE = /(任务大厅|推荐悬赏|id=list_view)/;   // 任务列表 / 大厅
const TASK_END_RE = /(提交截图|最多\s*[一二三四五六七八九十\d]+\s*张|上传.{0,6}截图)/;   // 任务详情页最底部那一段（要交什么图）的特征
const CHECK_MARK = '【提交前核对】';
const END_BYPASS_AFTER = 2;     // 「读到底」这一项最多拦 2 次（有的任务页没有截图段，防死锁）；「核对笔记」不放行
let taskEndSeen = false;        // 已经在读屏里见到任务页底部（提交截图段）
let swipesOnTask = 0;           // 任务页上滑动的次数（>=3 也算读到底：读屏有时拿不到底部文字）
let submitChecked = false;      // 已写过【提交前核对】且没有 ❌
let endBlocks = 0;              // 「没读到底」已拦的次数
let inTask = false;             // 已进入某个任务详情页、还没回到列表（中途点开示例大图 / 去别的应用做任务，都仍算「在任务中」）
let taskPkg = '';               // 任务软件的包名（只拦这个软件里的提交按钮，别的应用里的「提交」不管）
let lastPkg = '';               // 最近一次读屏所在的应用

function trackScreen(data) {
  const sc = data && typeof data.screen === 'string' ? data.screen : null;
  if (sc === null) return;
  lastScreenText = sc;
  blockedKind = classifyScreen(sc);
  if (TASK_PAGE_RE.test(sc) && TASK_IMG_RE.test(sc)) {
    const m = sc.match(/任务编号\D{0,8}(\d{5,})/);
    const key = m ? m[1] : (curTaskKey || 'task');
    if (key !== curTaskKey) { curTaskKey = key; visionShotsOnTask = 0; resetSubmitGate(); }
    taskPageText = sc.slice(0, 2000);
  }
  // 提交关卡的状态：从列表点进任务详情 = 新任务，重置；之后离开去别的应用、点开大图再回来，都还是同一个任务
  const pkg = data && typeof data.pkg === 'string' ? data.pkg : '';
  if (pkg) lastPkg = pkg;
  const isDetail = TASK_DETAIL_RE.test(sc);
  if (isDetail) {
    if (!inTask) { resetSubmitGate(); inTask = true; }
    if (pkg) taskPkg = pkg;
    if (TASK_END_RE.test(sc)) taskEndSeen = true;
  } else if (inTask && TASK_LIST_RE.test(sc) && (!pkg || !taskPkg || pkg === taskPkg)) {
    inTask = false;   // 回到列表了：这个任务结束
  }
}

function resetSubmitGate() { taskEndSeen = false; swipesOnTask = 0; submitChecked = false; endBlocks = 0; }

/** 现在是不是在任务软件里做任务（用来决定要不要拦「提交」/ 要不要数滑动） */
function inTaskApp() { return inTask && (!lastPkg || !taskPkg || lastPkg === taskPkg); }

/** 提交前核对笔记：以【提交前核对】开头、至少一个 ✅、没有 ❌ 才算通过；不是核对笔记返回 null */
function parseCheckNote(text) {
  const i = String(text || '').indexOf(CHECK_MARK);
  if (i < 0) return null;
  const body = String(text).slice(i + CHECK_MARK.length);
  return /[✅✔√]/.test(body) && !/[❌✗×]/.test(body);
}

/** 点「提交任务」前的关卡。返回 null = 放行；否则 { error, code } */
function submitGate(steps) {
  const hit = (steps || []).find((st) => st && st.action === 'tap' && st.args && SUBMIT_TEXT_RE.test(String(st.args.text || '').trim()));
  if (!hit) return null;
  if (!inTaskApp()) return null;   // 不在任务中（或在别的应用里）不管
  const problems = [];
  if (!taskEndSeen && swipesOnTask < 3 && endBlocks < END_BYPASS_AFTER) {
    endBlocks++;
    problems.push('①你还没把任务详情页读到底。步骤 3、4（要交哪几张截图、各自必须出现什么）在页面最下面：先 swipe 往上滑到底，逐条读完「任务步骤」和「提交截图」，再回来。');
  }
  if (!submitChecked) {
    problems.push('②还没有做提交前逐项核对。用 note（op=add）写一条以「' + CHECK_MARK + '」开头的笔记，把任务要求逐条列出，每条写「✅已做（证据）」或「❌没做」。例如：\n' + CHECK_MARK + '\n1 下载登录并确认师傅ID ✅ 账户明细有师傅号\n2 领新人红包 ✅ 明细里有钻石红包记录\n3 第3张=账户明细（含红包记录）✅ 已上传，选图后 screenshot 看过\n4 第4张=我的页（含右上角ID）✅ 已上传\n每个上传格都要 screenshot 确认真的有图。任何一条是 ❌ 都不要提交，先补做；全部 ✅ 再重新点提交。');
  }
  if (!problems.length) return null;
  return { error: '提交被拦截：' + problems.join('  '), code: 'SUBMIT_BLOCKED' };
}

/** rel:true 的坐标应该是 0~1000；模型有时写成 0~1 的小数（0.5 = 屏幕中间）→ 实际会点到左上角 (0,0)。这里全是 ≤1 的就当成比例 ×1000 */
function fixRelArgs(a) {
  if (!a || typeof a !== 'object' || a.rel !== true) return false;
  const keys = ['x', 'y', 'x1', 'y1', 'x2', 'y2'].filter((k) => typeof a[k] === 'number');
  if (!keys.length || !keys.every((k) => a[k] >= 0 && a[k] <= 1)) return false;
  keys.forEach((k) => { a[k] = Math.round(a[k] * 1000); });
  return true;
}

function noteOp(a) {
  const op = String((a && a.op) || 'add').toLowerCase();
  const text = String((a && a.text) || '').trim();
  if (op === 'clear') { phoneNotes = ''; taskPageText = ''; curTaskKey = ''; visionShotsOnTask = 0; guardFiredFor = ''; resetSubmitGate(); inTask = false; return { ok: true, op, notes: '' }; }
  if (op === 'get') return { ok: true, op, notes: phoneNotes };
  if (!text) return { ok: false, error: '参数缺失：note 需要 text', code: 'BAD_ARGS' };
  if (op === 'set') phoneNotes = text.slice(0, NOTES_MAX);
  else phoneNotes = (phoneNotes ? phoneNotes + '\n' : '') + text;
  if (phoneNotes.length > NOTES_MAX) phoneNotes = phoneNotes.slice(phoneNotes.length - NOTES_MAX);   // 太长丢最早的
  const chk = parseCheckNote(text);
  if (chk !== null) submitChecked = chk;   // 写了核对笔记：全 ✅ 才算通过；有 ❌ 就记为没通过
  const extra = chk === null ? {} : { submit_check: chk ? '核对通过，可以点提交了' : '核对里有 ❌ 或没有 ✅：先补做，不要提交' };
  return Object.assign({ ok: true, op, notes: phoneNotes, saved_chars: phoneNotes.length }, extra);
}

/** 每次返回都附带：笔记 + （当前不在任务页时）任务页原文，让模型不靠聊天历史也能记得任务要求 */
function memoryFields(out) {
  if (phoneNotes) out.task_notes = phoneNotes;
  if (taskPageText && !TASK_PAGE_RE.test(lastScreenText || '')) out.task_page_text = taskPageText.slice(0, 1500);
  return out;
}

function uninstallAllowList() {
  const v = process.env.PHONE_UNINSTALL_ALLOW || readCfg().PHONE_UNINSTALL_ALLOW || [];
  const arr = Array.isArray(v) ? v : String(v).split(',');
  return arr.map((x) => String(x).trim()).filter(Boolean);
}

/** 返回 null 表示放行；否则返回 { error, code } */
function guardStep(action, a) {
  if (SAFE_WHILE_BLOCKED.has(action)) return null;
  // ★ 新增：Toast 拦截处理（不同于 pay/id/captcha，不阻止所有操作，只阻止重复点击）
  if (blockedKind === 'toast_block') {
    return {
      error: '系统提示"' + extractToastMsg(lastScreenText) + '"，当前操作暂时不可用。请跳过此步骤，去做其他任务或等待后再试。不要反复点击。',
      code: 'TOAST_BLOCK'
    };
  }
  if (blockedKind) {
    return { error: '当前是' + KIND_NAME[blockedKind] + '，这类页面不允许操作。请放弃当前这一单：key back / home 退出，换下一个任务，不要等用户，不要重试。', code: 'ABANDON' };
  }
  if ((action === 'tap' || action === 'long_press') && a && UNINSTALL_RE.test(String(a.text || ''))) {
    const allow = uninstallAllowList();
    const onAllowed = allow.length && allow.some((n) => lastScreenText.includes(n));
    if (!onAllowed) {
      return { error: '卸载 / 清除数据被拦截：只允许卸载你自己下载的应用（白名单 PHONE_UNINSTALL_ALLOW），当前界面不在白名单内。不要卸载别的应用。', code: 'UNINSTALL_BLOCKED' };
    }
  }
  return null;
}

function fillPhone(a) {
  if (!a || typeof a.text !== 'string' || !/\{\{\s*PHONE\s*\}\}/.test(a.text)) return null;
  const n = String(process.env.AEGNT_PHONE || readCfg().AEGNT_PHONE || '').replace(/[^\d+]/g, '');
  if (!n) return { error: '服务器没配手机号（config.json 的 AEGNT_PHONE）', code: 'NO_PHONE' };
  a.text = a.text.replace(/\{\{\s*PHONE\s*\}\}/g, n);
  return null;
}

async function runSms(action, a) {
  const owner = String(process.env.SMS_RELAY_OWNER || readCfg().SMS_RELAY_OWNER || '');
  if (!owner) return { ok: false, error: '没有开通短信转发（config.json 的 SMS_RELAY_OWNER）', code: 'NO_SMS' };
  if (!SMS) return { ok: false, error: '短信模块不可用', code: 'NO_SMS' };
  const isRead = action === 'sms_read';
  const waitMs = Math.min(120, Math.max(5, Number(a.wait_sec) || 60)) * 1000;
  const tag = String(a.tag || '').slice(0, 20);
  const consume = !(isRead && a.consume === false);
  const since = Date.now() - 90000;
  const t0 = Date.now(); let got = null; let poll = 800;
  while (Date.now() - t0 < waitMs) {
    got = SMS.latest(owner, { tag, phone: a.phone || '', sinceMs: since, consume, any: isRead });
    if (!got && tag && Date.now() - t0 > 8000) got = SMS.latest(owner, { tag: '', phone: a.phone || '', sinceMs: since, consume, any: isRead });
    if (got) break;
    await sleep(poll); poll = Math.min(poll * 2, 5000);
  }
  if (!got) return { ok: false, error: '等了 ' + Math.round((Date.now() - t0) / 1000) + ' 秒没收到' + (tag ? '「' + tag + '」' : '') + '的短信。可以再点一次「获取验证码」后重试；仍收不到就放弃这一单', code: 'NO_SMS_RECEIVED' };
  const out = { ok: true, action, from: got.from || '', to: got.to || '', age_sec: got.ageSec, text: got.raw };
  if (!isRead) out.code = got.code || '';
  if (!isRead && !got.code) out.note = '没抽出验证码，请自己从短信全文里找';
  return out;
}


// ---------- 结果核对（只给模型提示，不改变成功/失败） ----------
let shotSinceOpen = false;   // 自上次 open_app 后是否真的 key take_screenshot 过
function stepsOf(action, a, result) {
  if (action === 'batch') return Array.isArray(a.actions) ? a.actions : [];
  return [{ action, args: a }];
}
function noteResult(action, a, result) {
  for (const st of stepsOf(action, a, result)) {
    if (st.action === 'open_app') shotSinceOpen = false;
    if (st.action === 'key' && st.args && st.args.name === 'take_screenshot') shotSinceOpen = true;
  }
}
function softWarnings(action, a, result) {
  const w = [];
  const steps = stepsOf(action, a, result);
  // open_app 报成功但前台包名没变过去（手机端返回 switched:false）
  const flat = JSON.stringify(result || {});
  if (action === 'open_app' && result && result.switched === false) {
    w.push('open_app 没有真正切到目标应用（switched=false，前台还是别的界面）。以返回的屏幕为准：没进去就再 open_app 一次或点桌面图标，不要当作已打开。');
  } else if (action === 'batch' && /"action":"open_app"[^}]*"info":\{[^}]*"switched":false/.test(flat)) {
    w.push('batch 里有 open_app 没真正切到目标应用（switched=false）。以最后返回的屏幕为准确认是否到了目标界面。');
  }
  // 点了提交/上传类按钮，但之前没有用 key take_screenshot 截过图
  for (const st of steps) {
    if (st.action === 'tap' && st.args && /提交|上传|交付|完成任务/.test(String(st.args.text || '')) && !shotSinceOpen) {
      w.push('你点了「' + String(st.args.text).slice(0, 12) + '」，但这次任务里还没用 key take_screenshot 截过图。如果任务要求交截图，现在提交的内容可能不对：先 screenshot 确认页面状态，必要时返回重做。');
      break;
    }
  }
  return w;
}

// ---------- 参数校验 ----------

function asObject(v) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return null; } }
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
}

function has(o, k) { return o[k] !== undefined && o[k] !== null && o[k] !== ''; }

/** 校验一个（非 batch）动作的参数；返回 null 表示通过，否则返回 { error, code } */
function validateCall(action, a) {
  const schema = ACTION_SCHEMAS[action];
  if (!schema || action === 'batch') {
    return { error: '不支持的动作：' + action + '（支持：' + Object.keys(ACTION_SCHEMAS).join('/') + '）', code: 'UNKNOWN_ACTION' };
  }
  for (const [key, spec] of Object.entries(schema.args)) {
    if (spec.required && !has(a, key)) {
      return { error: '参数缺失：' + action + ' 需要 ' + key + '（' + spec.desc + '）', code: 'BAD_ARGS' };
    }
  }
  if ((action === 'tap' || action === 'long_press') && !(has(a, 'node') || has(a, 'text') || (has(a, 'x') && has(a, 'y')))) {
    return { error: '参数缺失：' + action + ' 需要 text（屏幕上的文字）、node（编号）或 x+y（坐标）', code: 'BAD_ARGS' };
  }
  if (action === 'swipe' && !(has(a, 'dir') || (has(a, 'x1') && has(a, 'y1') && has(a, 'x2') && has(a, 'y2')))) {
    return { error: '参数缺失：swipe 需要 dir（up/down/left/right）或 x1/y1/x2/y2 四个坐标', code: 'BAD_ARGS' };
  }
  if (action === 'open_app' && !(has(a, 'pkg') || has(a, 'name'))) {
    return { error: '参数缺失：open_app 需要 pkg（包名）或 name（应用名）', code: 'BAD_ARGS' };
  }
  return null;
}

/** 把模型写的步骤规整成 { action, args }：兼容 {action,args:{}}、{action,...平铺参数}、args 是 JSON 字符串 */
function normalizeStep(st) {
  if (!st || typeof st !== 'object') return null;
  const action = String(st.action || st.type || '').trim();
  let a = asObject(st.args);
  if (!a) { a = Object.assign({}, st); delete a.action; delete a.type; delete a.args; }
  return { action, args: a };
}

/** 一条指令最多等多久（手机端会更早返回；这只是兜底） */
function timeoutFor(action, a) {
  a = a || {};
  switch (action) {
    case 'screen': case 'list_apps': return 10000;
    case 'swipe': return 15000;
    case 'key': return 8000;
    case 'screenshot': return 25000;   // 没授权时手机会自动拉起授权并等最多 12 秒
    case 'open_app': return 15000;
    case 'input_text': return 10000;
    case 'wait': return Math.min(Math.max(Number(a.ms) || 1000, 0), 10000) + 5000;
    // ★ 新增：wait_for_text 超时计算
    case 'wait_for_text': return Math.min(Math.max(Number(a.timeout_ms) || 30000, 1000), 120000) + 10000;
    case 'tap': case 'long_press': {
      let t = 10000;
      if (has(a, 'text')) {
        t += Math.min(Math.max(Number(a.wait_ms) || 2000, 0), 8000);
        if (has(a, 'scroll')) t += 6 * 2500;
      }
      return t;
    }
    case 'batch': {
      const list = Array.isArray(a.actions) ? a.actions : [];
      let t = 5000;
      for (const st of list) t += timeoutFor(st && st.action, st && st.args);
      return Math.min(Math.max(t, 15000), 180000);
    }
    default: return 10000;
  }
}

/** 截断过长的屏幕文本（手机端已限 12000，这里只是兜底，不再比手机端更小） */
/** ★ 增强：同时提取 UI 摘要帮助 AI 理解页面结构 */
function clipScreen(data) {
  if (data && typeof data.screen === 'string') {
    // ★ 新增：提取并汇总关键 UI 元素
    const screen = data.screen;
    const buttons = [];
    const inputs = [];
    const toasts = [];

    screen.split('\n').forEach((line) => {
      if (/\[click\]/.test(line)) buttons.push(line.trim());
      if (/\[edit\]/.test(line)) inputs.push(line.trim());
      if (/\[TOAST\]/.test(line)) toasts.push(line.trim());
    });

    if (buttons.length > 0 || inputs.length > 0 || toasts.length > 0) {
      let summary = '\n--- UI摘要 ---\n';
      if (toasts.length) summary += '⚠️ Toast: ' + toasts.join('; ') + '\n';
      if (inputs.length) summary += '📝 输入框: ' + inputs.length + '个\n';
      if (buttons.length <= 20) {
        summary += '🔘 可点击: ' + buttons.map((b) => {
          const m = /"([^"]+)"/.exec(b);
          return m ? m[1] : b.slice(0, 30);
        }).join(', ') + '\n';
      } else {
        summary += '🔘 可点击: ' + buttons.length + '个（太多，请看完整列表）\n';
      }
      data.screen = screen + summary;
    }

    // 原有截断逻辑
    if (data.screen.length > SCREEN_MAX) {
      data.screen = data.screen.slice(0, SCREEN_MAX) + '…（已截断，共 ' + data.screen.length + ' 字符）';
    }
  }
  return data;
}

/**
 * 把手机回传的截图（base64 JPEG）从返回数据里拿出来：不放进给模型的文本里（太大），
 * 交给 opts.onShot 变成「下一轮的图片消息」；模型看不了图就只留一句说明。
 */
function takeShot(data, opts, sendToUser) {
  if (!data || typeof data !== 'object') return data;
  if (typeof data.shot === 'string' && data.shot) {
    const b64 = data.shot;
    delete data.shot;
    // 用户要看截图（args 里 send:true）：不管模型能不能看图，都把这张图放进聊天（见 aegnt-agent 的 onUserShot）
    if (sendToUser && opts && typeof opts.onUserShot === 'function' && !data.shot_blank) {
      try {
        opts.onUserShot('data:image/jpeg;base64,' + b64, { w: data.shot_w, h: data.shot_h });
        data.sent_to_user = true;
      } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-phone-tool 辅助操作失败不影响主流程 */ }
    }
    if (opts && typeof opts.onShot === 'function' && opts.canSee !== false) {
      opts.onShot('data:image/jpeg;base64,' + b64, { w: data.shot_w, h: data.shot_h, size: data.size, blank: !!data.shot_blank });
      data.shot_note = '截图（' + (data.shot_w || '?') + 'x' + (data.shot_h || '?') + '）已附在下一条消息里，请直接看图。点图里的位置用 x/y 加 rel:true（0~1000 比例）。' + (data.shot_blank ? '注意：这张图整屏全黑，多半是安全页面 / 息屏，别凭它操作。' : '');
    } else {
      data.shot_note = '当前模型看不了图，截图没有发送。请只用屏幕文本操作，并如实告诉用户可以在「模型」里换成能看图的模型。';
    }
  }
  return data;
}

// ---------- 工具执行入口 ----------

/**
 * 执行手机操控指令。由 aegnt-agent.js 的工具分发逻辑调用。
 * @param {object} args - { action: string, args: object, actions?: array }
 * @param {object} opts - { signal?, developer?, canSee?, onShot?(dataUrl, meta) }
 * @returns {Promise<string>} JSON 字符串结果
 */
async function run(args, opts) {
  args = args || {};
  if (!opts || !opts.developer) {
    return JSON.stringify({ ok: false, error: '手机操控只对开发者账号开放', code: 'FORBIDDEN' });
  }
  const fail = (error, code, extra) => JSON.stringify(Object.assign({ ok: false, error, code }, extra || {}));

  // 模型有时把 args 当成 JSON 字符串传过来：能解析就解析
  const argObj = asObject(args.args);
  let cmdArgs = argObj || {};
  let action = String(args.action || '').trim();

  // batch：actions 可以放在顶层，也可以放在 args 里，还可能是 JSON 字符串；只给了 actions 没给 action 就当 batch
  let actionsIn = cmdArgs.actions !== undefined ? cmdArgs.actions : args.actions;
  if (typeof actionsIn === 'string') { try { actionsIn = JSON.parse(actionsIn); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-phone-tool 辅助操作失败不影响主流程 */ } }
  if (!action && Array.isArray(actionsIn)) action = 'batch';

  if (!ACTION_SCHEMAS[action]) {
    return fail('不支持的动作：' + action + '（支持：' + Object.keys(ACTION_SCHEMAS).join('/') + '）', 'UNKNOWN_ACTION');
  }

  if (action === 'batch') {
    if (!Array.isArray(actionsIn) || !actionsIn.length) {
      return fail('参数缺失：batch 需要非空的 actions 数组，形如 [{"action":"tap","args":{"text":"确定"}}]', 'BAD_ARGS');
    }
    if (actionsIn.length > MAX_BATCH) {
      return fail('batch 一次最多 ' + MAX_BATCH + ' 步（你给了 ' + actionsIn.length + ' 步），请拆成几次', 'BAD_ARGS');
    }
    const steps = [];
    for (let i = 0; i < actionsIn.length; i++) {
      const st = normalizeStep(actionsIn[i]);
      if (!st || !st.action) return fail('第 ' + (i + 1) + ' 步格式不对：需要 {"action":"...","args":{...}}', 'BAD_ARGS');
      if (st.action === 'batch') return fail('第 ' + (i + 1) + ' 步：batch 里不能再嵌套 batch', 'BAD_ARGS');
      const bad = validateCall(st.action, st.args);
      if (bad) return fail('第 ' + (i + 1) + ' 步 ' + st.action + '：' + bad.error, bad.code);
      if (i > 0 && has(st.args, 'node')) {
        return fail('第 ' + (i + 1) + ' 步：第 2 步起界面可能已变化，不能用 node 编号，请改用 text 或坐标', 'BAD_ARGS');
      }
      steps.push(st);
    }
    cmdArgs = { actions: steps };
    if (args.shot === true || (argObj && argObj.shot === true)) cmdArgs.shot = true;
  } else {
    const bad = validateCall(action, cmdArgs);
    if (bad) return fail(bad.error, bad.code);
  }

  // rel 坐标写成 0~1 小数：自动换成 0~1000
  const relFixed = (action === 'batch' ? cmdArgs.actions : [{ action, args: cmdArgs }]).some((st) => fixRelArgs(st && st.args));

  // 护栏 + {{PHONE}} 占位符 + 服务器端动作（短信验证码）
  const stepsToCheck = action === 'batch' ? cmdArgs.actions : [{ action, args: cmdArgs }];

  // 任务详情页还没用 screenshot「看」过示例图就要离开去别的应用：拦一次（第二次放行，防死锁）
  if (curTaskKey && visionShotsOnTask < 2 && guardFiredFor !== curTaskKey && stepsToCheck.some((st) => st && st.action === 'open_app')) {
    guardFiredFor = curTaskKey;
    return fail('先别走：你还没有看过这个任务详情里的示例图。步骤：①在任务页 swipe 往下滑，把「任务步骤」从头到尾读完；②每张配图（图文说明 / 提交截图示例）都点开放大，用 screenshot 看图（必须看图，不能只读文字），搞清楚每一张要交的是哪个页面、必须出现哪些元素；③用 note 把「步骤 + 每张图要什么 + 去哪个应用做」记下来；④然后再去目标应用。如果这个任务真的没有配图，直接再调用一次 open_app 即可放行。', 'NEED_EXAMPLES', { action });
  }
  // 提交关卡：统计任务页上的滑动；系统截屏之后旧的核对作废（要对着新截图重新核对）；点「提交任务」前检查
  if (inTaskApp()) swipesOnTask += stepsToCheck.filter((st) => st && st.action === 'swipe').length;
  if (stepsToCheck.some((st) => st && st.action === 'key' && st.args && st.args.name === 'take_screenshot')) submitChecked = false;
  { const sg = submitGate(stepsToCheck); if (sg) return fail(sg.error, sg.code, { action }); }
  let left = false;   // batch 里前面已有 key/open_app：页面会变，后面不按旧页面拦（手机执行完会重新判定）
  for (let i = 0; i < stepsToCheck.length; i++) {
    const st = stepsToCheck[i];
    const g = left ? null : guardStep(st.action, st.args);
    if (LEAVE_ACTIONS.has(st.action)) left = true;
    if (g) return fail((action === 'batch' ? '第 ' + (i + 1) + ' 步：' : '') + g.error, g.code, { action, abandon: g.code === 'ABANDON' });
    if (st.action === 'input_text') { const pe = fillPhone(st.args); if (pe) return fail(pe.error, pe.code); }
    if (action === 'batch' && (st.action === 'sms_code' || st.action === 'sms_read')) {
      return fail('第 ' + (i + 1) + ' 步：' + st.action + ' 不能放进 batch，请单独调用', 'BAD_ARGS');
    }
  }
  if (action === 'sms_code' || action === 'sms_read') {
    return JSON.stringify(await runSms(action, cmdArgs));
  }
  if (action === 'note') return JSON.stringify(noteOp(cmdArgs));
  // note 是服务器本地记事，不用发给手机：batch 里夹带的 note 直接就地记下、从批里拿掉，其余步骤照常执行
  // （以前整批被拒，模型白白多走一轮：一次模型调用 + 一次往返，十几秒）
  let batchNotes = null;
  if (action === 'batch' && Array.isArray(cmdArgs.actions) && cmdArgs.actions.some((st) => st && st.action === 'note')) {
    batchNotes = cmdArgs.actions.filter((st) => st && st.action === 'note').map((st) => noteOp((st && st.args) || {}));
    const rest = cmdArgs.actions.filter((st) => !(st && st.action === 'note'));
    if (!rest.length) return JSON.stringify({ ok: true, action: 'batch', data: { notes: batchNotes } });
    cmdArgs.actions = rest;
  }

  // [P9] 永不结束的任务：手机掉线 / 悬浮球「已停止」「已暂停」时，不把失败丢给模型（它会空转烧 token），工具自己等手机回来
  if (opts && opts.forever) {
    const w = await waitForDevice(opts, FOREVER_WAIT_MS);
    if (w === 'stopped_by_user') return fail('用户已点停止。', 'USER_STOP', { fatal: true });
    if (w !== 'ready') {
      return fail('手机还没恢复（已等待 ' + Math.round(FOREVER_WAIT_MS / 1000) + ' 秒：' + w + '）。这是永不结束的任务，不要结束：调用 goal_wait 睡 60~300 秒再回来继续（手机一连上就能操作），并在 memo 里记下现在做到哪。', 'DEVICE_WAIT', { action });
    }
  }

  // 检查设备在线
  const devices = phoneBridge.getDevices();
  if (!devices.length) {
    return fail('没有在线的安卓设备。请确认手机已安装百里手机助手并启动了服务。', 'NO_DEVICE');
  }

  // 如果有多个设备，优先选 running 状态的
  let deviceId = null;
  if (devices.length > 1) {
    const running = devices.find(d => d.state === 'running');
    if (running) deviceId = running.id;
  }

  // 手机端悬浮球是「已停止」时，手机会拒绝所有指令：这里直接告诉 AI 怎么办，不白发一轮
  const target = phoneBridge.getDevice(deviceId);
  if (target && target.state === 'stopped') {
    return fail('手机端处于「已停止」状态，不会执行任何操作。请告诉用户：在手机悬浮球里点开菜单，点「启动」，然后你再继续。不要反复重试。', 'STOPPED', { action, fatal: true });
  }

  // 下发指令
  let sendToUser = false;
  try {
    // send:true（顶层或 args 里）= 把这张截图发到聊天里给用户看；手机端只需要 shot:true
    sendToUser = args.send === true || cmdArgs.send === true || args.send_to_user === true || cmdArgs.send_to_user === true;
    if (sendToUser) { delete cmdArgs.send; delete cmdArgs.send_to_user; cmdArgs.shot = true; }
    if (args.shot === true && cmdArgs.shot !== true) cmdArgs.shot = true;   // 顶层写的 shot:true 也带给手机
    // batch 里的 screenshot 步骤：旧版手机 App 在 batch 内截了图却不带回来（图被丢掉，模型一直看不到画面还以为成功）。
    // 这里把 batch 里的 screenshot 步骤拿掉，改成整批做完后在最后用 shot:true 截一张（顶层 shot 手机端一直支持），新旧版 App 都能收到图。
    if (action === 'batch' && Array.isArray(cmdArgs.actions) && cmdArgs.actions.some((st) => st && st.action === 'screenshot')) {
      const rest = cmdArgs.actions.filter((st) => !(st && st.action === 'screenshot'));
      cmdArgs.shot = true;
      if (rest.length) cmdArgs.actions = rest;
      else { action = 'screenshot'; delete cmdArgs.actions; }
    }
    const wantShot = action === 'screenshot' || cmdArgs.shot === true;
    const result = await phoneBridge.sendCommand(action, cmdArgs, {
      deviceId,
      timeout: timeoutFor(action, cmdArgs) + (wantShot && action !== 'screenshot' ? 15000 : 0),
    });
    trackScreen(result);
    noteResult(action, cmdArgs, result);
    if (curTaskKey && result && typeof result.shot === 'string' && result.shot && opts && opts.canSee !== false) visionShotsOnTask++;
    const okOut = { ok: true, action, data: clipScreen(takeShot(result, opts, sendToUser)) };
    if (batchNotes) okOut.notes = batchNotes;
    if (relFixed) okOut.rel_fixed = 'rel 坐标应是 0~1000（左上 0,0；右下 1000,1000），你给的是 0~1 小数，已自动 ×1000。以后直接写 0~1000 的整数。';
    const warn = softWarnings(action, cmdArgs, result);

    // ★ 新增：提取操作验证信息并注入警告
    const verifyNote = result && result.verify === 'unchanged'
      ? (result.verify_note || '点击后屏幕无变化')
      : null;
    if (verifyNote) {
      warn.push('⚠️ ' + verifyNote + '。建议：screenshot看一下当前画面，确认操作是否真的生效。如果没生效，可能是按钮被遮挡、需要先滚动、或该操作当前不可用。');
    }

    if (warn.length) okOut.warn = warn;
    if (blockedKind) okOut.abandon_note = '现在是' + KIND_NAME[blockedKind] + '：放弃当前这一单（key back / home 退出），换下一个任务，不要等用户，不要重试。';
    return JSON.stringify(memoryFields(okOut));
  } catch (e) {
    const errOut = {
      ok: false,
      action,
      error: String(e.message || e).slice(0, 500),
      code: e.code || 'EXEC_FAILED',
    };
    if (e.fatal) errOut.fatal = true;
    if (opts && opts.forever && /设备已断开|指令超时|NO_DEVICE/.test(String(e.message || '') + String(e.code || ''))) {   // [P9]
      errOut.hint = '手机可能刚掉线或卡住。这是永不结束的任务：不要结束，直接再调一次 screen（工具会先等手机重连），看清现在在哪个界面再继续；上一步动作不一定生效，别盲目重复点。';
    }
    // 手机端失败时也会带上最新屏幕 / batch 已完成的步骤：原样给模型，它不用再单独读屏就能纠正
    if (e.data && typeof e.data === 'object') {
      trackScreen(e.data);
      errOut.data = clipScreen(takeShot(e.data, opts, sendToUser));
      // ★ 新增：batch 失败时提供续做建议
      if (action === 'batch' && e.data.steps) {
        const doneCount = e.data.done || 0;
        const totalSteps = e.data.total || 0;
        errOut.resume_hint = 'batch在第' + (doneCount + 1) + '/' + totalSteps + '步失败。' +
          '前' + doneCount + '步已完成，请从失败的步骤开始重新组织后续操作。' +
          '失败时的屏幕预览已在data中。';
      }
    }
    if (blockedKind) errOut.abandon_note = '现在是' + KIND_NAME[blockedKind] + '：放弃当前这一单，换下一个任务，不要等用户。';
    return JSON.stringify(memoryFields(errOut));
  }
}

// 完整操作手册（PHONE_SYSTEM_PROMPT，约 5000 字）不再放进每次请求的工具描述里（闲聊「你好」也要白带它）：
// 每个任务里第一次调用 phone_control 时，由 attachManual() 把它附在返回里（字段 manual），长任务每 30 次再附一遍（旧的工具结果会被压缩）。
const PHONE_MANUAL_POINTER = '【必读】完整操作手册（batch 写法、按文字点击、失败处理、交截图前的核对规则等）会附在你第一次调用本工具的返回里（字段 manual）：先读完再继续，并遵守其中全部规则。最关键两条：能用 batch 就一次写完一段流程；没有真的执行过，不要说「已完成」。';
function attachManual(resultStr, state) {
  try {
    if (!state) return resultStr;
    state.phoneCalls = (state.phoneCalls || 0) + 1;
    if (state.phoneCalls !== 1 && state.phoneCalls % 30 !== 0) return resultStr;
    let o = null;
    try { o = JSON.parse(String(resultStr)); } catch (_) { o = null; }
    if (o && typeof o === 'object' && !Array.isArray(o)) { o.manual = PHONE_SYSTEM_PROMPT; return JSON.stringify(o); }
    return String(resultStr) + '\n\n【手机操控手册】' + PHONE_SYSTEM_PROMPT;
  } catch (_) { return resultStr; }
}

/**
 * 获取工具的 OpenAI function-calling 格式定义（供模型选择工具时使用）。
 * 手机操控的使用说明直接放在工具描述里，不依赖别的工具的描述。
 */
function getFunctionDef() {
  const singleActions = Object.keys(ACTION_SCHEMAS).filter(k => k !== 'batch');
  return {
    type: 'function',
    function: {
      name: TOOL_META.name,
      description: TOOL_META.description + '\n\n' + PHONE_MANUAL_POINTER,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: Object.keys(ACTION_SCHEMAS),
            description: '要执行的动作类型；一次做多步用 batch',
          },
          args: {
            type: 'object',
            description: '单个动作的参数。不同动作需要不同参数：\n' +
              Object.entries(ACTION_SCHEMAS)
                .filter(([k]) => k !== 'batch')
                .map(([k, v]) => '- ' + k + ': ' + v.desc)
                .join('\n'),
          },
          actions: {
            type: 'array',
            description: 'action=batch 时的步骤列表（最多 ' + MAX_BATCH + ' 步，顺序执行，失败即停）。每项 {action, args}，第 2 步起不要用 node 编号',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: singleActions },
                args: { type: 'object' },
              },
              required: ['action'],
            },
          },
        },
        required: ['action'],
      },
    },
  };
}

module.exports = {
  TOOL_META,
  ACTION_SCHEMAS,
  PHONE_SYSTEM_PROMPT,
  attachManual,
  MAX_BATCH,
  timeoutFor,
  validateCall,
  normalizeStep,
  takeShot,
  run,
  getFunctionDef,
  classifyScreen,
  _resetGuard() { lastScreenText = ''; blockedKind = null; shotSinceOpen = false; phoneNotes = ''; taskPageText = ''; curTaskKey = ''; visionShotsOnTask = 0; guardFiredFor = ''; resetSubmitGate(); inTask = false; taskPkg = ''; lastPkg = ''; },
  _test: { trackScreen, noteOp, submitGate, state: () => ({ curTaskKey, inTask, taskEndSeen, swipesOnTask, submitChecked, endBlocks }) },
};
