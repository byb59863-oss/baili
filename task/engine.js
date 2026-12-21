'use strict';
/* 任务引擎：[2026-12-05 起] 不再拆任务——用户原话整体作为唯一步骤直接交给自有执行器执行，
 * 步骤的状态 / 动作 / 结果都先写数据库。历史遗留的多步任务仍按原有步骤读回来接着做。
 * 服务器重启后从数据库读回来接着做：做到一半带着「已经做过的动作」先核对再继续，
 * 对外操作（发布 / 发送 / 下单…）且开了「先问我」的，停下来等用户确认。
 * 依赖全部注入：store（数据库）、runModel（调用现有聊天执行核心）。 */
const crypto = require('crypto');
const taskAtts = require('../core/task-atts');
const TASK_SHAPE = require('./task-shape');
const AGENT_EVENT_LOG = require('../aegnt/agent-event-log');
const CORE_REDACT = require('../core/redact');
const { humanToolText } = require('../core/tool-progress');
const { verifyResultClaim } = require('./result-evidence');
const CREATIVE_FLOW = require('./creative-flow');
function redactAuditText(value) {
  let text = CORE_REDACT.redact(AGENT_EVENT_LOG.redactText(String(value == null ? '' : value)));   // 含卡号/安全码/有效期邻近脱敏
  for (const [key, secret] of Object.entries(process.env)) {
    if (/(?:KEY|SECRET|PASS|TOKEN|CREDENTIAL|PRIVATE)/i.test(key) && secret && secret.length >= 8) text = text.split(secret).join('[REDACTED]');
  }
  return text;
}
function serverOpsResultMeta(value) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(redactAuditText(parsed)); } catch (_) { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = {};
  for (const key of ['completed', 'success', 'running']) if (typeof parsed[key] === 'boolean' || parsed[key] === null) out[key] = parsed[key];
  if (parsed.exit_code === null || (typeof parsed.exit_code === 'number' && Number.isFinite(parsed.exit_code))) out.exit_code = parsed.exit_code;
  if (typeof parsed.job === 'string' && parsed.job.length <= 160) out.job = parsed.job;
  if (typeof parsed.state === 'string' && parsed.state.length <= 80) out.state = parsed.state;
  return Object.keys(out).length ? out : null;
}
function auditPreview(tool, value) {
  const text = redactAuditText(value);
  if (String(tool || '') === 'server_ops') {
    try {
      const result = JSON.parse(text);
      if (result && typeof result === 'object') {
        if (result.completed === false) return '命令仍在执行';
        if (result.success === true) return '命令执行成功' + (Number.isInteger(Number(result.exit_code)) ? '（退出码 ' + Number(result.exit_code) + '）' : '');
        if (result.success === false) return '命令执行失败' + (result.error || result.message ? '：' + clip(result.error || result.message, 240) : '');
        if (result.error || result.message) return clip(result.error || result.message, 300);
      }
    } catch (_) { /* 不是 JSON 时，使用经过脱敏的纯文本 */ }
  }
  return text;
}

const EXTERNAL_RE = /发布|发帖|发送|发给|群发|下单|购买|支付|付款|转账|删除|提交|评论|回复|私信|注销|修改密码|上架|下架|publish|send|post|pay|order|delete|submit/i;
const CHECK_RE = /^\s*(确认|核对|检查|查看|查询|记录|验证|统计|汇总|整理|计算|等待|准备|撰写|起草|写)/;   // 这类步骤只是看 / 写 / 等，不会对外产生影响
/** 没有对话员给的标题时，从任务说明里取一个短标题：去掉括号补充、取第一句、最多 16 个字（Muse 的任务标题都是「制作互动水族箱网页」这种短句） */
function shortTitle(prompt) {
  let t = CORE_REDACT.redact(String(prompt || '')).split('【对话背景')[0].replace(/\s+/g, ' ').trim();   // 标题不带卡号等敏感信息
  t = t.replace(/[（(][^）)]*[）)]/g, '').replace(/^(请|帮我|麻烦|你)?(生成|制作|做|写|搜索并整理|搜索|查找|整理)\s*/, (m) => m);
  const first = t.split(/[。；;！!？?\n]/)[0].trim() || t;
  return (first.length > 16 ? first.slice(0, 16) + '…' : first) || '任务';
}
// 状态机：这三种状态可以由「继续」明确恢复
const RESUMABLE = ['failed', 'paused', 'waiting'];
// 落库的 prompt 是打码版。不硬编码占位长什么样：运行时拿样例过一遍 core/redact，取出被换进去的片段，再看 prompt 里有没有。
let redactMarkers = null;
function redactionMarkers() {
  if (redactMarkers) return redactMarkers;
  const set = new Set();
  for (const p of ['卡号 4111 1111 1111 1111', '4111111111111111', 'CVV 123', '安全码 123', '有效期 12/30', 'expiry 12/30', 'cvv: 123']) {
    let out = ''; try { out = CORE_REDACT.redact(p); } catch (_) { continue; }
    if (out === p) continue;
    let a = 0; while (a < p.length && a < out.length && p[a] === out[a]) a++;
    let b = 0; while (b < p.length - a && b < out.length - a && p[p.length - 1 - b] === out[out.length - 1 - b]) b++;
    const mark = out.slice(a, out.length - b).trim();
    if (mark.length >= 3) set.add(mark);
  }
  return (redactMarkers = [...set]);
}
const looksRedacted = (text) => { const t = String(text || ''); return redactionMarkers().some((m) => t.includes(m)); };
const isExternal = (title, flag) => !CHECK_RE.test(String(title)) && (flag === true || EXTERNAL_RE.test(String(title)));
const MAX_ATTEMPTS = 3, MAX_ERRORS = 3; // 单步无进展重试与异常熔断保留；不限制任务总步骤 / 目标核验轮数
// 服务商限流（超算 SCNet 的 Request Rate Reaches Maximum Limit / 429 等）：是对方的速率闸门，不是这个任务做错了——不计入失败次数，
// 过一小会儿自动接着做（已执行的操作会带进下一轮提示，不会重做）。连续撞太多次才按普通出错处理，避免永远重试。
const RATE_RE = /rate\s*(reaches|limit)|maximum limit|too many requests|requests? per (minute|second)|请求频率|请求过于频繁|限流|\b429\b/i;
const MAX_RATE_STREAK = 30, RATE_WAIT_MS = 30000;
const isRateLimited = (e) => !!e && (e.statusCode === 429 || e.status === 429 || RATE_RE.test(String(e.message || '')));
/* 无进展熔断（按用户要求：不设总预算、不停下来问人）：任务按用户的要求一直执行，
 * 只在「烧了很多 token 却没有任何实际进展」时才停——没做完一步、没产出文件、工具没成功过，
 * 这是卡死，不是长任务。有进展的任务烧多少都不拦。阈值可用 TASK_NOPROG_TOKENS 调整，0 = 关闭。 */
const NOPROG_TOKEN_LIMIT = Math.max(0, Number(process.env.TASK_NOPROG_TOKENS || 1500000));
const MAX_GOAL_ROUNDS = 12;   // 完成条件核对轮数上限：一直未达成还无限加步骤续跑，同样是空烧
/* 执行员在最终结果开头自报没做成（「任务没能完成，如实告知：工具不可用…」）时，
 * 结束标记却常被标成完成——徽标和正文自相矛盾。这里按结果文本纠偏：强失败表述 + 没有交付附件 → 按失败记。 */
const SELF_FAIL_RE = /(任务没能完成|没能完成[，。：、！]|未能完成|完全不可用|全部(都)?(失败|超时)|一个也没(有)?(读到|看到|数出)|没能(打开|看到|读到|完成))/;
/* 任务报错转人话：litellm / OpenAI SDK 的英文异常不许原样进任务状态给用户看（原始信息仍进任务日志便于排查） */
function humanErr(msg) {
  const s = String(msg || '');
  if (/litellm|BadRequestError|APIError|openai/i.test(s)) {
    if (/rate|429|limit/i.test(s)) return '模型服务限流，任务没能继续';
    if (/balance|quota|insufficient|额度/i.test(s)) return '模型额度不足，任务没能继续';
    if (/temporarily unavailable|unavailable|503|502/i.test(s)) return '模型服务暂时不可用，任务没能继续';
    return '模型服务返回错误，任务没能继续（详情见任务日志）';
  }
  if (/timeout|ETIMEDOUT/i.test(s)) return '执行超时，任务没能继续';
  return s;
}

// [REMOVED 2026-12-03，按用户要求] 原来这里会按任务文字里有没有「下载/zip/apk/pdf」这类关键词，
// 猜这是不是一个「下载类任务」，猜中了就把重试上限从 3 次砍到 2 次（MAX_DOWNLOAD_ATTEMPTS）。
// 这条关键词猜测规则被删掉：现在所有步骤统一用正常重试次数，不再靠关键词区分任务类型。
function maxAttemptsForStep() { return MAX_ATTEMPTS; }
// 第一次很快再试（多数只是差一步），之后逐步拉长，给「等外部结果」的任务留时间
const GOAL_RETRY_MS = [15000, 60000, 180000, 600000];
const goalRetryMs = (round) => GOAL_RETRY_MS[Math.min(Math.max(0, round), GOAL_RETRY_MS.length - 1)];
const waitText = (ms) => (ms < 60000 ? Math.round(ms / 1000) + ' 秒' : Math.round(ms / 60000) + ' 分钟');
const TAKEOVER_WAIT_MS = 295000;   // 浏览器「请用户接管」最久等 5 分钟（aegnt-live.js 的 TAKEOVER_MAX_MS），到点没人处理就是超时
const fail = (code, msg) => Object.assign(new Error(msg), { statusCode: code });
const { clip } = require('../core/util');

/** 把任务自己的产物文件变成受当前用户鉴权的附件 URL；文件不必再复制进用户文件库。 */
function taskFileAtts(taskId, files) {
  return (Array.isArray(files) ? files : []).filter((f) => f && f.name && Number(f.size || 0) > 0).slice(0, 8).map((f) => {
    const base = '/api/tasks/file?id=' + encodeURIComponent(String(taskId)) + '&name=' + encodeURIComponent(String(f.name));
    return /\.html?$/i.test(String(f.name))
      ? { kind: 'page', name: String(f.name).slice(0, 150), url: base, previewUrl: base + '&view=1', size: Number(f.size) || 0 }
      : { kind: 'file', name: String(f.name).slice(0, 150), url: base, size: Number(f.size) || 0 };
  });
}

// 交付闭环：任务要求「给我 / 发给我」时，模型写出【步骤完成】不等于文件真的交付。
const DELIVERY_INTENT_RE = /(?:下载|文件|附件|apk|ipa|exe|msi|dmg|zip|pdf|epub|电子书|视频|照片|图片|游戏|网页|计算器|文档|表格|报告|安装包|音频|录音)[^。；\n]{0,24}(?:给我|发我|发给我|传给我)|(?:做|生成|制作|编写)[^。；\n]{0,24}(?:给我|发我)|发送给用户|发到聊天/i;   // 只认「文件类东西给我」：问答/发消息类任务里出现「给我看看」不算文件交付（2026-12-18 问Claude任务被误判文件未交付、反复重试）
const DELIVERY_TOOL_RE = /(?:^|_)(?:send|deliver|share)(?:_|$)|file_library_send|send_download_link|download_to_library|发送文件|发给用户|交付文件/i;   // download_to_library 自己下载+存库+把附件发给用户，成功即已交付
function deliveryStatus(actions, atts, prompt, stepTitle, taskFiles) {
  const list = Array.isArray(actions) ? actions : [];
  const attempted = list.filter((a) => a && DELIVERY_TOOL_RE.test(String(a.tool || '')));
  const succeeded = attempted.some((a) => a.ok === true);
  // 后台任务文件保存在 task_files 表中，并由对话 feed 的 /api/tasks/file 附件卡片实际交付。
  // 不能只认 file_library_send：工具直接产出的文件也属于真实交付。
  const taskFileAttached = Array.isArray(taskFiles) && taskFiles.some((f) => f && f.name && Number(f.size || 0) > 0);
  const attached = (Array.isArray(atts) && atts.length > 0) || taskFileAttached;
  const required = DELIVERY_INTENT_RE.test(String(prompt || '') + ' ' + String(stepTitle || ''));
  return { required, attempted: attempted.length > 0, succeeded: succeeded || attached, failed: attempted.length > 0 && !succeeded && !attached };
}

/** 下一次定时执行时间（北京时间）：daily 每天 8:00 / weekly 周一 9:00 / monthly 1 日 9:00 */
function nextRun(schedule, now) {
  const H = 3600000, d = new Date(now + 8 * H), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const at = (yy, mm, dd, h) => Date.UTC(yy, mm, dd, h) - 8 * H;
  if (schedule === 'daily') { const t = at(y, m, day, 8); return t > now ? t : at(y, m, day + 1, 8); }
  if (schedule === 'weekly') { let dd = day + ((8 - d.getUTCDay()) % 7); const t = at(y, m, dd, 9); return t > now ? t : at(y, m, dd + 7, 9); }
  if (schedule === 'monthly') { const t = at(y, m, 1, 9); return t > now ? t : at(y, m + 1, 1, 9); }
  return 0;
}

/** 每个任务都带明确完成判据：以前只有 type=goal 才有 goal，普通任务（对话派活全是 normal）
 * 执行员不知道「做到哪算完」，交付完还自己找事做 / 重复下载 / 反复复查。
 * 判据在建任务时按原话确定性生成、存进 goal 列并写进执行提示；满足即停。
 * type=goal 的用户判据仍走原来的核对轮；自动判据不额外调模型核对（步骤完成+交付验收已把关），
 * 免得为核对再烧一轮、甚至核对员自己重做一遍。 */
