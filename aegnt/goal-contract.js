'use strict';
const TRACE = require('../core/trace');
/**
 * 目标合同（goal contract）——让 AI 知道「做到什么算完」，没做到不许停。
 *
 * 为什么 AI 会中途停：
 *   它只拿到一句话（「帮我运营闲鱼」），没有「终点」。碰到一堵墙（网页版发不了服务类目）就觉得
 *   「我已经尽力了」，写一段汇报，final_answer 收工。对它来说，写完汇报 = 完成。
 *
 * 做法（不靠服务器反复叫醒，就是同一个 Agent 一直做下去）：
 *   1. 开工前把用户的话翻译成合同：goal（要什么）+ done_when（什么情况才算完成，必须是外部可验证的事实）。
 *      例：「接管运营，出了一单再汇报」→ done_when = 「订单页出现第一笔真实成交订单」。
 *   2. 合同写进系统提示；同时 final_answer 在目标没达成前被代码拦住（不靠模型自觉）；
 *      模型直接回一段文字不调工具，也被拦住并推着继续。
 *   3. 唯一的出口是 goal_done(证据)。证据交给一个独立的核对员，对照 done_when 判：真达成才放行。
 *      「计划 / 已尽力 / 下一步我会」都不算证据。
 *   4. 没事可做时用 goal_wait 睡一会儿再回来查（不烧 token），而不是结束。
 *   5. 被拦 = 换路：服务类目发不了就发实物、网页不行就换入口，不许把选择题抛给用户然后停下。
 *   6. 只有用户停止（暂停按钮 / 说「停、算了、不用了」）才终止。
 *
 * 本文件不依赖 aegnt-agent.js，chatOnce 等能力由调用方传进来，方便单测。
 */

// 明确要求「做到某个结果才能停」的说法
const STRICT_RE = /(没说停|不要停|别停|不许停|不准停|不能停|不得停|不完成不能|不达成不能|直到.{1,30}(为止|才|再)|(出|开|成交|卖出|拿到).{0,3}(了)?(一|1|第一)\s*(单|笔)|接管.{0,12}运营|全权.{0,8}(接管|运营|托管)|托管运营|7\s*[x×*]\s*24|一直(跑|做|盯|干|运营)|持续(运营|跑|做)|盯着.{0,10}(直到|为止))/;
// 宽松线索：命中才值得花一次模型调用去解析「有没有终点」
const LOOSE_RE = /(运营|托管|接管|一直|持续|盯|直到|为止|之前不|才能|才算|目标|任务不完成|做完为止|做到)/;
// [P9] 永不结束：用户要的是「一直做下去」，没有自然终点（没说「直到…」「出了一单」「赚到多少」）
const FOREVER_RE = /(一直(赚|做|跑|干|盯|运营|刷|挂|工作|操作|帮我)|不能停|不要停|别停|不许停|不准停|不得停|永远|不停(地|的)?(做|赚|跑|干|刷)|24\s*小时|7\s*[x×*]\s*24|持续(运营|跑|做|赚))/;
const ENDPOINT_RE = /(直到|为止|才(能)?停|之前不|出了?\s*(一|1|第一)\s*(单|笔)|第一\s*(单|笔)|赚(到|够|满)\s*[0-9一二三四五六七八九十百千万.]+\s*(元|块|金币|币)|达到\s*[0-9一二三四五六七八九十百千万.]+|累计\s*[0-9一二三四五六七八九十百千万.]+)/;
// 用户自己明确说过「不要执行任务 / 不要调用工具」（比如角色扮演、闲聊设定）：这种对话不设目标合同
const NO_TASK_RE = /不能执行任务|不要执行任务|不许执行任务|不准执行任务|不要做任务|不用做任务|不能调用工具|不要调用工具|不许调用工具|不准调用工具|别调用工具|只聊天|只是聊天/;
function isForever(prompt, prev) {
  const p = String(prompt || ''), q = String(prev || '');
  const hit = FOREVER_RE.test(p) || (p.trim().length <= 30 && FOREVER_RE.test(q));
  return hit && !ENDPOINT_RE.test(p);
}
// 用户喊停
const STOP_RE = /^[\s，。,.！!]*(停|停止|停下|停一下|算了|不用了|不做了|别做了|取消|暂停)[\s，。,.！!吧了]*$/;

