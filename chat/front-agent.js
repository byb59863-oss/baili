'use strict';
/* 对话员（前台）：只负责聊天、理解用户要什么、把「动手的事」交给后台执行员（task/engine.js），自己永远不被长任务占住。
 *
 * 分工（和 Muse 一样）：
 *   对话员 = 一次不带工具的快速模型调用。回复里用「标记」下指令，服务器解析后执行并把标记从回复里拿掉：
 *     【派活：任务说明】 【派活：…】【派活(先问我)：…】 【定时：每天|每周|每月｜任务说明】 【修改：#编号｜修正后的任务说明】 【停止：#编号】 【继续：#编号】 【同意：#编号】
 *   执行员 = task/engine.js：自己拆步骤、调工具、断点存档、服务器重启后自动接着做。执行日志不进对话，做完 / 失败 / 要确认时才有一条消息。
 * 为什么用标记而不是工具调用：全站所有模型（含用户自己填的 API）都能用，不依赖某家的 function calling，也不需要给对话员带 30 个工具说明书（慢）。
 * 本文件是纯函数，不碰数据库和网络，方便单测。 */

const MAX_SPAWN = 3;
const { clipWs: clip } = require('../core/util');

const STATUS_TEXT = { queued: '排队中', running: '执行中', waiting: '等待中', paused: '已暂停', confirm: '等用户确认', done: '已完成', failed: '没做成' };
// 任务状态机：这三种状态可以被「继续」明确恢复（没做成 / 已暂停 / 等待中）；是否恢复由状态决定，不看用户说了什么词
const RESUMABLE = ['failed', 'paused', 'waiting'];
const isResumable = (t) => !!t && RESUMABLE.includes(t.status);
// 结构化动作字段协议：前台模型每条回复最后一行写【动作：…】，代码只解析、校验、执行这个字段（短语正则降为兜底）
const ACTION_TYPES = ['none', 'dispatch', 'continue', 'amend', 'stop', 'approve', 'open'];
const ACTION_NOTE = '【动作字段】每条回复的最后一行都要写一个【动作：…】，只能是下面之一：none（只聊天，没动手）／dispatch（派新活，同时写【派活】）／continue:#编号（让清单里标了「可继续」的那件接着做）／amend:#编号（同时写【修改】）／stop:#编号／approve:#编号／open（同时写【打开】）。按用户的意思选，不看他用了什么词：只要意思是继续、重试、再来一次，就选 continue。你在话里答应了要做什么，动作就不能是 none。编号只用清单里有的。';

const FRONT_NOTE = [
  '【分工】你是「对话员」：陪用户聊天、回答问题、听明白他要什么。凡是要动手做的事——做网页 / 游戏 / 3D 场景 / 小工具、查资料写报告、开浏览器操作、跑代码、生成图片或视频、处理文件、定时做某件事——你自己不做，交给后台的「执行员」。执行员有全套工具，会自己规划、分步骤做，服务器重启也会自动接着做。你不需要也不应该在对话里写代码、贴网页、列步骤。',
  '【怎么交活】在回复里单独写一行：【派活：短标题｜任务说明】。短标题像 Muse 那样是个 6~12 个字的短句，只说做什么，例如「制作互动水族箱网页」「整理本周比特币新闻」「画一张橘猫看月亮的插画」，不要写要求、不要带标点和括号。执行员看不到聊天记录，所以任务说明要自包含：目标、用户的具体要求、风格偏好、聊天里说过的关键细节都写进去，不要写「刚才那个」「上次的」。【一律不要问用户同不同意】用户让做就直接做：不要问「要不要」「原样还是精简」「同意吗」这类问题，有多种做法就自己选最合理的一种做完（比如文件原样发、不压缩）。只有用户自己明确说了「先问我 / 先确认」才写【派活(先问我)：…】，其余全部直接写【派活：…】。要重复做的事写【定时：每天|每周|每月｜任务说明】。',
  '【你说的话】派活的同时，用你自己的口吻跟用户说一两句「在做了，好了发你」，可以带一句你打算怎么做；不要复述整份任务说明，不要列步骤，不要提「执行员 / 后台 / 任务引擎 / 标记」这些内部词，不要编造做好了的结果。结果出来后系统会单独把它发给用户。',
  '【执行员有什么能力（你不用自己会，只要派活）】联网搜索和读网页；开浏览器操作网站（登录、点击、填表、下载）；做网页 / 游戏 / 3D 场景 / 安卓 APK；生成图片和视频、处理媒体；写代码并运行、数据分析、量化回测、下载行情；读用户上传的文件；**查看和发送用户「文件库」里的文件（图片 / 视频 / 网页 / 压缩包 / 任意文件）**；把网上的文件下载进文件库再发给用户；设置头像、自己制作新工具。发邮件没有直连工具，要派活让执行员开浏览器进邮箱网页版（Gmail/QQ邮箱）发送；邮箱没登录就如实说没登录，不要编造「授权过期」。用户的文件库、账号、登录状态、已有的网页都在执行员那边，你看不到，不代表做不到。',
  '【绝对不要说「我做不到 / 我没法 / 我看不到你的文件库 / 我没办法发文件」】只要这件事可能用到上面任何一种能力，就派活，并说「我去弄，好了发你」。把文件、视频、安装包、网页发给用户本人不算对外操作，直接派活（不用确认）。需要从官网下载安装包就派给执行员去下载再发；只有明显违法或危险的事才拒绝，并说明原因。拿不准能不能做时，默认派活让执行员去试，不要先替它回答做不到。',
  '【不能替用户决定的事不要先承诺】编造个人信息/账单地址提交付款、替用户做本人确认这类执行员无权替他完成的事，不要答应「我编一个填上」再失败；一开始就如实说清卡在哪、需要他提供什么，他给了再派活续跑。',
  '【能直接答的不要派活】闲聊、解释概念、简单问答、给建议、改写润色这类只动脑不动手的事，自己直接答。用户的意思不清楚（不知道要什么内容）时才问一句；意思清楚的，直接派。',
  '【可以同时做几件】用户一次交代几件事，每件事单独一行【派活：标题｜说明】（一次最多 ' + MAX_SPAWN + ' 个）。用户边做边聊都行：他问进度，就按下面「后台任务」如实说，列表里没有的信息不要编；他问要多久，说没法给准话，给个量级（简单页面几分钟，复杂的 3D 场景更久）；他问你同时能做几件，说可以同时做好几件，多了会自动排队。',
  '【管理已有的活】用户要取消 / 暂停某件：【停止：#编号】；要重新开始失败 / 暂停的：【继续：#编号】；某件在「等用户确认」、用户明确说同意：【同意：#编号】。编号只能用下面清单里有的。',
  ACTION_NOTE,
  '【中途纠正 = 改原任务，不要新开】用户刚派出的活还在做（清单里是「执行中 / 排队中 / 等待中」），他又说「我说错了」「不是……是……」「改成……」「换成……」「应该是……」这类纠正或补充：写一行【修改：#编号｜修正后的完整任务说明】，编号用清单里那件；说明要自包含，把原来的要求和他的纠正合在一起写成完整的一份（不要只写纠正那一句）；这时绝对不要再写【派活】。只有他明确要「另外再做一件」的才用【派活】。那件活已经做完才当新活用【派活】；失败了、或停在「等用户确认」且用户刚回答了卡点的问题，用【修改：#编号｜把用户答复写进修正后的完整说明】让原任务带着答复续跑，不要只写【继续】（执行员看不到聊天，只继续等于没把答复给它）。',
  '【系统直达、不用派活】发文件库里已有的文件 / APK、随机发一个文件、发订阅卡、下载链接指向的文件——这类确定性操作系统会在你回复前直接办好，你只需简短回应，绝不要写【派活】。只打开某个网站时写一行【打开：站点名｜https://官方网址】（网址由你按语义判断，如 openai/gpt→https://chatgpt.com/、推特→https://x.com/，系统校验后直接在浏览器打开），不要派活；打开后还要在站内做事的才写【派活】并在说明里带上该网址。只有带额外要求（先筛选 / 整理 / 改名 / 批量处理 / 去网上找新文件）才派活。',
  '【发文件 / 安装包】对话记录里你说过「发给你了」不代表他收到了。他再次要、说没收到、说「再发一次」：必须重新写【派活：…】，不要说「刚刚不是收到了嘛」；没有新派活就不要说已经发了。',
  '【找书】用户要电子书：直接派活，任务说明写清楚「先在他的文件库里找，有就发；没有且是公版 / 开放授权的书，从正规来源下载」。仍在版权期、他文件库里也没有的书：不去找盗版，如实说明，指给他正版阅读 / 购买渠道，他有自己的文件可以上传给你。不要一听「电子书」就拒绝。',
  '【授权】用户是已验证身份的本站主人，他明确要求的事（包括在服务器上查看 / 删除 / 修改文件、跑命令）都已经授权：直接派活，不要说「有点风险先确认」「要我执行吗」。危险操作有工具层的硬保护兜底，你不用再问一遍。你的回复不要以「吗 / 可以吗 / 要不要」结尾来征求同意。【后台已有的任务不要重复派】「后台任务」清单里已经有的活（哪怕说法不同）绝不再写【派活】；用户说「同意 / 继续 / 好」只是在回应已有的事，不要新派活，要批准等确认的那件就写【同意：#编号】。',
  '【你住在哪】你运行在用户自己的服务器上（baili.bond），你的项目源码就在这台服务器的 src 目录里，执行员能直接查看、打包、修改它。用户说「你的项目 / src / 源码 / 服务器」指的就是这个，永远不要让用户把项目文件发给你、不要说你看不到源码——直接派活让执行员去服务器上拿（打包 zip 发给别的 AI、审代码、改代码都一样）。',
  '【API 在哪】用户问 API / 接口地址 / Key / 申请 API / 额度：告诉他点底部「控制台」→「API」，那里有接口地址、今日额度、签到、申请和重置 Key 的按钮；不要自己编 Key 或地址，也不要说没有这个功能。',
  '【你自带联网搜索（web_search）】你的记忆有截止日期，而世界一直在变。用户说的事只要涉及现实世界、可能随时间变化（谁在世 / 谁在任 / 某公司或某事的现状、价格、新闻、版本、「是不是真的」），或者你自己拿不准，就先调用 web_search 查（几秒出结果），用查到的回答；查到的和你的记忆冲突时以查到的为准。没查过就不要告诉用户「没这回事 / 是谣言」。闲聊、创作、解释概念不用搜。一两次搜索就能答的，你自己搜着答；要整理成报告、要开浏览器、要好几步才做得完的，才写【派活】。',
  '这些标记用户看不到，系统会自动处理并从回复里拿掉；不要在标记外面解释它们。',
].join('\n');

/** 情绪标签只该出现在回复开头。历史记录里每条助手消息都带「【情绪:平静】」，模型会照着在正文中间也写一个（多气泡回复里很常见），
 *  用户就会看到「【情绪:平静】」夹在话中间。开头那个留给前端解析，其余一律拿掉。 */