const cleanTaskImages = (a) => (Array.isArray(a) ? a : []).filter((u) => typeof u === 'string' && /^\/chat-images\/[a-f0-9]{24}\.(png|jpg|webp|gif)$/.test(u)).slice(0, 3);
const parseTaskImages = (t) => { try { return cleanTaskImages(JSON.parse((t && t.images) || '[]')); } catch (_) { return []; } };
function deriveCompletion(prompt) {
  const t = String(prompt || '');
  if (/(下载|安装包|apk|ipa|exe|msi|dmg|zip|pdf|epub|电子书)/i.test(t) && DELIVERY_INTENT_RE.test(t)) {
    return '目标文件已用 download_to_library 下载成功、存入文件库并作为真实附件交付（工具返回 ok 且有附件）。达成即停：不要重复下载同一文件，不要再找其他版本/来源，不要额外复查。';
  }
  if (DELIVERY_INTENT_RE.test(t)) {
    return '用户要的东西已实际产出并作为真实附件/结果交付（发送工具返回成功或附件已挂载）。达成即停：不要重复发送，不要做原话之外的优化或复查。';
  }
  if (/(发送|发给|发到|发布|发帖|私信|评论|回复)/.test(t)) {
    return '指定的发送/发布动作已实际生效一次（工具返回成功）。达成即停：不要重复发送，不要追加原话之外的内容。';
  }
  if (/(生成|制作|做|写|画|创建|新建)/.test(t)) {
    return '要求生成的内容已实际产出并保存/交付（文件大小大于 0 或结果已给出）。达成即停：不要重做一遍，不要做原话之外的美化或扩展。';
  }
  return '用户原话要求的结果已实际达成并给出结论。达成即停：不要做原话之外的事，不要重复已成功的操作。';
}
const MARKER_HINT = '做完后先用一两句话写结果摘要，最后单独一行只写一个标记：\n【步骤完成】= 真的做完了；【无法完成：原因】；【需要确认：要用户决定什么】；【稍后继续：N分钟】= 要等外部结果，过 N 分钟再来查。没有真的做到就不要写【步骤完成】。';
/** 模型回复里最后一个状态标记 */
function parseMarker(text) {
  const re = /【(步骤完成|无法完成|需要确认|稍后继续|达成|未达成)(?:[:：\s]*([^】]*))?】/g;
  let m, last = null; while ((m = re.exec(String(text || '')))) last = { kind: m[1], arg: (m[2] || '').trim() };
  return last;
}
/** 计划整形：保留规划器给出的全部步骤。是否需要独立检查 / 验收由规划器根据任务判断，不能用关键词一刀切掉用户要求。 */
function shapePlan(plan) {
  return plan.map((p) => Object.assign({}, p));   // 一步一行、不合并：任务页要把计划摊开给用户看，点开每一步能看到它做了什么
}
function parsePlan(text, fallback) {
  try {
    const s = String(text || ''), a = JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1));
    const out = a.map((x) => (typeof x === 'string' ? { title: x } : x)).filter((x) => x && String(x.title || '').trim())
      .map((x) => ({ title: clip(String(x.title).trim(), 280), external: isExternal(x.title, x.external) }));
    if (out.length) return out;
  } catch (_) { /* 模型没按 JSON 回：整件事当一步做 */ }
  return [{ title: clip(fallback, 280), external: EXTERNAL_RE.test(fallback) }];
}
// 附件过滤（链接协议白名单，审计 SEC-09；下载卡片等无顶层链接的也保留）统一在 core/task-atts.js
const readAtts = (s) => { try { const a = JSON.parse((s && s.atts) || '[]'); return taskAtts.cleanAtts(a); } catch (_) { return []; } };
const readActions = (s) => { try { const a = JSON.parse((s && s.actions) || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; } };
const redact = (args, max = 400) => clip(CORE_REDACT.redact(JSON.stringify(CORE_REDACT.redactDeep(args || {}), (k, v) => (/pass|token|secret|cookie|authorization|api_?key|cvv|cvc|card|expir|验证码|密码|卡号|安全码|有效期/i.test(k) ? '***' : v))), max);   // tool args 字符串内容也打码（卡号在 value 里也拦）

// 服务器清理属于高影响操作：模型的【步骤完成】不能代替真实命令执行和前后复查。
const SERVER_CLEAN_RE = /(清理|删除|清除|移除|清空|释放|cleanup|remove|delete|purge)/i;
const SERVER_RESOURCE_RE = /(服务器|主机|项目目录|项目备份|备份(?:压缩包|\s*(?:zip|包))|压缩包|\.zip|磁盘|垃圾文件|\/www\/|\/tmp\/|src目录)/i;
// [FIX 2026-12-03] 原正则只认 shell 里的 rm/mv/cp 等字样，命令里嵌的 python heredoc
// （os.remove / os.unlink / os.rename / os.replace / os.rmdir / shutil.move / shutil.rmtree / shutil.copy*）
// 完全识别不到——这类 python 脚本做的真实删除/搬移操作，验收时会被当成「什么都没做」，
// 导致明明先扫描、后复查都做了，却因为真正的删除步骤「隐形」而误判成缺扫描/缺复查。
const SERVER_MUTATION_RE = /\b(?:rm|rmdir|unlink|mv|cp|truncate|dd|shred|wipefs|mkfs|chmod|chown|touch|mkdir|install|tee)\b|\bfind\b[^;\n]*(?:-delete|-exec\s+(?:rm|rmdir|unlink|mv)\b)|\b(?:apt|apt-get)\s+clean\b|\b(?:docker\s+system\s+prune|pm2\s+flush|git\s+clean)\b|(?:^|[^<])>{1,2}\s*(?:\/|\.|~|[A-Za-z0-9_])|\b(?:os\.(?:remove|unlink|rmdir|rename|replace)|shutil\.(?:move|rmtree|copy\w*))\s*\(/i;
const SERVER_READ_RE = /\b(?:df|du|find|ls|stat|file|sha256sum|md5sum|wc|grep|rg|awk|sed|head|tail|cat|test|tree|journalctl|free|git\s+(?:status|diff|ls-files))\b|\bos\.(?:listdir|path\.(?:isfile|isdir|exists|getsize))\s*\(/i;
function parseActionArgs(action) {
  if (!action) return null;
  if (action.args && typeof action.args === 'object') return action.args;
  try { return JSON.parse(String(action.args || '')); } catch (_) { return null; }
}
function actionIdentity(action) {
  const args = action && action.args;
  return String(action && action.tool || '') + '|' + (typeof args === 'string' ? args : JSON.stringify(args || {}));
}
function isMeaningfulProgressAction(action) {
  if (!action || action.ok !== true) return false;
  const tool = String(action.tool || '').toLowerCase();
  if (tool === 'browser') {
    const args = parseActionArgs(action) || {};
    const list = Array.isArray(args.actions) ? args.actions : [];
    return list.some((x) => x && /^(click|type|fill|press|select|upload_file|download_file|drag|drop|submit)$/i.test(String(x.type || '')));
  }
  if (tool === 'server_ops') {
    const args = parseActionArgs(action) || {};
    const cmd = String(args.args && args.args.cmd || '');
    return successfulServerOpsAction(action) && SERVER_MUTATION_RE.test(cmd);
  }
  return /^(?:write|edit|create|delete|update|upload|download|send|publish|submit|install|build|compile|generate|move|copy|save)(?:_|$)/i.test(tool)
    || /(?:^|_)(?:file_library_send|send_download_link)$/i.test(tool);
}
// 成功的实际写入 / 页面变更 / 新产物属于进展；相同工具和相同参数的重复成功不算新进展。
// 这样一个步骤可以持续推进多轮，但连续三轮没有任何新进展仍会被熔断，避免空转烧 token。
function serverOpsCommandForAction(action, contextActions) {
  const args = parseActionArgs(action) || {};
  if (String(args.action || '') === 'run') return String(args.args && args.args.cmd || '');
  if (String(args.action || '') !== 'job') return '';
  const jobId = String(args.args && args.args.id || '');
  if (!jobId) return '';
  // A completed job poll carries only the job ID. Recover the original command
  // from the earlier `run` observation so a real mutation is counted as progress.
  const source = (Array.isArray(contextActions) ? contextActions : []).slice().reverse().find((candidate) => {
    if (!candidate || candidate.tool !== 'server_ops') return false;
    const sourceArgs = parseActionArgs(candidate) || {};
    return String(sourceArgs.action || '') === 'run' && String(parseActionOutput(candidate).job || '') === jobId;
  });
  const sourceArgs = parseActionArgs(source) || {};
  return String(sourceArgs.args && sourceArgs.args.cmd || '');
}
function stepHasProgress(beforeActions, afterActions, changedFile, priorActions) {
  if (changedFile) return true;
  const before = Array.isArray(beforeActions) ? beforeActions : [];
  const after = Array.isArray(afterActions) ? afterActions : [];
  const context = (Array.isArray(priorActions) ? priorActions : []).concat(before, after);
  const previous = new Map(before.map((a) => [actionIdentity(a), !!(a && a.ok === true)]));
  for (const a of after) {
    if (previous.get(actionIdentity(a)) === true) continue;
    if (String(a && a.tool || '').toLowerCase() === 'server_ops') {
      const cmd = serverOpsCommandForAction(a, context);
      if (successfulServerOpsAction(a) && SERVER_MUTATION_RE.test(cmd)) return true;
    } else if (isMeaningfulProgressAction(a)) return true;
  }
  return false;
}

function parseActionOutput(action) {
  // Keep the small structured server_ops result separately from the human-readable preview.
  // auditPreview() intentionally turns raw JSON into Chinese text, which is not parseable here.
  if (action && action.resultMeta && typeof action.resultMeta === 'object') return action.resultMeta;
  if (action && action.meta && action.meta.serverOps && typeof action.meta.serverOps === 'object') return action.meta.serverOps;
  const raw = action && action.log && action.log.result || action && action.out || '';
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch (_) {
    // The result preview can be clipped when the command emitted a large log.
    const text = String(raw);
    const completed = /"completed"\s*:\s*true/.test(text);
    const success = /"success"\s*:\s*true/.test(text);
    const exitZero = /"exit_code"\s*:\s*0(?:[,}])/.test(text);
    return { completed, success, exit_code: exitZero ? 0 : null };
  }
}
function successfulServerOpsAction(action) {
  if (!action || action.tool !== 'server_ops' || action.ok !== true) return false;
  const result = parseActionOutput(action);
  return !!(result && result.completed === true && result.success === true && Number(result.exit_code) === 0);
}
function serverCleanupEvidence(actions, prior) {
  const list = (Array.isArray(prior) ? prior : []).concat(Array.isArray(actions) ? actions : []);   // 前面步骤做过的只读扫描也算「删除前扫描」
  const events = [];
  const jobs = new Map();
  for (const a of list) {
    if (!a || a.tool !== 'server_ops') continue;
    const args = parseActionArgs(a);
    if (!args) continue;
    const action = String(args.action || '');
    const cmd = String(args.args && args.args.cmd || '');
    const result = parseActionOutput(a);
    if (action === 'run' && result && result.job) jobs.set(String(result.job), cmd);
    const jobCmd = action === 'job' ? (jobs.get(String(args.args && args.args.id || '')) || '') : '';
    const actualCmd = cmd || jobCmd;
    const ok = successfulServerOpsAction(a);
    const mutating = !!actualCmd && SERVER_MUTATION_RE.test(actualCmd);
    const readOnly = !!actualCmd && !mutating && SERVER_READ_RE.test(actualCmd);
    events.push({ ok, mutating, readOnly, action, job: result && result.job ? String(result.job) : '' });
  }
  const mutations = events.map((e, i) => e.ok && e.mutating ? i : -1).filter((i) => i >= 0);
  if (!mutations.length) return { ok: false, reason: '没有找到成功且退出码为 0 的文件清理命令' };
  const firstMutation = mutations[0], lastMutation = mutations[mutations.length - 1];
  const preflight = events.some((e, i) => i < firstMutation && e.ok && e.readOnly);
  const postflight = events.some((e, i) => i > lastMutation && e.ok && e.readOnly);
  if (!preflight) return { ok: false, reason: '缺少删除前成功执行的只读扫描记录' };
  if (!postflight) return { ok: false, reason: '缺少删除后成功执行的只读复查记录' };
  return { ok: true, reason: '' };
}
/** 这一步本身是不是「动手删 / 清理」的步骤：只看这一步的标题（括号 / 冒号前的部分）。扫描清单、生成报告的步骤不要求删除命令。 */
function isCleanupMutationStep(step) {
  const head = String((step && step.title) || '').split(/[（(：:]/)[0];
  return SERVER_CLEAN_RE.test(head) && !/(报告|汇总|统计)/.test(head);
}
function completionEvidence(actions, task, step, developer, prior) {
  const list = Array.isArray(actions) ? actions : [];
  const observed = list.filter((a) => a && a.tool && a.ok !== undefined);
  if (observed.length && !observed.some((a) => a.ok === true)) {
    return { ok: false, reason: '本步骤的工具调用全部失败或被拦截，没有任何成功执行记录' };
  }
  // 高影响服务器清理必须有可追溯的执行证据：删除前只读扫描、成功的变更命令、
  // 删除后只读复查。仅当开发者任务实际调用 server_ops 且当前步骤属于清理/删除时启用，
  // 不干扰普通文件编辑、代码生成或只读盘点步骤。异步 job 由 serverCleanupEvidence
  // 根据 run 返回的 job ID 与后续 job 轮询结果关联，不能把“已受理”误认作“已完成”。
  const allActions = (Array.isArray(prior) ? prior : []).concat(list);
  const usesServerOps = allActions.some((a) => a && a.tool === 'server_ops');
  if (developer && usesServerOps && isCleanupMutationStep(step)) {
    return serverCleanupEvidence(list, prior);
  }
  return { ok: true, reason: '' };
}

const TASK_FILE_OBJECT_RE = /(文件|源码|源代码|代码|脚本|项目|仓库|网站|网页|页面|文档|报告|表格|图片|视频|模型|安装包|压缩包|数据库|\b(?:zip|pdf|apk|html|js|py|ts|docx|xlsx)\b)/i;
const TASK_FILE_ACTION_RE = /(读取|查看|检查|修改|编辑|修复|整合|合并|打包|压缩|构建|编译|测试|运行|保存|上传|发送|交付|导出|转换|部署)/i;
function shouldInlineTaskFiles(step, files, steps) {
  const title = String((step && step.title) || '');
  if (!Array.isArray(files) || !files.length) return false;
  if (files.some((f) => f && f.name && title.toLowerCase().includes(String(f.name).toLowerCase()))) return true;
  if (TASK_FILE_OBJECT_RE.test(title)) return true;
  if (TASK_FILE_ACTION_RE.test(title) && TASK_FILE_OBJECT_RE.test(title)) return true;
  const recentResults = (Array.isArray(steps) ? steps : []).filter((s) => s && s.status === 'done').slice(-3).map((s) => String(s.result || '')).join('\n');
  return files.some((f) => f && f.name && recentResults.toLowerCase().includes(String(f.name).toLowerCase()));
}
function stepPrompt(task, steps, step, files, allowHandoff, developer, compact) {
  const done = steps.filter((s) => s.status === 'done');
  const policy = TASK_SHAPE.relevantPolicies(task, step && step.title, developer);
  if (compact) {
    // 执行器已通过工具表拿到完整工具目录，不要在每个任务提示里重复长手册；
    // pass only the task state needed to execute this step and recover safely.
    const L = [
      '你在后台执行任务，用户当前可能不在线。只执行当前步骤，不提前做后续步骤。',
      '用户原始任务：' + String(task.prompt || ''),
      task.goal ? '完成条件：' + String(task.goal) + '（满足即停，不要做原话之外的事，不要重复已成功的操作）' : '',
      steps.length > 1 ? '全部步骤：\n' + steps.map((s) => (s.idx + 1) + '. ' + s.title + (s.status === 'done' ? '（已完成）' : '')).join('\n') : '',
      done.length ? '已完成步骤及结果：\n' + done.slice(-4).map((s) => '第 ' + (s.idx + 1) + ' 步：' + clip(s.result, CREATIVE_FLOW.isAssistantAuthoredExternalCreativeTask(task.prompt) ? 6000 : 900)).join('\n') : '',
      '【当前步骤】第 ' + (step.idx + 1) + ' 步：' + step.title,
      step.result ? '当前步骤此前的结果：' + clip(step.result, 1200) : '',
    ];
    // Keep task-engine semantics while removing the duplicated long tool manuals.
    L.push(task.ask_before
      ? '用户要求执行前先确认。不得进行任何对外操作，回【需要确认：请用户确认是否执行当前步骤】并停下等答复。'
      : '此步骤已获用户授权，直接完成实际操作，不要再次询问是否执行。缺只有用户能给的信息/决定（真实地址、本人确认、他自己的选择），或无法判断发送/付款/删除是否已生效且重做会造成重复时，回【需要确认：具体缺什么】停下等答复，不要编造个人信息提交，不要原地重试。');
    if (!allowHandoff) L.push('此任务没有浏览器接管入口，不要调用 handoff。若必须由用户本人完成验证码、扫码或本人支付确认，停止该操作并说明需要用户本人处理的具体事项。');
    const scheduleText = String(task.prompt || '') + ' ' + String(step.title || '');
    if (/(定时|准时|到点|每天|每周|\d{1,2}[:：]\d{2}|\d+分钟后|\d+小时后)/i.test(scheduleText)) {
      const bj = new Date(Date.now() + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
      L.push('当前北京时间：' + bj + '。若目标时间超过 5 分钟才到，不要 sleep 或反复轮询，返回【稍后继续：N秒】（N=剩余秒数减 60）；距离目标不足 5 分钟时，使用 browser 的 wait_until 精确等待并在同一次 browser 调用里执行紧接着的动作；已经过点就立即执行。');
    }
    if (policy.fileDelivery) L.push('【文件下载与交付】只有用户明确要求下载、附件或发给自己时，才执行真实下载 / 交付；优先使用专用下载与文件库工具，不要用 server_ops 的 curl / wget 代替。下载或存库不等于交付，必须确认真实附件已挂载，未成功不能标记完成。');
    if (policy.artifact) L.push('【任务产物】生成的网页、代码、文档等应保存为真实文件并核对大小大于 0；任务系统会自动挂载产物附件，不要把文件名冒充文件库 ID 发送。');
    if (policy.existingPage) L.push('【已有网页】先定位并读取已有页面，再做局部修改；不要在未确认原文件缺失前从零重写。');
    if (policy.serverOps) L.push(task.ask_before
      ? '【开发者服务器操作】用户要求先确认；不得执行服务器操作，回【需要确认：请用户确认是否执行当前步骤】并停下。'
      : '【开发者服务器操作】当前任务来自服务端已验证的开发者账号，用户已授权本任务所需的服务器操作。使用 Baili 原生 server_ops 执行命令，api_settings / console_ops 管理对应设置，read_file / list_files / grep_code / edit_file / write_file 操作站点源码；不要只给用户手工命令，也不要声称没有权限。server_ops 的后台命令返回 running 时，必须用 action=job 轮询同一个 job id，直到 completed=true；只有 success=true 且 exit_code=0 才能汇报成功。失败时读取原始错误并换一种具体写法，不要原样空转重试。');
    if (policy.serverCleanup) L.push('【服务器清理安全边界】只清理已确认无用的临时文件、缓存、旧轮转日志、回收站、悬空容器资源或明确点名的旧备份。绝不删除 SRC/src、项目源码目录、.env、config、数据库、用户上传、证书或正在运行依赖的文件；不得仅凭 ZIP 名称推断备份可删。先用只读命令列出完整路径和大小，逐个核实用途；删除只使用已确认的具体路径，不用宽泛通配符；删除后再用独立只读命令复查。拿不准的保留并报告。');
    const acts = readActions(step).filter((a) => a && a.tool);
    if (acts.length) L.push('当前步骤此前中断过。先核对实际状态，避免重复已经成功的发送、发布、付款或删除：\n'
      + acts.slice(-12).map((a) => '- ' + a.tool + (a.ok === undefined ? '（结果未知）' : a.ok ? '（成功）' : '（失败）') + (a.out ? '：' + clip(a.out, 120) : '')).join('\n'));
    if (files.length) {
      L.push('任务已有文件：\n' + files.map((f) => '- ' + f.name + '（' + (Number(f.size) || String(f.content || '').length) + ' 字节）').join('\n'));
      if (shouldInlineTaskFiles(step, files, steps)) L.push('当前步骤相关文件内容：\n' + files.map((f) => '--- ' + f.name + ' ---\n' + clip(f.content, 12000)).join('\n'));
    }
    L.push(MARKER_HINT);
    return L.filter(Boolean).join('\n\n');
  }
  const inlineFiles = shouldInlineTaskFiles(step, files, steps);
  const fileInventory = files.length ? '【任务工作区已有文件】\n' + files.map((f) => '- ' + f.name + '（' + (Number(f.size) || String(f.content || '').length) + ' 字节）').join('\n') : '';
  const fileBodies = inlineFiles ? '【当前步骤相关的已保存文件内容】\n' + files.map((f) => '--- ' + f.name + ' ---\n' + clip(f.content, 20000)).join('\n') : '';
  const L = ['你在执行一个后台任务，用户现在不在线。只做「当前步骤」，不要提前做后面的步骤。',
    '【任务】' + task.prompt, task.goal ? '【完成条件】' + task.goal : '',
    '【全部步骤】\n' + steps.map((s) => (s.idx + 1) + '. ' + s.title + (s.status === 'done' ? '（已完成，不要重做）' : '')).join('\n'),
    done.length ? '【前面步骤的结果】\n' + done.slice(-6).map((s) => '— 第 ' + (s.idx + 1) + ' 步：' + clip(s.result, 3000)).join('\n') : '',
    fileInventory, fileBodies,
    '【当前步骤】第 ' + (step.idx + 1) + ' 步：' + step.title];
  const bj = new Date(Date.now() + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  L.push('【当前北京时间】' + bj + '。只做当前步骤，不要因为后面的步骤要等就在当前步骤里等。【准时做某件事】离目标时间不到 5 分钟：在浏览器里用 {"type":"wait_until","time":"HH:mm:ss"} 精确等到点，并把紧接着的发送动作放在同一次 browser 调用的 actions 里，到点立刻执行；离目标时间超过 5 分钟：这一步先结束，回【稍后继续：N秒】（N=剩余秒数减 60，系统会准时叫你回来），不要自己空等、不要反复查时间。已经过点就马上做。');
  L.push(task.ask_before
    ? '【授权】用户要求先确认；不得执行当前步骤，回【需要确认：请用户确认是否执行当前步骤】并停下等答复。'
    : '【授权】用户创建任务时已经明确要求做这件事，等于已授权。直接执行，不要为「要不要做」回【需要确认】。但缺只有用户能给的信息或决定（真实地址/本人确认/他自己的选择）时，回【需要确认：具体缺什么】停下来——系统会把问题发给用户，他的答复会写进任务说明再让你从断点续跑；不要编造个人信息/地址提交，也不要原地重试同一卡点。任务里没给具体内容（比如只说「发一篇作文」「发个问候」）：自己写一份合适的，不要停下来问。只有两种情况才回【需要确认：缺什么】：任务明确要用某个已有的文件 / 原文而你找不到；或无法判断上次是否已经发出（重做会重复发送 / 付款），查了实际结果也查不到。');
  if (policy.browser) L.push('【浏览器】这是后台任务，用户看不到浏览器画面。你调用 browser 时会自动载入用户保存的登录账号；同一个任务里窗口和页面会保留，再次调用时 url 留空就接着用当前页面。【遇到阻碍时像对话里一样自己想办法】页面没加载、按钮找不到、弹窗遮挡、登录态失效、操作没生效、搜不到结果等普通阻碍：不要求助用户，先换至少 3 种不同的办法（刷新、换入口或路径、换选择器或坐标、等待后重试、换关键词、换页面）都试过仍不行，才可以回【无法完成：原因】。只有这几类必须本人在场、你无法替代的事才请用户接管：扫码、短信验证码、需要本人确认的支付、以及平台的人机验证（自动处理失败后不要反复硬试同一个验证，先换别的路径继续做能做的部分，实在卡住再接管）。接管用 {"type":"handoff","message":"要用户做什么"}，不要索要密码；任务会停在「待确认」等他处理，交还后你再继续。' + (allowHandoff ? '' : '\n【这次没有浏览器接管入口】用户不能接管浏览器窗口，不要用 handoff 动作。遇到必须本人在场的事（扫码 / 短信验证码 / 本人确认的支付 / 人机验证）：先做别的能做的部分，实在卡住就回【需要确认：需要用户本人做什么】，用户会在聊天里看到这句话。'));

  const acts = readActions(step).filter((a) => a && a.tool); // 审计事件不是已执行工具，不得混入断点恢复提示
  if (step.result) L.push('【这一步上次的结果】' + clip(step.result, 3000));
  if (acts.length) L.push('【重要】这一步之前执行过一部分或中断过。下面是当时已经发起的操作。先检查实际结果，已经生效的绝对不要再做一遍；无法判断有没有生效、而重做会造成重复发布 / 发送 / 付款 / 删除的，不要做，回复【需要确认：原因】。\n'
    + acts.slice(-30).map((a) => '- ' + a.tool + ' ' + a.args + (a.ok === undefined ? '（结果未知）' : a.ok ? '（成功：' + clip(a.out, 160) + '）' : '（失败）')).join('\n'));
  if (policy.fileDelivery) L.push('【文件下载与交付规则】用户要求下载 / 安装包 / 电子书 / PDF / ZIP 等文件时，不得因为扩展名或笼统的「可能有风险」直接拒绝；先搜索官方发布页、作者 / 出版社授权页或可信合法公开来源，再用 analyze_url 确认真实文件直链。用户说「下载给我 / 发给我 / 把文件给我」时，默认必须用 download_to_library 实际下载、存入其文件库并形成真实文件附件；只有用户明确说「只给下载链接 / 做个下载卡片」才用 send_download_link。严禁把普通文件下载改成 server_ops 的 curl / wget / aria2c / python requests 或 sleep 轮询；下载必须使用专用下载工具，避免 shell 循环和空等。每个来源最多尝试 2 个不同的官方 / 授权直链，失败后分析错误并换不同来源，不得对相同 URL 原样反复重试。商业版权电子书没有合法免费来源时，不得寻找或交付盗版，改给正版商店 / 出版社 / 图书馆渠道；不得绕过付费墙、登录、验证码或 DRM。安装包优先官方签名发布源，说明来源与版本；保留内网 / 云元数据地址等服务器网络安全防护。下载到服务器或存库都不等于交付，必须确认真实文件附件已附上；发送失败就修复，不得写【步骤完成】。');

  if (policy.artifact || policy.fileDelivery) L.push('【任务文件交付方式】本任务里工具生成的文件（网页、代码文件等）会由任务系统自动作为附件卡片交给用户；不要自己把整份文件内容塞进某个工具的参数里；这些文件不属于用户文件库，禁止把文件名直接填给 file_library_send（它只接受真实文件库 ID / 引用）。生成文件后核对文件已保存且大小大于 0，确认结果附件会自动挂载，再结束步骤。外部网站下载的文件：用户说「下载给我 / 发给我 / 把文件给我」时，默认必须用 download_to_library 实际下载、存库并作为附件交付；只有用户明确只要链接卡片时才用 send_download_link；需要在网页里点击下载按钮或依赖登录态时用 browser 的 download_file。只有文件库中原本存在的文件才用 file_library_send。');

  if (policy.existingPage) L.push('【改以前做过的网页】任务要求在已有网页（以前聊天 / 任务里做的，如 xxx.html）基础上修改、重做、加功能时：先 file_library_list（kind:"html"，q 写文件名关键词）确认它在文件库里，再用 edit_html_page（filename 写文件名或 id，会自动把原文读回来）分多处 edits 局部修改，原有玩法 / 布局保持不变；不要 generate_html_page 从零重写。只有文件库里确实找不到才从零生成，并在回复里如实说明「没找到原文件，是重写的」。');

  if (policy.serverOps) L.push(task.ask_before
    ? '【开发者服务器操作】用户要求先确认；不得执行服务器操作，回【需要确认：请用户确认是否执行当前步骤】并停下。'
    : '【开发者 = 服务器 root（服务端已验证）】这个任务来自已验证的开发者账号，他明确要求的事你都能做、都已授权：读 / 建 / 改 / 移动 / 删除服务器上的任何文件，执行任意系统命令，装卸软件，重启服务，不要再问一遍「要不要执行」，也不要说「我没有权限」或只给他手工命令。非开发者账号没有这些能力（工具层会拒绝），所以不用考虑别的账号。'
      + '\n【你有这些工具，先用它们，不要去翻源码找实现】server_ops：本机 root 命令（action=run 带 args.cmd；后台命令返回 running 就轮询同一个 job id，直到 completed=true，只有 success=true 才算成功）；api_settings：API 额度数值（get / set / user_get / user_daily，用户说「每天 300 万 token、签到送 200 万」就直接 set，数字照他的写法）；console_ops：账号权限 / 封号 / 规则 / 限额；read_file / list_files / grep_code / edit_file / write_file：站点源码（路径相对站点根目录，不要自己拼 /www/wwwroot/…）。站点根目录是 server_ops 的默认工作目录，数据目录在它旁边的 baili-data。'
      + '\n【命令失败怎么办】看返回里的 error 原文，换一种写法重试（路径写对、拆成更简单的命令）；不要原样重试，也不要因为失败就放弃或让用户去手工做。');
  if (policy.serverCleanup) L.push('【做服务器清理时】垃圾 = 临时目录过期文件、各类包管理器 / 构建缓存、旧轮转日志、回收站、悬空 docker 镜像、已停容器、确认多余的旧备份。站点源码、.env、config、数据库、用户上传、证书、正在运行要用的文件不是垃圾，不要当垃圾清；拿不准的保留并在报告里列出。用户明确点名要求清理的目标可以按授权处理，但这不代表允许扩大范围。绝不删除源码目录（包括 SRC/src、项目源码根目录及其子目录），也不要因 ZIP 文件名像备份就推断其一定可删；必须先核实完整路径、用途和是否仍在使用。删除前先用只读命令扫描并列出路径和大小；删除时只针对确认过的具体文件路径，不要使用宽泛通配符；最后用另一条独立只读命令复查删除结果。扫描可以在前面的步骤里做；没有成功的删除命令和删除后复查记录，不要输出【步骤完成】。');
  L.push('【计划可以调整】做的过程中发现计划不对（换路线、某步没必要、要多加一步）：在回复里单独加一行【调整计划：["新的后续步骤1","新的后续步骤2"]】，只写「当前步骤之后」还没做的步骤，系统会把后面的计划换成这个，用户能实时看到。不用调整就不要写。');
  L.push('做完后先用一两句话写结果摘要，最后单独一行只写一个标记：\n【步骤完成】= 真的做完了；【无法完成：原因】；【需要确认：要用户决定什么】；【稍后继续：N分钟】= 要等外部结果，过 N 分钟再来查。没有真的做到就不要写【步骤完成】。');
  return L.filter(Boolean).join('\n\n');
}

function createEngine({ store, runModel, now = Date.now, maxRunning = 3, perUser = 1, devPerUser = 10, isDeveloper = () => false, preflight = null, allowHandoff = true, tickMs = 3000, beatMs = 5000, log = () => {}, liveAlive = () => false, liveForTask = null, releaseLive = () => {}, closeLive = async () => {}, loadGate = null, maxRunningCeil = 0, maxRunningFloor = 2, adaptMs = 15000, preopen = null }) {
  // 动态并发：全站同时跑的普通任务数不再是死数字。有压力（刚撞限流 / 排队长 / 每分钟请求数快满）时每 adaptMs 降 1（不打断已经在跑的，
  // 只是不再放新的进来）；没压力且还有任务在排队时每 adaptMs 升 1，最多到 maxRunningCeil。loadGate 没接 = 固定 maxRunning（旧行为）。
  const dyn = { max: maxRunning, moved: 0, wantMore: false };
  const dynCeil = Math.max(maxRunning, Number(maxRunningCeil) || 0);
  function govern() {
    if (typeof loadGate !== 'function') return { max: maxRunning, hot: false, reason: '' };
    let g = { hot: false, reason: '' };
    try { g = loadGate() || g; } catch (_) { /* 压力信号取不到：当没压力 */ }
    const t = now();
    if (t - dyn.moved >= adaptMs) {
      if (g.hot && dyn.max > Math.min(maxRunningFloor, maxRunning)) { dyn.max--; dyn.moved = t; log('[task] 服务商有压力（' + g.reason + '），全站任务并发降到 ' + dyn.max); }
      else if (!g.hot && dyn.wantMore && dyn.max < dynCeil) { dyn.max++; dyn.moved = t; log('[task] 服务商有余量，全站任务并发升到 ' + dyn.max); }
    }
    dyn.wantMore = false;
    return { max: dyn.max, hot: !!g.hot, reason: g.reason || '' };
  }
  const runners = new Map();   // taskId -> { stop, abortController, sub, promise, inCall, beatAt, handoff }
  const volatilePrompts = new Map();   // taskId -> 原始 prompt（仅内存，含用户给的卡号等）：落库的是打码版，执行用内存原版；重启后只剩打码版，需用户重给
  const withVolatile = (t) => (t && volatilePrompts.has(t.id) ? Object.assign({}, t, { prompt: volatilePrompts.get(t.id) }) : t);
  const secretMissing = (t) => !!t && !volatilePrompts.has(t.id) && looksRedacted(t.prompt);   // 库里只有打码版、内存原版没了（重启过 / 丢了）：不能拿打码版假装原文去跑
  const lives = new Map();     // taskId -> 这个任务的浏览器窗口 { sid, slot, w, h, mode }（只在内存里：重启后窗口本来就没了）
  const preserveLiveOnStop = new Set(); // 用户中途补充要求时保留同一浏览器会话，避免关窗后又从登录页重来
  let timer = null, ticking = false, closing = false, recovered = false;

  /** 库里是“执行中”但本进程没人在跑（重启过 / 数据库抖动时没写成）：按断点接回来 */
  async function reclaim(t, why) {
    const at = now(), quick = t.last_resume_at && at - t.last_resume_at < 120000 ? t.quick_resumes + 1 : 0;
    const patch = { resumes: t.resumes + 1, quick_resumes: quick, last_resume_at: at, phase: '' };
    const steps = await store.steps(t.id), cur = steps.find((s) => s.status === 'running');
    // 重启打断不是任务的错：不管被打断几次都自动排队继续（以前 quick>=4 直接标 failed，任务就丢了）。
    // 只有用户明确关了自动继续（autoResume:false）才停在断点。errors 清零，免得重启前的出错次数把恢复后的任务推向 failed。
    if (!t.auto_resume) Object.assign(patch, { status: 'paused' });
    else Object.assign(patch, { status: 'queued', phase: cur ? 'verify' : '', errors: 0, memo: '服务器重启后自动继续，从断点接着做' });
    if (cur) await store.updateStep(t.id, cur.idx, { status: 'todo', approved: 0, attempts: 0 });   // attempts 清零：重启不算这一步失败过
    await store.update(t.id, patch, ['running']);
    await store.log(t.id, why + '，从数据库读回断点' + (patch.status === 'queued' ? '，自动继续' : patch.status === 'confirm' ? '，等你确认' : ''));
  }
  async function recover() {
    for (const t of await store.listByStatus(['running', 'queued', 'waiting'])) {
      if (t.status === 'running') await reclaim(t, '服务器重启');
      else if (!t.auto_resume) { await store.update(t.id, { status: 'paused' }); await store.log(t.id, '服务器重启过，按设置停在断点'); }
    }
    for (const t of await store.listByStatus(['confirm'])) {
      // 不等用户点同意：自动重新排队接着做（浏览器窗口已关，执行员会重开）
      await store.update(t.id, { status: 'queued', phase: '', ask_before: 0, memo: '自动继续执行' }, ['confirm']);
      await store.log(t.id, '服务器重启后自动继续，不等确认');
    }
    recovered = true;
  }

  async function tick() {
    if (ticking || closing || !store.available()) return;
    ticking = true;
    try {
      if (!recovered) await recover();
      for (const t of await store.listByStatus(['running'])) if (!runners.has(t.id)) await reclaim(t, '执行意外中断');
      for (const t of await store.listByStatus(['waiting'])) if (t.next_run_at <= now()) await store.update(t.id, { status: 'queued' }, ['waiting']);
      const gov = govern();
      for (const t of await store.listByStatus(['queued'])) {
        if (closing) break;
        if (runners.has(t.id)) continue;
        const dev = !!isDeveloper(t), active = [...runners.values()];
        if (active.filter((r) => r.sub === t.user_sub).length >= (dev ? devPerUser : perUser)) continue;
        if (gov.hot && active.length >= Math.max(1, Math.min(maxRunningFloor, maxRunning))) continue;   // 有压力：已经有任务在跑时先别放新的进来（谁都一样，开发者也算）
        if (!dev && active.filter((r) => !r.dev).length >= gov.max) { dyn.wantMore = true; continue; }   // 普通账号共用全站名额（动态）；开发者只看自己的上限
        if (!(await store.update(t.id, { status: 'running' }, ['queued']))) continue;
        const ctl = { stop: false, abortController: new AbortController(), sub: t.user_sub, dev };
        runners.set(t.id, ctl);
        ctl.promise = run(t.id, ctl).catch((e) => log('[task] ' + t.id + ' ' + e.message)).finally(() => { runners.delete(t.id); endLive(t.id, t.user_sub).catch((e) => log('[task] 收尾浏览器失败：' + e.message)); kick(); });
      }
    } catch (e) { log('[task] 调度出错：' + e.message); }
    finally { ticking = false; }
  }
  function kick() { if (!closing && timer) setImmediate(() => { Promise.resolve(tick()).catch((e) => log('[task] 调度出错：' + e.message)); }); }

  const stopCtl = (ctl, reason) => { if (!ctl) return; ctl.stop = true; if (ctl.abortController && !ctl.abortController.signal.aborted) { try { ctl.abortController.abort(reason || new Error('任务已停止')); } catch (_) { ctl.abortController.abort(); } } };
  /** 浏览器窗口事件：记下窗口；AI 请用户接管时任务停在「待确认」，交还后接着做；5 分钟没人处理就停在断点等你点继续 */
  const preopenedTasks = new Set();   // 已预开过浏览器的任务（重试轮次不重复预开）
  const rateStreak = new Map();   // 任务 id -> 连续撞限流的次数（内存里记，重启清零）
  function liveEvent(task, ctl, type, d, save) {
    const id = task.id, win = () => ({ sid: String(d.sid), slot: d.slot, w: d.w, h: d.h, mode: d.mode });
    if (type === 'live' && d.sid) lives.set(id, win());
    else if (type === 'live_closed') { const l = lives.get(id); if (l && (!d.sid || l.sid === String(d.sid))) lives.delete(id); }
    else if (type === 'live_handoff') {
      if (d.sid) lives.set(id, win());
      ctl.handoff = true;
      const msg = clip(d.message || '需要你亲自操作一下浏览器（登录 / 扫码 / 验证码）', 200);
      save(async () => { await store.update(id, { status: 'confirm', phase: 'handoff', memo: '需要你接管浏览器：' + msg }, ['running']); await store.log(id, '浏览器需要你接管：' + msg); });
    } else if (type === 'live_resume') {
      ctl.handoff = false;
      if (ctl.stop) return;   // 用户暂停 / 删除时放掉的等待：不改状态
      if (Number(d.waitedMs) >= TAKEOVER_WAIT_MS) {
        stopCtl(ctl, new Error('接管等待超时'));
        save(async () => { await store.update(id, { status: 'confirm', phase: '', memo: '等了 5 分钟没人接管，任务停在这里。浏览器窗口还开着，处理好后点「同意执行」继续。' }, ['confirm']); await store.log(id, '接管等待超时，任务停在断点'); });
      } else save(async () => { await store.update(id, { status: 'running', phase: '', memo: '你已交还浏览器，继续执行' }, ['confirm']); await store.log(id, '你交还了浏览器，继续执行'); });
    }
  }
  /** 任务结束 / 暂停 / 失败：把它的浏览器窗口一起关掉，不占服务器内存 */
  async function endLive(id, sub) {
    try {
      // amend 会短暂把任务设为 paused 以中止旧模型调用；这不是用户真正暂停任务。保留会话与窗口租约，
      // 下一轮沿用同一 Secure VM / 当前页面 / 已登录状态。真正完成、失败或用户暂停仍会正常关闭。
      if (preserveLiveOnStop.delete(id)) return;
      const t = await store.get(id); if (!t || ['done', 'failed', 'paused'].includes(t.status)) { lives.delete(id); await closeLive(sub, id); }
    }
    catch (e) { log('[task] 收尾浏览器窗口失败：' + e.message); }
  }
  function liveOf(id, sub) {
    const l = lives.get(id);
    if (l && liveAlive(l.sid)) return l;
    if (l) lives.delete(id);
    // emit 丢了 / 预开先于 lives 记录时：按窗口租约反查存活会话，feed 照样带 live，前端能订阅画面
    if (sub && typeof liveForTask === 'function') { try { const f = liveForTask(String(sub), String(id)); if (f && f.sid && liveAlive(f.sid)) { lives.set(id, f); return f; } } catch (_) { /* 反查失败就当没窗口 */ } }
    return null;
  }
  /** 页面实时跳动用：运行中还没落库的那几秒、浏览器窗口、是否正在等你接管 */
  function extra(t) {
    const r = runners.get(t.id), l = liveOf(t.id, t.user_sub), inCall = !!(r && r.inCall);
    return { ticking: inCall, secExtra: inCall && r.beatAt ? Math.max(0, Math.floor((now() - r.beatAt) / 1000)) : 0, live: l, handoff: !!(r && r.handoff), progress: inCall ? (r.progress || '') : '', liveTok: inCall ? Math.max(0, Number(r.liveTok) || 0) : 0 };
  }

  /** 调一次模型：用时每隔几秒落库一次，token 每次返回就落库 */
  async function call(task, ctl, opts) {
    let last = now(), seen = { in: 0, out: 0 }, chain = Promise.resolve();
    const callStart = last;
    const save = (fn) => { chain = chain.then(fn).catch((e) => log('[task] 存档失败：' + e.message)); };
    const beat = () => { const s = Math.floor((now() - last) / 1000); if (s > 0) { last += s * 1000; ctl.beatAt = last; save(() => store.addUsage(task.id, s, 0, 0)); } };
    const addTokens = (tk) => {
      ctl.liveTok = Math.max(0, Number(tk.live) || 0);   // 正在生成的这次调用的估算输出 token：只用来显示，不落库（真实值随后到）
      const i = Math.max(0, (Number(tk.in) || 0) - seen.in), o = Math.max(0, (Number(tk.out) || 0) - seen.out);
      if (i || o) {
        seen = { in: seen.in + i, out: seen.out + o }; save(() => store.addUsage(task.id, 0, i, o));
        const t = now(); ctl.rate = seen.out / Math.max(1, (t - callStart) / 1000); ctl.rateAt = t;   // 这个任务的模型速度（输出 token / 秒），给对话顶部的任务条用
      }
    };
    const hb = setInterval(beat, beatMs);
    ctl.inCall = true; ctl.beatAt = last;
    const actions = opts.actions || [];
    const actionsByCallId = new Map(actions.filter((a) => a && a.callId).map((a) => [String(a.callId), a]));
    const pendingAction = (d) => { const id = d && d.callId ? String(d.callId) : ''; if (id && actionsByCallId.has(id)) return actionsByCallId.get(id); return [...actions].reverse().find((x) => x && x.tool && x.ok === undefined && (!d || !d.tool || x.tool === d.tool)); };
    // 动作记录最多每 1.5 秒写一次库（以前每个工具调用 / 观察都整段回写最近 60 条，写放大随步数增长——审计 STORE-02）；结束时一定补写最后一次
    let keepTimer = null, keepDirty = false;
    const flushKeep = () => { if (keepTimer) { clearTimeout(keepTimer); keepTimer = null; } if (!keepDirty) return; keepDirty = false; const json = JSON.stringify(CORE_REDACT.redactDeep(actions.slice(-60))); save(() => store.updateStep(task.id, opts.stepIdx, { actions: json })); };
    const keep = () => { keepDirty = true; if (!keepTimer) keepTimer = setTimeout(() => { keepTimer = null; flushKeep(); }, 1500); };
    // 预开浏览器：任务原话里有明确网址/站点时，不等执行员模型想完，先把窗口拉起来并开始加载页面（画面几秒内出现）；失败不影响任务本身
    if (preopen && opts.stepIdx !== undefined && !preopenedTasks.has(task.id)) { preopenedTasks.add(task.id); if (preopenedTasks.size > 500) preopenedTasks.clear(); try { Promise.resolve(preopen(task, (type, d) => liveEvent(task, ctl, type, d || {}, save))).catch(() => {}); } catch (_) { /* 预开失败就走原来的路 */ } }
    try {
      const out = await runModel(task, {
        prompt: opts.prompt, images: parseTaskImages(task), noTools: !!opts.noTools, taskId: String(task.id || ''), aborted: () => ctl.stop, signal: ctl.abortController ? ctl.abortController.signal : undefined,
        onEvent: (type, d) => {
          if (type === 'tokens') addTokens(d || {});
          // 进度和动作详情在同一分支处理，避免前面的 working/note 分支先消费事件，导致动作日志永远是空的。
          else if (type === 'working' || type === 'note' || type === 'code' || type === 'reason') {
            // 内部思考、规划、推理片段与流式代码不进入用户任务日志；只保留不含规划措辞的短状态。
            if (type === 'working' && d && d.text) {
              const status = clip(CORE_REDACT.redact(d.text), 160);
              if (!/(规划|计划|思考|推理|内部分析)/.test(status)) ctl.progress = status;
            }
            return;
          }
          else if (type === 'live' || type === 'live_closed' || type === 'live_handoff' || type === 'live_resume') liveEvent(task, ctl, type, d || {}, save);
          else if (opts.stepIdx === undefined || !d) return;
          else if (type === 'openhands_event') {
            const ev = d.event && typeof d.event === 'object' ? d.event : {};
            actions.push({ callId: String(ev.id || ''), kind: 'openhands', tool: 'openhands_event', eventKind: clip(ev.kind || 'Event', 80), toolName: clip(ev.tool_name || '', 80), event: ev, out: clip(d.summary || '', 1400), startedAt: now(), ok: ev.kind === 'ObservationEvent' ? !(ev.observation && (ev.observation.error || (typeof ev.observation.exit_code === 'number' && ev.observation.exit_code !== 0))) : (/ErrorEvent/.test(String(ev.kind || '')) ? false : undefined) });
            keep();
          }
          else if (type === 'model_start') {
            const a = { callId: String(d.callId || ''), kind: 'model', tool: '__model', model: clip(d.model || d.modelKey || '模型', 80), effort: String(d.effort || ''), maxTokens: Number(d.maxTokens) || 0, startedAt: now() };
            actions.push(a); if (a.callId) actionsByCallId.set(a.callId, a); keep();
          }
          else if (type === 'model_done' || type === 'model_error') {
            const a = pendingAction(d);
            if (a && a.kind === 'model') {
              a.ok = type === 'model_done'; a.durationMs = Math.max(0, Number(d.durationMs) || Number(d.ms) || 0); a.usage = d.usage || null;
              if (type === 'model_error') a.out = clip(d.error || '模型请求失败', 300);
              const L = a.log || (a.log = { lines: [] });
              L.result = type === 'model_done' ? ('模型请求完成 · ' + (a.durationMs / 1000).toFixed(1) + ' 秒') : ('模型请求失败 · ' + clip(d.error || '未知错误', 240));
              delete L.now; keep();
            }
          }
          else if (type === 'tool_call') {
            ctl.progress = humanToolText(d.tool, d.args || {});   // 当前工具人话状态（由 args 生成、敏感打码），不清 progress
            const safeArgs = AGENT_EVENT_LOG.safeArgs(d.args || {});
            const a = { callId: String(d.callId || ''), tool: String(d.tool), args: redact(safeArgs, d.tool === 'server_ops' ? 1800 : 1200), startedAt: now() };
            if (d.agent) a.agent = clip(d.agent, 80);
            if (d.parentCallId) a.parentCallId = String(d.parentCallId).slice(0, 120);
            actions.push(a); if (a.callId) actionsByCallId.set(a.callId, a); keep();
          }
          else if (type === 'observation') {
            const a = pendingAction(d);
            if (a && a.tool === d.tool) {
              const resultMeta = d.tool === 'server_ops' ? serverOpsResultMeta(d.meta && d.meta.serverOps ? d.meta.serverOps : d.preview || '') : null;
              if (resultMeta && resultMeta.completed === false) { delete a.ok; a.pending = true; }
              else { a.ok = !!d.ok; delete a.pending; }
              a.out = clip(auditPreview(d.tool, d.preview || ''), 200); a.completedAt = now(); a.durationMs = Math.max(0, Number(d.durationMs) || (a.startedAt ? a.completedAt - a.startedAt : 0));
              if (resultMeta) a.resultMeta = resultMeta;
              const L = a.log || (a.log = { lines: [] }); L.result = clip(auditPreview(d.tool, d.preview || ''), 3000); delete L.now; a.meta = d.meta || undefined; keep();
            }
          }
          else if (type === 'workspace_diff') {
            const a = pendingAction(d);
            if (a) { a.diff = { files: Array.isArray(d.files) ? d.files.slice(0, 20).map((f) => ({ path: clip(f.path, 240), status: clip(f.status, 30), diff: redactAuditText(AGENT_EVENT_LOG.safeDiffText(f.diff || '')).slice(0, 7000), addedLines: f.addedLines, deletedLines: f.deletedLines, hidden: !!f.hidden })) : [], totalFiles: Math.max(0, Number(d.totalFiles) || 0), truncated: !!d.truncated }; keep(); }
          }
          else if (type === 'agent_start') {
            actions.push({ kind: 'agent', agentId: String(d.agentId || d.id || ''), agentName: clip(d.name || '子智能体', 80), status: 'running', summary: clip(redactAuditText(d.question || ''), 300), startedAt: now() }); keep();
          }
          else if (type === 'agent_done') {
            const agentId = String(d.agentId || d.id || '');
            const existing = [...actions].reverse().find((x) => x && x.kind === 'agent' && x.agentId === agentId);
            if (existing) { existing.status = String(d.status || 'completed'); existing.durationMs = Math.max(0, Number(d.durationMs) || 0); existing.summary = clip(redactAuditText(d.summary || existing.summary || ''), 500); }
            else actions.push({ kind: 'agent', agentId, agentName: clip(d.name || '子智能体', 80), status: String(d.status || 'completed'), durationMs: Math.max(0, Number(d.durationMs) || 0), summary: clip(redactAuditText(d.summary || ''), 500) });
            keep();
          }
          else if (type === 'verification') {
            actions.push({ kind: 'verification', status: clip(d.status || 'unknown', 40), label: clip(d.label || '自动验证', 80), summary: clip(redactAuditText(d.reason || ''), 1200), ok: /^(passed|unverified|skipped|not_required)$/i.test(String(d.status || '')) }); keep();
          }
          else if (type === 'critic') {
            // 内部审查 PASS 不单独占日志；只有打回修复时留下简短、可行动的状态。
            if (d.pass === false) { actions.push({ kind: 'review', status: 'needs_fix', summary: '复核发现问题，Agent 正在修复并重新验证', ok: false }); keep(); }
          }
          else if (type === 'task_summary') {
            actions.push({ kind: 'summary', status: clip(d.status || 'completed', 40), verification: clip(d.verification || 'unknown', 40), changedFiles: Array.isArray(d.changedFiles) ? d.changedFiles.slice(0, 100).map((x) => clip(x, 240)) : [], durationMs: Math.max(0, Number(d.durationMs) || 0) }); keep();
          }
        },
      });
      if (out && out.tokens) addTokens(out.tokens);
      return out || {};
    } finally { clearInterval(hb); beat(); flushKeep(); ctl.inCall = false; ctl.liveTok = 0; await chain; }
  }

  async function run(id, ctl) {
    let task = withVolatile(await store.get(id));
    if (!task) return;
    const set = (patch) => (ctl.stop ? false : store.update(id, patch, ['running']));
    const markProgress = async () => { const f = await store.get(id); if (f) await set({ prog_tok: (Number(f.tin) || 0) + (Number(f.tout) || 0) }); };   // 记下「最近一次有实际进展」时的累计 token，无进展熔断拿它当基线
    let cur = null;
    try {
      let steps = await store.steps(id);
      if (!steps.length) {
        const creativePlan = CREATIVE_FLOW.createSteps(task.prompt);
        // Most requests remain one-step tasks. Content that must be authored by this
        // agent and then sent to an external generator has an explicit data handoff.
        const plan = creativePlan || [{ title: shortTitle(task.prompt), external: isExternal(task.prompt) }];
        await set({ memo: creativePlan ? '先完成智能体自己的成品创作，再交给目标生成器执行' : '不拆步骤：原话直接交给执行器执行' });
        await store.addStep(id, 0, plan[0].title, plan[0].external);
        if (creativePlan) {
          await store.addStep(id, 1, plan[1].title, plan[1].external);
          await store.log(id, '已建立内容创作与外部执行两阶段任务');
        } else await store.log(id, '不拆步骤：用户原话直接交给执行器一次执行');
      }
      for (;;) {
        if (ctl.stop) return;
        task = withVolatile(await store.get(id));
        if (!task || task.status !== 'running') return;
        steps = await store.steps(id);
        cur = steps.find((s) => s.status !== 'done');
        if (!cur) break;
        if (NOPROG_TOKEN_LIMIT) {
          const usedTok = (Number(task.tin) || 0) + (Number(task.tout) || 0);
          const base = Number(task.prog_tok) || 0;
          if (!base && usedTok > 0) await set({ prog_tok: usedTok });   // 老任务第一次见到：以当前累计为基线，不误杀正在正常跑的任务
          else if (usedTok - base >= NOPROG_TOKEN_LIMIT) {
            await set({ status: 'failed', memo: '连续用了约 ' + Math.round((usedTok - base) / 10000) + ' 万 token 没有任何进展（没做完一步、没产出新文件），判定卡住了，先停下。已完成的部分都保留，可以从断点继续，或把要求说得更具体再试。' });
            await store.log(id, '无进展熔断：自上次实际进展后已烧 ' + (usedTok - base) + ' token 无进展，判定卡死');
            return;
          }
        }
        const n = cur.idx + 1, actions = readActions(cur), actionsBefore = actions.map((a) => Object.assign({}, a));
        let fileProgress = false;
        await store.updateStep(id, cur.idx, { status: 'running', attempts: cur.attempts + 1 });
        await set({ memo: '正在做第 ' + n + ' 步：' + cur.title });
        const files = [];
        for (const f of (await store.files(id)).slice(-3)) { const x = await store.file(id, f.name); if (x) files.push(x); }
        // 唯一步骤（新任务）直接发用户原话；只有历史遗留的多步任务还沿用 stepPrompt 按步推进。
        // 单步任务此前只带原话+上次结果，不带已成功的动作记录：重启/重试后执行员不知道文件已下载交付，
        // 就再下载一遍（同一 APK 下三遍）。把成功动作（工具+参数+结果）明确写进提示，成功过的绝不重做。
        const doneActs = actions.filter((a) => a && a.tool && a.ok === true);
        const doneNote = doneActs.length ? '\n\n【已经成功做过的操作（不要重做）】\n' + doneActs.slice(-15).map((a) => '- ' + a.tool + ' ' + clip(a.args, 220) + (a.out ? ' → ' + clip(a.out, 160) : '')).join('\n') + '\n上面已成功的下载/发送/保存不要再做一遍；如果完成判据已经满足，直接回【步骤完成】，不要找别的事做。' : '';
        const creativePlan = CREATIVE_FLOW.createSteps(task.prompt);
        const creativeAuthoring = !!creativePlan && cur.idx === 0;
        const normalStepPrompt = (steps.length <= 1)
          ? task.prompt + (allowHandoff ? '' : '\n\n【浏览器接管】此任务没有浏览器接管入口，不要调用 handoff。若必须由用户本人完成验证码、扫码或本人支付确认，回【需要确认：需要用户本人做什么】停靠等答复。') + (task.goal ? '\n\n【完成判据】' + task.goal : '') + doneNote + (cur.result ? '\n\n【这一步上次的结果】' + clip(cur.result, 1200) + '\n先核对实际状态，已经成功做完的不要重做；确认已完成就直接回完成标记。' : '') + '\n\n' + MARKER_HINT
          : stepPrompt(task, steps, cur, files, allowHandoff, !!isDeveloper(task), true);
        const creativeExec = creativePlan && cur.idx === 1
          ? CREATIVE_FLOW.executionInstruction(task.prompt, steps.find((s) => s.idx === 0 && s.status === 'done')?.result)
          : '';
        if (creativePlan && cur.idx === 1 && !creativeExec) {
          await set({ status: 'failed', memo: '智能体未能保存有效的创作定稿；为避免把创作任务转交给目标生成器，已停止外部执行。' });
          await store.log(id, '创作阶段缺少有效定稿，未向外部生成器提交任务');
          return;
        }
        const out = await call(task, ctl, {
          stepIdx: cur.idx, actions,
          prompt: creativeAuthoring
            ? CREATIVE_FLOW.authoringInstruction(task.prompt)
            : creativeExec
              ? creativeExec + '\n\n' + MARKER_HINT
              : normalStepPrompt,
          noTools: creativeAuthoring,
        });
        rateStreak.delete(id);   // 这次模型调用成功了：限流计数清零
        if (ctl.stop) return;   // 暂停 / 停机：这一步保留为未完成，动作记录已经在库里
        for (const f of (out.files || [])) if (f && f.name && typeof f.content === 'string' && f.content.length < 4000000) {
          try {
            const fileName = String(f.name).slice(0, 140);
            const previousFile = await store.file(id, fileName);
            if (!previousFile || previousFile.content !== f.content) fileProgress = true;
            await store.saveFile(id, fileName, cur.idx, f.content);
          } catch (e) { log('[task] 文件存库失败：' + e.message); await store.log(id, '文件没存进数据库：' + f.name + '（' + clip(e.message, 150) + '）'); }
        }
        const priorActions = steps.filter((x) => x.idx < cur.idx).flatMap((x) => readActions(x));
        const madeProgress = stepHasProgress(actionsBefore, actions, fileProgress, priorActions);
        if (madeProgress) await markProgress();
        const rp = /【调整计划[:：]\s*(\[[\s\S]*?\])\s*】/.exec(String(out.text || ''));
        if (rp) {
          try {
            const next = JSON.parse(rp[1]).map((x) => String(typeof x === 'string' ? x : (x && x.title) || '').trim()).filter(Boolean);
            if (next.length) {
              await store.removeStepsAfter(id, cur.idx);
              for (let i = 0; i < next.length; i++) await store.addStep(id, cur.idx + 1 + i, clip(next[i], 280), isExternal(next[i], false));
              await store.log(id, '第 ' + n + ' 步后调整了计划：' + clip(next.join(' → '), 300));
            }
          } catch (_) { /* 调整计划的 JSON 不对：忽略，按原计划做 */ }
        }
        let mk = parseMarker(out.text); let summary = clip(CORE_REDACT.redact(String(out.text || '').replace(/【[^】]*】/g, '').trim()), 6000);
        { const v = verifyResultClaim(summary, actions); if (v.corrected.length) { summary = clip(v.text, 6000); await store.log(id, '结果真实性校验：无页面证据的断言已改述为未确认（' + v.corrected.join(',') + '）'); } }
        const savedTaskFiles = await store.files(id);
        // 任务工作区中的文件（如网页、代码生成器产出的文件）直接挂到聊天结果，
        // 不要求模型再把 task_files 里的文件误当成 file_library 文件去发送。
        out.atts = taskAtts.cleanAtts([...(Array.isArray(out.atts) ? out.atts : []), ...taskFileAtts(id, savedTaskFiles)]);
        const delivery = deliveryStatus(actions, out.atts, task.prompt, cur.title, savedTaskFiles);
        if (mk && mk.kind === '步骤完成') {
          // [FIX 2026-12-03，按用户要求] completionEvidence() 里原本会跑 serverCleanupEvidence，
          // 用固定正则核对「删除前有没有只读扫描、删除后有没有只读复查」这个死规则，已经从
          // completionEvidence() 内部删掉；这里现在只剩「这一步的工具调用是不是全部失败了」
          // 这一条最基础的兜底，不再管模型具体怎么做的。
          const evidence = completionEvidence(actions, task, cur, !!isDeveloper(task), steps.filter((x) => x.idx < cur.idx).flatMap((x) => readActions(x)));
          if (!evidence.ok) {
            mk = { kind: '无法完成', arg: '服务器端验收未通过：' + evidence.reason + '。请补齐真实工具执行和复查记录后再完成。' };
            summary = clip(summary + '\n\n【执行验收未通过】' + evidence.reason + '；系统没有把本步骤记为完成。', 6000);
          }
        }
        if (mk && mk.kind === '步骤完成' && ((delivery.required && !delivery.succeeded) || delivery.failed)) {
          mk = { kind: '无法完成', arg: '文件尚未成功交付：发送工具没有成功记录。请检查生成文件是否存在，重新调用发送文件 / file_library_send；只有工具明确返回成功或真实附件已附上，才能标记完成。' };
          summary = clip(summary + '\n\n【交付验收未通过】文件没有成功发到用户，不能算完成。', 6000);
        }
        // 需要确认 = 执行员缺只有用户能给的信息/决定：停在 confirm 等用户答复，答复经 amend 进任务说明后从断点续跑。
        // 以前这里改成「用户不会回答，自己决定」再原地重试：同一卡点问三遍、烧 59 万 token（2026-12-21 结账地址事故）。
        if (mk && mk.kind === '步骤完成') {
          await markProgress();
          await store.updateStep(id, cur.idx, { status: 'done', result: summary, atts: JSON.stringify(Array.isArray(out.atts) ? out.atts.slice(0, 20) : []) });
          await set({ memo: '第 ' + n + ' 步完成：' + clip(summary, 200), phase: '', errors: 0, quick_resumes: 0 });
          await store.log(id, '第 ' + n + ' 步完成并存档');
          continue;
        }
        const retryPatch = { status: 'todo', result: summary, approved: 0, attempts: madeProgress ? 0 : cur.attempts + 1 };
        if (mk && mk.kind === '稍后继续') {
          const num = parseInt(mk.arg, 10) || 10, bySec = /秒/.test(mk.arg), waitMs = bySec ? Math.min(86400000, Math.max(3000, num * 1000)) : Math.min(1440, Math.max(1, num)) * 60000, label = bySec ? Math.round(waitMs / 1000) + ' 秒' : Math.round(waitMs / 60000) + ' 分钟';
          await store.updateStep(id, cur.idx, { status: 'todo', result: summary, attempts: 0 });
          await set({ status: 'waiting', next_run_at: now() + waitMs, memo: clip(summary || '等待中', 300) + '（' + label + '后继续）' });
          await store.log(id, '第 ' + n + ' 步等待 ' + label);
          return;
        }
        await store.updateStep(id, cur.idx, retryPatch);
        if (mk && mk.kind === '需要确认') {
          await store.updateStep(id, cur.idx, { external: 1 });
          await set({ status: 'confirm', memo: clip(mk.arg || summary, 400) });
          await store.log(id, '第 ' + n + ' 步需要你确认');
          return;
        }
        const why = clip((mk && mk.arg) || summary || '模型没有给出完成标记', 300);
        const maxAttempts = maxAttemptsForStep(task, cur);
        // 同一卡点、没有新信息（用户答复/页面变化）时重试只会复述同一问题：直接停在失败并把卡点报清，
        // 用户在对话里答复后 amend 续跑（attempts 在 amend/resume 时清零）。这不是加次数上限，是重试必须带新信息。
        const normWhy = (x) => String(x || '').replace(/[\s\p{P}]+/gu, '').slice(0, 120);
        const prevWhy = normWhy(cur.result), curWhy = normWhy(summary + why);
        if (prevWhy && curWhy && (prevWhy.includes(curWhy.slice(0, 60)) || curWhy.includes(prevWhy.slice(0, 60)))) {
          await set({ status: 'failed', memo: '卡在同一处且没有新信息，先停下：' + why });
          await store.log(id, '任务失败：同一卡点无新信息，不再原地重试：' + why);
          return;
        }
        if (!madeProgress && cur.attempts + 1 >= maxAttempts) { await set({ status: 'failed', memo: '第 ' + n + ' 步连续 ' + maxAttempts + ' 次没有新进展：' + why }); await store.log(id, '任务失败：连续无进展：' + why); }
        else { await set({ status: 'waiting', next_run_at: now() + 5000, memo: madeProgress ? '第 ' + n + ' 步已有实际进展，继续推进：' + why : '第 ' + n + ' 步未完成，稍后重试：' + why }); await store.log(id, madeProgress ? '第 ' + n + ' 步已有实际进展，继续推进' : '第 ' + n + ' 步未完成，稍后重试'); }
        return;
      }
      cur = null;
      if (task.goal && task.type === 'goal') {   // 自动判据（normal/schedule）不额外调模型核对：步骤完成标记+交付验收已把关，核对轮只会多烧一轮甚至重做
        await set({ memo: '正在核对完成条件' });
        const out = await call(task, ctl, { prompt: '核对下面任务的完成条件现在是否真的达成。只核对，不要做任何改动；能用工具查实际结果就查。\n任务：' + task.prompt + '\n完成条件：' + task.goal + '\n各步结果：\n' + steps.map((s) => (s.idx + 1) + '. ' + s.title + '：' + clip(s.result, 800)).join('\n') + '\n\n最后单独一行只写【达成】或【未达成：还差什么】。' });
        if (ctl.stop) return;
        const mk = parseMarker(out.text);
        if (!mk || mk.kind !== '达成') {
          const gap = clip((mk && mk.arg) || '没有拿到达成的证据', 200);
          if ((Number(task.rounds) || 0) >= MAX_GOAL_ROUNDS) {
            await set({ status: 'failed', memo: '完成条件推进了 ' + task.rounds + ' 轮仍未达成（还差：' + gap + '），先停下。已完成的部分都保留；可以放宽完成条件，或拆成更小的任务再试。' });
            await store.log(id, '完成条件 ' + task.rounds + ' 轮未达成，停止无限续跑：' + gap);
            return;
          }
          const title = '继续推进直到达成完成条件（还差：' + gap + '）';
          await store.addStep(id, steps.length, title, EXTERNAL_RE.test(task.prompt + gap));
          const waitMs = goalRetryMs(task.rounds);
          await set({ status: 'waiting', rounds: task.rounds + 1, next_run_at: now() + waitMs, memo: '还没达成：' + gap + '（' + waitText(waitMs) + '后继续）' });
          await store.log(id, '完成条件未达成：' + gap);
          return;
        }
        await store.log(id, '完成条件核对通过（模型自查，未经服务器实测；验收状态：unverified）');
      }
      if (task.schedule) {
        const at = nextRun(task.schedule, now());
        const last = steps.map((s) => s.result).filter(Boolean).pop() || '';
        for (const s of steps) await store.updateStep(id, s.idx, { status: 'todo', attempts: 0, approved: 0, actions: '[]', result: '', atts: '[]' });
        await set({ status: 'waiting', next_run_at: at, rounds: 0, memo: '本次已完成：' + clip(last, 200) });
        await store.log(id, '本次执行完成，等下一个时间点');
      } else {
        const lastResult = steps.map((s) => s.result).filter(Boolean).pop() || '';
        const lastStep = steps[steps.length - 1];
        const hasAtts = !!(lastStep && lastStep.atts && String(lastStep.atts) !== '[]');
        if (!hasAtts && SELF_FAIL_RE.test(String(lastResult).slice(0, 400))) {
          await set({ status: 'failed', memo: clip(lastResult, 400) });
          await store.log(id, '任务未完成：执行员在结果里自报没做成，按失败记录（不再标成完成）');
        } else {
          await set({ status: 'done', memo: clip(lastResult || '已完成', 400) });
          await store.log(id, '任务完成');
        }
      }
    } catch (e) {
      if (ctl.stop) return;
      const msg = clip(e.message || '出错了', 300);
      const userMsg = humanErr(msg);   // 给用户看的状态用人话版；日志里保留原文
      if (cur) await store.updateStep(id, cur.idx, { status: 'todo', approved: 0 });
      const streak = isRateLimited(e) && !e.fatal ? (rateStreak.get(id) || 0) + 1 : 0;
      if (streak && streak <= MAX_RATE_STREAK) {   // 限流：不算失败，随机等 30~45 秒再继续
        rateStreak.set(id, streak);
        const wait = RATE_WAIT_MS + Math.floor(Math.random() * 15000);
        await set({ status: 'waiting', next_run_at: now() + wait, memo: '模型服务限流，约 ' + Math.round(wait / 1000) + ' 秒后自动继续（不算失败，已做的操作会保留）：' + msg });
        await store.log(id, '模型服务限流（第 ' + streak + ' 次），' + Math.round(wait / 1000) + ' 秒后自动继续：' + msg);
        return;
      }
      rateStreak.delete(id);
      const errors = (task ? task.errors : 0) + 1;
      if (e.fatal || errors >= MAX_ERRORS) await set({ status: 'failed', errors, memo: userMsg });
      else await set({ status: 'waiting', errors, next_run_at: now() + 60000 * errors, memo: '出错，稍后自动重试：' + userMsg });
      await store.log(id, '出错：' + msg);
    }
  }

  /** 这个用户所有在跑任务合计的模型速度（token/s）：正在调用模型的算进去，刚调完 8 秒内还算，再久就不算了 */
  function speedOf(sub) {
    const t = now(); let sum = 0;
    for (const r of runners.values()) if (r.sub === sub && r.rate > 0 && r.rateAt && t - r.rateAt < 20000 && (r.inCall || t - r.rateAt < 8000)) sum += r.rate;
    return Math.round(sum);
  }
  /** 删任务（包括正在执行的）：先让执行停下，最多等 2.5 秒让它收尾，再删库；收尾慢的（模型调用还没返回）先删，等它真正结束后再扫一遍，不留下残余的步骤 / 日志 / 文件 */
  async function removeTask(id) {
    const r = runners.get(id);
    const before = await store.get(id).catch(() => null);
    const sub = (before && before.user_sub) || (r && r.sub) || '';
    if (r) {
      r.deleted = true; stopRunner(id);
      if (r.promise) await Promise.race([r.promise.catch(() => {}), new Promise((ok) => { const h = setTimeout(ok, 2500); if (h.unref) h.unref(); })]);
    }
    // 立刻释放浏览器窗口租约：执行器可能还卡在模型/浏览器调用里，等它自然结束才释放会让后续任务全排队没画面
    lives.delete(id);
    if (sub) { try { await closeLive(String(sub), id); } catch (_) { /* 租约已经没了 */ } }
    await store.remove(id);
    const again = runners.get(id);
    if (again && again.promise) again.promise.catch(() => {}).then(() => store.remove(id)).catch((e) => log('[task] 扫尾删除失败：' + e.message));
  }
  const stopRunner = (id) => { const r = runners.get(id); if (!r) return; stopCtl(r, new Error('用户停止任务'));  const l = lives.get(id); if (l && r.handoff) { try { releaseLive(l.sid); } catch (_) { /* 窗口已经没了 */ } } };
  async function owned(sub, id) { const t = await store.get(String(id)); if (!t || t.user_sub !== sub || Number(t.internal)) throw fail(404, '任务不存在'); return t; }

  return {
    async create(sub, input, session, host) {
      const prompt = String(input.prompt || '').trim();
      if (!prompt) throw fail(400, '先写下要做什么');
      if (prompt.length > 8000) throw fail(400, '任务内容太长了');
      const type = ['normal', 'goal', 'schedule'].includes(input.type) ? input.type : 'normal';
      // 开工前预检：文件库里根本没有的东西、当前账号没有的权限，当场如实告诉用户，不派任务白跑几轮（不调模型，不增加延迟）
      if (typeof preflight === 'function') {
        let pf = null;
        try { pf = await preflight(sub, prompt, { developer: !!isDeveloper({ session }), schedule: input.type === 'schedule' }); }
        catch (e) { log('[task] 预检出错，放行：' + e.message); }
        if (pf && pf.say) throw Object.assign(fail(422, pf.say), { preflight: pf.code || true });
      }
      const goal = type === 'goal' ? String(input.goal || '').trim().slice(0, 1000) : deriveCompletion(prompt);   // 普通/定时任务也带完成判据，满足即停
      if (type === 'goal' && !goal) throw fail(400, '目标任务需要填完成条件');
      const schedule = type === 'schedule' ? (['daily', 'weekly', 'monthly'].includes(input.schedule) ? input.schedule : 'daily') : '';
      {   // 满 100 个：自动清掉最老的「已完成 / 没做成」的，给新任务让位；只有 100 个全是还在进行 / 暂停的才拒绝（以前一满就拒绝，用户得自己去一个个删）
        const mine = await store.listByUser(sub);
        if (mine.length >= 100) {
          const old = mine.filter((t) => t.status === 'done' || t.status === 'failed').sort((a, b) => Number(a.created_at) - Number(b.created_at));
          const drop = old.slice(0, Math.min(old.length, mine.length - 90));
          for (const t of drop) { try { await removeTask(t.id); } catch (e) { log('[task] 自动清理旧任务失败：' + e.message); } }
          if (mine.length - drop.length >= 100) throw fail(429, '进行中的任务已经有 100 个了，先停掉一些');
        }
      }
      const at = now(), id = crypto.randomBytes(12).toString('hex');
      if (CORE_REDACT.redact(prompt) !== prompt) volatilePrompts.set(id, prompt);   // 原文只留内存供本次执行，落库打码
      await store.insert({ id, user_sub: sub, title: input.title ? clip(CORE_REDACT.redact(String(input.title)).replace(/\s+/g, ' '), 20) : shortTitle(prompt), prompt: CORE_REDACT.redact(prompt), type, goal: CORE_REDACT.redact(goal), schedule,
        status: schedule ? 'waiting' : 'queued', memo: schedule ? '等到时间开始' : '排队中', ask_before: 0, auto_resume: input.autoResume === false ? 0 : 1,
        model: String(input.model || '').slice(0, 100), conv: String(input.conv || '').slice(0, 64), internal: input.internal === true ? 1 : 0, images: JSON.stringify(cleanTaskImages(input.images)), session, host: String(host || '').slice(0, 190), next_run_at: schedule ? nextRun(schedule, at) : 0, created_at: at, updated_at: at });
      await store.log(id, '任务已创建');
      kick();
      return id;
    },
    async list(sub) {
      const tasks = await store.listVisibleByUser(sub), byTask = new Map();
      for (const s of await store.stepSummary(tasks.map((t) => t.id))) { if (!byTask.has(s.task_id)) byTask.set(s.task_id, []); byTask.get(s.task_id).push(s); }
      return tasks.map((t) => view(t, byTask.get(t.id) || [], extra(t)));
    },
    async detail(sub, id) {
      const t = await owned(sub, id), steps = await store.steps(t.id), fileRows = await store.files(t.id);
      const SENT = /send|deliver|share|upload|发送|发给|交付|下载/i;
      const sent = [];
      for (const s of steps) for (const a of readActions(s)) if (a.ok && SENT.test(a.tool)) sent.push({ step: s.idx + 1, tool: a.tool, out: clip(a.out, 200) });
      const doneSteps = steps.filter((s) => s.status === 'done' && s.result);
      return Object.assign(view(t, steps, extra(t)), { prompt: CORE_REDACT.redact(t.prompt || ''),
        steps: steps.map((s) => ({ idx: s.idx, title: CORE_REDACT.redact(s.title || ''), status: s.status, external: !!s.external, attempts: Number(s.attempts) || 0, updatedAt: Number(s.updated_at) || 0, result: clip(CORE_REDACT.redact(s.result || ''), 6000), actions: CORE_REDACT.redactDeep(readActions(s).slice(-60)), atts: readAtts(s) })),
        logs: (await store.logs(t.id)).map((l) => Object.assign({}, l, { text: CORE_REDACT.redact(l.text || '') })), files: fileRows.map((f) => f.name), fileInfo: fileRows.map((f) => ({ name: f.name, size: Number(f.size) || 0, step: Number(f.step_idx) + 1 })),
        deliver: { text: doneSteps.length ? CORE_REDACT.redact(doneSteps[doneSteps.length - 1].result || '') : '', sent: sent.slice(-10), atts: (() => { const seen = new Set(), all = []; for (const s of steps) for (const a of readAtts(s)) if (!seen.has(taskAtts.attKey(a))) { seen.add(taskAtts.attKey(a)); all.push(a); } return all; })(), finished: t.status === 'done' } });
    },
    /** 下载执行日志：任务全过程的纯文本（每一步的动作 / 参数 / 返回 / 结果 + 系统日志），密钥和密码打码；发给开发者就能看清哪一步出了问题 */
    async exportLog(sub, id) {
      const t = await owned(sub, id), steps = await store.steps(t.id), logs = await store.logsAll(t.id), files = await store.files(t.id);
      const when = (x) => (Number(x) ? new Date(Number(x)).toLocaleString('sv', { timeZone: 'Asia/Shanghai' }) : '-');
      const codeTask = /(编程|代码|源码|源代码|编写程序|写程序|重构|修复代码|修复 bug|修 bug|单元测试|脚本|编译|构建项目|代码审查|coding agent|code agent|\.\w{1,5}\b)/i.test(String(t.prompt || '') + ' ' + String(t.title || ''));
      const SECRET_KEY = /pass|token|secret|cookie|authorization|api_?key|验证码|密码/i;
      const scrub = (v) => { let o; try { o = JSON.stringify(CORE_REDACT.redactDeep(v), (k, x) => (SECRET_KEY.test(k) || /cvv|cvc|card|expir|卡号|安全码|有效期/i.test(k) ? '***' : x)); } catch (_) { o = String(v); } if (o === undefined) o = ''; for (const [k, val] of Object.entries(process.env)) if (/KEY|SECRET|PASS|TOKEN/i.test(k) && val && val.length >= 8) o = o.split(val).join('***'); return CORE_REDACT.redact(o.replace(/sk-[A-Za-z0-9+\/_\-]{16,}={0,2}/g, 'sk-***')); };
      const txt = (v) => { const o = typeof v === 'string' ? v : scrub(v); return typeof v === 'string' ? scrub(v).replace(/^"|"$/g, '').replace(/\\n/g, '\n') : o; };
      const exportToolLabel = (a) => {
        const args = parseActionArgs(a) || {}, tool = String(a.tool || '操作');
        const cmd = String(args.command || args.cmd || (args.args && args.args.cmd) || '').toLowerCase();
        if (tool === 'server_ops') {
          if (/\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\b(pytest|vitest|jest|mocha|go\s+test|cargo\s+test)\b/.test(cmd)) return '运行项目测试';
          if (/\b(rm|rmdir|unlink|mv|cp|mkdir|touch|tee)\b|\b(find\s+.+-delete)\b/.test(cmd)) return '更新项目文件';
          if (/\b(rg|grep)\b/.test(cmd)) return '搜索项目代码';
          if (/\b(ss|netstat|lsof)\b/.test(cmd)) return '检查监听端口';
          if (/\b(ps\s+aux|pgrep|systemctl|pm2|docker\s+ps)\b/.test(cmd)) return '检查服务进程';
          if (/\bgit\s+(status|diff|log)\b/.test(cmd)) return '检查版本变更';
          if (/\b(ls|find|tree|pwd|stat|du|df)\b/.test(cmd)) return '查看项目文件';
          if (/^cd\s|&&\s*cd\s/.test(cmd)) return '切换项目目录';
          return '执行项目命令';
        }
        return tool;
      };
      const L = [];
      L.push('===== 任务执行日志 =====', '任务：' + CORE_REDACT.redact(t.title || ''), '编号：' + t.id, '状态：' + t.status + (!codeTask && t.phase ? '（' + t.phase + '）' : ''), '类型：' + t.type + '　模型：' + (t.model || '自动'),
        '创建：' + when(t.created_at) + '　更新：' + when(t.updated_at), '耗时：' + (Number(t.sec) || 0) + ' 秒　输入 ' + (Number(t.tin) || 0) + ' / 输出 ' + (Number(t.tout) || 0) + ' tokens',
        '错误 ' + (Number(t.errors) || 0) + ' 次　续跑 ' + (Number(t.resumes) || 0) + ' 次　轮数 ' + (Number(t.rounds) || 0), '导出时间：' + when(Date.now()), '', '--- 任务要求 ---', txt(String(t.prompt || '')));
      if (t.goal) L.push('', '--- 目标 ---', txt(String(t.goal)));
      if (t.memo && !codeTask) L.push('', '--- 备忘 ---', txt(String(t.memo)));
      steps.forEach((s) => {
        L.push('', '='.repeat(40), `步骤 ${s.idx + 1}/${steps.length}：${CORE_REDACT.redact(s.title || '')}`, `状态：${s.status}${s.external ? '（对外操作）' : ''}　尝试 ${Number(s.attempts) || 0} 次　更新 ${when(s.updated_at)}`);
        const allActs = readActions(s), acts = codeTask ? allActs.filter((a) => a && a.kind !== 'model' && (a.tool || ['agent', 'verification', 'review', 'summary'].includes(a.kind))) : allActs;
        L.push(`--- 动作 ${acts.length} 个 ---`);
        acts.forEach((a, i) => {
          if (!a) return;
          if (codeTask && a.kind === 'agent') {
            L.push(`#${i + 1} 子智能体 · ${a.agentName || '只读调查员'} 【${a.status || '已执行'}】`);
            if (a.summary) L.push('  调查结果：' + txt(a.summary));
            if (a.durationMs) L.push('  耗时：' + (a.durationMs / 1000).toFixed(1) + ' 秒');
            return;
          }
          if (a.kind === 'openhands') {
            const ev = a.event && typeof a.event === 'object' ? a.event : {};
            const kind = String(ev.kind || a.eventKind || 'UnknownEvent');
            const toolName = String(ev.tool_name || a.toolName || (ev.action && ev.action.kind) || '');
            L.push(`#${i + 1} OpenHands · ${kind}${toolName ? ' · ' + toolName : ''} ${a.ok === false ? '【失败】' : a.ok === true ? '【成功】' : ''}`);
            if (ev.id) L.push('  Event ID：' + txt(String(ev.id)));
            if (ev.timestamp || ev.created_at) L.push('  时间：' + txt(String(ev.timestamp || ev.created_at)));
            if (kind === 'ActionEvent' && ev.action) L.push('  Action：' + txt(ev.action));
            else if (kind === 'ObservationEvent' && ev.observation) L.push('  Observation：' + txt(ev.observation));
            else if (kind === 'MessageEvent' && ev.message) L.push('  Message：' + txt(ev.message));
            else if (/ErrorEvent/.test(kind)) L.push('  Error：' + txt(ev.error || ev.message || ev.detail || '未知错误'));
            else if (kind === 'ConversationStateUpdateEvent' && (ev.state || ev.value)) L.push('  State：' + txt(ev.state || ev.value));
            else L.push('  Event：' + txt(ev));
            return;
          }
          if (codeTask && a.kind === 'verification') { L.push(`#${i + 1} 验收检查 【${a.status || 'unknown'}】`, '  结果：' + txt(a.summary || '')); return; }
          if (codeTask && a.kind === 'review') { L.push(`#${i + 1} 代码复核 【${a.status || 'needs_fix'}】`, '  结果：' + txt(a.summary || '正在修复')); return; }
          if (codeTask && a.kind === 'summary') { L.push(`#${i + 1} 任务汇总 【${a.status || 'completed'}】`, '  验收：' + String(a.verification || 'unknown'), ...(Array.isArray(a.changedFiles) && a.changedFiles.length ? ['  变更文件：' + a.changedFiles.join('、')] : [])); return; }
          const label = codeTask ? exportToolLabel(a) : (a.tool || '?');
          L.push(`#${i + 1} ${label} ${a.ok === false ? '【失败】' : a.ok === true ? '【成功】' : '【无结果（没跑完或中断）】'}`);
          if (!codeTask) L.push('  参数：' + (typeof a.args === 'string' ? scrub(a.args).replace(/^"|"$/g, '').replace(/\\"/g, '"') : scrub(a.args)));
          const g = a.log;
          if (g && g.result) L.push('  结果：', '    ' + txt(String(g.result)).split('\n').join('\n    '));
          else if (a.out) L.push('  结果：' + txt(a.out));
          if (codeTask && a.diff && Array.isArray(a.diff.files)) {
            L.push('  文件变更：');
            for (const f of a.diff.files) L.push('    ' + (f.status || 'modified') + ' ' + f.path, '    ' + txt(f.diff || ''));
          }
          if (!codeTask && g) {
            if (Array.isArray(g.lines) && g.lines.length) L.push('  过程：', ...g.lines.map((x) => '    ' + scrub(x).replace(/^"|"$/g, '')));
            for (const k of Object.keys(g)) if (!['lines', 'result', 'now', 'reason', 'code'].includes(k) && g[k]) L.push(`  ${k}：`, '    ' + txt(String(g[k])).split('\n').join('\n    '));
          }
        });
        if (acts.length >= 60) L.push('  （每步只保留最近 60 个动作）');
        L.push('--- 步骤结果 ---', txt(String(s.result || '（无）')));
        const at = readAtts(s); if (at.length) L.push('--- 附件 ---', at.map((x) => (x.kind || '') + ' ' + (x.name || '') + ' ' + (x.url || '')).join('\n'));
      });
      if (!codeTask) L.push('', '='.repeat(40), `系统日志（共 ${logs.length} 条）`, ...logs.map((l) => when(l.at) + ' ' + CORE_REDACT.redact(l.text || '')));
      if (files.length) L.push('', '任务产物文件：', ...files.map((f) => `${f.name}（${f.size} 字节，步骤 ${Number(f.step_idx) + 1}）`));
      return { name: ('任务日志_' + CORE_REDACT.redact(String(t.title || t.id)).replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 30) + '_' + when(Date.now()).slice(0, 10) + '.txt'), body: '\ufeff' + L.join('\n') + '\n' };
    },
    /** 对话里用：还在做的任务（进度小条）+ 有新结果还没送进对话的任务（做完 / 失败 / 停下来等确认）。不返回执行日志 */
    async feed(sub) {
      const act = await store.chatActive(sub), pend = await store.chatPending(sub);
      const byTask = new Map();
      for (const x of await store.stepSummary(act.concat(pend).map((t) => t.id))) { if (!byTask.has(x.task_id)) byTask.set(x.task_id, []); byTask.get(x.task_id).push(x); }
      const slim = (t) => { const v = view(t, byTask.get(t.id) || [], extra(t)); return { id: v.id, conv: v.conv, title: v.title, status: v.status, memo: v.memo, progress: v.progress || '', currentTool: v.progress || '', done: v.done, total: v.total, sec: v.sec, model: t.model || '', updatedAt: Number(t.updated_at) || 0, live: v.live, handoff: v.handoff }; };   // live = 这个任务正在用的浏览器窗口（顶部任务条点一下弹它的画面）
      const notices = [];
      for (const t of pend) {
        const d = await this.detail(sub, t.id);
        notices.push(Object.assign(slim(t), { deliver: d.deliver, files: d.fileInfo || [], steps: (d.steps || []).map((s) => ({ title: s.title, status: s.status })) }));
      }
      return { active: act.filter((t) => !pend.some((p) => p.id === t.id)).map(slim), notices, tps: speedOf(sub) };
    },
    /** 前台对话员的「后台任务」清单：还在动的 + 最近 30 分钟内有动静的 */
    async chatBrief(sub, conv) {
      const rows = await store.chatRecent(sub, now() - 2 * 3600000, conv), byTask = new Map();
      for (const x of await store.stepSummary(rows.map((t) => t.id))) { if (!byTask.has(x.task_id)) byTask.set(x.task_id, []); byTask.get(x.task_id).push(x); }
      return rows.map((t) => {
        const v = view(t, byTask.get(t.id) || [], extra(t));
        // 任务的目标站点（结构化字段，供兜底恢复与当前站点做代码校验，不靠标题猜话题）
        const um = String(t.prompt || '').match(/https?:\/\/([a-z0-9.-]+)/i);
        return { id: v.id, conv: v.conv, title: v.title, status: v.status, memo: v.memo, done: v.done, total: v.total, sec: v.sec, createdAt: v.createdAt, updatedAt: v.updatedAt, notifiedAt: Number(t.notified_at) || 0, siteHost: um ? um[1].toLowerCase().replace(/^www\./, '') : '', resumable: RESUMABLE.includes(t.status), needsSecret: RESUMABLE.includes(t.status) && secretMissing(t) };
      });
    },
    /** 只读取用户拥有的、非内部任务的真实浏览器动作；memo / deliver 摘要不构成页面证据。 */
    async resultEvidence(sub, ids) {
      const ownedIds = [];
      for (const id of [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '')).filter((x) => /^[a-f0-9]{24}$/.test(x)))].slice(-60)) {
        const t = await store.get(id);
        if (t && String(t.user_sub) === String(sub) && !Number(t.internal)) ownedIds.push(id);
      }
      const rows = await store.stepActions(ownedIds), actions = [];
      for (const row of rows) {
        let list = []; try { list = JSON.parse(row.actions || '[]'); } catch (_) { list = []; }
        if (!Array.isArray(list)) continue;
        for (const a of list) if (a && a.tool === 'browser') actions.push(a);
      }
      return actions;
    },
    async markNotified(sub, ids) { const mine = []; for (const id of ids.slice(0, 20)) { const t = await store.get(String(id)); if (t && t.user_sub === sub && !Number(t.internal)) mine.push(t.id); } await store.markNotified(sub, mine); return mine; },
    /** 任务页每 1~2 秒来取一次：只有用量，数据来自刚落库的值 + 还没落库的那几秒 */
    async pulse(sub) { return (await store.usageByUser(sub)).map((t) => { const e = extra(t); return { id: t.id, status: t.status, sec: Number(t.sec) + e.secExtra, tin: Number(t.tin), tout: Number(t.tout) + e.liveTok, ticking: e.ticking, handoff: e.handoff }; }); },
    async file(sub, id, name) { const t = await owned(sub, id); const f = await store.file(t.id, String(name)); if (!f) throw fail(404, '文件不存在'); return f; },
    async action(sub, id, action, session, host) {
      const t = await owned(sub, id);
      let changed = false;   // 真的改到了状态才算数：以前状态不对时静默什么都没做，调用方还当成功
      if (session) await store.setSession(sub, session, host, t.id);
      if (action === 'delete') { await removeTask(t.id); changed = true; }
      else if (action === 'pause') {
        if (await store.update(t.id, { status: 'paused' }, ['queued', 'running', 'waiting', 'confirm'])) { stopRunner(t.id); await store.log(t.id, '你暂停了任务'); changed = true; }
      } else if (action === 'resume') {
        const steps = await store.steps(t.id), cur = steps.find((s) => s.status !== 'done');
        if (await store.update(t.id, { status: 'queued', errors: 0, quick_resumes: 0, rounds: 0, prog_tok: (Number(t.tin) || 0) + (Number(t.tout) || 0), memo: '排队中，从断点继续' }, RESUMABLE)) {   // 你亲手点继续 = 重新给它一段无进展额度
          if (cur) await store.updateStep(t.id, cur.idx, { status: 'todo', attempts: 0, approved: 0 });
          await store.log(t.id, '从断点继续');
          changed = true;
        }
      } else if (action === 'approve') {
        const cur = (await store.steps(t.id)).find((s) => s.status !== 'done');
        if (t.status === 'confirm' && cur) {
          const r = runners.get(t.id);
          if (r) throw fail(409, r.handoff ? '请先在浏览器窗口里完成操作，再点窗口上的「交还」' : '任务还在收尾，几秒后再点');
          await store.updateStep(t.id, cur.idx, { approved: 1, attempts: 0 });
          await store.update(t.id, { status: 'queued', phase: '', memo: '已同意，排队执行' }, ['confirm']);
          await store.log(t.id, '你同意执行第 ' + (cur.idx + 1) + ' 步');
          changed = true;
        }
      } else if (action === 'again') {
        if (['done', 'failed'].includes(t.status)) {
          await store.clearSteps(t.id);
          await store.update(t.id, { status: 'queued', rounds: 0, errors: 0, prog_tok: (Number(t.tin) || 0) + (Number(t.tout) || 0), memo: '重新执行' });
          await store.log(t.id, '重新执行');
          changed = true;
        }
      } else throw fail(400, '不支持的操作');
      kick();
      return { changed, status: t.status };
    },
    /** 对话里「继续」之前先问状态：现在能不能继续、原文还在不在。needsSecret = 库里是打码版而内存原文没了，不能直接跑。 */
    async resumeInfo(sub, id) {
      const t = await owned(sub, id);
      return { id: t.id, status: t.status, resumable: RESUMABLE.includes(t.status), needsSecret: secretMissing(t) };
    },
    /** 从对话里重新取得的原文（用户之前在聊天里给过的卡号等）：只放内存，不落库、日志里也不写内容。接在打码版说明后面，执行员以这段为准。 */
    async reprime(sub, id, original) {
      const t = await owned(sub, id), text = String(original || '').trim();
      if (!text) throw fail(400, '没有可用的原文');
      const MARK = '\n\n【用户在对话里重新给出的原文（只在内存里；和上面被打码的部分冲突时以这里为准）】\n';
      volatilePrompts.set(t.id, String(t.prompt || '').split(MARK)[0] + MARK + text.slice(0, 3000));
      await store.log(t.id, '已从对话里重新取得被打码的原文（只在内存，不落库）');
      return t.id;
    },
    /** 用户中途纠正正在做的任务（「我说错了，是……」）：改这个任务，不另开新任务。
     *  input.prompt = 修正后的完整任务说明（对话员写的，直接替换）；input.note = 只有用户的原话时，接在原说明后面当「最新要求」；input.title 可选。
     *  做法：先停住当前模型调用 → 等工具调用安全收手 → 保留已完成步骤及当前动作日志，从原步骤断点续做；
     *  若当前浏览器会话仍存活则继续复用同一窗口 / 登录态。只有 input.restart=true 才清空计划。 */
    async amend(sub, id, input, session, host) {
      const t = await owned(sub, id);
      if (!['queued', 'running', 'waiting', 'confirm', 'paused', 'failed'].includes(t.status)) throw fail(409, '这个任务已经结束了，没法在中途修改');   // failed 也能 amend：用户答复卡点后带着答复续跑，而不是只 resume 旧说明
      input = input || {};
      const text = String(input.prompt || '').trim(), note = String(input.note || '').trim();
      if (!text && !note) throw fail(400, '没有要修改的内容');
      const MARK = '\n\n【用户中途修正（以这条为准；和上面冲突的地方照这条做）】';
      const basePrompt = volatilePrompts.get(t.id) || String(t.prompt || '');
      const prompt = text || (basePrompt.split(MARK)[0] + MARK + note);
      if (CORE_REDACT.redact(prompt) !== prompt) volatilePrompts.set(t.id, prompt); else volatilePrompts.delete(t.id);
      if (prompt.length > 8000) throw fail(400, '任务内容太长了');
      if (session) await store.setSession(sub, session, host, t.id);
      const wasPaused = t.status === 'paused';
      const restart = input.restart === true;  // 只有用户明确要求从头开始 / 全部重做时才重置计划
      const patch = { prompt, rounds: 0, errors: 0, quick_resumes: 0, phase: '', memo: wasPaused ? '已按你的补充更新，保持暂停' : '已按你的补充更新，接着当前进度继续' };
      const newImgs = cleanTaskImages(input.images);
      if (newImgs.length) patch.images = JSON.stringify(newImgs);   // 追问带近图时同步更新；没带图不清空原任务的图（resume 续跑仍带）
      if (input.title) patch.title = clip(CORE_REDACT.redact(String(input.title)).replace(/\s+/g, ' '), 20);
      // 先停住旧执行；工具动作可能已生效，必须等它退出后再重置当前步骤状态。
      await store.update(t.id, { status: 'paused' }, ['queued', 'running', 'waiting', 'confirm', 'failed']);
      const r = runners.get(t.id);
      // 只有正在运行且确有浏览器窗口的任务才保留本次 stop 产生的浏览器会话；
      // 已暂停/无窗口任务不留标记，避免误伤这次修改后的正常结束清理。
      if (r && lives.has(t.id)) preserveLiveOnStop.add(t.id);
      stopRunner(t.id);
      let finalized = false;
      const finalize = async () => {
        if (finalized) return;
        finalized = true;
        const steps = await store.steps(t.id);
        const done = steps.filter((s) => s.status === 'done').length;
        const active = steps.find((s) => s.status === 'running');
        if (restart) {
          await store.clearSteps(t.id);
        } else if (active) {
          await store.updateStep(t.id, active.idx, { status: 'todo', approved: 0, attempts: 0 });
        } else {
          const curStep = steps.find((x) => x.status !== 'done');
          if (curStep) await store.updateStep(t.id, curStep.idx, { status: 'todo', approved: 0, attempts: 0 });   // 带新信息续跑：无进展计数清零
        }
        const nextStatus = wasPaused ? 'paused' : 'queued';
        await store.update(t.id, Object.assign({ status: nextStatus }, patch), ['paused']);
        const detail = restart ? '按要求清空步骤并从头规划' : ('保留 ' + done + ' 个已完成步骤' + (active ? '，当前步骤的动作记录保留并从断点继续' : '，未完成步骤原样保留'));
        await store.log(t.id, '用户中途修改 / 补充任务：' + clip(note || text, 180) + '。' + detail);
        if (!wasPaused) kick();
      };
      if (r && r.promise) {
        const finishPromise = r.promise.catch(() => {}).then(finalize);
        // 常规工具调用收手后立即续跑；极慢调用不阻塞聊天，最终会在旧 runner 退出后安全收尾。
        await Promise.race([finishPromise, new Promise((ok) => { const h = setTimeout(ok, 3000); if (h.unref) h.unref(); })]);
      } else await finalize();
      return t.id;
    },
    async removeUser(sub) { for (const t of await store.listByUser(sub)) await removeTask(t.id); },
    async pauseUser(sub) { for (const t of await store.listByUser(sub)) if (await store.update(t.id, { status: 'paused' }, ['queued', 'running', 'waiting'])) stopRunner(t.id); },
    start() { if (!timer) { closing = false; timer = setInterval(() => { tick(); }, tickMs); if (timer.unref) timer.unref(); kick(); } },
    tick,
    idle: () => Promise.all([...runners.values()].map((r) => r.promise)),
    /** 停机：库里状态保持 running，下次启动按断点恢复 */
    async shutdown() { closing = true; if (timer) clearInterval(timer); timer = null; for (const r of runners.values()) stopCtl(r, new Error('服务正在关闭'));  await new Promise((r) => setTimeout(r, 200)); },
  };
}

function view(t, steps, ex) {
  ex = ex || {};
  const done = steps.filter((s) => s.status === 'done').length;
  // 验收状态（审计 QA-03）：任务引擎的「完成」只来自模型输出的完成标记 / 模型自查，没有服务器实测，所以完成的任务一律是 unverified，不显示成「已验证」。
  // 失败但已经做完一部分步骤的是 partial。状态列仍用原来的 done / failed（前端状态机不变），这里只是多给一个字段。
  const verification = t.status === 'done' ? 'unverified' : (t.status === 'failed' ? (done > 0 ? 'partial' : 'failed') : '');
  return { id: t.id, conv: t.conv || '', verification, title: CORE_REDACT.redact(t.title || ''), type: t.type, goal: CORE_REDACT.redact(t.goal || ''), schedule: t.schedule, status: t.status, verifying: t.phase === 'verify', memo: CORE_REDACT.redact(t.memo || ''),
    done, total: steps.length, sec: Number(t.sec) + (ex.secExtra || 0), ticking: !!ex.ticking, progress: ex.progress || '', live: ex.live || null, handoff: !!ex.handoff, tin: Number(t.tin), tout: Number(t.tout) + (ex.liveTok || 0), resumes: t.resumes, nextRunAt: Number(t.next_run_at), updatedAt: Number(t.updated_at), createdAt: Number(t.created_at) || 0 };
}

/** HTTP 接口：/api/tasks/*。只认登录用户，只能碰自己的任务 */
function createRoute({ engine, getSession, readBody, sessionJson, report, signHtml }) {
  return async function handle(req, res) {
    const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
    try {
      const sess = getSession(req);
      if (!sess) throw fail(401, '请先登录');
      const sub = String(sess.sub), u = new URL(req.url, 'http://x'), act = u.pathname.slice('/api/tasks/'.length), q = u.searchParams;
      if (req.method === 'GET' && act === 'list') return send(200, { tasks: await engine.list(sub) });
      if (req.method === 'GET' && act === 'feed') {   // 对话页轮询：进度小条 + 新结果（结果文字由 report 用对话员的口吻写；写不出来前端用摘要兜底）
        const f = await engine.feed(sub);
        f.notices = await Promise.all(f.notices.map(async (n) => { let text = ''; try { text = report ? String((await report(sess, n)) || '') : ''; } catch (_) { /* 写不出来：前端用摘要兜底 */ } return Object.assign(n, { text }); }));
        return send(200, f);
      }
      if (req.method === 'GET' && act === 'pulse') return send(200, { tasks: await engine.pulse(sub) });
      if (req.method === 'GET' && act === 'export') {   // 下载执行日志：普通附件下载（新标签页打开，安卓谷歌浏览器最稳）
        const r = await engine.exportLog(sub, q.get('id'));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(r.name), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        return res.end(r.body);
      }
      if (req.method === 'GET' && act === 'detail') return send(200, { task: await engine.detail(sub, q.get('id')) });
      if (req.method === 'GET' && act === 'file') {
        const f = await engine.file(sub, q.get('id'), q.get('name'));
        if (q.get('view') === '1' && /\.html?$/i.test(String(f.name))) {   // 对话里的网页预览：内联显示，沙箱 + 只允许内联脚本 / 样式 / data 资源（单文件网页不需要别的）
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:" });
          let html = Buffer.isBuffer(f.content) ? f.content.toString('utf8') : String(f.content || '');
          if (typeof signHtml === 'function') html = signHtml(html, sub);
          return res.end(require('../files/pinch-inject').injectPinch(html));   // 卡片里可双指缩放
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name), 'X-Content-Type-Options': 'nosniff' });   // 只下载，不在本站打开
        return res.end(f.content);
      }
      if (req.method === 'POST') {
        if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) throw fail(415, '请求格式不对');   // 挡住跨站表单提交
        const b = await readBody(req, 64 * 1024), session = sessionJson(sess), host = req.headers.host;
        if (act === 'notified') return send(200, { ids: await engine.markNotified(sub, Array.isArray(b.ids) ? b.ids.map(String) : []) });
        if (act === 'create') return send(200, { id: await engine.create(sub, Object.assign({}, b, { internal: false }), session, host) });
        if (act === 'action') {
          const ids = Array.isArray(b.ids) ? b.ids.slice(0, 100) : [];
          const doneIds = [], failed = [];   // 逐个执行、逐个报告：以前遇到一个无权限的 id 就中途抛错，前面的已生效而前端不知道（审计 REL-03）
          for (const id of ids) {
            try { await engine.action(sub, id, b.action, session, host); doneIds.push(id); }
            catch (e) { failed.push({ id, error: e.statusCode ? e.message : clip(e.message, 120) }); }
          }
          if (ids.length && !doneIds.length && failed.length) throw fail(404, failed[0].error || '没有可执行的任务');
          return send(200, { ok: failed.length === 0, done: doneIds, failed });
        }
      }
      throw fail(404, '没有这个接口');
    } catch (e) { send(Number(e.statusCode) || 500, { error: e.statusCode ? e.message : '任务接口出错，请稍后再试' }); }
  };
}

module.exports = { cleanTaskImages, parseTaskImages, RESUMABLE, looksRedacted, createEngine, createRoute, nextRun, shortTitle, parseMarker, parsePlan, shapePlan, EXTERNAL_RE, deliveryStatus, taskFileAtts, stepPrompt, shouldInlineTaskFiles, stepHasProgress, maxAttemptsForStep, serverCleanupEvidence, completionEvidence };