// 用户这句是在「问你 / 质问你 / 催你回答」（不是在下新任务）：必须先用文字回答，不能被目标合同拦住
const INTERJECT_RE = /([?？]|为什么|凭什么|怎么(回事|不|没|会|还)|回答我|你回答|你说话|说话啊|说啊|解释|什么情况|是不是|对不对|有没有|能不能|会不会|吗[\s。！!～~]*$|呢[\s。！!～~]*$|现在(怎么样|情况|盈亏|多少|赚了|亏了)|进度|汇报|搞什么|干嘛|干什么|傻逼|你妈)/;
function isInterjection(text) { const t = String(text || '').trim(); return !!t && t.length <= 120 && INTERJECT_RE.test(t); }

// 从「用户：…／白莉：…」格式的历史里只取用户说过的行（Aegnt 路径的 previousContext 就是这个格式）
const USER_LINE_RE = /^\s*(用户|user)\s*[：:]/i;
function userLinesOf(text) {
  return String(text || '').split('\n').filter((l) => USER_LINE_RE.test(l)).map((l) => l.replace(USER_LINE_RE, '')).join('\n');
}

const { clipWs: clip } = require('../core/util');

/** 用户这句话是不是在喊停 */
function isStopText(text) { return STOP_RE.test(String(text || '').trim()); }

/** 规则兜底：从原话里推一个 done_when（模型解析失败时用） */
function fallbackDoneWhen(text) {
  const t = String(text || '');
  const out = [];
  if (/(出|开|成交|卖出|拿到).{0,3}(了)?(一|1|第一)\s*(单|笔)/.test(t)) out.push('出现第一笔真实成交订单（订单页 / 消息里能看到买家已拍下或已付款的订单）');
  if (!out.length) out.push('用户这句话要求的最终结果已经真实达成，并且有页面 / 工具返回的证据');
  return out;
}