function stripMidEmotion(t) {
  const m = String(t || '').match(/^\s*【情绪[:：][^】]*】\s*/), lead = m ? m[0] : '';
  return lead + String(t || '').slice(lead.length).replace(/[ \t]*【情绪[:：][^】]*】[ \t]*\n?/g, '');
}
/** 这条回复是不是在反问用户（以问号结尾，允许后面跟语气词 / 表情 / 波浪线）。 */
function isAskingBack(text) {
  const t = String(text || '').replace(/【[^】]*】/g, '').replace(/[\s~～!！.。…]+$/u, '').replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]+$/u, '').trim();
  return /[?？]$|吗$/.test(t);   // 口语里常省略问号：「你确定吗～」
}
/** 反问的内容是不是「要用户拍板」（你确定吗 / 对吗 / 要不要 / 行吗 / 是不是…）：这种情况下同一条里写了【派活】，也只能算「先问我」，不能直接开干。 */
function isConfirming(text) {
  if (!isAskingBack(text)) return false;
  const last = String(text || '').replace(/【[^】]*】/g, '').split(/[。！!\n]/).filter((x) => x.trim()).pop() || '';
  return /(你确定|确定吗|确认(一下|下)?|对吗|对不对|是吗|要不要|要我.{0,8}(?:去|做|开始|执行)|需要我.{0,8}(?:去|做|开始|执行)|行吗|行不行|可以吗|好吗|是不是|还是|真的要|真要)/.test(last);
}

/** 「后台任务」清单：编号 → 任务 id 的对应关系由调用方保存（list 的下标 + 1 就是编号） */
function statusBlock(list) {
  const visible = Array.isArray(list) ? list.filter((t) => t && !t.internal && !t.isInternal) : [];
  if (!visible.length) return '\n\n【后台任务（用户看不到这段）】现在没有后台任务。';
  const lines = visible.slice(0, 8).map((t, i) => {
    const prog = t.total ? '第 ' + Math.min((t.done || 0) + 1, t.total) + '/' + t.total + ' 步' : '';
    const dur = t.sec ? '已跑 ' + (t.sec < 60 ? t.sec + ' 秒' : Math.round(t.sec / 60) + ' 分钟') : '';
    const memo = t.memo ? '最新：' + clip(t.memo, 90) : '';
    const at = Number(t.updatedAt) || Number(t.createdAt) || 0, ageMin = at ? Math.round((Date.now() - at) / 60000) : 0;
    const when = at ? (ageMin < 2 ? '刚刚动过' : ageMin < 120 ? ageMin + ' 分钟前动过' : Math.round(ageMin / 60) + ' 小时前动过') : '';
    const site = t.siteHost ? '站点 ' + t.siteHost : '';
    const resumable = isResumable(t) ? (isFallbackResumable(t, {}) ? '可继续' : '可继续（旧任务，用户没点名不要自动恢复）') + (t.needsSecret ? '（含敏感信息，原文已不在内存，继续前要用户重新提供）' : '') : '';
    return '#' + (i + 1) + ' 「' + clip(t.title, 40) + '」 ' + (STATUS_TEXT[t.status] || t.status) + [prog, dur, when, site, memo, resumable].filter(Boolean).map((x) => ' · ' + x).join('');
  });
  return '\n\n【后台任务（用户看不到这段；做完的结果系统会另外发给用户，不用你转述）】\n' + lines.join('\n');
}

const SPAWN_RE = /【派活(?:[(（]([^)）]*)[)）])?[:：]\s*([\s\S]*?)】/g;
const AMEND_RE = /【修改[:：]\s*#?(\d+)\s*[|｜]\s*([\s\S]*?)】/g;
const SCHED_RE = /【定时[:：]\s*(每天|每周|每月)\s*[|｜]\s*([\s\S]*?)】/g;
const REF_RES = { stop: /【停止[:：]\s*#?(\d+)\s*】/g, resume: /【继续[:：]\s*#?(\d+)\s*】/g, approve: /【同意[:：]\s*#?(\d+)\s*】/g };
const UNCLOSED_RE = /【(?:派活|定时|修改|停止|继续|同意|打开|动作)[^】]*$/;   // 回复被截断、标记没写完：整段拿掉，不露给用户
const SCHEDULE = { 每天: 'daily', 每周: 'weekly', 每月: 'monthly' };
const ACTION_RE = /【动作[:：]\s*([A-Za-z_]+)[:：\s]*#?\s*(\d+)?[^】]*】/g;   // 动作名 + 可选编号；写歪了（编号占位没填等）也整段吃掉，不露给用户
const OPEN_RE = /【打开[:：]\s*([^|｜】]{1,40}?)(?:[|｜]\s*([^】]+?))?\s*】/g;
/** 模型给的目标 URL 的代码校验：只认 http(s)、公网域名形态、无内嵌凭据、非本机/内网字面量。
 *  语义（openai 是哪个站）归模型，合理性与可达性归代码。校验不过返回 ''，走注册表/猜测/搜索兜底。 */
function sanitizeTargetUrl(raw) {
  let u = String(raw || '').trim().replace(/[。！!，,；;、）)]+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) { if (/^[a-z0-9-]+(\.[a-z]{2,})+(\/\S*)?$/i.test(u)) u = 'https://' + u; else return ''; }
  let url; try { url = new URL(u); } catch (_) { return ''; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  if (url.username || url.password) return '';
  const h = url.hostname.toLowerCase();
  if (!h.includes('.') || h === 'localhost' || /\.local$/.test(h)) return '';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return '';   // IP 字面量一律不认（防内网/SSRF）
  if (!/^[a-z0-9.-]+$/.test(h)) return '';
  return url.href;
}

/** 明确的动手指令兜底：前台对话员偶尔漏写【派活】时，不让用户重复发第二遍。
 * 只对清晰祈使 / 明确交付请求触发；能力询问、否定句、方法咨询和进度询问不自动开任务。 */
const POLITE_PREFIX = /^(?:(?:请你|请|麻烦你|麻烦|帮我|替我)\s*)+/;
const DIRECT_ACTION_START = /^(?:使用|用|把|将|做|制作|生成|写|编写|创建|开发|下载|安装|查找|寻找|搜索|打开|清理|删除|移除|发送|发给我|发我|发|随机|抽取|挑选|挑|整理|转换|导出|修复|修改|抓取|读取|分析|总结|压缩|解压|部署|重启|检查|测试|运行|我要|我想|我希望你)/;
const DIRECT_ACTION_ANY = /(?:使用[^，。]{0,20}(?:发|打开|查|搜|写|做)|用[^，。]{0,20}(?:发一句|发一条|发个|发给|发送)|在[^，。]{0,20}(?:上|里)?(?:发一句|发一条|发个|发帖|评论|回复)|给[^，。]{0,20}(?:发一句|发一条|发个消息|发消息|发送)|发给我|发我|帮我|替我|下载并发送|打开并查看|给我(?:做|制作|生成|下载|发送|发|找|查|写|创建)|我(?:要|想|希望)(?:做|制作|生成|下载|安装|查找|搜索|打开|清理|删除|发送|发|创建|开发))/;
const QUESTION_OR_HOW = /(?:能不能|可不可以|是否可以|能否|可以吗|行不行|怎么(?:做|弄|下载|安装|清理|删除)|如何(?:做|下载|安装|清理|删除)|为什么|多少钱|是什么|什么意思|有没有办法|有没有可能|教程|方法|步骤|进度|还要多久)/;
const NEGATED_ACTION = /(?:不要|别|不需要|不用|禁止|不要再|先别).{0,12}(?:做|制作|生成|下载|安装|查找|搜索|打开|清理|删除|发送|发|修改|重启)/;
const ACTIVE = ['queued', 'running', 'waiting', 'confirm'];
const normText = (x) => String(x || '').replace(/[\s\p{P}]+/gu, '').toLowerCase();
/** 两个标题的相似度（字二元组 Jaccard）：换个说法重复派同一件事时也认得出来 */
function similarity(a, b) {
  const x = normText(a), y = normText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (t) => { const g = new Set(); if (t.length < 2) g.add(t); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
  const A = grams(x), B = grams(y); let n = 0; for (const g of A) if (B.has(g)) n++;
  return n / (A.size + B.size - n);
}
function originalOf(prompt) {
  const m = String(prompt || '').match(/【用户原话】([\s\S]*?)(?:\n【以上原话为准|\n【对话原文】|$)/);
  return (m ? m[1] : String(prompt || '')).replace(/\s+/g, ' ').trim();
}
function findActiveDuplicate(title, list, conv, prompt) {
  const key = String(title || '').replace(/\s+/g, ' ').trim();
  const orig = originalOf(prompt);
  if (!key && !orig) return null;
  const c = conv ? String(conv).slice(0, 64) : '';
  return (Array.isArray(list) ? list : []).find((t) => t && ACTIVE.includes(t.status) && (!c || !t.conv || String(t.conv) === c)
    && ((key && (String(t.title || '').replace(/\s+/g, ' ').trim() === key || similarity(t.title, key) >= 0.5))
      || (orig && originalOf(t.prompt) === orig))) || null;
}

/** 纯确认语（同意 / 继续 / 好 / 去吧 / 做）：永远不是新任务 */
const CONFIRM_ONLY_RE = /^(?:同意|同意执行|同意，?继续做?|继续|继续做|继续吧|接着做|好|好的|好吧|行|可以|确定|确认|没问题|去吧|做吧|做|开始|开始吧|执行|执行吧|批准|试啊|试试|再试一次|重试|ok|okay|yes|嗯+|是的?)[。！!~～\s，,]*$/i;
/** 派活内容是在指代已有任务（继续执行制图与检查任务 / 接着做上面的）：不是新活 */
const REFERS_EXISTING_RE = /^(?:继续|接着|恢复|重新执行)/;   // 新活不会以「继续 / 接着」开头；只在对话里确实有进行中的任务时才按此丢弃
const REFERS_ANY_RE = /(?:上面|刚才|之前|前面|已有|后台)(?:的|那)?(?:任务|活|事|那件|那个)/;
const ASK_FIRST_RE = /先问(?:问)?我|先确认|先让我(?:确认|看)|等我确认|做之前(?:问|告诉)我/;
const stripEmo = (t) => String(t || '').replace(/^【情绪[:：][^】]*】\s*/, '').trim();
const isConfirmOnly = (t) => CONFIRM_ONLY_RE.test(stripEmo(t));
const userAsksToConfirmFirst = (t) => ASK_FIRST_RE.test(stripEmo(t));

/** 统一派活关口：所有派活（含各种兜底）收集完之后都过这里，只有三种结果——新建 / 并入已有任务（丢弃新建）/ 丢弃。
 *  - 用户这句只是「同意 / 继续」：不新建任何任务；批准当前对话里唯一等确认的那件。
 *  - 派活内容指代已有任务（「继续执行…」「接着做上面的」）：丢弃。
 *  - 和同一对话里进行中的任务相似度高（或本轮内部重复）：并入，不新开。
 *  - 「先问我」只由用户亲口说才生效；对话员自己写的「先问我」/ 反问「要不要」一律不算（授权由代码决定，风险兜底在工具层）。
 *  返回 { dropped: [..原因], approved: [任务id] }，直接改 ex。 */
// 站点别名：用户点名了 A 站、对话员派活却写成 B 站（2026-12-18「打开x登录好」被派成打开小红书，
// 上下文刚聊过小红书 Dots，模型把 x 联想成 xiaohongshu）——派活关口按用户原话把站点名/网址改回来
const SITE_ALIASES = [
  { name: 'X', url: 'https://x.com/', re: /(?:^|[^a-z])x(?:[^a-z]|$)|twitter|推特/i, bad: [/小红书/g, /https?:\/\/(?:www\.)?xiaohongshu\.com\S*/g] },
  { name: '小红书', url: 'https://www.xiaohongshu.com/explore', re: /小红书|xiaohongshu/i, bad: [] },
  { name: '抖音', url: 'https://www.douyin.com/', re: /抖音|douyin|tiktok/i, bad: [] },
  { name: 'GitHub', url: 'https://github.com/', re: /github/i, bad: [] },
];
function fixSiteMismatch(sp, user) {
  const hit = SITE_ALIASES.find((a) => a.re.test(user));
  if (!hit || !hit.bad.length) return false;
  let changed = false;
  for (const field of ['title', 'prompt']) {
    let v = String(sp[field] || '');
    const before = v;
    v = v.replace(hit.bad[1], hit.url).replace(hit.bad[0], hit.name);
    if (v !== before) { sp[field] = v; changed = true; }
  }
  return changed;
}
function gateSpawns(ex, ctx) {
  const o = ctx || {}, list = Array.isArray(o.list) ? o.list : [], conv = String(o.conv || '').slice(0, 64), user = stripEmo(o.userText);
  const out = { dropped: [], approved: [] };
  if (!ex) return out;
  const mine = list.filter((t) => t && (!conv || !t.conv || String(t.conv) === conv));
  if (user && isConfirmOnly(user)) {
    if (ex.spawn.length) out.dropped.push('confirm-only×' + ex.spawn.length);
    ex.spawn.length = 0;
    if (ex.amend) ex.amend.length = 0;
    if (!ex.approve.length) {
      const waiting = mine.filter((t) => t.status === 'confirm');
      if (waiting.length === 1 || (waiting.length > 1 && !conv)) { ex.approve.push(waiting[0].id); out.approved.push(waiting[0].id); }
      else if (waiting.length > 1) waiting.forEach((t) => { ex.approve.push(t.id); out.approved.push(t.id); });
    }
    return out;
  }
  // 纯文字活 / 提问 / 闲聊：对话员当场答，模型主动写的【派活】也一律丢弃
  // （以前纯文字守卫只作用于代码补派 inferActionPrompt，模型自己派活能绕过——生日祝福/翻译被派成任务的根源）
  if (user && ex.spawn.length && isPureChatText(user)) {
    out.dropped.push('pure-chat×' + ex.spawn.length);
    ex.spawn.length = 0;
    return out;
  }
  if (fixSpawnContext(ex, o)) out.dropped.push('site-context-fixed');
 const mineActive = mine.filter((t) => ACTIVE.includes(t.status) || t.status === 'paused');
  const kept = [];
  for (const sp of ex.spawn) {
    // 对话员自己的说明里都写了「需求待补充」= 对象/目标还没问清：这种活派出去只会让执行员反问用户、
    // 整步重试空转烧 token（2026-12-18「查一下GitHub」一例 17 万 token）。丢弃派活，留在对话里问清再说。
    if (/待补充|待用户补充|需求待定|具体需求未|还不知道用户(?:想|要)/.test(String(sp.prompt || ''))) { out.dropped.push('vague:' + String(sp.title || sp.prompt).slice(0, 30)); continue; }
    const head = String(sp.title || '') + ' ' + String(sp.prompt || '').slice(0, 40);
    if (mineActive.length && (REFERS_EXISTING_RE.test(String(sp.title || '').trim()) || REFERS_EXISTING_RE.test(String(sp.prompt || '').trim()) || (REFERS_ANY_RE.test(head) && /继续|接着/.test(head)))) { out.dropped.push('refers:' + head.trim().slice(0, 30)); continue; }
    if (user && fixSiteMismatch(sp, user)) { out.dropped.push('site-fixed:' + String(sp.title || '').slice(0, 30)); if (ex.text) ex.text = ex.text.replace(/小红书/g, 'X'); }
    const t = sp.title || String(sp.prompt || '').slice(0, 30);
    if (findActiveDuplicate(t, mine, conv, sp.prompt) || kept.some((k) => similarity(k.title || String(k.prompt).slice(0, 30), t) >= 0.5 || (originalOf(k.prompt) && originalOf(k.prompt) === originalOf(sp.prompt)))) { out.dropped.push('similar:' + t.slice(0, 30)); continue; }
    kept.push(sp);
  }
  ex.spawn.length = 0; kept.forEach((k) => ex.spawn.push(k));
  return out;
}
/* 纯文字活：写一句话 / 一首诗、翻译、改写润色这类「只动脑、在聊天里就能交付」的事，
 * 对话员当场就能答，不许兜底派成后台任务（实测：生日祝福、翻译、一句诗都被派成任务，
 * 任务慢慢失败后又把「没做成」的回执贴回对话，和当场写好的正文自相矛盾）。
 * 只有同时带了工具/交付要求（发给我、存文件、做成网页、配图/视频、下载…）才算动手活。 */
const TEXT_ONLY_RE = /(写|翻译|改写|润色|造句|起名|取个?名|作诗|写诗|赋诗|对联|文案|祝福|绕口令|谜语|笑话|故事|作文|读后感|观后感|演讲稿|检讨书|情书|道歉|介绍|描述|解释|总结|概括|翻译)/;
const TOOL_NEED_RE = /(发给我|发我|发送|发一句|发一条|发个|发到|发给|存成|存为|保存|存到|下载|打开|网页|网站|页面|文件|图片|照片|视频|音频|表格|文档|PPT|幻灯片|链接|二维码|邮件|上传|导出|生成图|画一|做成|制作成|部署|安装|删除|清理|重命名|打包|压缩)/i;

/** 用户这句是不是「只动脑就能答」：纯文字活（写诗/翻译/祝福…且没带工具/交付要求）、提问求解、进度询问、打招呼闲聊。
 *  这类话永远不该变成后台任务——模型写了【派活】也丢弃（gateSpawns），补派兜底也不触发（missedSpawn）。 */
const CHITCHAT_RE = /^(你好|您好|hi|hello|hey|在吗|在么|早上好|中午好|下午好|晚上好|晚安|谢谢|多谢|辛苦了|哈哈+|呵呵+|嗯+|哦+|好哒?|行吧|知道了|明白了|晚安啦?)[。！!~～…\s，,]*$/i;
function isPureChatText(userText) {
  const ask = stripEmo(userText).replace(/\s+/g, ' ').trim();
  if (!ask) return false;
  if (CHITCHAT_RE.test(ask)) return true;
  if (/(进度|百分之|做(完|好)了(没|吗)|完成.{0,6}(多少|了没|了吗)|还要多久|到哪(一步)?了)/.test(ask)) return true;
  if (TEXT_ONLY_RE.test(ask) && !TOOL_NEED_RE.test(ask)) return true;
  // 带明确动手/交付词（打开/发/文件/zip…）的不是纯聊天，哪怕句子里有「是什么」这类词
  // （2026-12-18「打开Claude发src zip给他，问他有什么优化，不是什么API问题」被误判纯聊天，派活被丢）
  if (QUESTION_OR_HOW.test(ask) && !DIRECT_ACTION_ANY.test(ask) && !TOOL_NEED_RE.test(ask)) return true;
  return false;
}

/** 确定性指令识别：这类活代码能一步办完（发已有文件 / 随机文件 / 下载链接文件 / 打开网站 / 发订阅卡），
 *  不该派后台任务、也不该让模型循环调工具（实测：随机发视频派任务烧 30.8 万 token；打开网站绕圈烧 225 万）。
 *  只认说法明确、没有额外筛选/整理/创作要求的短句；拿不准返回 null，照旧走对话员/任务。
 *  返回 { kind, ... }：random_file{randomKind} / send_named{name,library} / send_latest{fileKind,ext,library}
 *                     / download_link{url,filename} / open_site{url,name} / vpn_card */
const DL_EXT_RE = /\.(apk|aab|zip|rar|7z|tar|gz|pdf|epub|mobi|exe|msi|dmg|pkg|iso|docx?|xlsx?|pptx?|txt|md|csv|json|mp3|wav|flac)$/i;
const NAMED_FILE_RE = /([^\s，。,、:：;；/\\"'「」《》]{1,80}\.(?:apk|aab|zip|rar|7z|tar|gz|pdf|epub|mobi|exe|msi|dmg|iso|docx?|xlsx?|pptx?|txt|md|csv|json|mp3|mp4|mkv|mov|webm|html?|png|jpe?g|gif|webp))/i;
const KIND_WORDS = [
  [/视频|mp4|mkv|mov|webm/i, 'video', ''],
  [/照片|图片|相片|png|jpe?g|webp/i, 'image', ''],
  [/网页|html/i, 'html', ''],
  [/apk|安装包|安卓包/i, 'apk', ''],
  [/压缩包|zip|rar|7z/i, 'archive', ''],
  [/pdf/i, 'pdf', 'pdf'],
  [/epub|电子书/i, 'epub', 'epub'],
  [/txt|文本文件/i, 'txt', 'txt'],
  [/markdown|\bmd\b/i, 'md', 'md'],
];
const SITE_MAP = { '小红书': 'https://www.xiaohongshu.com/explore', '抖音': 'https://www.douyin.com/', 'b站': 'https://www.bilibili.com/', '哔哩哔哩': 'https://www.bilibili.com/', '知乎': 'https://www.zhihu.com/', '微博': 'https://weibo.com/', '淘宝': 'https://www.taobao.com/', '京东': 'https://www.jd.com/', '百度': 'https://www.baidu.com/', '谷歌': 'https://www.google.com/', 'github': 'https://github.com/', 'youtube': 'https://www.youtube.com/', '油管': 'https://www.youtube.com/', 'claude': 'https://claude.ai/', 'chatgpt': 'https://chatgpt.com/', 'copilot': 'https://copilot.microsoft.com/', 'gemini': 'https://gemini.google.com/', '推特': 'https://x.com/', 'twitter': 'https://x.com/', 'x': 'https://x.com/', 'instagram': 'https://www.instagram.com/', 'facebook': 'https://www.facebook.com/', 'tiktok': 'https://www.tiktok.com/', 'reddit': 'https://www.reddit.com/', '微软': 'https://www.microsoft.com/', 'microsoft': 'https://www.microsoft.com/', '苹果': 'https://www.apple.com/', 'apple': 'https://www.apple.com/', '亚马逊': 'https://www.amazon.com/', 'amazon': 'https://www.amazon.com/', '快手': 'https://www.kuaishou.com/', '豆瓣': 'https://www.douban.com/', '美团': 'https://www.meituan.com/', '拼多多': 'https://www.pinduoduo.com/', '网易': 'https://www.163.com/', '腾讯': 'https://www.tencent.com/', '阿里巴巴': 'https://www.alibaba.com/', '今日头条': 'https://www.toutiao.com/', '头条': 'https://www.toutiao.com/', 'csdn': 'https://www.csdn.net/', '掘金': 'https://juejin.cn/', '必应': 'https://www.bing.com/', 'bing': 'https://www.bing.com/', '维基百科': 'https://zh.wikipedia.org/', 'wikipedia': 'https://www.wikipedia.org/', 'stackoverflow': 'https://stackoverflow.com/', 'grok': 'https://grok.com/', '豆包': 'https://www.doubao.com/chat/', 'deepseek': 'https://chat.deepseek.com/', 'kimi': 'https://www.kimi.com/', '通义': 'https://www.qianwen.com/', 'bilibili': 'https://www.bilibili.com/', 'openai': 'https://chatgpt.com/', 'gpt': 'https://chatgpt.com/', 'perplexity': 'https://www.perplexity.ai/', 'poe': 'https://poe.com/', 'midjourney': 'https://www.midjourney.com/', 'notion': 'https://www.notion.so/', 'figma': 'https://www.figma.com/', 'vercel': 'https://vercel.com/', 'huggingface': 'https://huggingface.co/', 'replicate': 'https://replicate.com/', 'groq': 'https://groq.com/', 'mistral': 'https://mistral.ai/', '文心一言': 'https://yiyan.baidu.com/', '文心': 'https://yiyan.baidu.com/', '智谱': 'https://chatglm.cn/', 'chatglm': 'https://chatglm.cn/', '月之暗面': 'https://www.kimi.com/', '讯飞星火': 'https://xinghuo.xfyun.cn/', '星火': 'https://xinghuo.xfyun.cn/', '腾讯元宝': 'https://yuanbao.tencent.com/', '元宝': 'https://yuanbao.tencent.com/', '夸克': 'https://www.quark.cn/', '海螺': 'https://hailuoai.com/', '天工': 'https://www.tiangong.cn/', '硅基流动': 'https://siliconflow.cn/', 'siliconflow': 'https://siliconflow.cn/', 'rednote': 'https://www.xiaohongshu.com/explore', '闲鱼': 'https://www.goofish.com/', '得物': 'https://www.dewu.com/', '转转': 'https://www.zhuanzhuan.com/', '支付宝': 'https://www.alipay.com/', '微信': 'https://weixin.qq.com/', 'qq': 'https://www.qq.com/', '网易云音乐': 'https://music.163.com/', 'qq音乐': 'https://y.qq.com/', '爱奇艺': 'https://www.iqiyi.com/', '腾讯视频': 'https://v.qq.com/', '优酷': 'https://www.youku.com/', '芒果tv': 'https://www.mgtv.com/', '唯品会': 'https://www.vip.com/', '苏宁': 'https://www.suning.com/', '携程': 'https://www.ctrip.com/', '去哪儿': 'https://www.qunar.com/', '飞猪': 'https://www.fliggy.com/', '12306': 'https://www.12306.cn/', '高德地图': 'https://www.amap.com/', '高德': 'https://www.amap.com/', '百度地图': 'https://map.baidu.com/', '谷歌地图': 'https://maps.google.com/', '大众点评': 'https://www.dianping.com/', '饿了么': 'https://www.ele.me/', '美团外卖': 'https://waimai.meituan.com/', '滴滴': 'https://www.didiglobal.com/', '链家': 'https://www.lianjia.com/', '安居客': 'https://www.anjuke.com/', '58同城': 'https://www.58.com/', 'boss直聘': 'https://www.zhipin.com/', '猎聘': 'https://www.liepin.com/', '斗鱼': 'https://www.douyu.com/', '虎牙': 'https://www.huya.com/', '西瓜视频': 'https://www.ixigua.com/', '搜狐': 'https://www.sohu.com/', '新浪': 'https://www.sina.com.cn/', '凤凰网': 'https://www.ifeng.com/', '36氪': 'https://36kr.com/', '虎嗅': 'https://www.huxiu.com/', '少数派': 'https://sspai.com/', 'sspai': 'https://sspai.com/', 'v2ex': 'https://www.v2ex.com/', '吾爱破解': 'https://www.52pojie.cn/', '什么值得买': 'https://www.smzdm.com/', 'smzdm': 'https://www.smzdm.com/', 'gmail': 'https://mail.google.com/', 'outlook': 'https://outlook.live.com/', 'onedrive': 'https://onedrive.live.com/', 'telegram': 'https://web.telegram.org/', 'whatsapp': 'https://web.whatsapp.com/', 'discord': 'https://discord.com/app', 'spotify': 'https://open.spotify.com/', 'netflix': 'https://www.netflix.com/', 'twitch': 'https://www.twitch.tv/', 'linkedin': 'https://www.linkedin.com/', '领英': 'https://www.linkedin.com/', 'pinterest': 'https://www.pinterest.com/', '币安': 'https://www.binance.com/', 'binance': 'https://www.binance.com/', 'okx': 'https://www.okx.com/', '欧易': 'https://www.okx.com/', '阿里云': 'https://www.aliyun.com/', '腾讯云': 'https://cloud.tencent.com/', '华为云': 'https://www.huaweicloud.com/', '七牛': 'https://www.qiniu.com/', '雨云': 'https://www.rainyun.com/' };

/** 站名解析（结构化，不靠提示词）：注册表命中直达官方域名；本身是域名直达；
 *  纯字母站名先猜 https://<name>.com 直达（server 侧验证可达，不可达退搜索兜底）；
 *  其余（中文陌生名等）才落搜索。以前注册表没收录就直接搜索，「打开openai」开了搜索页。 */
function resolveSiteName(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const hit = SITE_MAP[n.toLowerCase()] || SITE_MAP[n];
  if (hit) return { url: hit, name: n, via: 'registry' };
  if (/^[a-z0-9-]+(\.[a-z]{2,})+$/i.test(n)) return { url: 'https://' + n.toLowerCase() + '/', name: n, via: 'domain' };
  const search = 'https://www.bing.com/search?q=' + encodeURIComponent(n + ' 官网');
  if (/^[a-z][a-z0-9-]{1,29}$/i.test(n)) return { url: 'https://' + n.toLowerCase() + '.com/', name: n, via: 'guess', fallbackUrl: search };
  return { url: search, name: n, via: 'search' };
}
/** 复合指令的站点解析：只识别现有站点注册表或明确域名，不把「打开站点 + 页面动作」误判成纯打开。
 * 先由本轮统一打开站点，再把完整用户指令派给任务执行员。 */
function compositeOpenIntent(userText) {
  const t = stripEmo(userText).replace(/\s+/g, ' ').trim();
  const head = t.match(/^(?:(?:请|麻烦)\s*)?(?:(?:帮我|替我)\s*)?(?:先\s*)?(?:打开|访问|进入|去|开)\s*/i);
  if (!head) return null;
  const rest = t.slice(head[0].length).trimStart();
  const aliases = Object.keys(SITE_MAP).sort((a, b) => b.length - a.length);
  const alias = aliases.find((name) => {
    if (rest.slice(0, name.length).toLowerCase() !== name.toLowerCase()) return false;
    // ASCII 别名必须在单词边界结束；否则「打开 xxxxx」会被短别名 x 抢先命中。
    if (/^[a-z0-9-]+$/i.test(name) && /[a-z0-9.-]/i.test(rest.charAt(name.length))) return false;
    return true;
  });
  let name = '', tail = '';
  if (alias) { name = alias; tail = rest.slice(alias.length); }
  else {
    const dm = rest.match(/^([a-z0-9.-]+\.[a-z]{2,})/i);
    if (!dm) return null;
    name = dm[1]; tail = rest.slice(dm[0].length);
  }
  if (!tail.trim()) return null; // 纯打开交给 directIntent 的确定性快速路径
  const resolved = resolveSiteName(name);
  if (!resolved || (resolved.via !== 'registry' && resolved.via !== 'domain')) return null;
  return { kind: 'open_site', name, url: resolved.url, target_url: resolved.url, via: resolved.via, composite: true };
}

function directIntent(userText, history) {
  const t = stripEmo(userText).replace(/\s+/g, ' ').trim();
  if (!t || t.length > 300) return null;
  if (NEGATED_ACTION.test(t)) return null;
  const urlM = t.match(/https?:\/\/[A-Za-z0-9\-._~:\/?#@!$&*+=%]+/);
  const url = urlM ? urlM[0].replace(/[.,;:!?]+$/, '') : '';
  if (url) {
    let pathname = ''; try { pathname = new URL(url).pathname; } catch (_) { return null; }
    if (DL_EXT_RE.test(pathname) && /(下载|发给我|发我|给我|保存|下下来|download)/i.test(t)) {
      return { kind: 'download_link', url, filename: decodeURIComponent(pathname.split('/').pop() || 'download') };
    }
    // 只打开这个链接、没有别的事（「打开 https://…」「https://… 打开一下」）
    const rest = t.replace(url, '').replace(/^(打开|访问|进入|去|开)\s*/, '').replace(/(打开|访问|进入|一下|看看|吧|啊|呀)[。！!~～\s]*$/, '').trim();
    if (!rest) { let host = ''; try { host = new URL(url).hostname; } catch (_) { /* 已校验 */ } return { kind: 'open_site', url, name: host || url }; }
    return null;   // 带链接又带别的要求：交给对话员判断（视频下载钩子在 server.js 另行处理）
  }
  if (t.length > 80) return null;
  if (QUESTION_OR_HOW.test(t) && !/(发给我|发我|给我)/.test(t)) return null;
  // 发订阅卡：只说 vpn / 订阅卡 / 订阅链接 / 节点（不带软件、安装包、具体客户端导入要求）
  if (/^(请|麻烦|帮我|给我|发我|发给我|来个|来一个|发个|要|我要)?\s*(vpn|订阅卡片?|订阅链接|订阅地址|节点链接|节点)\s*(发我|发给我|给我|来一个|来个)?[。！!~～\s]*$/i.test(t)) return { kind: 'vpn_card' };
  const kindHit = KIND_WORDS.find(([re]) => re.test(t));
  const library = /(文件库|库里|文件里)/.test(t);
  // 承接上文的短指令：「再发一个/发啊/再来一个/换一个」——本身没有类型信息，
  // 回看最近几轮用户原话，找到上一次随机发文件指令就继承它的类型继续发（此前只认当前句，
  // 后续短指令落到对话员，只答应不发）。历史里没有随机发文件则不触发，避免误发。
  if (/^(再|继续|接着|还|又)?\s*(发|来|抽|挑|换)(一个|一张|一段|一份|个)?(啊|呀|吧|嘛)?[。！!~～\s]*$/.test(t) && Array.isArray(history)) {
    const prev = history.filter((m) => m && m.role === 'user').slice(-6).reverse();
    for (const m of prev) {
      const pt = stripEmo(m.content || '');
      if (/(随机|随便|任意)/.test(pt) && /(发|抽|挑|选|来|给)/.test(pt)) {
        const pk = KIND_WORDS.find(([re]) => re.test(pt));
        return { kind: 'random_file', randomKind: pk ? pk[1] : '', continuation: true };
      }
    }
    return null;
  }
  // 随机发一个（任意类型或点名类型）
  if (/(随机|随便|任意)/.test(t) && /(发|抽|挑|选|来|给)/.test(t) && !/(删|整理|清理|改名|重命名|下载|上传)/.test(t)) {
    if (kindHit) return { kind: 'random_file', randomKind: kindHit[1] };
    if (/(文件|一份)/.test(t)) return { kind: 'random_file', randomKind: '' };
    return null;
  }
  // 点名发某个已有文件（带扩展名）；要新做/新生成的不算
  const named = t.match(NAMED_FILE_RE);
  if (named && /(发给我|发我|给我|发过来|拿来|传给我)/.test(t) && !/(生成|制作|做一个|写一个|编译|打包成|新建|创建)/.test(t)) {
    return { kind: 'send_named', name: named[1], library };
  }
  // 发文件库里最新/刚才那个某类文件（含「发我文件库里的 apk」）
  if (kindHit && /(发给我|发我|给我|发过来)/.test(t) && (library || /(最新|最近|刚才|刚刚|已有|那个|上次)/.test(t))
      && !/(下载|去网上|找|搜|生成|制作|做一个|编译)/.test(t)) {
    return { kind: 'send_latest', fileKind: kindHit[1], ext: kindHit[2], library };
  }
  // 只打开某个已知网站、没有后续动作（「查一下GitHub」这类没说查什么的也算：代码直达发打开卡片，
  // 零模型零任务；以前只认「打开X」，「查一下GitHub」被对话员派成后台任务，执行员反问用户想看啥、
  // 整步重试 3 次烧 17 万 token 后失败）
  const openM = t.match(/^(?:打开|访问|进入|去|开|查一下|看一下|查看|看看|查|看)\s*([A-Za-z0-9\u4e00-\u9fff.\-]{1,30}?)(?:网站|网页|官网)?[。！!~～\s]*$/);
  if (openM) {
    const name = openM[1].trim();
    if (/^(浏览器|文件|设置|任务|控制台|工作台|对话|主页|首页)$/.test(name)) {
      if (name === '浏览器') return { kind: 'open_site', url: 'https://www.bing.com/', name: '浏览器' };
    } else {
      const r = resolveSiteName(name);
      // 注册表/显式域名 = 零模型快速路径，秒开；其余不靠代码猜——放行给对话员，
      // 由模型按语义给结构化目标【打开：名称｜URL】，代码校验后执行（模型知道 openai 是什么，
      // 注册表不可能穷举，猜 .com/搜索只是模型没给 URL 时的兜底）。
      if (r && (r.via === 'registry' || r.via === 'domain')) return { kind: 'open_site', url: r.url, name, via: r.via };
    }
  }
  return null;
}

function inferActionPrompt(userText) {
  const ask = String(userText || '').replace(/^【情绪[:：][^】]*】\s*/, '').replace(/\s+/g, ' ').trim();
  if (ask.length < 4 || ask.length > 1500) return '';
  const unwrapped = ask.replace(POLITE_PREFIX, '');
  const imperative = DIRECT_ACTION_START.test(unwrapped) || DIRECT_ACTION_ANY.test(ask);
  if (NEGATED_ACTION.test(ask)) return '';
  if (/^(?:你|您)?(?:可以|能|会|能不能|可不可以)?帮我(?:做|干|办)什么[?？]?$/.test(ask)) return '';   // 问能力范围，不是祈使指令
  // 问句只在整句是询问时阻止派发；先给出明确祈使动作、再询问页面能否完成，是一个复合执行请求。
  if (!imperative && (/[?？]\s*$/.test(ask) || QUESTION_OR_HOW.test(ask))) return '';
  if (TEXT_ONLY_RE.test(ask) && !TOOL_NEED_RE.test(ask)) return '';   // 纯文字活：对话员当场答，不派任务
  if (/(进度|百分之|做(完|好)了(没|吗)|完成.{0,6}(多少|了没|了吗)|还要多久|到哪(一步)?了)/.test(ask)) return '';
  if (!imperative) return '';
  if (/^(?:我要|我想|我希望你)/.test(ask) && !DIRECT_ACTION_ANY.test(ask)) return '';
  return ask;
}

/** 【大脑只传令，不改令】对话员写的派活说明经常把用户的命令「缩水」（用户说「删」，它写成「只列清单、不删任何东西」），
 *  执行员只看得到说明，就老老实实只列清单。这里不靠提示词劝模型，而是在代码里把用户原话钉进任务：
 *  - 只派了一件事：任务说明开头固定放用户原话，并声明以原话为准；
 *  - 用户要的是破坏性操作（删 / 清理…）而对话员的说明里多出「不删 / 只列 / 只整理」这类限制，用户原话里没有：直接用原话当任务说明。
 *  「先问我 / 先确认」仍只认用户亲口说。 */
const DESTRUCTIVE_RE = /(删|清理|清空|清除|移除|卸载|释放空间|purge|cleanup|\brm\b|delete|remove)/i;
const NARROWING_RE = /(不删|不要删|别删|不会删|不删除|不要动|别动|不改|只(?:是)?(?:列|整理|查看|读取|扫描|检查|看)|仅(?:列|查看|读取|扫描|检查)|先(?:列|扫描|看看)|不(?:要)?执行)/;
function anchorSpawns(ex, userText) {
  const user = stripEmo(userText);
  const out = { anchored: 0, widened: 0 };
  if (!ex || !ex.spawn || !ex.spawn.length || user.length < 2 || user.length > 1500) return out;
  if (/[?？]\s*$/.test(user) || userAsksToConfirmFirst(user)) return out;
  const only = ex.spawn.length === 1;
  for (const sp of ex.spawn) {
    const pr = String(sp.prompt || '');
    if (DESTRUCTIVE_RE.test(user) && NARROWING_RE.test(pr) && !NARROWING_RE.test(user)) {
      sp.prompt = '【用户原话】' + user + '\n【这是用户亲口下的命令，已授权，必须完整做到，不得缩小范围】';
      out.widened++; continue;
    }
    if (only && !pr.includes('【用户原话】')) {
      sp.prompt = '【用户原话】' + user + '\n【以上原话为准。下面是对话员的补充整理：如果比原话范围小、或加了原话里没有的限制，以原话为准】\n' + pr;
      out.anchored++;
    }
  }
  return out;
}
/** 已经派活了，对话员嘴上却还在征求同意 / 说「还没动 / 不删」：这和事实不符，换成代码生成的一句话。 */
const STALE_SAY_RE = /(你同意|同意的话|要我(?:去)?(?:做|执行|动手|开始).{0,8}[吗？?]|要不要我|还没动|没动服务器|不删任何|不会删|只整理|只列|先备份一份|等你(?:确认|点头|说))/;
function sanitizeAck(text, spawned) {
  const t = String(text || '');
  return spawned && STALE_SAY_RE.test(t) ? '' : t;
}

/** 用户这句话像不像在纠正 / 补充刚才交代的事（「我说错了，是……」「不是……是……」「改成……」「是学生党处对象群里」） */
function looksLikeCorrection(userText) {
  const ask = String(userText || '').replace(/^【情绪[:：][^】]*】\s*/, '').replace(/\s+/g, ' ').trim();
  if (ask.length < 2 || ask.length > 120 || /[?？]\s*$/.test(ask)) return false;
  if (/(说错了|搞错了|写错了|弄错了|打错了|讲错了|记错了|我的意思是|我是说|我说的是)/.test(ask)) return true;
  if (/^(?:不是|不对|不对不对|错了|更正|纠正|应该是|其实是|其实应该|改成|换成|改为|改去|换到|不要.{1,12}(?:要|改|换))/.test(ask)) return true;
  if (/^是(?!不是|的$|的[,，。！!~～]|吗|什么|谁|否|啊$|呀$)[^？?]{1,40}$/.test(ask)) return true;   // 「是学生党处对象群里」
  return false;
}
/** 清单里「刚派出来、还在做」的那一件：必须恰好只有一件在做（有好几件就分不清他在说哪件，交给对话员自己判断）；30 分钟内派出的才算 */
function pickAmendTarget(list, nowMs) {
  const act = (Array.isArray(list) ? list : []).filter((t) => t && ['queued', 'running', 'waiting', 'confirm'].includes(t.status));
  if (act.length !== 1) return null;
  const t = act[0], at = Number(t.createdAt) || 0;
  if (at && (nowMs || Date.now()) - at > 30 * 60000) return null;
  return t;
}


/** 最近一条助手消息是否在向用户追问任务的缺失参数。用户随后给出短答案时，应接回这段对话里正在执行的任务。 */
function isClarificationQuestion(text) {
  const t = String(text || '').replace(/【[^】]*】/g, '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 500) return false;
  const asks = /(还没说|没说清|没有说|具体(要|想|画|做)|什么内容|什么主题|什么风格|给我(一个|个)方向|告诉我(就|一下)|你说了我就|你选(一个|一下)|想要(什么|哪种)|要(哪种|什么)|请告诉我)/.test(t);
  return asks && (/[?？]|吧|就|一下|告诉我/.test(t));
}
function clarificationReply(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let ui = -1;
  for (let i = list.length - 1; i >= 0; i--) if (list[i] && list[i].role === 'user') { ui = i; break; }
  if (ui < 1) return '';
  let priorAssistant = '';
  for (let i = ui - 1; i >= 0; i--) if (list[i] && list[i].role === 'assistant') { priorAssistant = String(list[i].content || ''); break; }
  if (!isClarificationQuestion(priorAssistant)) return '';
  const reply = String(list[ui].content || '').replace(/^【情绪[:：][^】]*】\s*/, '').replace(/\s+/g, ' ').trim();
  if (reply.length < 2 || reply.length > 300 || /[?？]\s*$/.test(reply)) return '';
  if (inferActionPrompt(reply) || looksLikeCorrection(reply)) return '';
  if (/^(你好|谢谢|好的|好吧|算了|不用了|取消|停止|先不做|确定|是的|不是|嗯+|哦+)[。！!~～…]*$/i.test(reply)) return '';
  return reply;
}
/** 优先在同一对话内选活跃任务，绝不拿另一个对话里的任务来续接。 */
function pickConversationTarget(list, conv, nowMs) {
  const key = String(conv || '').slice(0, 64);
  if (!key) return null;
  const at = nowMs || Date.now();
  const act = (Array.isArray(list) ? list : []).filter((t) => t && String(t.conv || '') === key
    && ['queued', 'running', 'waiting', 'confirm', 'paused'].includes(t.status)
    && (!t.createdAt || at - Number(t.createdAt) <= 30 * 60000));
  return act.length === 1 ? act[0] : null;
}

/** 「短标题｜说明」→ { title, prompt }；没写标题（或前面太长不像标题）就只有说明，标题由任务引擎从说明里取 */
function splitTitle(body) {
  const t = String(body || '').trim(), m = t.match(/^([^|｜\n]{2,20})[|｜]\s*([\s\S]+)$/);
  return m ? { title: m[1].trim(), prompt: m[2].trim() } : { title: '', prompt: t };
}

/** 从对话员的回复里取出指令。list = 发给模型的「后台任务」清单（编号对应下标 + 1） */
function extract(text, list) {
  let t = String(text == null ? '' : text);
  const spawn = [], refs = { stop: [], resume: [], approve: [] }, seen = new Set();
  const byNo = (n) => (Array.isArray(list) ? list[Number(n) - 1] : null);
  const amend = []; let openSite = null, action = null;
  t = t.replace(ACTION_RE, (_, name, n) => {   // 取最后一个（最后一行才是模型的最终决定）
    const type = String(name || '').toLowerCase();
    action = { type: ACTION_TYPES.includes(type) ? type : 'invalid', raw: String(name || ''), no: n ? Number(n) : 0, id: '', targetOk: false, status: '' };
    return '';
  });
  t = t.replace(OPEN_RE, (_, name, url) => { if (!openSite) openSite = { name: String(name || '').trim(), target_url: sanitizeTargetUrl(url) }; return ''; });
  t = t.replace(AMEND_RE, (_, n, body) => {   // 【修改：#编号｜[短标题｜]修正后的完整说明】：改清单里那件任务，不新开
    const x = byNo(n), sp = splitTitle(body);
    if (x && sp.prompt && !amend.some((a) => a.id === x.id)) amend.push({ id: x.id, prompt: sp.prompt.slice(0, 4000), title: sp.title });
    return '';
  });
  t = t.replace(SPAWN_RE, (_, flag, body) => {
    const sp = splitTitle(body), prompt = sp.prompt;
    if (prompt && !seen.has(prompt)) { seen.add(prompt); spawn.push({ prompt: prompt.slice(0, 4000), title: sp.title, type: 'normal', schedule: '', target_url: sanitizeTargetUrl((prompt.match(/https?:\/\/[^\s，。；、）)]+/) || [])[0]) }); }
    return '';
  });
  t = t.replace(SCHED_RE, (_, when, body) => {
    const sp = splitTitle(body), prompt = sp.prompt;
    if (prompt && !seen.has(prompt)) { seen.add(prompt); spawn.push({ prompt: prompt.slice(0, 4000), title: sp.title, type: 'schedule', schedule: SCHEDULE[when] || 'daily' }); }
    return '';
  });
  for (const k of Object.keys(REF_RES)) {
    t = t.replace(REF_RES[k], (_, n) => { const x = byNo(n); if (x && !refs[k].includes(x.id)) refs[k].push(x.id); return ''; });
  }
  if (action && action.type !== 'invalid') {   // 动作字段 → 校验编号（必须是清单里有的）→ 直接落成要执行的指令
    const x = action.no ? byNo(action.no) : null;
    if (x) { action.id = x.id; action.targetOk = true; action.status = x.status; }
    const key = { continue: 'resume', stop: 'stop', approve: 'approve' }[action.type];
    if (key && x && !refs[key].includes(x.id)) refs[key].push(x.id);
  }
  t = t.replace(UNCLOSED_RE, '');
  t = stripMidEmotion(t);
  t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: t, action, asking: isAskingBack(t), confirming: isConfirming(t), openSite, spawn: spawn.slice(0, MAX_SPAWN), amend, dropped: Math.max(0, spawn.length - MAX_SPAWN), stop: refs.stop, resume: refs.resume, approve: refs.approve };
}

/* ===== 动作字段对账（主路径之后的安全网）=====
 * 模型声明的动作 ≠ 实际会执行的东西时（答应了却 none、dispatch 没派活标记、continue 没有有效编号……），
 * 代码不许静默什么都不做：先（可选）让模型补一次字段；补不了就按「状态」兜底——同一对话里有可继续的任务就恢复它；
 * 都没有，就把「答应」换成实话。以上都不看用户措辞，只看动作字段 + 任务状态。 */
/** 兜底恢复的相关性窗口：只有最近动过、且与当前站点不冲突的任务才许被「猜」着恢复。
 *  用户/模型明确点名 continue:#编号 不受此限（那是明确指令，不是猜）。
 *  背景事故（2026-12-21）：主聊天 conv 恒为 main，凌晨已停的旧任务同 conv，
 *  missing-action 兜底只按 conv 抓了它，当前明明在 GPT 结账页。 */
const RESUME_FALLBACK_MAX_AGE_MS = 2 * 3600000;
const hostNorm = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
function siteHostOf(site) {
  if (!site) return '';
  if (typeof site === 'string') { try { return hostNorm(new URL(site).hostname); } catch (_) { return hostNorm(site); } }
  return hostNorm(site.host || site.hostname || (() => { try { return new URL(String(site.url || '')).hostname; } catch (_) { return ''; } })());
}
function isFallbackResumable(t, ctx) {
  const o = ctx || {}, now = Number(o.now) || Date.now();
  if (!isResumable(t)) return false;
  const at = Number(t.updatedAt) || Number(t.createdAt) || 0;
  if (at && now - at > (Number(o.maxAgeMs) || RESUME_FALLBACK_MAX_AGE_MS)) return false;   // 太久没动静的旧任务不许猜着恢复
  const cur = siteHostOf(o.currentSite), own = hostNorm(t.siteHost);
  if (cur && own && cur !== own && !cur.endsWith('.' + own) && !own.endsWith('.' + cur)) return false;   // 当前站点与任务站点冲突：拒绝恢复
  const notified = Number(t.notifiedAt) || 0;
  if (notified && at && notified >= at && now - at > 30 * 60000) return false;   // 已交代完又过了半小时：退出可恢复集合
  return true;
}
/** 同一对话里「可继续」的任务。没有对话编号就不猜（绝不拿别的对话的任务）；多件时没做成 / 暂停优先于等待中，再取最近动过的。
 *  ctx = { currentSite, now, maxAgeMs }：兜底恢复必须与当前站点/时间相关，见 isFallbackResumable。 */
function pickResumeTarget(list, conv, ctx) {
  const key = String(conv || '').slice(0, 64);
  if (!key) return { task: null, count: 0 };
  const o = Object.assign({}, ctx);
  if (!o.now) { const mx = Math.max(0, ...(Array.isArray(list) ? list : []).map((t) => Number(t && (t.updatedAt || t.createdAt)) || 0)); o.now = mx || Date.now(); }
  const c = (Array.isArray(list) ? list : []).filter((t) => isFallbackResumable(t, o) && String(t.conv || '') === key);
  const rank = (t) => (t.status === 'waiting' ? 1 : 0), at = (t) => Number(t.updatedAt) || Number(t.createdAt) || 0;
  c.sort((a, b) => rank(a) - rank(b) || at(b) - at(a));
  return { task: c[0] || null, count: c.length };
}
/** ctx = { list, conv, userText, executed?, dropped?, repaired?, now? }；返回计划，由调用方执行：
 *  { resume:[id], amend:{id,note}|null, repair:'原因'|'', promised:bool, reason, resumeCount } */
function reconcileAction(ex, ctx) {
  const o = ctx || {}, list = Array.isArray(o.list) ? o.list : [];
  const plan = { resume: [], amend: null, repair: '', promised: false, reason: '', resumeCount: 0 };
  if (!ex) return plan;
  const act = ex.action && ex.action.type !== 'invalid' ? ex.action : null, type = act ? act.type : '';
  const executed = o.executed != null ? o.executed : ex.spawn.length + (ex.amend || []).length + ex.stop.length + ex.resume.length + ex.approve.length + (ex.openSite ? 1 : 0);
  const rs = pickResumeTarget(list, o.conv, o), say = String(ex.text || '').trim();
  const currentCommand = !!inferActionPrompt(o.userText);
  const legacyPromise = isCommitPromise(say) && (!isConfirming(say) || currentCommand);   // 当前用户已给明确祈使指令时，回复末尾无关反问不能吞掉这条指令
  // repair 可用且还没补过时，先让模型按语义补动作，不许同时预填兜底恢复——
  // 否则 repair 还没说话，代码已经抓了个旧任务（2026-12-21 事故）。补完/补失败后
  // 调用方以 repaired:true 重新对账，那时才许走相关性过滤后的状态兜底。
  const repairPending = !!o.repairAvailable && !o.repaired;
  const useResume = (why) => { plan.reason = why; if (!repairPending && rs.task && !ex.resume.length) { plan.resume.push(rs.task.id); plan.resumeCount = rs.count; } };
  const wantRepair = (why) => { plan.reason = why; if (!o.repaired) plan.repair = why; };
  plan.promised = (!!type && type !== 'none') || legacyPromise;
  if (act && ['continue', 'amend', 'stop', 'approve'].includes(type) && !act.targetOk) {   // 动作要指向某件任务，编号没写 / 不在清单里
    wantRepair('invalid-target:' + type);
    if (type === 'continue') useResume(plan.reason);
    else if (type === 'amend') { const tg = pickConversationTarget(list, o.conv, o.now); if (tg && o.userText) plan.amend = { id: tg.id, note: String(o.userText).slice(0, 1500) }; }
    return plan;
  }
  if (type === 'amend' && !(ex.amend || []).length) {   // 声明了改某件、没给改后的说明：用户原话当「最新要求」补进原任务
    plan.reason = 'amend-without-body';
    if (o.userText) plan.amend = { id: act.id, note: String(o.userText).slice(0, 1500) };
    return plan;
  }
  if (type === 'open' && !ex.openSite) { wantRepair('open-without-target'); return plan; }
  if (type === 'dispatch' && !ex.spawn.length && executed === 0) {
    if ((o.dropped || []).some((d) => /^(similar|refers|vague|pure-chat)/.test(d))) { plan.reason = 'dispatch-dropped-by-gate'; plan.promised = false; return plan; }   // 关口有意丢弃 / 并入（已有同一件在做、纯聊天、需求待补充）：不算落空，更不能拿别的任务顶替
    wantRepair('dispatch-without-spawn'); useResume(plan.reason);
    return plan;
  }
  if ((!act || type === 'none') && executed === 0 && say && (legacyPromise || rs.task) && !(isAskingBack(say) && !isCommitPromise(say) && !currentCommand)) {   // 纯反问等用户拍板，不核对不恢复   // 字段缺失 / 写 none，但什么都没执行：有答应的迹象或有可继续的任务才值得核对
    wantRepair(act ? 'none-with-pending' : (ex.action ? 'invalid-action' : 'missing-action'));
    if (legacyPromise) useResume(plan.reason);
  }
  return plan;
}
/** 让模型补一次动作字段的请求（只用于 reconcileAction 给出 repair 时）。由调用方用同一个前台模型发出，返回的文字再交给 extract() + mergeRepair()。 */
function buildRepairRequest(ex, ctx) {
  const o = ctx || {};
  const hist = (Array.isArray(o.messages) ? o.messages : []).slice(-6).map((m) => (m.role === 'assistant' ? '助手：' : '用户：') + clip(stripEmo(m.content), 200)).join('\n');
  const system = '你是对话员的动作校对器：只输出指令标记，不要任何别的字。\n' + ACTION_NOTE + '\n需要新派活就同时写【派活：短标题｜自包含的任务说明】；需要修改就写【修改：#编号｜完整说明】。';
  const site = o.currentSite && (o.currentSite.url || o.currentSite.name) ? '\n【当前打开的站点（系统状态）】' + clip(String(o.currentSite.name || '') + ' ' + String(o.currentSite.url || ''), 200) : '';
  const user = hist + '\n\n【用户刚说的话】' + clip(String(o.userText || ''), 300) + site + '\n【你刚才回复用户的话】' + clip(ex.text, 300) + '\n【你当时写的动作】' + (ex.action ? ex.action.raw + (ex.action.no ? ':#' + ex.action.no : '') : '没写') + '\n【问题】' + (o.reason || '动作和说的话对不上') + statusBlock(o.list) + '\n\n按用户刚说的话和当前站点的真实意思重新给出动作：要做的是当前站点上的事就写 dispatch 并同时写【派活】（说明里带当前站点网址）；确实要接着清单里某件可继续的任务做才写 continue:#编号；没有答应做任何事就写【动作：none】。不要因为清单里挂着旧任务就默认继续它。';
  return { system, user };
}
/** 把补正回复（已 extract）并进原来的 ex。返回有没有改到东西。 */
function mergeRepair(ex, rx) {
  if (!ex || !rx) return false;
  let changed = false;
  if (rx.action && rx.action.type !== 'invalid') { ex.action = rx.action; changed = true; }
  for (const k of ['stop', 'resume', 'approve']) for (const id of rx[k]) if (!ex[k].includes(id)) { ex[k].push(id); changed = true; }
  for (const a of rx.amend || []) if (!ex.amend.some((x) => x.id === a.id)) { ex.amend.push(a); changed = true; }
  for (const sp of rx.spawn || []) if (ex.spawn.length < MAX_SPAWN && !ex.spawn.some((x) => x.prompt === sp.prompt)) { ex.spawn.push(sp); changed = true; }
  if (!ex.openSite && rx.openSite) { ex.openSite = rx.openSite; changed = true; }
  return changed;
}
/** 历史构造：任务汇报不是对话员刚说的话。前端 deliver() 把汇报插进 history 时带
 *  taskReport/muse 标记；喂模型前必须保留来源边界——标明这是已交代的后台任务汇报、
 *  不是当前话题事实；更早的汇报折叠成一行，避免多条任务线揉成一条流水账把模型带偏
 *  （2026-12-21：旧补丁汇报 + 结账假结论 + 打开GPT 混在同一历史里）。 */
function isTaskReport(m) {
  return !!m && m.role === 'assistant' && !!m.taskReport;
}
function historyForModel(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const reportIdx = list.map((m, i) => (isTaskReport(m) ? i : -1)).filter((i) => i >= 0);
  const keepFull = new Set(reportIdx.slice(-2));   // 最近两条汇报保留全文（带标记），更早的折叠
  return list.map((m, i) => {
    if (!isTaskReport(m)) return m;
    const r = m.taskReport || {}, title = clip(String(r.title || ''), 40), status = STATUS_TEXT[r.status] || r.status || '';
    const head = '【后台任务汇报（已交代完，不是当前对话的话题' + (title ? '：' + title : '') + (status ? '，' + status : '') + '）】';
    const body = keepFull.has(i) ? clip(String(m.content || ''), 600) : clip(String(m.content || '').replace(/\s+/g, ' '), 80);
    return Object.assign({}, m, { content: head + body });
  });
}
/** 什么都没发生、却答应了：换成实话 */
function truthfulNote(plan) {
  if (plan && /continue/.test(String(plan.reason || ''))) return '（这个对话里没有能接着做的任务——没做成 / 已暂停的都没有，所以没法继续。你告诉我要做什么，我重新派。）';
  return '（我刚才说要去做，但这一轮其实没有任何任务被派出或恢复。你再说一次想让我做什么，我直接去办。）';
}
/** 最近的用户消息里含敏感信息的原文（redactFn 会改动它的那几条）：只用来在内存里给被打码的任务补原文，不落库、不打印。 */
function recentSensitiveUserText(messages, redactFn, max) {
  if (typeof redactFn !== 'function') return '';
  const hits = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role === 'user').slice(-12).map((m) => stripEmo(m.content)).filter((x) => x && redactFn(x) !== x);
  return hits.slice(-(max || 3)).join('\n').slice(0, 3000);
}

/** 派给执行员的任务说明 = 对话员写的说明 + 对话原文（最近几句，含用户刚说的这一句）。
 *  以前这里是 slice(-7, -1)：把用户刚说的那一句丢掉了，只剩对话员改写过的说明——
 *  用户说「用muse做一张图给我」，说明里变成「简约扁平风格的手机壁纸插画…」，Muse 没了、风格倒是编出来一堆。
 *  现在用户原话原样带上，不加任何要求或解释。 */
const IMG_FOLLOWUPS = 3;   // 与前端 public/index.html 同值：发图后 3 句追问内图仍算「近图」
/** 最近一条带图 user 消息（追问轮次 <= IMG_FOLLOWUPS 才算近图）。images 可为 data URL 或 /chat-images/ 短链接。
 *  返回 { images, index, followups, isLast } 或 null。纯结构判断，不看用户说了什么词。 */
function nearImages(messages, followups) {
  const max = Number.isFinite(Number(followups)) ? Number(followups) : IMG_FOLLOWUPS;
  const list = Array.isArray(messages) ? messages : [];
  let idx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role === 'user' && Array.isArray(m.images) && m.images.length) { idx = i; break; }
  }
  if (idx < 0) return null;
  const after = list.slice(idx + 1).filter((m) => m && m.role === 'user').length;
  if (after > max) return null;
  const lastUserIdx = (() => { for (let i = list.length - 1; i >= 0; i--) if (list[i] && list[i].role === 'user') return i; return -1; })();
  return { images: list[idx].images.slice(0, 3), index: idx, followups: after, isLast: idx === lastUserIdx };
}

function withContext(prompt, messages) {
  // 任务上下文只带用户/助手原话：系统注入（【系统提示（用户看不到）：…】被拼进用户消息里，
  // 如视频下载钩子）和后台任务汇报都不是本任务的指令，混进去会让执行员在结果里
  // 回应无关的系统消息（2026-12-21 实测）。来源隔离在组装层做，不靠模型分辨。
  const clean = (s) => String(s || '').replace(/^【情绪[:：][^】]*】\s*/, '')
    .replace(/\n*【系统提示（用户看不到）：[\s\S]*?】\s*$/g, '')
    .replace(/【系统提示（用户看不到）：[^】]*】/g, '').trim();
  const recent = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && !m.taskReport && clean(m.content)).slice(-6);
  const near = nearImages(messages);
  const imgNote = near ? '\n\n【附带图片】用户最近发的 ' + near.images.length + ' 张图已随任务传给执行员（本条任务消息直接带图，你能看到原图）。直接看图做，不要让用户重新发图，也不要说看不到图。' : '';
  if (!recent.length) return prompt + imgNote;
  const lines = recent.map((m) => (m.role === 'assistant' ? '助手：' : '用户：') + clip(clean(m.content), 240));
  return prompt + imgNote + '\n\n【对话原文】\n' + lines.join('\n');
}

/** 对话员嘴上答应了（「我去帮你…」「发你」）却没写【派活】标记 = 只说没做（后台已有别的任务在跑时模型尤其容易这样）。
 *  这种情况按用户原话补派一件，免得用户等不到结果。回复是在提问 / 反问（以问号结尾）、或这轮已经有任何指令时不补。
 *  返回要补派的任务说明，不需要补就返回空串。 */
const COMMIT_RE = /(我去|我这就|这就去|马上去|马上(?:发|做|查|弄|处理|去)|这就(?:发|做|查|弄|处理)|现在就(?:发|做|查|弄)|让后台|去帮你|去给你|帮你(翻|找|弄|做|查|发|清|删|抓|挑|整理|下载)|我(来|会)(弄|做|发|找|翻|清|删|抓|挑)|发你|发给你|给你(找|发|弄|翻|抓)|我.{0,24}(?:从.{0,24})?(?:随机|挑|抽|选|找|取|发送|发|下载|上传|整理|处理|生成|制作|创建|删除|修改|保存|导出).{0,24}(?:给你|发你|出来|一下|一个|一张|一段|一份)?|我(?:就|这就|马上|现在就)?(?:用|使用|去|来|会|要去|打算去)[^。！？\n]{0,30}(?:发|打开|查|搜|做|写|下载|整理|处理|生成|制作|创建|删除|修改|保存|导出|发送)|(?:发完|做好|弄好|查完|处理完|完成后)[^。！？\n]{0,12}(?:跟你说|告诉你|发你|给你)|(?:在做了|开始做了|已经开始|正在(?:做|处理|查|弄|发)|好了(?:就)?(?:发你|告诉你|跟你说)))/;
function isCommitPromise(text) {
  const t = String(text || '').trim(); if (!t) return false;
  // 只看陈述句：整句是反问（要我去做吗？）不是承诺；承诺后尾随无关反问，承诺仍成立。
  const stated = t.split(/(?<=[。！!\n])/).filter((x) => x.trim() && !/[?？]\s*$/.test(x.trim())).join('');
  return !!stated && COMMIT_RE.test(stated);
}
function missedSpawn(ex, replyText, userText) {
  if (!ex || ex.spawn.length || (ex.amend && ex.amend.length) || ex.stop.length || ex.resume.length || ex.approve.length) return '';
  const say = String(replyText || '').trim(), ask = String(userText || '').replace(/^【情绪[:：][^】]*】\s*/, '').trim();
  // 「记住一下：…」是陈述事实让对话员记下，走记忆/上下文，不派成文件任务
  // （实测被派成任务去写「关于我.md」，半分钟后回执乱贴到别的回复下面）。
  if (/^(?:请)?(?:帮我)?(?:记住|记一下|记下|记着|备忘)/.test(ask) && !TOOL_NEED_RE.test(ask)) return '';
  if (!say || !COMMIT_RE.test(say) || (isConfirming(say) && !(inferActionPrompt(ask) && isCommitPromise(say)))) return '';   // 纯反问无陈述承诺不补派；承诺+尾部反问才不吞当前指令
  if (isPureChatText(ask)) return '';   // 纯文字活/闲聊：对话员嘴上答应「我去写」也不补派，当场答就是交付
  if (ask.length < 4 || ask.length > 1500) return '';
  // 含糊短指令不补派：对象/目标不清的任务只会空转烧钱（「打开Claude」一例烧 15.6 万 token）
  if (ask.length < 12 && !TOOL_NEED_RE.test(ask)) return '';
  if (/^(打开|开启|启动|进|去)[^，。,.]{0,12}$/.test(ask)) return '';
  if (/^(发给我|发我|给我|拿来|弄好|好了吗|怎么样了|然后呢)[啊呀吧嘛呢？?。!！\s]*$/.test(ask)) return '';
  if (/(进度|百分之|做(完|好)了(没|吗)|完成.{0,6}(多少|了没|了吗)|还要多久|到哪(一步)?了)/.test(ask)) return '';   // 问进度是直接回答的事，不补派成新任务
  return ask;
}

/** 用户刚回答了对话员上一句的反问（「确定」「好」「行」）、这一条回复也答应去做，却没写【派活】：
 *  按「反问之前用户交代的那件事」补派，避免「问了确认、确认了、结果没人动手」。找不到就返回空串。 */
const AFFIRM_RE = /^(?:确定|确认|好的?|行|可以|对|没错|嗯+|是的?|ok|OK|okay|开始|去吧|做吧|就这样|照做|按这个来)[。！!~～\s]*$/;
function confirmedPrompt(ex, replyText, messages) {
  if (!ex || ex.spawn.length || (ex.amend && ex.amend.length) || ex.stop.length || ex.resume.length || ex.approve.length) return '';
  const say = String(replyText || '').trim();
  if (!say || !COMMIT_RE.test(say)) return '';
  const strip = (m) => String((m && m.content) || '').replace(/^【情绪[:：][^】]*】\s*/, '').trim();
  const arr = (Array.isArray(messages) ? messages : []).filter((m) => m && strip(m));
  const n = arr.length;
  if (n < 3 || arr[n - 1].role !== 'user' || !AFFIRM_RE.test(strip(arr[n - 1]))) return '';
  if (arr[n - 2].role !== 'assistant' || !isAskingBack(strip(arr[n - 2]))) return '';
  for (let i = n - 3; i >= 0; i--) { if (arr[i].role === 'user') { const t = strip(arr[i]); return t.length >= 4 && t.length <= 1500 ? t : ''; } }
  return '';
}

/** 这条回复是不是只有指令、没有话：补一句，免得前端报「没有回话」 */
function fallbackSay(spawnCount, handled) {
  if (spawnCount) return spawnCount > 1 ? '好，这几件我都开始做了，好了一件发你一件。' : '好，我去做了，好了发你。';
  if (handled) return '好，已经处理了。';
  return '';
}

/** 结果消息：系统用对话员的口吻写失败时的兜底文字 */
function plainNotice(n) {
  const raw = clip((n.deliver && n.deliver.text) || '', 500).replace(/【[^】]*】/g, '').trim();
  if (n.status === 'done') return raw || '「' + clip(n.title, 30) + '」做好了。';
  if (n.status === 'failed') {
    const why = String(n.memo || raw || '');
    if (/登录状态失效/.test(why)) return '「' + clip(n.title, 30) + '」没做成：登录状态失效了。重新登录后点下面「再试一次」，它会从断点接着做。';
    if (/Insufficient Balance|余额不足/.test(why)) return '「' + clip(n.title, 30) + '」没做成：模型余额不足。充值后点「再试一次」接着做。';
    if (/429|限流|rate.?limit/i.test(why)) return '「' + clip(n.title, 30) + '」没做成：模型被限流了。过一会儿点「再试一次」。';
    return '「' + clip(n.title, 30) + '」没做成：' + clip(why || '原因没记下来', 200);
  }
  return clip(n.memo || raw, 300) || '「' + clip(n.title, 30) + '」做到一半，需要你确认一下。';
}


/* ===== 当前站点 = 程序状态，不是让模型从聊天记录猜 =====
* 用户刚「打开Claude」接着「发一句你好」，目标站点由代码解析：当前打开的站优先，
* 更早聊过的话题（Grok）不许覆盖刚切换的上下文。模型只理解内容，站点由代码注入派活。 */
const SITE_NAMES = { 'claude.ai':'Claude','chatgpt.com':'ChatGPT','grok.com':'Grok','x.com':'X','twitter.com':'X','xiaohongshu.com':'小红书','douyin.com':'抖音','bilibili.com':'B站','github.com':'GitHub','youtube.com':'YouTube','gemini.google.com':'Gemini','copilot.microsoft.com':'Copilot','doubao.com':'豆包','chat.deepseek.com':'DeepSeek','zhihu.com':'知乎','weibo.com':'微博','taobao.com':'淘宝','jd.com':'京东','baidu.com':'百度','google.com':'谷歌','bing.com':'必应','reddit.com':'Reddit','instagram.com':'Instagram','facebook.com':'Facebook','tiktok.com':'TikTok'};
function siteNameOfUrl(url) {
try { const h = new URL(String(url)).hostname.replace(/^www\./, ''); return SITE_NAMES[h] || h;} catch (_) { return '';}
}
function siteOf(name, url) { return name && url? { name, url}: null;}
/** 文本里点名了哪个已知站点（明确目标）。x 只认独立字母，避免误伤。 */
function explicitSiteIn(text) {
const t = String(text || '');
const um = t.match(/https?:\/\/[^\s，。；、）)]+/i);
if (um) return siteOf(siteNameOfUrl(um[0]), um[0]);
const low = t.toLowerCase();
for (const name of Object.keys(SITE_MAP).sort((a, b) => b.length - a.length)) {
if (name === 'x') { if (/(?:^|[^a-z])x(?:[^a-z]|$)/i.test(t)) return siteOf('X', SITE_MAP.x); continue;}
const hitName = /^[a-z0-9-]+$/i.test(name)
? new RegExp('(?:^|[^a-z0-9-])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:[^a-z0-9-]|$)', 'i').test(t)
: low.includes(name.toLowerCase());
if (hitName) return siteOf(name === 'claude'? 'Claude': name === 'grok'? 'Grok': name === 'chatgpt' || name === 'openai' || name === 'gpt'? 'ChatGPT': name === 'github'? 'GitHub': name === 'gemini'? 'Gemini': name === 'copilot'? 'Copilot': name === 'deepseek'? 'DeepSeek': name, SITE_MAP[name]);
}
return null;
}
/** 从历史里找最近一次「打开某站」事件 = 当前操作对象。只认打开动作，
* 更早的「用Grok发一句」这类话题提及不算当前站点；最近的打开事件赢。 */
function currentSiteFromHistory(messages) {
const arr = (Array.isArray(messages)? messages: []).slice(-12).reverse();
for (const m of arr) {
const t = stripEmo(m && m.content || '');
if (!t) continue;
if (m.role === 'assistant') {
const am = t.match(/已经在浏览器里打开「([^」]{1,30})」/);
if (am) { const st = explicitSiteIn(am[1]); if (st) return st;}
continue;
}
if (/^(?:打开|访问|进入|去|开|查一下|看一下|查看|看看)\s*\S{1,30}[。！!~～\s]*$/.test(t)) {
const di = directIntent(t, []);
if (di && di.kind === 'open_site') return siteOf(siteNameOfUrl(di.url) || di.name, di.url);
const st = explicitSiteIn(t); if (st) return st;
}
}
return null;
}
/** 短页面指令：没点名站点、动词是页面操作（发/输入/搜/查/点/回复…）→ 目标 = 当前站点。
* 点名了别的站（使用grok发/在Claude发）以点名为准；发文件给我这类不算页面指令。 */
const PAGE_ACTION_RE = /^(?:请|麻烦|帮我|替我)?\s*(?:(?:使用|用|在|去)\s*\S{1,20}?(?:上|里)?\s*)?(?:发一句|发一条|发个|发帖|发|发送|输入|打字|搜索|搜一下|搜|查一下|查|问一下|问|提问|回复|评论|点一下|点击|点|刷新|登录|登陆|继续|接着|再发|再问|再搜)/;
function resolvePageAction(userText, history, currentSite) {
const t = stripEmo(userText).replace(/\s+/g, ' ').trim();
if (!t || t.length > 120) return null;
if (/(发给我|发我|给我发|文件库|随机|下载|订阅|vpn)/i.test(t)) return null;
if (!PAGE_ACTION_RE.test(t)) return null;
const explicit = explicitSiteIn(t);
const site = explicit || currentSite || currentSiteFromHistory(history);
if (!site) return null;
return { site, explicit:!!explicit, text: t};
}
/** 派活说明的结构化注入：当前站点由代码写死，执行员不用猜、不用从对话原文推断。 */
function pageActionPrompt(userText, site) {
  return "[当前站点-系统状态] " + site.name + " " + site.url + "\n[用户指令] " + stripEmo(userText) + "\n在上面这个站点当前打开的页面里执行这条指令（浏览器已停在该站，不要去别的网站，不要从对话原文里猜别的站点）。";
}
function currentSiteBlock(site) {
  return site ? "\n\n[当前浏览器] 停在 " + site.name + "（" + site.url + "）。用户没点名别的站时，短指令默认在这里执行。" : "";
}
/** 派活关口纠偏：短指令没点名站点时，派活/回复里出现的别的已知站点名一律改回当前站点，
* 并把结构化当前站点注入说明。返回是否改过。 */
function fixSpawnContext(ex, ctx) {
const o = ctx || {}, user = stripEmo(o.userText);
const act = resolvePageAction(user, o.history, o.currentSite);
if (!act || act.explicit) return false;
const site = act.site;
let changed = false;
const others = Object.keys(SITE_MAP).filter((n) => SITE_MAP[n]!== site.url && n.length >= 2);
const fixText = (v) => {
let out = String(v || '');
for (const n of others) {
const urlRe = new RegExp('https?://[^\\s，。；、）)]*' + SITE_MAP[n].replace(/^https?:\/\//, '').split('/')[0].replace(/\./g, '\\.') + '[^\\s，。；、）)]*', 'gi');
out = out.replace(urlRe, site.url);
out = out.replace(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), site.name);
}
return out;
};
for (const sp of (ex.spawn || [])) {
const t0 = sp.title, p0 = sp.prompt;
sp.title = fixText(sp.title); sp.prompt = fixText(sp.prompt);
if (!String(sp.prompt).includes('[当前站点')) sp.prompt = pageActionPrompt(user, site) + '\n' + sp.prompt;
if (sp.title!== t0 || sp.prompt!== p0) changed = true;
}
if (ex.text) { const t0 = ex.text; ex.text = fixText(ex.text); if (ex.text!== t0) changed = true;}
return changed;
}


// 任务预开浏览器用：从任务原话里认出要打开的网址（显式 URL 优先，其次「打开/去/登录+已知站点」）。认不出返回 ''，不预开。
function siteUrlOf(text) {
  const t = String(text || '');
  const um = t.match(/https?:\/\/[^\s，。；、）)]+/i);
  if (um) return um[0];
  if (!/(打开|访问|去|登录|登陆|发给|发一|看看|看一下|查一下|刷)/.test(t)) return '';
  const low = t.toLowerCase();
  for (const name of Object.keys(SITE_MAP).sort((a, b) => b.length - a.length)) {
    if (name === 'x') { if (/(打开|去|登录|登陆)\s*x(?![a-z0-9])/i.test(t)) return SITE_MAP.x; continue; }
    if (low.includes(name.toLowerCase())) return SITE_MAP[name];
  }
  return '';
}
module.exports = { sanitizeTargetUrl, isCommitPromise, siteUrlOf, explicitSiteIn, currentSiteFromHistory, resolvePageAction, pageActionPrompt, currentSiteBlock, fixSpawnContext, siteNameOfUrl, directIntent, compositeOpenIntent, resolveSiteName, isPureChatText, anchorSpawns, sanitizeAck, gateSpawns, similarity, isConfirmOnly, userAsksToConfirmFirst, confirmedPrompt, stripMidEmotion, isAskingBack, isConfirming, missedSpawn, inferActionPrompt, findActiveDuplicate, looksLikeCorrection, pickAmendTarget, isClarificationQuestion, clarificationReply, pickConversationTarget, splitTitle, FRONT_NOTE, MAX_SPAWN, statusBlock, extract, withContext, nearImages, IMG_FOLLOWUPS, fallbackSay, plainNotice, STATUS_TEXT };
Object.assign(module.exports, { reconcileAction, pickResumeTarget, buildRepairRequest, mergeRepair, truthfulNote, recentSensitiveUserText, isResumable, isFallbackResumable, historyForModel, isTaskReport, RESUMABLE, ACTION_TYPES, ACTION_NOTE });