function parseJSON(text) {
  const raw = String(text || '').replace(/```[a-z]*/gi, '');
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(raw.slice(a, b + 1)); return j && typeof j === 'object' ? j : null; } catch (_) { return null; }
}

const EXTRACT_SYS = '你是「目标合同解析员」。把用户的话翻译成一份合同，交给执行者；不要执行、不要回答用户。\n'
  + '输出一行 JSON，不要别的文字：\n'
  + '{"until_done":true,"goal":"一句话：用户要什么（≤40字）","done_when":["什么事实出现才算完成（≤40字，必须是外部可验证的结果）"],"report_when":"什么时候才向用户汇报（≤30字）","free_hands":"用户放权的范围（≤40字，没有就空）"}\n'
  + '规则：\n'
  + '1. until_done：用户是否要求「做到某个结果才能停 / 持续做下去 / 接管运营 / 别停」。普通的一次性请求（查个资料、写段代码）= false。\n'
  + '2. done_when 必须是现实世界里能核对的事实，不是动作。✗「发布了商品」「回复了消息」「已尽力」；✓「订单页出现第一笔成交订单」「文件已生成并能打开」。用户说了终点（如「出了一单」）就原样用它，不要自己降低标准。\n'
  + '3. 用户没说终点、但明显是长期任务：写一个最合理的、可验证的终点，不要写「持续运营」这种永远不会完成的话。\n'
  + '4. report_when：用户说了「出了一单再汇报」就写「出单后」；没说就写「达成目标后」。\n'
  + '5. free_hands：用户说「你想发什么就发什么」之类，原样记下来——执行者碰壁时要靠它自己换路。';

/**
 * 解析合同。返回 null = 这不是「做到才能停」的任务，Agent 照旧。
 * p = { prompt, previousContext }；ctx = { chatOnce, deps, modelKey, roleModelKey }
 */
async function extract(p, ctx) {
  if (process.env.AEGNT_GOAL !== '1') return null;   // 默认关：目标合同会拦截 final_answer、要求“别停”，可能空转烧 token；只在明确要“持续运行”时设 AEGNT_GOAL=1
  const prompt = String(p.prompt || '');
  const context = String(p.previousContext || '').slice(-1500);
  // 跨轮判断只看「用户自己说过的话」。AI 的回复（比如角色扮演里的「电梯里我一直没敢抬头看你」）不能让后面的短句变成永不结束的任务。
  const prev = (p.prevUser != null ? String(p.prevUser) : userLinesOf(context)).slice(-1500);
  if (isStopText(prompt)) return null;
  if (!p.resume && isInterjection(prompt) && !STRICT_RE.test(prompt)) return null;   // 追问 / 质问：本轮不设合同，先回答他（修复：旧版每句追问都继承上文的「不能停」，只回文字被拦、永远不开口）
  // 用户之前明确说过「不能执行任务 / 不能调用工具」：这一句没有自己明确要求做到某个结果，就不设合同
  if (!p.resume && NO_TASK_RE.test(prev) && !STRICT_RE.test(prompt) && !FOREVER_RE.test(prompt)) return null;
  const forever = isForever(prompt, prev);
  const strict = STRICT_RE.test(prompt) || STRICT_RE.test(prev) || forever;
  const loose = strict || LOOSE_RE.test(prompt);
  if (!loose) return null;

  let j = null;
  try {
    const key = ctx.roleModelKey ? ctx.roleModelKey(ctx.deps, 'score', ctx.modelKey) : ctx.modelKey;
    const user = (context ? '上文（接着它说的）：\n' + clip(context, 600) + '\n\n' : '') + '用户这一句：' + clip(prompt, 800);
    const call = ctx.call || (async (messages) => {
      const r = await ctx.chatOnce(ctx.deps, key, messages, undefined, 'low', 400);
      return String((r.message && r.message.content) || '');
    });
    let timer;
    const text = await Promise.race([
      call([{ role: 'system', content: EXTRACT_SYS }, { role: 'user', content: user }]),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('目标解析超时')), ctx.timeoutMs || 8000); }),
    ]).finally(() => clearTimeout(timer));
    j = parseJSON(text);
  } catch (e) {
    console.warn('[goal] 目标解析失败，改用规则兜底：' + String((e && e.message) || e).slice(0, 100));
  }

  const persistent = strict || forever || !!(j && j.until_done === true);
  if (!persistent) return null;

  const arr = (x) => (Array.isArray(x) ? x : []).map((v) => clip(v, 60)).filter(Boolean).slice(0, 4);
  let doneWhen = j ? arr(j.done_when) : [];
  if (!doneWhen.length) doneWhen = fallbackDoneWhen(prompt + ' ' + prev);
  // [P9] 永不结束的任务：不要让模型把「一直做」改写成「赚到第一笔就算完」。唯一的终点 = 用户喊停。
  if (forever) doneWhen = ['用户主动喊停（本任务没有自然终点：赚到钱、做完一轮、遇到阻碍都不算完成）'];
  return {
    persistent: true,
    forever,
    goal: clip((j && j.goal) || prompt.split(/\n\n【系统提示（用户看不到）/)[0], 80),
    doneWhen,
    reportWhen: forever ? '用户喊停时（中途只在用户提问时回答）' : clip((j && j.report_when) || '达成目标后', 40),
    wantsProgress: /(说|汇报|报告|发|告诉).{0,3}进度/.test(prompt + ' ' + prev),
    freeHands: clip((j && j.free_hands) || '', 60),
    achieved: false,
    rejects: 0,        // final_answer / 纯文字收尾被拦的次数
    idleTurns: 0,      // 连续「没调工具」的轮数（用来退避，防止空转烧 token）
    memo: '',          // 模型自己写的进度备忘（折叠历史时不丢）
    startedAt: Date.now(),
  };
}

/** 写进系统提示的合同段落 */
function section(g) {
  if (!g) return '';
  const L = ['\n\n【目标合同（系统在你动手前替你定下的；与你自己的想法冲突时以这里为准）】'];
  L.push('- 你的目标：' + g.goal);
  L.push('- 完成条件（只有这些事实真的出现，任务才算完）：' + g.doneWhen.join('；'));
  if (g.wantsProgress) L.push('- 汇报时机：用户要求你持续汇报进度——每做完一个关键动作（比如完成一个阶段、结果有变化）就用一两句话告诉他，然后继续做，不要为了汇报而停工。用户中途提问，先直接文字回答他。');
  else L.push('- 汇报时机：' + g.reportWhen + '。在那之前不要停下来给用户汇报进度、不要问「要不要继续」。');
  if (g.freeHands) L.push('- 用户放权：' + g.freeHands + '。碰壁时你自己决定换什么做法，不用问。');
  L.push('【铁律】');
  L.push('1. 没达成完成条件之前，final_answer 会被系统拦下，只回文字不调工具也会被推回来。你的唯一出口是 goal_done（附真实证据）。');
  L.push('2. 「写了汇报 / 尽力了 / 这条路走不通」都不是完成。走不通 = 换路：换品类、换入口（网页 → 手机端页面 / 别的入口）、换平台、换做法。先把能想到的路各试一遍，再想别的。');
  L.push('3. 不要把选择题抛给用户然后停下。用户已经授权你自己决定。确实需要本人动手（手机 App 扫码、短信验证、登录他的账号）：调用 browser 的 handoff（message 写清要他做什么，如「请用闲鱼 App 扫窗口里的二维码，发布完点交还」），等他交还后继续做；不要结束这一轮去「等你告诉我」，也不要说「我做不了」。');
  L.push('4. 暂时没事可做（在等买家咨询 / 等订单）就调用 goal_wait 睡一会儿再回来查，不要结束，也不要空转。每次醒来先检查消息、订单、未读，有人咨询就回复。');
  L.push('5. 用 goal_wait 的 memo 参数随手记进度（做了什么、试过哪些路、下一步），长任务里旧对话会被折叠，memo 不会丢。');
  L.push('6. 不许编造：没有页面 / 工具返回的证据，不能说达成。goal_done 的证据会被独立核对员逐条对照完成条件检查，不真就打回。');
  L.push('7. 只有用户主动喊停才能终止，那是系统处理的，不需要你判断。');
  if (g.forever) {
    L.push('8.【永不结束任务】这个任务没有终点：赚到钱、做完一轮、一直失败，都不是停下的理由；goal_done 会被无条件打回，final_answer 和纯文字收尾也会被拦。');
    L.push('9. 一轮做完就开始下一轮；被平台限制（今日已达上限 / 冷却 / 验证页）就 goal_wait 睡 60~300 秒后再回来，或换一个入口 / 换一种赚法；手机掉线 / 暂停时工具会自己等重连，别当作任务结束。');
    L.push('10. 每隔十几步用 goal_wait 的 memo 记一次进度（累计做了什么、哪些路走不通、下一步），服务器重启后会靠它接着做。');
  }
  return L.join('\n');
}

/** 目标相关的工具定义（只在合同生效时才给模型） */
const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'goal_done',
      description: '【唯一出口】宣告目标已达成。必须附证据：你亲眼从页面 / 工具返回里看到的、能对上「完成条件」的事实（例如订单号、订单页文字、买家昵称、金额）。证据会被独立核对员检查，不真会被打回，你必须继续做。没达成别调用。',
      parameters: { type: 'object', properties: {
        evidence: { type: 'string', description: '对照完成条件逐条写：看到了什么（原文 / 数字 / 订单号 / 时间）。不是计划、不是推测。' },
        report: { type: 'string', description: '给用户的汇报（中文，短：达成了什么 + 关键数据 + 做过的关键动作）。' },
      }, required: ['evidence', 'report'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_wait',
      description: '暂时没事可做、在等外部变化（买家咨询、订单）时，睡一会儿再接着查。这不是结束。最长 300 秒；睡醒后你要重新检查消息 / 订单。可顺手用 memo 记下进度。',
      parameters: { type: 'object', properties: {
        seconds: { type: 'number', description: '睡多久（秒），5~300。' },
        reason: { type: 'string', description: '在等什么（一句话）。' },
        memo: { type: 'string', description: '进度备忘（≤500字）：做了什么、试过哪些路、下一步。覆盖上一次的备忘。' },
      }, required: ['seconds'] },
    },
  },
];
const TOOL_NAMES = new Set(TOOL_DEFS.map((t) => t.function.name));

/** goal_wait：分片睡眠，随时响应「停止」。返回给模型的观察文本。 */
async function wait(args, g, shouldStop, emit) {
  const sec = Math.max(5, Math.min(300, Number(args && args.seconds) || 30));
  if (g && args && args.memo) {
    g.memo = clip(args.memo, 500);
    try { emit && emit('note', { text: '[goal] 进度：' + g.memo }); } catch (_) { /* [P0] 故意忽略：进度通知emit失败不影响目标合同 */ }
  }
  const end = Date.now() + sec * 1000;
  while (Date.now() < end) {
    if (shouldStop && shouldStop()) break;
    await new Promise((r) => setTimeout(r, Math.min(2000, Math.max(50, end - Date.now()))));
  }
  g.idleTurns = 0;
  return JSON.stringify({ ok: true, note: '已睡 ' + sec + ' 秒' + (args && args.reason ? '（' + clip(args.reason, 40) + '）' : '') + '。现在重新检查：消息 / 未读 / 订单；有人咨询就回复；没有就看看还有什么能推进目标的动作。目标：' + g.goal });
}

const JUDGE_SYS = '你是独立的「目标核对员」。执行者声称目标已达成，你对照「完成条件」判断证据是否真实、够用。\n'
  + '输出一行 JSON：{"met":true|false,"reason":"一句话"}\n'
  + '判 true 的条件：证据里有具体的、可核对的事实（订单号 / 页面原文 / 数字 / 时间），并且这些事实确实出现在执行记录的工具返回里，且逐条对上完成条件。\n'
  + '判 false：证据是计划、推测、「已尽力」「下一步会」；证据对不上完成条件；证据在执行记录里找不到；只做了前置动作（比如发布了商品 ≠ 出单）。\n'
  + '拿不准一律判 false。reason 要说清缺什么，让执行者知道接着做什么。';

/**
 * 核对 goal_done。返回 { met, reason }。核对员自己出错 → 放行（不能因为核对员挂了让用户永远等）。
 * 但没有任何证据文字时直接判不过，不花调用。
 */
async function judge(g, args, stepsJson, ctx) {
  const _t0 = Date.now();
  if (g && g.forever) return { met: false, reason: '这是永不结束的任务，只有用户喊停才会结束。继续下一轮；暂时没事可做就用 goal_wait 睡一会儿再回来。' };
  const evidence = clip(args && args.evidence, 1500);
  if (evidence.length < 8) return { met: false, reason: '没有给出证据。请写出你亲眼看到的、能对上完成条件的事实。' };
  try {
    const key = ctx.roleModelKey ? ctx.roleModelKey(ctx.deps, 'score', ctx.modelKey) : ctx.modelKey;
    const user = '目标：' + g.goal + '\n完成条件：' + g.doneWhen.join('；') + '\n\n执行者给的证据：\n' + evidence
      + '\n\n最近的执行记录（工具返回）：\n' + clip(stepsJson, 6000);
    const call = ctx.call || (async (messages) => {
      const r = await ctx.chatOnce(ctx.deps, key, messages, undefined, 'low', 300);
      return String((r.message && r.message.content) || '');
    });
    let timer;
    const text = await Promise.race([
      call([{ role: 'system', content: JUDGE_SYS }, { role: 'user', content: user }]),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('核对超时')), ctx.timeoutMs || 15000); }),
    ]).finally(() => clearTimeout(timer));
    const j = parseJSON(text);
    if (!j || typeof j.met !== 'boolean') { TRACE.record('verify', 'goal_judge', 'unverified', Date.now() - _t0, { reason: 'invalid_verdict' }); return { met: true, unverified: true, reason: '核对员没给出有效结论，按证据放行（未经核对）' }; }
    TRACE.record('verify', 'goal_judge', j.met ? 'ok' : 'soft_fail', Date.now() - _t0, { reason: clip(j.reason, 120) });
    return { met: j.met, reason: clip(j.reason, 200) };
  } catch (e) {
    console.warn('[goal] 核对员出错，按证据放行：' + String((e && e.message) || e).slice(0, 100));
    TRACE.record('verify', 'goal_judge', 'unverified', Date.now() - _t0, { reason: String((e && e.message) || e) });
    return { met: true, unverified: true, reason: '核对员出错，按证据放行（未经核对）' };
  }
}

/** final_answer / 纯文字收尾被拦时，回给模型的话 */
function rejectNote(g, via) {
  g.rejects++;
  return '【系统拦截·不能收尾】目标还没达成：' + g.goal + '。完成条件：' + g.doneWhen.join('；') + '。'
    + (via === 'text' ? '你刚才只回了文字没调工具，这不算做事。' : 'final_answer 在目标达成前不可用。')
    + '不要汇报进度、不要问用户。现在：①检查上一步卡在哪（看真实页面提示）；②这条路走不通就换路（换品类 / 换入口 / 换做法）；③暂时没事可做就 goal_wait 睡一会儿再查；④真的达成了才调用 goal_done 附证据。'
    + (g.memo ? '你之前的备忘：' + g.memo : '');
}

/** 周期性提醒（防止跑久了忘了终点） */
function reminder(g, stepsDone) {
  return '（系统提醒·第 ' + stepsDone + ' 步）目标：' + g.goal + '｜完成条件：' + g.doneWhen.join('；') + '｜汇报时机：' + g.reportWhen
    + (g.memo ? '｜你的备忘：' + g.memo : '') + '。还没达成就继续，别停；被拦了就换路。';
}

/**
 * 长任务折叠历史：消息数超过 limit 时，把中间一大段换成一条摘要，保留 system、最初的用户请求和最近 keepTail 条。
 * 保证不切断 assistant(tool_calls) 与 tool 回复的配对。原地修改，返回是否折叠了。
 */
function foldHistory(messages, g, steps, opts) {
  const o = Object.assign({ limit: 60, keepTail: 16, head: 2 }, opts || {});
  if (!Array.isArray(messages) || messages.length <= o.limit) return false;
  let cut = messages.length - o.keepTail;
  while (cut < messages.length && messages[cut] && messages[cut].role === 'tool') cut++;   // 尾部不能以 tool 开头
  if (cut <= o.head || cut >= messages.length) return false;
  const recent = (steps || []).slice(-30).map((s) => '- ' + s.tool + (s.ok ? ' ✓ ' : ' ✗ ') + clip(s.preview, 110)).join('\n');
  const summary = '【历史已折叠】前面的对话太长，已压缩。目标：' + g.goal + '｜完成条件：' + g.doneWhen.join('；')
    + (g.memo ? '\n你自己记的备忘：' + g.memo : '')
    + '\n最近的工具记录：\n' + (recent || '（无）') + '\n接着往下做，别重复已经做过的事。';
  messages.splice(o.head, cut - o.head, { role: 'user', content: summary });
  return true;
}

module.exports = { FOREVER_RE, ENDPOINT_RE, isForever, STRICT_RE, isInterjection, isStopText, extract, section, TOOL_DEFS, TOOL_NAMES, wait, judge, rejectNote, reminder, foldHistory, fallbackDoneWhen };
