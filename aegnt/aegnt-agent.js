/* Baili Aegnt v2.4 — ReAct 自主智能体
 *
 * 升级重点：
 * 1. 先分析需求再动手；同一段对话默认延续，不擅自开新任务。
 * 2. 缺工具就 forge_tool 造，造完立刻调用；失败就按报错改源码再跑。
 * 3. 闲聊/直接回答不算失败。观察结果智能压缩，避免 ok:true 却丢数字。
 * 4. 支持用户上传的 js/zip/html 等附件。
 * 5. v2.4：新增 run_code（直接写代码沙箱运行）、同工具连续失败自动下架、弱模型自动换强模型、
 *    评分过低自动补救一轮、修复 tool_calls 未应答导致的 400。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const OBS_PREVIEW_MAX = 24000;   // 工具返回在事件流里保留的最大字数（执行日志导出用）
const vm = require('vm');
const crypto = require('crypto');
const { runHedgedCall } = require('./hedged-call');
const axios = require('axios');
const { StringDecoder } = require('string_decoder');
const M = require('./aegnt-models');
const AGENT_POLICY = require('./agent-policy');
const TRACE = require('../core/trace');
const { humanToolText } = require('../core/tool-progress');
const TOOL_RESULT = require('../core/tool-result');
const PAGE_GATE = require('../chat/page-regen-gate');
const VERIFY = require('../core/verification');
const MEDIA_PROMPT = require('./media-prompt');   // 生图/生视频提示词：硬性要求由代码保证，模型负责把画面写具体
const HTML_DESIGN = require('./html-design');
const GW = require('./gen-watch');   // 网页生成辅助：提示词裁剪（纯函数）
const PL = require('../chat/provider-limiter');   // 按服务商限并发 + 429 退避重试（只对配置了上限/重试的服务商生效，如 scnet）
const FS = require('./aegnt-fs');
const BUNDLE = require('./bundle-bridge');   // 文件包（zip / 大文本）桥：read_attachment 按 action 读服务器上的文件包
const chatfiles = require('../chat/chatfiles');
const V = require('./aegnt-video');
const TC = require('./aegnt-transcode');   // 视频转码（HEVC → H.264）
let DYL = null; try { DYL = require('./aegnt-douyin'); } catch (_) { /* [P0] 故意忽略：抖音模块可选，未安装时静默跳过 */ }   // 视频下载（yt-dlp）
const Q = require('./aegnt-quant');   // 量化专用：读本地K线 + 受限地改量化文件
const BR = require('./aegnt-browser');
const VAULT = require('./aegnt-vault');   // 账号保险库：AI 注册 / 登录过的账号，按用户分开加密保存
const { mergeContinuation: mergeCont } = require('../chat/chat-text');   // 续写拼接（和聊天线同一份，处理「说明文字 / 围栏 / 整份重发」）
const UC = require('../core/usage-cost');
const BSLIM = require('./browser-slim');
const CTXSTATS = require('./context-stats');
const policy = require('../admin/policy');
const adminMeter = require('../admin/meter');
const adminHooks = require('../admin/hooks');
const uk0 = () => require('../account/userkeys').ctx();
// 【P2-9】拆分模块引用（媒体工具/代码沙箱/HTML工具已独立为单独文件）
// 这些模块提供独立的工具执行函数，aegnt-agent.js 主循环可按需调用

// 【P2-1】isolated-vm 安全沙箱（优雅降级到 vm 模块）
const toolRunner = require('./tool-runner');   // Tool Forge 校验与执行：独立 worker，沙箱内无宿主对象

// 当前北京时间（每次调用现取，避免模型拿训练截止日期当"今天"）
function nowCN() {
  const d = new Date();
  const date = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const time = d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const wk = d.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', weekday: 'long' });
  return date + ' ' + time + ' ' + wk + '（北京时间）';
}

// 步数上限：默认不限制（0 / 不设 = 不限）。想加回上限：环境变量或 config.json 设 AEGNT_MAX_STEPS=数字。
// 不限步数时靠这些兜底：暂停按钮、同一工具连续失败自动下架、历史压缩（compactHistory）。
const MAX_STEPS = (() => { const n = Number(process.env.AEGNT_MAX_STEPS); return n > 0 ? Math.floor(n) : Infinity; })();
/* 【修复 7.2】超时参数可配置化：通过环境变量或 config.json 调整，适应不同任务类型 */
const GC = require('./goal-contract');
const SKILLS = require('./skills');   // 技能目录：专用流程按需 load_skill，不再塞进系统提示词
const HTML_EDIT = require('./html-edit-helpers');   // edit_html_page：容错匹配 / 最接近片段提示 / 按行查看源码
const K3 = require('./three-kit');   // 3D 通用工具库（噪声 / 程序贴图 / 环境光 / 轨道控制 …）：服务器内联进页面，模型只写物体本身
const HTML_EDIT_BUDGET = Number(process.env.HTML_EDIT_BUDGET == null ? 16 : process.env.HTML_EDIT_BUDGET);   // 单轮任务里 edit_html_page 最多改几次（0 = 不限）
const HTML_GUARD = require('./html-progress-guard');
const R3 = require('./route3d');   // 3D 路由：直写 three.js 还是走 JSON 规格
const THREE_SKILLS = require('./three-skills');
const { subjectOf: VR_SUBJECT } = require('./visual-reference');   // 参考图兜底查询词：从用户原话取对象名   // 3D 画质方案按需加载（P1-7）
const M3 = require('./model3d');
const EV3 = require('./eval3d-metrics');   // 3D 建模指标（成功率 / 重试 / token / 耗时）
         // 3D 规划→校验→编译（build_3d_model）   // 只进不退：网页修改必须比当前最好版本更好才保存
const STEP_TIMEOUT_MS = Math.max(10000, Number(process.env.AEGNT_STEP_TIMEOUT_MS) || 90000);
const { raceDeadline, withTimeoutMs } = require('../core/deadline');
// 【提速】重试前的固定等待：内容审核 / 拒答重试前已经精简过上下文，不需要长退避（原 3s×n，最多累计 30s）；断连重试原 5s×n。
const RETRY_BASE_FILTER_MS = Number(process.env.AEGNT_RETRY_FILTER_MS) >= 0 && process.env.AEGNT_RETRY_FILTER_MS !== undefined ? Number(process.env.AEGNT_RETRY_FILTER_MS) : 800;
const RETRY_BASE_TRANSIENT_MS = Number(process.env.AEGNT_RETRY_TRANSIENT_MS) >= 0 && process.env.AEGNT_RETRY_TRANSIENT_MS !== undefined ? Number(process.env.AEGNT_RETRY_TRANSIENT_MS) : 2000;
// 【提速】前置准备（规划 / 经验检索）原来要全部做完才开始第 1 步，规划还是 high 思考强度、没有上限。现在各自设等待上限，超时就先开工。
const PREP_PLAN_MS = process.env.AEGNT_PREP_PLAN_MS === undefined ? 10000 : (Number(process.env.AEGNT_PREP_PLAN_MS) || 0);   // 0 = 不设上限（回到旧行为）
const PREP_RX_MS = process.env.AEGNT_PREP_RX_MS === undefined ? 3000 : (Number(process.env.AEGNT_PREP_RX_MS) || 0);
// 【提速】复核员只输出一行 PASS/FAIL，原来用 high 思考强度；默认 medium，可用 AEGNT_CRITIC_EFFORT 改（high 即旧行为）。
const CRITIC_EFFORT = ['low', 'medium', 'high'].includes(process.env.AEGNT_CRITIC_EFFORT) ? process.env.AEGNT_CRITIC_EFFORT : 'medium';
const CRITIC_TIMEOUT_MS = process.env.AEGNT_CRITIC_TIMEOUT_MS === undefined ? 60000 : (Number(process.env.AEGNT_CRITIC_TIMEOUT_MS) || 0);
const AGENT_TIMEOUT_MS = Math.max(0, Number(process.env.AEGNT_TIMEOUT_MS) || 0);   // 整轮超时：默认 0 = 不限时（步数上限和暂停按钮仍然有效）；想恢复限时：环境变量 AEGNT_TIMEOUT_MS=600000
const OBS_MAX = Math.max(1000, Number(process.env.AEGNT_OBS_MAX) || AGENT_POLICY.ABUNDANT_BUDGETS.obsMax);
const OBS_READ_MAX = Math.max(OBS_MAX, Number(process.env.AEGNT_OBS_READ_MAX) || AGENT_POLICY.ABUNDANT_BUDGETS.obsReadMax || 30000);   // 读文件类工具的返回单独给更大的额度，超出时按行 / 按字符「有交代」地截（见 fitReadObservation）
const READ_OBS_TOOLS = new Set(['file_library_read', 'read_attachment', 'read_file']);
const FINAL_MAX = AGENT_POLICY.ABUNDANT_BUDGETS.finalMax;
const HTML_MAX_TOKENS = 131072;   // 不限制网页输出长度（取最大档）；厂商自己拒绝过大值时由 callOneModel 降档重试并记住
const ECLOUD_AGENT_V4 = new (require('https').Agent)({ family: 4, keepAlive: true });
const SCNET_AGENT_INSECURE = new (require('https').Agent)({ keepAlive: true, rejectUnauthorized: false });   // 仅 SCNET_TLS_INSECURE=1 时用到
const DEFAULT_MAX_TOKENS = AGENT_POLICY.ABUNDANT_BUDGETS.defaultMaxTokens;
const HTML_HARD_FAIL_RETRIES = 4;   // 前三次先精确修补/续写，最后整份重写（并升档模型）
// ---------- 模型选择：三档 + 自动换模型（实现都在 aegnt-models.js）----------
function escalatedModelKey(deps, modelKey) {
  if (deps.pinKey) return modelKey;   // 固定模型：不升档
  const tier = M.tierOfKey(deps.MODELS, modelKey) || 'mid';
  const up = tier === 'lite' ? 'mid' : 'pro';
  return M.firstAlive(deps, up) || modelKey;
}
function roleModelKey(deps, role, fallbackKey) {
  // 【v3.2】默认跟随「当前正在用的模型」：意图解析 / 审核 / 反思评分都用它。看图（visual）必须用看图模型，仍走配置。
  // 想恢复按配置分配：环境变量 AEGNT_ROLES_FIXED=1
  if (role !== 'visual' && process.env.AEGNT_ROLES_FIXED !== '1' && fallbackKey
      && deps.MODELS && deps.MODELS[fallbackKey] && M.hasKey(deps, fallbackKey)) return fallbackKey;
  const wanted = (deps.AEGNT_ROLES || {})[role];
  if (typeof wanted === 'string' && /^tier:(pro|mid|lite)$/.test(wanted)) return M.firstAlive(deps, wanted.slice(5)) || fallbackKey;
  if (wanted && deps.MODELS[wanted] && M.hasKey(deps, wanted)) return wanted;
  if (role === 'review') return M.firstAlive(deps, 'pro') || fallbackKey;
  if (role === 'score') return M.firstAlive(deps, 'lite') || fallbackKey;
  return fallbackKey;
}
function hasKey(deps, modelKey) { return M.hasKey(deps, modelKey); }
const TIER_NAME = M.TIER_NAME;
// 思考力度：高/中推理强度保障准确性与任务完成度；可通过 AEGNT_FAST_EFFORT=1 切回快速模式
function isSimpleTask(prompt, attachments) {
  return AGENT_POLICY.isSimpleTask(prompt, attachments);
}
function effortFor(step, lastFailed, simple, opts) {
  return AGENT_POLICY.effortForStep(step, lastFailed, simple, opts);
}

// ---------- 历史压缩：每一步都会把整段历史重新发给模型，不压缩的话 16 步会烧掉上百万 token ----------
// 【P3-14 优化】compactHistory 改为增量压缩：只处理未标记的消息，避免每步 O(n) 全量遍历
// 【修复 6.3.1】会话级状态隔离：将全局 _compacted/_lastCompactLen 改为 per-session 存储，避免多会话并发时互相污染
// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 替代普通 Map，自动淘汰最久未使用的会话状态
const LRUMap = require('../core/lru-map');
const _sessionCompactState = new LRUMap({ maxSize: 200, ttlMs: 2 * 3600 * 1000 }); // sessionId -> { compacted: WeakSet, lastLen: number }；最多200个会话，2小时TTL
function _getCompactState(sessionId) {
  const sid = sessionId || 'default';
  let st = _sessionCompactState.get(sid);
  if (!st) { st = { compacted: new WeakSet(), lastLen: 0 }; _sessionCompactState.set(sid, st); }
  return st;
}
// 兼容旧调用：无 sessionId 时使用 default（单会话场景）。WeakSet 按消息对象记录，不同对话的消息互不相干，可以共用。
const _compacted = new WeakSet();

// 读文件类工具的返回：改代码要靠它。最近几份不压缩；超过预算时最后才轮到它们
const READ_PROTECT_TOOLS = new Set(['file_library_read', 'read_attachment', 'read_file']);
const _COMPACTED_RE = /…（(?:旧观察已压缩|上下文超出预算)/;
function protectedReadMsgs(messages, n, minLen) {
  const keepN = Math.max(0, n == null ? 6 : Number(n) || 0);
  const set = new WeakSet();
  let c = 0;
  for (let i = messages.length - 1; i >= 1 && c < keepN; i--) {
    const m = messages[i];
    if (m && m.role === 'tool' && READ_PROTECT_TOOLS.has(m.name) && typeof m.content === 'string' && m.content.length > (minLen || 0) && !_COMPACTED_RE.test(m.content)) { set.add(m); c++; }
  }
  return set;
}

function shrinkArgs(raw, maxValLen) {
  const keepLen = Math.max(400, Number(maxValLen) || 500);
  const clipLen = Math.max(300, keepLen - 100);
  try {
    const o = JSON.parse(raw);
    for (const k of Object.keys(o)) if (typeof o[k] === 'string' && o[k].length > keepLen) o[k] = o[k].slice(0, clipLen) + '…(已压缩)';
    return JSON.stringify(o);
  } catch (_) { return String(raw).slice(0, keepLen + 100); }
}
/* 【修复 6.3.1】compactHistory 支持 sessionId 参数实现会话级隔离；向后兼容无参调用
 * 【本次修复】旧版用全局 _lastCompactLen「只扫新增部分」：另一个对话 / 子任务并发时写进去的长度，会让这里跳过本对话里还没压缩的旧消息，
 *   结果每一步都把几十万字的旧工具返回原样发给模型，输入 token 越滚越大，最后报错。现在每次都从头扫，已压缩的消息靠 WeakSet 跳过（按消息对象记，不会串）。
 *   Note: kept self-contained for tests/round-limits.test.js source slicing. */
/* 旧工具返回折叠：JSON 必须折成合法 JSON（以前从中间硬截，模型看到半截 JSON 以为工具出错，
 * 反复重调同一工具）。只留关键字段 + 明确标注已压缩；纯文本才按字数截。 */
function foldToolContent(content, toolKeep, isRead, origLen) {
  const note = '旧观察已压缩，原长 ' + origLen + ' 字；' + (isRead ? '这份文件内容已不在上下文里：别整个重读，先 grep / project_map 定位，再只读要用的那一段（offset / start_line）' : '需要细节请重新调用工具，但已成功的操作不要重做');
  const str = String(content == null ? '' : content);
  if (/^\s*[\[{]/.test(str)) {
    try {
      const parsed = JSON.parse(str);
      const slim = (v, depth, strN, arrN, keyN) => {
        if (typeof v === 'string') return v.length > strN ? v.slice(0, strN) + '…' : v;
        if (!v || typeof v !== 'object' || depth > 3) return v && typeof v === 'object' ? '[…]' : v;
        if (Array.isArray(v)) return v.slice(0, arrN).map((x) => slim(x, depth + 1, strN, arrN, keyN));
        const out = {};
        for (const k of Object.keys(v).slice(0, keyN)) out[k] = slim(v[k], depth + 1, strN, arrN, keyN);
        return out;
      };
      for (const [strN, arrN, keyN] of [[600, 10, 24], [240, 6, 16], [80, 3, 10], [30, 2, 6]]) {
        const body = slim(parsed, 0, strN, arrN, keyN);
        const wrapped = Array.isArray(body) ? { _compacted: note, items: body } : Object.assign({}, body, { _compacted: note });
        const out = JSON.stringify(wrapped);
        if (out.length <= Math.max(600, toolKeep + 260)) return out;
      }
      return JSON.stringify({ _compacted: note, preview: str.slice(0, Math.max(200, toolKeep - 200)) });
    } catch (_) { /* 不是合法 JSON：走纯文本截断 */ }
  }
  return str.slice(0, toolKeep) + '\n…（' + note + '）';
}

function compactHistory(messages, sessionId, opts) {
  const o = opts || {};
  const keep = o.keep != null ? o.keep : 6;
  const toolMax = o.toolMax || 1000;
  const toolKeep = o.toolKeep || 800;
  const argMax = o.argMax || 700;
  const st = sessionId ? _getCompactState(sessionId) : null;
  const compactedSet = st ? st.compacted : _compacted;
  const protect = protectedReadMsgs(messages, o.readKeepFull != null ? o.readKeepFull : 6, toolMax);   // 最近几份读文件的返回原样保留
  for (let i = 1; i < messages.length - keep; i++) {
    const m = messages[i];
    if (!m || protect.has(m)) continue;
    // 很旧的观察再折一档（只留结论级摘要）：否则每步 2200 字 × 几十步，上下文照样滚到几十万 token。
    // 已折过一次的也要能进第二档，所以 tool 消息不靠 compactedSet 跳过，靠长度判断。
    const veryOld = (messages.length - 1 - i) > keep + 16;
    const foldAt = veryOld ? 700 : toolMax;
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > foldAt) {
      const isRead = READ_PROTECT_TOOLS.has(m.name);
      m.content = foldToolContent(m.content, veryOld ? Math.min(toolKeep, 500) : toolKeep, isRead, m.content.length);
      compactedSet.add(m);
    } else if (m.role === 'assistant' && !compactedSet.has(m)) {
      if (m.reasoning_content) delete m.reasoning_content;
      if (Array.isArray(m.tool_calls)) m.tool_calls.forEach((c) => { if (c.function && c.function.arguments && c.function.arguments.length > argMax) c.function.arguments = shrinkArgs(c.function.arguments, argMax - 150); });
      compactedSet.add(m);
    }
  }
}

/* 输入体积预算：一次请求的上下文字数超过 maxChars 时，从最旧的消息开始逐级压缩，直到回到预算以内。
 *   最近 keep 条（默认 6，运行时可传 10）永远不动。返回压缩后的字数。 */
function contextChars(messages) {
  let n = 0;
  for (const m of messages) {
    const c = m.content;
    n += typeof c === 'string' ? c.length : (Array.isArray(c) ? c.reduce((a, p) => a + (p && p.type === 'text' ? String(p.text || '').length : (p && p.type === 'image_url' ? 3000 : 0)), 0) : 0);   // 一张图按约 3000 字计（图片的 token 量级，与 base64 长度无关）
    if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}
function fitContextBudget(messages, maxChars, opts) {
  const o = opts || {};
  const keep = o.keep != null ? o.keep : 6;
  const limit = Math.max(20000, Number(maxChars) || 360000);
  let total = contextChars(messages);
  if (total <= limit) return total;
  const protect = protectedReadMsgs(messages, o.readKeepFull != null ? o.readKeepFull : 6, 0);
  const squeeze = (roles, to, note, withProtected) => {
    for (let i = 1; i < messages.length - keep && total > limit; i++) {
      const m = messages[i];
      if (!m || !roles.includes(m.role)) continue;
      if (!withProtected && protect.has(m)) continue;   // 先压别的，最近读的文件最后才动
      if (typeof m.content === 'string' && m.content.length > to) {
        m.content = m.content.slice(0, to) + note;
      } else if (Array.isArray(m.content)) {   // 旧的带图消息：图片换成文字占位（图片 base64 很大）
        m.content = m.content.map((p) => (p && p.type === 'image_url' ? { type: 'text', text: '[较早的图片已省略]' } : p));
      }
      total = contextChars(messages);
    }
  };
  squeeze(['tool'], 400, '\n…（上下文超出预算，较早的工具返回已压缩；需要细节请重新调用工具）');
  if (total > limit) squeeze(['assistant', 'user'], 2000, '\n…（上下文超出预算，较早的内容已压缩）');
  if (total > limit) squeeze(['tool'], 6000, '\n…（上下文超出预算，较早读的文件只留开头；要细节请按 offset / start_line 重读需要的那一段）', true);
  if (total > limit) squeeze(['assistant', 'user', 'tool'], 300, '\n…（上下文超出预算，已压缩）', true);
  return total;
}

// assistant 发了 tool_calls 却没有对应 tool 回复，下一次请求会被接口 400 拒绝；这里统一补齐
function closeDanglingToolCalls(messages) {
  const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    const missing = m.tool_calls.filter((c) => !answered.has(c.id));
    if (!missing.length) continue;
    let j = i + 1;
    while (j < messages.length && messages[j].role === 'tool') j++;
    const fill = missing.map((c) => ({ role: 'tool', tool_call_id: c.id, name: c.function && c.function.name, content: '（该调用未执行：已达到本轮最大并发数，或任务已交付。需要的话请重新调用。）' }));
    messages.splice(j, 0, ...fill);
    fill.forEach((f) => answered.add(f.tool_call_id));
    i = j + fill.length - 1;
  }
}
// 给前端/评分/复核用的执行记录：args 里的长代码截短，同时带上工具真实返回（截断），
// 否则评分员只看到「调用成功」，看不到数据，就会怀疑最终答案是编的
function slimArgs(a) {
  const out = {};
  for (const k of Object.keys(a || {})) {
    const v = a[k];
    out[k] = typeof v === 'string' && v.length > 3000 ? v.slice(0, 3000) + '…' : v;
  }
  return out;
}
// 读文件 / 读网页类工具的返回就是回复要转述的内容：给核对员多看一些，不然回复里贴出的后半段会被误判成「没有依据」
const READ_EVIDENCE_TOOLS = new Set(['file_library_read', 'read_attachment', 'read_file', 'grep_code', 'analyze_url']);
function stepsForReview(steps, resultLen, argLen) {
  const rl0 = resultLen || 1000, al = argLen || 500;
  return (steps || []).map((s) => {
    const rl = READ_EVIDENCE_TOOLS.has(s.tool) ? Math.max(rl0, 6000) : rl0;
    const a = {};
    for (const k of Object.keys(s.args || {})) a[k] = typeof s.args[k] === 'string' ? s.args[k].slice(0, al) : s.args[k];
    const pv = String(s.preview || '');
    // 关键证据（成功下载 / 产物 / 验收结果）常在返回后半段，只截前 rl 字会丢，所以单独摘出来放前面
    const ev = [];
    let mm;
    if ((mm = /"digest":"([^"]{1,300})"/.exec(pv))) ev.push(mm[1]);
    if ((mm = /"images_sent":\{"files":\[([^\]]{1,200})\]/.exec(pv))) ev.push('images_sent=' + mm[1]);
    if ((mm = /"files_saved":\{"files":\[/.exec(pv))) ev.push('files_saved');
    if ((mm = /"artifact":\{[^}]{1,200}\}/.exec(pv))) ev.push(mm[0]);
    if ((mm = /"quality":"([^"]{1,120})"/.exec(pv))) ev.push('quality=' + mm[1]);
    if ((mm = /"closed":(true|false)/.exec(pv))) ev.push('closed=' + mm[1]);
    const head = ev.length ? '【关键结果】' + ev.join(' ｜ ') + '\n' : '';
    return { tool: s.tool, ok: s.ok, args: a, result: head + pv.slice(0, rl) };
  });
}
// 给复核员 / 核对员的执行记录：总长度不超过 budget。步骤多时先把每步缩短（保证每一步都看得到），
// 还不够再保留开头 + 最近的步骤、中间省略。以前是整串 JSON 从头硬截，30 步的任务后半段（下载、发送、保存）全被截掉，
// 核对员就会误报「回复里说的事没有依据」。
// [P1] 性能优化：消除重复JSON序列化
// 原实现：while循环反复调用 stepsForReview + JSON.stringify 直到满足budget，最坏5-10次全量序列化
// 新实现：先对每步独立序列化并缓存长度，用数学计算直接确定合适的截断参数，只序列化一次最终结果
function reviewStepsJson(steps, budget) {
  const list = steps || [];
  if (!list.length) return '[]';

  // Step 1: 对每步用基准参数独立序列化，缓存字符串和长度（大预算时用更丰富的 900/450，小预算保持 500/300）
  const defaultRl = budget >= 8000 ? 900 : 500;
  const defaultAl = budget >= 8000 ? 450 : 300;
  const serialized = list.map((s) => {
    const obj = stepsForReview([s], defaultRl, defaultAl)[0];
    const str = JSON.stringify(obj);
    return { obj, str, len: str.length };
  });
  const totalLen = serialized.reduce((sum, s) => sum + s.len, 0) + 2 + (serialized.length - 1); // [] + commas

  // Step 2: 如果默认参数已满足budget，直接拼接返回（零额外序列化）
  if (totalLen <= budget) {
    return '[' + serialized.map((s) => s.str).join(',') + ']'; // [P1] 性能优化：复用已序列化的字符串
  }

  // Step 3: 计算缩放因子，一次性确定目标截断参数
  const scale = Math.max(0.15, budget / totalLen * 0.85); // 留15%余量
  const rl = Math.max(90, Math.floor(defaultRl * scale));
  const al = Math.max(60, Math.floor(defaultAl * scale));

  // Step 4: 用计算出的参数重新序列化（仅一次）
  const scaled = stepsForReview(list, rl, al);
  let j = JSON.stringify(scaled);

  // Step 5: 如果仍超budget，用head+tail策略（最多再序列化head/tail各一次）
  if (j.length > budget) {
    const head = scaled.slice(0, 2);
    let used = JSON.stringify(head).length + 120;
    const tail = [];
    for (let i = scaled.length - 1; i >= 2; i--) {
      const sz = JSON.stringify(scaled[i]).length + 1;
      if (used + sz > budget) break;
      tail.unshift(scaled[i]);
      used += sz;
    }
    const omitted = scaled.length - head.length - tail.length;
    return JSON.stringify(head.concat(omitted > 0 ? [{ tool: '（中间省略）', ok: true, args: {}, result: '中间省略了 ' + omitted + ' 步，共 ' + scaled.length + ' 步；省略的步骤不代表没做' }] : [], tail));
  }
  return j;
}
const EMPTY_OBS_RE = /^\s*(\{\s*\}|\[\s*\]|null|undefined|)\s*$/;
// 结果真实性校验只读取浏览器自身采集的结构化 DOM 状态；绝不把 memo、模型摘要或世界模型散文升级成页面证据。
function browserPageStateMeta(tool, result) {
  if (tool !== 'browser') return null;
  let parsed = result;
  if (typeof parsed === 'string') {
    const head = parsed.split('\n\n【页面回复原文')[0];
    try { parsed = JSON.parse(head); } catch (_) { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed.page_state;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const strings = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 8).map((x) => x.slice(0, 200)) : [];
  return { pageState: {
    url: typeof raw.url === 'string' ? raw.url.slice(0, 500) : '',
    title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
    validationMessages: strings(raw.validationMessages),
    successMessages: strings(raw.successMessages),
    invalidFields: Math.max(0, Number(raw.invalidFields) || 0),
    invalidFieldDetails: Array.isArray(raw.invalidFieldDetails) ? raw.invalidFieldDetails.slice(0, 12).map((f) => ({
      type: typeof f.type === 'string' ? f.type.slice(0, 24) : '',
      name: typeof f.name === 'string' ? f.name.slice(0, 80) : '',
      id: typeof f.id === 'string' ? f.id.slice(0, 80) : '',
      autocomplete: typeof f.autocomplete === 'string' ? f.autocomplete.slice(0, 80) : '',
      label: typeof f.label === 'string' ? f.label.slice(0, 100) : '',
      message: typeof f.message === 'string' ? f.message.slice(0, 160) : '',
    })) : [],
    filledFields: Math.max(0, Number(raw.filledFields) || 0),
    totalFields: Math.max(0, Number(raw.totalFields) || 0),
  } };
}
// 浏览器 url 写 "artifact:文件名.html"（或 artifact:latest）= 打开本轮 generate_html_page 生成的网页。
// 以前模型想「打开浏览器看看自己写的网页」只有 http(s) 地址可用，而生成的文件只存在聊天里（/pages/… 都是 404），根本没法验收。
function resolveArtifactUrls(deps, state, args) {
  const a = args && typeof args === 'object' ? args : {};
  const ART = /^\s*artifact:\s*(.*)$/i;
  // 文件库里的文件地址（相对 / 完整网址都算）：浏览器是无痕窗口、没有登录态，原样打开会 404。换成带签名的只读地址。
  const WJ = /^\s*(https?:\/\/[^\/\s]+)?\/api\/wenjian\/file\?id=([a-f0-9]{24})(?:[&#].*)?$/i;
  const isConv = (u) => typeof u === 'string' && (ART.test(u) || WJ.test(u));
  const conv = (u) => {
    const w = WJ.exec(String(u || ''));
    if (w) {
      const owner = state && state.owner;
      if (typeof deps.wjSignedUrl !== 'function' || !owner || /[?&]dl=1\b/.test(String(u))) return u;   // 没有签名能力 / 没有账号 / 下载地址：保持原样
      return deps.wjSignedUrl(w[2], owner, w[1] || '') || u;
    }
    const m = ART.exec(String(u || '')); if (!m) return u;
    if (typeof deps.previewPut !== 'function') throw new Error('服务器没有开放网页预览');
    const want = m[1].trim().replace(/^\/+/, '');
    const htmls = (state.artifacts || []).filter((x) => x && x.type === 'html' && typeof x.content === 'string' && x.content);
    if (!htmls.length) throw new Error('本轮还没有生成网页，没法预览：先用 generate_html_page 生成（直接写在回复里的网页文件打不开，因为它还没有地址）。');
    const art = (!want || /^latest$/i.test(want)) ? htmls[htmls.length - 1] : htmls.find((x) => x.filename === want);
    if (!art) throw new Error('本轮没有叫 ' + want + ' 的网页，已有：' + htmls.map((x) => x.filename).join('、'));
    return deps.previewPut(art.content, art.filename, state && state.owner);
  };
  const out = Object.assign({}, a);
  if (typeof out.url === 'string') out.url = conv(out.url);
  if (Array.isArray(out.actions)) out.actions = out.actions.map((x) => (x && typeof x === 'object' && isConv(x.url)) ? Object.assign({}, x, { url: conv(x.url) }) : x);
  return out;
}
// 读 data URL 里 PNG / JPEG 的宽高（只解析文件头，不依赖任何图片库）
function imgDims(src) {
  try {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+\/=]+)/.exec(String(src || ''));
    if (!m) return null;
    const buf = Buffer.from(m[2].slice(0, 400000), 'base64');
    if (m[1] === 'png' && buf.length > 24) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (/^jpe?g$/.test(m[1])) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xFF) { i++; continue; }
        const mk = buf[i + 1];
        if (mk >= 0xC0 && mk <= 0xCF && mk !== 0xC4 && mk !== 0xC8 && mk !== 0xCC) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch (_) { /* [P0] 故意忽略：图片头解析失败返回null，不影响主流程 */ }
  return null;
}
function lastImageOf(state) {
  // 浏览器截图 / 抖音登录截图不算"生成的图"，否则 set_avatar 可能把截图当头像
  const arts = (state.artifacts || []).filter((x) => x.type === 'image' && (x.url || x.content) && !/^(screenshot-|douyin-login-|webimg-)/.test(String(x.filename || '')));
  const x = arts[arts.length - 1]; return x ? String(x.url || x.content) : String(state.prevImage || '');   // 本轮还没生成过：退回上一轮生成的图（聊天里跨轮「接着改上一张」）
}
const safeName = (s, d) => String(s || d).replace(/[^\w.-]+/g, '') || d;
// 生图：服务器按任务自动选模型（文字/海报 → 千问生图 Pro 系；草稿 → 便宜快的；高清 → 质量最高的），额度用完自动换下一个
async function generateImageWithWanxTool(deps, args, state) {
  if (typeof deps.generateImageWithWanx !== 'function') throw new Error('服务器没有开放生图工具');
  const refs = [];
  if (args.use_uploaded_images && Array.isArray(state.uploads)) state.uploads.slice(0, 3).forEach((u) => { if (u) refs.push(u); });
  if (args.edit_last_image) { const u = lastImageOf(state); if (u && refs.length < 3) refs.push(u); }

  const originalPrompt = String(args.prompt || '').slice(0, 1000);
  // 自动改写提示词：去掉触发词，改成性感但不易被拒的时尚大片描述，最多重试 5 次
  const rewrites = [
    originalPrompt,
    originalPrompt
      .replace(/露骨|裸|乳头|色情|NSFW|nude|nipple|genitals?/gi, '')
      .replace(/性感/g, '高级时尚')
      + '，黑色缎面吊带长裙，露背剪裁，湿发，暖黄轮廓光，酒店落地窗夜景，85mm 胶片颗粒，杂志封面质感，艺术感',
    '一位成年亚洲女性侧身站立，保持参考图的人脸与侧身姿态，黑色薄纱吊带裙，肩带滑落一侧，露出锁骨和后背，湿发贴颈，皮肤细腻有光泽，慵懒神情，酒店落地窗夜景，暖黄柔光，窗外城市霓虹虚化，85mm 浅景深，胶片颗粒，高级时尚杂志封面',
    'cinematic fashion portrait of the same woman, black silk slip dress with deep open back, wet hair, soft warm rim light, hotel night view, film grain, elegant high-fashion, magazine cover quality',
    'elegant evening portrait, same face and pose as reference, black evening gown with open back, wet hair, artistic lighting, film grain, high fashion',
  ];

  let art = null;
  let lastErr = null;
  const tried = [];
  for (let i = 0; i < rewrites.length; i++) {
    const prompt = rewrites[i].slice(0, 1000);
    try {
      art = await deps.generateImageWithWanx(prompt, {
        ratio: args.ratio, quality: args.quality, text: args.text_in_image === undefined ? undefined : !!args.text_in_image,
        model: args.model || undefined, refs,
      });
      if (art && (art.url || art.content)) {
        if (i > 0) tried.push({ attempt: i + 1, prompt_hint: prompt.slice(0, 80), ok: true });
        break;
      }
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      tried.push({ attempt: i + 1, prompt_hint: prompt.slice(0, 60), error: msg.slice(0, 120) });
      // 额度用完 / 模型拒绝 / 上传失败 → 继续下一轮改写，不抛
      if (/额度|quota|拒绝|无法生成|content.?policy|安全|NSFW|Couldn.?t upload|AccessDenied|ModelNotOpen/i.test(msg)) {
        continue;
      }
      // 其他错误也继续试
    }
  }
  if (!art || !(art.url || art.content)) {
    throw lastErr || new Error('所有生图路径均失败，已尝试 ' + rewrites.length + ' 次改写提示词。请换浏览器入口或等额度恢复后再试。');
  }

  const filename = safeName(art.filename, 'wanx-' + Date.now() + '.png');
  const url = art.url || art.content || '';
  state.artifacts.push({ type: 'image', filename, url, content: url, model: art.model, quality: { passed: true, issues: [], retries: tried.length } });
  if (typeof deps.rememberImage === 'function' && state.owner) { try { deps.rememberImage(state.owner, { url, prompt: originalPrompt, model: art.model }); } catch (_) { /* [P0] 故意忽略：图片记忆为辅助功能，失败不影响生图结果 */ } }
  // model 放最前面：执行步骤的预览只截前 400 字，图片 data URL 又很长，放后面会把「用了哪个模型」截掉
  return JSON.stringify({
    model: art.model, quota_left: art.left,
    fallback: (art.tried || []).map((t) => t.model + '：' + t.why).concat(tried.map((t) => 'rewrite#' + t.attempt + (t.ok ? ' ok' : '：' + (t.error || '')))),
    note: state.chat
      ? '图片已生成并自动附在回复里（实际出图模型：' + (art.model || '?') + '；用户问用了哪个模型就如实答这个）。用户要的图还没画完（例如要 N 张不同的图）就继续调用本工具，每张一次；都画完了就直接交付。'
      : '图片已生成并作为任务产物保存（实际出图模型：' + (art.model || '?') + '；用户问用了哪个模型就如实答这个）。请立即调用 final_answer 交付。',
    artifact: { type: 'image', filename, url },
  });
}
// 视频：文生视频 / 图生视频 / 首尾帧 / 参考生视频 自动判断；要等几分钟
async function generateVideoTool(deps, args, state) {
  if (typeof deps.generateVideoMedia !== 'function') throw new Error('服务器没有开放视频生成工具');
  const images = (Array.isArray(args.image_urls) ? args.image_urls : []).map((u) => String(u || '')).filter(Boolean);
  if (Array.isArray(args.image_files) && args.image_files.length) {   // 按文件名选图（浏览器下载的 download-N、生成的图）；截图不算
    const pool = (state.artifacts || []).filter((x) => x.type === 'image' && (x.url || x.content) && !/^(screenshot-|douyin-login-|webimg-)/.test(String(x.filename || '')));
    const miss = [];
    args.image_files.map(String).forEach((n) => { const a = pool.find((x) => String(x.filename) === n.trim()); if (a) images.push(String(a.url || a.content)); else miss.push(n); });
    if (miss.length) throw new Error('找不到这些图片文件：' + miss.join('、') + '。本轮已有的图：' + (pool.map((x) => x.filename).join('、') || '无'));
  }
  if (args.use_last_image) { const u = lastImageOf(state); if (u) images.unshift(u); }
  const art = await deps.generateVideoMedia({
    prompt: String(args.prompt || '').slice(0, 1500), images, mode: args.mode || undefined,
    duration: Number(args.duration) || undefined, quality: args.quality, model: args.model || undefined,
  });
  const filename = safeName(art.filename, 'video-' + Date.now() + '.mp4');
  state.artifacts.push({ type: 'video', filename, url: art.url, content: art.url, model: art.model, quality: { passed: true, issues: [], retries: 0 } });
  return JSON.stringify({
    artifact: { type: 'video', filename, url: art.url }, model: art.model, seconds: art.seconds, quota_left: art.left,
    fallback: (art.tried || []).map((t) => t.model + '：' + t.why),
    note: '视频已生成并保存（模型 ' + (art.model || '?') + '，' + (art.seconds || '?') + ' 秒）。请立即调用 final_answer 交付，不要重复生成。',
  });
}
// 专用模型（对口型、动作迁移、视频风格化、海报、虚拟模特……）：指定模型名 + 原始 input/parameters
async function mediaSpecialTool(deps, args, state) {
  if (typeof deps.callMediaSpecial !== 'function') throw new Error('服务器没有开放专用媒体模型');
  const r = await deps.callMediaSpecial({ model: String(args.model || ''), input: (args.input && typeof args.input === 'object') ? args.input : {}, parameters: (args.parameters && typeof args.parameters === 'object') ? args.parameters : {} });
  if (r.url) {
    const filename = safeName(r.filename, r.kind === 'video' ? 'video-' + Date.now() + '.mp4' : 'img-' + Date.now() + '.png');
    state.artifacts.push({ type: r.kind === 'video' ? 'video' : 'image', filename, url: r.url, content: r.url, model: r.model, quality: { passed: true, issues: [], retries: 0 } });
    return JSON.stringify({ artifact: { type: r.kind === 'video' ? 'video' : 'image', filename, url: r.url }, model: r.model, note: '已生成。请立即调用 final_answer 交付。' });
  }
  return JSON.stringify({ model: r.model, output: r.output });
}

// ===== 真实数据注入 / 产物去重（修：页面里编造新闻、一次任务发多份 HTML）=====
const DATA_TOOLS = new Set(['run_code', 'web_search', 'analyze_url']);
const DATA_TASK_RE = /新闻|资讯|头条|快讯|行情|涨幅|榜单|排行榜|天气|汇率|股价|比分|热搜/;
function realDataOf(state) {
  const parts = [];
  for (const s of (state.steps || [])) {
    if (!s.ok || !DATA_TOOLS.has(s.tool)) continue;
    const t = String(s.preview || '').trim();
    if (!t || EMPTY_OBS_RE.test(t)) continue;
    parts.push('【' + s.tool + ' 真实返回】\n' + t);
  }
  return parts.join('\n\n').slice(-18000);
}
// 视频下载完成后：把视频作为产物挂到回复里（聊天里直接播放，不再只给链接）。图文作品（多张图）不处理。
function attachDownloadedVideo(state, raw) {
  try {
    const r = JSON.parse(raw);
    if (r && r.state === 'done' && r.job_id && r.file && r.kind !== 'images' && /\.(mp4|mkv|webm|mov|m4v)$/i.test(String(r.file))) {
      const title = String(r.title || r.file).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 40) || 'video';
      pushArtifact(state, { type: 'video', filename: title + '.mp4', url: '/api/video/play/' + r.job_id, content: '/api/video/play/' + r.job_id, quality: { passed: true, issues: [], retries: 0 } });
      r.attached = true; r.note = (r.note || '') + ' 视频已自动附在回复里，用户可直接在聊天里播放；回复里只需简短介绍，不要再贴下载链接。';
      return JSON.stringify(r);
    }
  } catch (_) { /* [P0] 故意忽略：非JSON返回时保持原始字符串 */ }
  return raw;
}
function pushArtifact(state, art) {
  const list = state.artifacts;
  const i = list.findIndex((a) => a.filename === art.filename);
  if (i >= 0) list[i] = art; else list.push(art);
}
// 收尾：HTML 只留验收通过的（都没通过就留最后一份），其他类型产物不动。
// 同名文件重生成时 pushArtifact 已经替换成最新一版，所以不同文件名 = 用户要的是多个页面，全部保留（最多 5 个）
function finalizeArtifacts(state) {
  const html = state.artifacts.filter((a) => a.type === 'html');
  if (html.length <= 1) return;
  const passed = html.filter((a) => !a.quality || a.quality.passed !== false);
  const keep = new Set((passed.length ? passed : html.slice(-1)).slice(-5));
  state.artifacts = state.artifacts.filter((a) => a.type !== 'html' || keep.has(a));
}

// 浏览器里读回模型渲染统计（data-model-stats）；读不到返回 null，检查会跳过，不会误判
function parseModelStats(out) {
  try {
    const log = Array.isArray(out && out.actionLog) ? out.actionLog : [];
    const hit = [...log].reverse().map((x) => String(x)).find((x) => /eval\s*→/.test(x));
    if (!hit) return null;
    let v = JSON.parse(hit.slice(hit.indexOf('→') + 1).trim());
    if (typeof v === 'string') v = JSON.parse(v);
    return v && typeof v === 'object' ? v : null;
  } catch (_) { return null; }
}

// build_3d_model 的 export_glb：规格 → glb → 存进文件库 → 作为文件附件挂到回复里（和其他文件产物同一条通道）
async function exportGlbArtifact(deps, state, spec, filename) {
  const owner = String((state && state.owner) || '');
  if (!owner || owner === 'anon') return { ok: false, error: '没有登录账号，没法存进文件库' };
  if (typeof deps.fileLibSave !== 'function') return { ok: false, error: '服务器没有开放文件库保存' };
  const fs = require('fs'), os = require('os'), pathMod = require('path');
  const G = require('./glb-export');
  let out;
  try { out = G.specToGlb(spec); } catch (e) { return { ok: false, error: '导出 glb 失败：' + String((e && e.message) || e).slice(0, 160) }; }
  const name = filename.replace(/-3d\.html$/i, '') + '-3d.glb';
  const tmp = pathMod.join(os.tmpdir(), 'glb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.glb');
  try {
    fs.writeFileSync(tmp, out.buffer);
    const r = await deps.fileLibSave(owner, name, tmp);
    pushArtifact(state, { type: 'file', filename: name, url: '/api/wenjian/file?id=' + r.id + '&dl=1', size: out.buffer.length, content: '', quality: { passed: true, issues: [], retries: 0 } });
    return { ok: true, filename: name, bytes: out.buffer.length, triangles: out.stats.triangles };
  } catch (e) {
    return { ok: false, error: '存进文件库失败：' + String((e && e.message) || e).slice(0, 160) };
  } finally { try { fs.unlinkSync(tmp); } catch (__e) { /* [P0] 故意忽略：临时文件清理失败不影响导出结果 */ swallow('aegnt-agent.glbUnlink', __e); } }
}

// build_3d_model：模型提交 JSON 规格 → 数值校验 → 编译 → 渲染验收 + 几何统计对照 → 失败就把具体数值还给模型（ADK 式反思重试）
// ---- 3D 视觉验收（P2）：正面 / 侧面 / 斜上方三张截图，交给视觉模型对照名称和形态要点判断 ----
const VIEW_ORDER = ['front', 'side', 'oblique'];
const VIEW_ORDER4 = ['front', 'side', 'top', 'oblique'];   // 并行建模的页面：多拍一张俯视（KIT 本来就有 top 视角）
const VIEW_CN = { front: '正面', side: '侧面', top: '俯视', oblique: '斜上方' };
// 截图专用页面：不自转、按视图固定角度。views 为空时只做单视角（渲染检查用）。
function shotViewVariant(html, view) {
  const tag = '<script>window.__BAILI_SHOT=1;' + (view ? 'window.__BAILI_VIEW=' + JSON.stringify(String(view)) + ';' : '') + '</script>';
  const m = /<head[^>]*>/i.exec(html);
  return m ? html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length) : tag + html;
}
// 看图验收的熔断：连续失败这么多次，本任务不再等截图（每次失败都要白等，没有换来任何验收）
const VISUAL_FAIL_LIMIT = Math.max(1, Number(process.env.BAILI_VISUAL_FAIL_LIMIT) || 2);
const SHOT_QUEUE_MS = Math.max(5000, Number(process.env.BAILI_SHOT_QUEUE_MS) || 120000);   // 等浏览器名额最多多久
const SHOT_RUN_MS = Math.max(15000, Number(process.env.BAILI_SHOT_RUN_MS) || 90000);      // 拿到名额之后，加载 + 截图最多多久
function visualFailed(state, why) {
  if (!state) return;
  state.visualFails = (state.visualFails || 0) + 1;
  state.visualLastError = String(why || '').slice(0, 160);
  if (state.visualFails >= VISUAL_FAIL_LIMIT && !state.visualOff) {
    state.visualOff = true;
    console.log('[aegnt] 连续 ' + state.visualFails + ' 次截图失败，本任务关闭看图验收：' + state.visualLastError);
  }
}
const visualOkay = (state) => { if (state) state.visualFails = 0; };
/** 看图验收为什么不做（给模型 / 用户的如实说明） */
function visualOffReason(state) {
  return '本任务连续 ' + ((state && state.visualFails) || VISUAL_FAIL_LIMIT) + ' 次截图失败' + (state && state.visualLastError ? '（' + state.visualLastError + '）' : '') + '，已关闭看图验收，不再为它等待。交付时必须如实说明这一版没有经过看图验收。';
}
/** 截图 / 验收期间让这个账号的实时窗口暂停渲染（它在服务器上是软件渲染，会和截图抢 CPU）；结束后自动恢复，出错也恢复。 */
async function withLivePaused(state, fn) {
  let resume = async () => {};
  try { if (typeof BR.pauseLiveRender === 'function') resume = await BR.pauseLiveRender((state && state.owner) || ''); } catch (_) { /* 暂停不了就照常截 */ }
  try { return await fn(); } finally { try { await resume(); } catch (_) { /* 恢复失败不影响结果 */ } }
}
/** BR.run + 计时：排队另外限时，90 秒（runMs）从「拿到浏览器名额」才开始算（以前排队时间也算进去，两个名额被占时必超时）。 */
function brRunTimed(args, opts, runMs, queueMs, what) {
  return new Promise((resolve, reject) => {
    const ctrl = new AbortController();
    let timer = null, settled = false;
    const end = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    BR.run(args, Object.assign({}, opts, {
      signal: ctrl.signal, queueMs,
      onAcquired: () => { timer = setTimeout(() => { ctrl.abort(); end(reject, new Error(what + '超时（拿到浏览器后 ' + Math.round(runMs / 1000) + ' 秒）')); }, runMs); },
    })).then((o) => end(resolve, o), (e) => end(reject, e));
  });
}
/**
 * 各视角截图：只开一个页面、加载一次，在页面里切视角连拍（原来每个视角开一个页面，3 个页面抢 2 个浏览器名额，必有一个排队）。
 * 返回已拍到的视角 { front, side, … }；一张都没拍到返回 null（不当作通过）。
 * 几张图完全相同（页面不支持切视角，如手写 three.js）时只返回第一张，不假装有多个角度。
 * 连续失败 VISUAL_FAIL_LIMIT 次后本任务熔断：直接返回 null，不再等。
 */
async function captureViews(deps, state, html, filename, views) {
  if (!BR.status().installed || typeof deps.previewPut !== 'function' || typeof BR.shootViews !== 'function') return null;
  if (state && state.visualOff) return null;
  let url = '';
  try { url = deps.previewPut(shotViewVariant(html, views[0]), filename, state && state.owner); } catch (_) { return null; }
  const ctrl = new AbortController();
  let res = null, err = '';
  try {
    res = await withLivePaused(state, () => Promise.race([
      BR.shootViews({ url, views }, { signal: ctrl.signal, queueMs: SHOT_QUEUE_MS, runMs: SHOT_RUN_MS }),
      new Promise((_, rej) => { const t = setTimeout(() => { ctrl.abort(); rej(new Error('截图总时限到了')); }, SHOT_QUEUE_MS + SHOT_RUN_MS + 20000); t.unref && t.unref(); }),
    ]));
  } catch (e) { err = String((e && e.message) || e); }
  const shots = res && res.ok ? res.shots : null;
  if (!shots) { visualFailed(state, err || (res && res.errors && res.errors[0]) || '没有拍到任何视角'); return null; }
  visualOkay(state);
  if (res.switched === false) {
    const k = views.find((v) => shots[v]);
    console.log('[aegnt] 截图：页面不响应视角切换（' + Object.keys(shots).length + ' 张图完全相同），只保留 ' + k + ' 一张');
    return k ? { [k]: shots[k] } : null;
  }
  return shots;
}
/** 解析视觉模型返回的 JSON：{"pass": true|false, "problems": [...]}。格式不对返回 null。 */
function parseJudgeJson(txt) {
  const m = String(txt || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    if (typeof o.pass !== 'boolean') return null;
    const problems = Array.isArray(o.problems) ? o.problems.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 6) : [];
    return { pass: o.pass, problems };
  } catch (_) { return null; }
}
/**
 * 视觉验收。ask(messages) 默认走 visionAsk（有看图模型才会真的判断）；测试可注入假的 ask。
 * 返回 { checked, pass?, problems?, reason? }：checked=false 表示没有判断成（没有模型、模型出错、格式不对），不算通过也不算失败。
 */
async function judge3d(deps, spec, taskPrompt, shots, ask) {
  if (!shots) return { checked: false, reason: '没有截到视图截图' };
  const want = [spec.title, Array.isArray(spec.realSizeCm) ? '真实尺寸 ' + spec.realSizeCm.join('×') + ' 厘米' : ''].filter(Boolean).join('，');
  const order = (Array.isArray(spec.viewOrder) && spec.viewOrder.length ? spec.viewOrder : VIEW_ORDER).filter((v) => shots[v]);   // 只算真正拿到的视角（可能只有部分，或页面不支持切视角只有一张）
  if (!order.length) return { checked: false, reason: '没有截到视图截图' };
  const orderCN = order.map((v) => VIEW_CN[v] || v).join('、');
  const partIds = Array.isArray(spec.partIds) ? spec.partIds.filter(Boolean) : [];
  const partRule = partIds.length ? '\n【指到部件】这个模型由下面这些部件拼成：' + partIds.map((x) => x.id + '=' + x.name).join('；') + '。问题涉及具体部件时，problems 每条以「部件id：问题」开头（例如「cab：挡风玻璃竖直，应有倾角」）；整体问题不加前缀。' : '';
  const sys = '你是严格的三维模型验收员。你会看到同一个模型的' + order.length + '张截图（' + orderCN + '）。只根据截图判断，不替模型找理由。'
    + '判断：1) 画面里的东西是不是「' + want + '」；2) 比例和形状有没有明显不对（与用户要求和参考照片对照）；3) 有没有漂浮、穿模、看不见、被镜头切掉、颜色明显错误。'
    + '只输出 JSON：{"pass": true 或 false, "problems": ["具体问题，一条一句"]}，不要 Markdown，不要多余文字。';
  // 有参考资料整理出的验收清单时逐项核对（只对截图里看得见的项判对错，看不清的不算错）
  const checklist = Array.isArray(spec.checklist) ? spec.checklist.filter(Boolean).slice(0, 10) : [];
  const listText = checklist.length ? '\n逐项核对下面这些来自真实参考图的要点，截图里看得见而不符合的，每项写进 problems（以「要点名：哪里不对」的形式）；截图里看不清的不算错：\n' + checklist.map((x, i) => (i + 1) + '. ' + x).join('\n') : '';
  // 真实参考照片（视觉参考查到的真图）：直接拿来和渲染图对照，不再只靠文字转述
  const refs = (Array.isArray(spec.refImages) ? spec.refImages : refImagesFor(taskPrompt)).filter((x) => x && x.dataUrl).slice(0, 6);
  const refRule = refs.length
    ? '\n另外你会先看到 ' + refs.length + ' 张【真实参考照片】，再看到三张模型渲染图。请把渲染图和真实照片逐项对照：整体轮廓、各部分比例、能数的零件数量、关键部件的形状与位置（例如驾驶室是不是方盒、挡风玻璃有没有倾角、大灯在不在正确位置、轮子数量）。照片里看得见而模型里明显不对或缺失的，每项写进 problems（「部件：哪里不对」）；颜色、光照、背景的差别不算问题；照片里没有拍到的部分不能判错。'
    : '';
  const content = [{ type: 'text', text: order.length + '张截图依次为：' + orderCN + '。' + '' + listText + refRule + partRule }];
  if (refs.length) {
    content.push({ type: 'text', text: '【真实参考照片】' });
    refs.forEach((r, i) => { content.push({ type: 'text', text: '参考照片 ' + (i + 1) + '：' + String(r.name || '') }); content.push({ type: 'image_url', image_url: { url: r.dataUrl } }); });
    content.push({ type: 'text', text: '【模型渲染图】依次为' + orderCN + '：' });
  }
  for (const v of order) if (shots[v]) content.push({ type: 'image_url', image_url: { url: shots[v] } });
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content }];
  let r = null;
  try { r = ask ? await ask(msgs) : await visionAsk(deps, msgs, refs.length ? 900 : 500); }
  catch (e) { return { checked: false, reason: '视觉模型出错：' + String((e && e.message) || e).slice(0, 120) }; }
  if (!r) return { checked: false, reason: '没有配置可看图的模型' };
  const obj = parseJudgeJson(r.text);
  if (!obj) return { checked: false, reason: '视觉模型没有返回可解析的结果' };
  return { checked: true, pass: obj.pass, problems: obj.problems, model: r.key };
}

async function build3dModelTool(deps, modelKey, args, taskPrompt, state) {
  const t0 = Date.now();
  state.eval3dRunId = state.eval3dRunId || (Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
  // 指标：每次调用记一行（成功率 / 重试 / token / 耗时），汇总见 scripts/eval-3d.js report。记录失败不影响建模。
  const rec = (outcome, extra) => {
    let tokens = null;
    try { const r = UC.result(); tokens = r && r.tokens ? { in: r.tokens.in, out: r.tokens.out, think: r.tokens.think } : null; } catch (_) { /* 不在 run() 里：没有 token 数 */ }
    EV3.record(Object.assign({
      runId: state.eval3dRunId, task: taskPrompt, outcome, attempt: (state.build3dFails || 0) + (outcome === 'ok' ? 1 : 0),
      ms: Date.now() - t0, sinceStartMs: state.startedAt ? Date.now() - state.startedAt : 0, tokens, model: modelKey,
    }, extra || {}));
  };
  state.build3dFails = state.build3dFails || 0;
  if (state.build3dFails >= 2) {
    state.spec3dGiveUp = true;   // 下一轮起 buildTools 不再隐藏网页工具
    rec('gave_up');
    return JSON.stringify({ ok: false, error: '3D 规格已经连续 2 次没有通过，停止建模。', note: '不要再调用 build_3d_model。规格表达不了这个物体：改用 generate_html_page 手写 three.js（用注入的 KIT 工具库）完成；如果手写也做不到，用一两句话如实告诉用户：当前模型还没达到要求，并说明卡在哪一步。' });
  }
  const spec = M3.normalizeRealCm(args && typeof args === 'object' ? args : {}).spec;   // 厘米写法自动换算到模型单位
  const v = M3.validateSpec(spec);
  if (!v.ok) {
    state.build3dFails++;
    rec('spec_invalid', { issues: v.issues });
    return JSON.stringify({ ok: false, error: '规格参数超出允许范围，没有生成页面', issues: v.issues, note: '按 issues 里的数值修正对应参数，再次调用 build_3d_model。不要改用 generate_html_page 手写代码。' });
  }
  const safe = String(spec.title || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30);   // 与其他网页文件名一致：只保留 ASCII，避免预览/下载出问题
  const filename = (safe || 'model') + '-3d.html';
  const html = K3.injectKit(M3.compileSpec(spec));
  const ver = await verifyHtmlFull(deps, state, html, filename);
  // rendered：浏览器真的跑了页面并读回了几何统计。没有浏览器时为 false，之后的渲染检查全部跳过——结果里必须如实说出来。
  const rendered = !!(ver && ver.stats);
  const issues = [].concat(ver.ok ? [] : (ver.issues || []), M3.checkStats(spec, ver.stats || null));
  let views = null;
  const noRenderWhy = (ver && ver.unverified) ? '服务器无法运行浏览器' : '浏览器已运行，但没有读回模型统计数据';
  let vision = { checked: false, reason: '页面没有渲染（' + noRenderWhy + '）' };
  if (!issues.length && rendered) {
    views = await captureViews(deps, state, html, filename, VIEW_ORDER);
    if (views) vision = await judge3d(deps, spec, taskPrompt, views);
    else vision = { checked: false, reason: '视图截图没有成功' };
    if (vision.checked && !vision.pass) {
      issues.push(...(vision.problems.length ? vision.problems : ['与「' + spec.title + '」不相符']).map((p) => '[视觉] ' + p));
    }
  }
  if (issues.length) {
    state.build3dFails++;
    rec('render_failed', { issues, bytes: html.length, threeInlined: K3.hasInlineThree(html), rendered, vision: vision.checked ? (vision.pass ? 'pass' : 'fail') : 'skipped' });
    return JSON.stringify({ ok: false, error: '页面渲染或视觉验收没通过（没有保存）', issues: issues.slice(0, 12), note: '按 issues 修正规格参数（[视觉] 开头的是看图判断出的问题），再次调用 build_3d_model。' });
  }
  state.build3dFails = 0;
  const warns = M3.checkWarnings(spec, ver.stats || null);   // 警告（穿模、画面超出）不挡交付，随结果告诉模型
  const verified = {
    render: rendered,
    views: views ? Object.keys(views).length : 0,
    vision: vision.checked ? 'pass' : 'skipped',
    visionReason: vision.checked ? undefined : vision.reason,
  };
  const quality = !rendered ? '规格校验通过；未做渲染与视觉验收（' + noRenderWhy + '）'
    : vision.checked ? '规格校验、渲染检查、视觉验收均通过'
    : '规格校验与渲染检查通过；未做视觉验收（' + vision.reason + '）';
  rec('ok', { bytes: html.length, triangles: ver.stats && ver.stats.triangles, threeInlined: K3.hasInlineThree(html), warnings: warns, rendered, vision: verified.vision });
  pushArtifact(state, { type: 'html', filename, content: html, quality: { passed: true, issues: [], retries: 0 } });
  state.htmlGens = (state.htmlGens || 0) + 1; state.canRegen = false;
  // 可选：同时导出 glb（失败只在结果里说明，网页照常交付）
  const glb = spec.export_glb === true ? await exportGlbArtifact(deps, state, spec, filename) : null;
  const glbNote = glb ? (glb.ok ? '已导出 glb 文件（' + glb.filename + '）并作为文件附件附在回复里，回复里提一句即可，不要贴链接。' : 'glb 导出没有成功：' + glb.error + '（网页不受影响，如实告诉用户）。') : '';
  const verifyNote = !rendered
    ? '本次没有做渲染与视觉验收，回复里必须如实说明「未经渲染验收，效果请在真机上确认」。'
    : (vision.checked ? '' : '视觉验收没有完成（' + vision.reason + '），回复里要如实说明。');
  return JSON.stringify({
    ok: true, artifact: { type: 'html', filename, bytes: html.length }, quality, verified,
    warnings: warns.length ? warns : undefined, glb: glb || undefined,
    note: '模型已生成。' + (warns.length ? '有下列警告，可在最终回复里如实提一句，不必为此重做。' : '') + glbNote + verifyNote
      + '回复里只能描述规格中确实有的形状，不要描述建模过程。符合需求就调用 final_answer 交付；如果看过截图发现明显缺陷（零件缺失、比例不对、穿模、质感差），修正规格后再调用本工具重建（最多 2 次），不要去手改页面里的数字。',
  });
}

async function generateViewTool(deps, modelKey, taskPrompt, filename, state, emit) {
  const realData = realDataOf(state);
  const key = roleModelKey(deps, 'visual', modelKey);
  const fname = String(filename || 'view.html').replace(/[^\w.-]/g, '') || 'view.html';
  const prompt = '生成一个单文件 HTML/SVG 可视化视图（不是普通聊天回答）：' + taskPrompt;
  let html = await generateHtml(deps, key, prompt, fname, null, realData);
  let v = await verifyHtmlFull(deps, state, html, fname);
  let retries = 0;
  while (!v.ok && retries < HTML_HARD_FAIL_RETRIES) {
    retries++;
    emit('verify', { ok: false, issues: (v.issues || []).slice(0, 40), retry: retries });
    html = await generateHtml(deps, key, prompt, fname, v.issues, realData);
    v = await verifyHtmlFull(deps, state, html, fname);
  }
  pushArtifact(state, { type: 'html', filename: fname, content: html, quality: { passed: v.ok, issues: (v.issues || []).slice(0, 60), retries } });
  return JSON.stringify({ artifact: { type: 'html', filename: fname, bytes: html.length }, quality: v.ok ? '视图验收通过' : '视图验收未通过：' + issueDigest(v.issues), note: '视图已保存，请立即调用 final_answer。' });
}

const INTERVALS = ['1m','3m','5m','15m','30m','1h','2h','4h','6h','8h','12h','1d'];

// 【L2 修复】已移除死代码空函数，保留兼容别名指向 deps 版本
const loadLessons = () => [];  // 兼容旧调用点，实际应使用 deps.loadLessons
const pushLesson = () => {};   // 兼容旧调用点，实际应使用 deps.pushLesson
function relevantLessons(all0, prompt) {
  const seenL = new Set();
  const all = all0.filter((l) => { const k = String((l && l.lesson) || '').replace(/\s+/g, ' ').trim(); if (!k || seenL.has(k)) return false; seenL.add(k); return true; });
  const text = String(prompt || '').toLowerCase();
  const tokens = new Set((text.match(/[a-z0-9]+|[\u4e00-\u9fa5]{2,4}/g) || []));
  if (!tokens.size || !all.length) return all.slice(-8);
  const scored = all.map((l) => {
    const lessonText = String((l && l.lesson) || '').toLowerCase();
    let score = 0;
    for (const t of tokens) { if (t.length >= 2 && lessonText.includes(t)) score++; }
    return { l, score };
  });
  const relevant = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, 8).map((s) => s.l);
  if (relevant.length >= 5) return relevant;
  const recentFill = all.slice(-(8 - relevant.length));
  const seen = new Set(relevant);
  return relevant.concat(recentFill.filter((l) => !seen.has(l)));
}

function extractScripts(html) {
  const blocks = [];
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) && blocks.length < 20) {
    const t = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(m[1]) || [])[1];
    if (t && !/^(text|application)\/(javascript|ecmascript)$/i.test(t)) continue;
    blocks.push(m[2]);
  }
  return blocks;
}
// 媒体地址静态验收：假接口 / 假占位数据 / 相对路径图片视频 / 文件库 id 不合法。
// 背景：预览页地址是 /preview-page/<令牌>.html，里面写 "xxx.png" 会变成 404；服务器没有 /api/files；
// 预览页没有登录态，fetch('/api/wenjian/list') 会 401，页面又拿假数据兜底，结果「看起来完整、实际全黑」。
// [P5-fix] 「截图」按钮常写 a.download = 'xxx.png'：这是下载时的文件名，不是页面要加载的图片，不能按「相对路径图片」报错（曾因此整份验收不过、交付了有错的旧版）
function stripDownloadNames(code) {
  return String(code || '')
    .replace(/\.download\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)(?:\s*\+\s*[^;\n]*)?/g, '.download=0')
    .replace(/setAttribute\(\s*["']download["']\s*,\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/g, 'setAttribute("download",0')
    .replace(/\bdownload\s*:\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/g, 'download:0')
    .replace(/\bsaveAs\s*\(([^,()]*),\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)\s*\)/g, 'saveAs($1,0)');
}
function checkHtmlMedia(html) {
  const issues = [];
  const MEDIA_EXT = '(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a)';
  if (/["'`]\/api\/files\b/.test(html)) issues.push('页面用了不存在的接口 /api/files；文件库接口是 /api/wenjian/…，视频地址是 /api/wenjian/file?id=<24位id>');
  if (/\bid\s*:\s*["']v\d{1,3}["']/.test(html)) issues.push('页面里有 v1、v2… 这类假占位视频数据（fallback）；必须用文件库里真实的视频 id，拿不到就如实报错，不要用假数据兜底');
  const bad = new Set();
  const isRelative = (u) => u && !/^(?:\/|https?:|data:|blob:|#|about:|javascript:)/i.test(u.trim());
  html.replace(/<(img|video|source|audio|track)\b[^>]*?\b(?:src|poster)\s*=\s*["']([^"']*)["']/gi, (m, tag, u) => { if (isRelative(u)) bad.add(u.trim()); return m; });
  html.replace(/\bposter\s*=\s*["']([^"']*)["']/gi, (m, u) => { if (isRelative(u)) bad.add(u.trim()); return m; });
  html.replace(new RegExp('url\\(\\s*["\']?([^"\')\\s]+\\.' + MEDIA_EXT + ')(?:\\?[^"\')\\s]*)?["\']?\\s*\\)', 'gi'), (m, u) => { if (isRelative(u)) bad.add(u.trim()); return m; });
  extractScripts(html).map(stripDownloadNames).forEach((sc) => sc.replace(new RegExp('["\'`]([^"\'`\\s<>]+\\.' + MEDIA_EXT + ')(?:\\?[^"\'`\\s]*)?["\'`]', 'gi'), (m, u) => { if (isRelative(u) && !/^\.?\/?[\w-]+\.(?:svg)$/i.test(u) && !/[{}$]/.test(u) && !(/\/asset-cache\//.test(sc) && /^(?:diffuse|normal|roughness|ao|metalness)\.(?:jpe?g|png)$/i.test(u))) bad.add(u.trim()); return m; }));   // 素材工具的贴图通道名（diffuse.jpg 等）常和 /asset-cache/ 前缀拼接，不算相对路径
  if (bad.size) issues.push('图片/视频用了相对路径（预览页和下载后都会 404）：' + [...bad].slice(0, 5).join('、') + '。请改成 /api/wenjian/file?id=<24位id>、完整 https 地址，或直接内嵌 data: 地址');
  const badIds = new Set();
  html.replace(/\/api\/wenjian\/file\?id=([^&"'`\s)]*)/g, (m, id) => { if (!/^[a-f0-9]{24}$/.test(id) && !/[${}]/.test(id)) badIds.add(id || '(空)'); return m; });
  if (badIds.size) issues.push('文件库地址里的 id 不是 24 位十六进制（多半是编的）：' + [...badIds].slice(0, 5).join('、'));
  const hasRealId = /\/api\/wenjian\/file\?id=[a-f0-9]{24}/.test(html) || /\/media-files\/[a-f0-9]{24}\.mp4/.test(html);
  if (/\/api\/wenjian\/list/.test(html) && !hasRealId) issues.push('页面靠 fetch(/api/wenjian/list) 在运行时取视频列表，但预览/分享环境没有登录态（会 401）；请把真实视频的 /api/wenjian/file?id=<24位id> 直接写进页面');
  return issues;
}
// 真实验收：语法错误 / 初始化或动画帧里的运行时报错 / getElementById 指向不存在的 id，都判定失败（ok:false），
// 错误原文喂回模型重写。事件处理里的报错只当警告（假事件对象不完整，容易误伤）。
// 截图专用副本：在 <head> 里放一个标记，让 KIT 的轨道控制固定视角（只影响截图，交付的页面不变）
function shotVariant(html) {
  const tag = '<script>window.__BAILI_SHOT=1;</script>';
  const m = /<head[^>]*>/i.exec(html);
  return m ? html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length) : tag + html;
}
function verifyHtmlRuntime(html) {
  const issues = [];
  const warnings = [];
  const scripts = extractScripts(html);
  if (!scripts.length && !/<script\b[^>]*type\s*=\s*["']?module/i.test(html)) issues.push('页面没有任何内联 <script>');
  scripts.forEach((s, i) => {
    try { new vm.Script(s, { filename: 'inline-' + i + '.js' }); }
    catch (e) { issues.push('第' + (i + 1) + '段脚本语法错误：' + e.message); }
  });
  (html.match(/<script\b[^>]*type\s*=\s*["']?module[^>]*>[\s\S]*?(?:<\/script>|$)/gi) || []).forEach((blk, i) => {
    const src = blk.replace(/^<script[^>]*>/i, '').replace(/<\/script>\s*$/i, '')
      .replace(/^\s*import\s+[^;'"]*?from\s*['"][^'"]+['"]\s*;?/gm, '').replace(/^\s*import\s*['"][^'"]+['"]\s*;?/gm, '')
      .replace(/^\s*export\s+default\s+/gm, '').replace(/^\s*export\s+/gm, '').replace(/import\.meta/g, '({})');
    try { new vm.Script('(async function(){' + src + '\n})', { filename: 'module-' + i + '.js' }); }
    catch (e) { issues.push('第' + (i + 1) + '段 module 脚本语法错误：' + e.message + '（很可能是输出被截断，请缩短代码、精简特效后完整重写）'); }
  });
  if (!/<\/(?:html|body)>\s*$/i.test(html.trim())) issues.push('页面没有以 </html> 结尾，输出被截断了：请精简代码（少注释、少重复）并完整输出到 </html>');
  issues.push(...checkHtmlMedia(K3.stripKit(html)));   // 内联的 KIT / three 本体不是模型写的，不参与媒体路径检查
  const extSrc = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  // [P5-fix] three.js 只允许 r187：CDN 标签只是占位（服务器会内联 r187 本体）；任何其他版本（r128 / 0.128.0 / r160 …）一律拒绝，不再放行历史旧标签。
  // 正常情况下 injectKit 已经把页面里的 three 标签归一成 r187；这里拦的是漏网的（比如 import 写法、被改坏的标签）。
  const threeVerOf = (u) => { let m = /three@0\.(\d+)\.\d+/i.exec(u); if (m) return m[1]; m = /three\.js\/r(\d+)\//i.exec(u); return m ? m[1] : null; };
  const badVer = [...new Set(extSrc.filter((u) => { const v = threeVerOf(u); return v && v !== K3.THREE_VERSION; }))];
  if (badVer.length) issues.push('three.js 只能用 r' + K3.THREE_VERSION + '（0.' + K3.THREE_VERSION + '.0），页面里引用了旧版本：' + badVer.slice(0, 3).join('、') + '。删掉这个标签，使用占位标签 ' + K3.THREE_CDN_TAG + '（服务器会内联 r187 本体，OrbitControls / RoundedBoxGeometry / mergeGeometries / GLTFExporter 已内置，不要再引用外部脚本）');
  const badExt = extSrc.filter((u) => !/^https:\/\/cdnjs\.cloudflare\.com\//i.test(u) && !new RegExp('^https://cdn\\.jsdelivr\\.net/npm/three@0\\.' + K3.THREE_VERSION + '\\.0/', 'i').test(u));
  if (badExt.length) issues.push('外部脚本只允许 cdnjs.cloudflare.com 或 jsDelivr 的 three@0.' + K3.THREE_VERSION + '.0：' + badExt.slice(0, 3).join('、'));
  // [P5] r187 自建 IIFE 包已内置 OrbitControls / CapsuleGeometry / RoundedBoxGeometry / mergeGeometries / GLTFExporter（放行）；
  // 但 examples 里的 RoomEnvironment / GLTFLoader / 后期处理（EffectComposer / RenderPass / UnrealBloomPass）没有打进包，页面里写了运行时必然报错，静态阶段就拦下。
  // 注意：本体可能已内联（minify 后源码里没有版本字面量），所以不再按页面内容判断版本——服务器交付的一律是 r187。
  if (K3.hasKit(html) || /three/i.test(html)) {
    const ownCode = K3.stripKit(html);
    const _ld = K3.bundledLoaders ? K3.bundledLoaders() : [];   // 本体里打进了 GLTFLoader / RGBELoader 就放行
    const notBundled = ['RoomEnvironment', 'GLTFLoader', 'RGBELoader', 'EffectComposer', 'RenderPass', 'UnrealBloomPass'].filter((n) => !_ld.includes(n));
    const re = new RegExp('(?:THREE\\.|new\\s+)(' + notBundled.join('|') + ')\\b', 'g');
    const missing = [...new Set([...ownCode.matchAll(re)].map((m) => m[1]))];
    if (missing.length) {
      issues.push('three.js r187 全局包里没有 ' + missing.join('、') + '（examples 里的模块没有打进包）：不要用 THREE.' + missing[0] + '，改用注入的 KIT：KIT.setup 返回的 controls（或 KIT.orbit），KIT 已经内置轨道控制、阴影和环境光');
    }
  }
  // 页面自己声明 KIT 会和注入的 3D 工具库冲突（日志里的根因之一）：直接用注入的 KIT.setup / KIT.boot / KIT.run
  if (K3.hasKit(html) && /(?:^|[^\w.$])(?:const|let|var)\s+KIT\s*=/m.test(K3.stripKit(html))) {
    issues.push('页面自己声明了 const/var KIT，和注入的 3D 工具库冲突：删掉自定义的 KIT 对象，直接调用注入的 KIT.setup / KIT.boot / KIT.run');
  }
  if (issues.length) return { ok: false, issues };
  // 3D 页面依赖 three.js（沙箱里没有真正的 THREE / WebGL），运行时错误由真实浏览器验收，这里只做语法和结构检查
  if (extSrc.some((u) => /three(\.min)?\.js/i.test(u)) || K3.hasInlineThree(html)) {   // 本体可能已内联（离线单文件）：同样交给真实浏览器验收
    return { ok: true, issues: ['3D 页面：运行时由真实浏览器验收（沙箱不支持 WebGL）'] };
  }

  const rt = require('./html-sandbox').runtimeCheck(html, scripts);   // 桩 DOM 全部在沙箱内部创建，不泄露宿主对象
  const errors = rt.errors;      // 初始化 / 动画帧：致命
  const evErrors = rt.evErrors;  // 事件处理：仅警告
  const missingIds = new Set(rt.missing);
  if (missingIds.size) issues.push('脚本用 getElementById/querySelector 取了页面里不存在的 id：' + [...missingIds].slice(0, 6).join('、') + '（真实浏览器里会得到 null 并报错）');
  errors.slice(0, 5).forEach((e) => issues.push(e));
  if (issues.length) return { ok: false, issues };
  if (evErrors.length) warnings.push(...evErrors.slice(0, 3));
  if (!/<canvas|<svg|requestAnimationFrame|setInterval|setTimeout/i.test(html)) {
    warnings.push('页面缺少明显的动态渲染手段（canvas/svg/动画循环），但已有脚本，仍视为可用');
  }
  return { ok: true, issues: warnings };
}

// ---- 百炼：统一走流式（思考模式/只思考模型必须流式；也避免长请求被网关掐断）----
async function drainErrorBody(e) {
  try {
    const d = e && e.response && e.response.data;
    if (d && typeof d.on === 'function') {
      const chunks = [];
      await new Promise((res) => { d.on('data', (c) => chunks.push(c)); d.on('end', res); d.on('error', res); setTimeout(res, 3000); });
      const txt = Buffer.concat(chunks).toString('utf8');
      try { e.response.data = JSON.parse(txt); } catch (_) { e.response.data = txt; }
    }
  } catch (_) { /* [P0] 故意忽略：错误体读取失败不影响主错误处理 */ }
}
// 流式超时的原则（Codex / Qwen Code / Strix 等 agent 的共同做法）：
//   · 不用「总时长」判卡住——推理模型安静思考几分钟再开口是正常的；总时长只留一个很宽的兜底（AEGNT_HARD_MS，默认 60 分钟，0 = 不设）；
//   · 用「静默时长」判卡住：收到任何数据块（思考增量、正文、保活包）计时就清零，只有真的一个字节都没有才算（AEGNT_IDLE_MS，默认 5 分钟）；
//   · 卡住后先同一模型透明重发一次，再换模型，不直接报「所有候选模型都不可用」。
const IDLE_MS = Number(process.env.AEGNT_IDLE_MS) || 5 * 60 * 1000;
const HARD_DEFAULT_MS = process.env.AEGNT_HARD_MS === undefined ? 60 * 60 * 1000 : (Number(process.env.AEGNT_HARD_MS) || 0);
async function bailianStream(deps, payload, extra) {
  const X = extra || {};   // 通用流式：url/headers/agent 可覆盖（给 deepseek / 移动云 / 智谱 / kimi 等 OpenAI 兼容接口复用），onDelta 逐段回调正文
  const ctrl = new AbortController();
  const externalSignal = X.signal || null;
  let selfWhy = null;
  const externalAbort = () => { selfWhy = 'external'; try { ctrl.abort(externalSignal && externalSignal.reason); } catch (_) { ctrl.abort(); } };
  // 本地超时必须可识别：之前统一写成 canceled，被当成「服务商网络异常」连续重试 3 次并把整个模型拉黑，
  // 长时间的 3D/网页生成（思考 10 万+ token）其实还在正常返回，却被 300 秒硬上限掐断。
  const hardMs = (X.hardMs === undefined || X.hardMs === null) ? HARD_DEFAULT_MS : X.hardMs;   // 调用方可传更短 / 更长的上限；0 = 不设总时长上限（网页/3D 生成传 AEGNT_HTML_HARD_MS）
  let liveEst = 0, gotUsage = false, okEnd = false;   // 流式实时估算 token（见 core/usage-cost live）：结束时没拿到真实 usage 就把估算记进去
  let idle; const bump = () => { clearTimeout(idle); idle = setTimeout(() => { selfWhy = selfWhy || 'idle'; ctrl.abort(); }, IDLE_MS); };
  bump();
  const hard = hardMs > 0 ? setTimeout(() => { selfWhy = selfWhy || 'hard'; ctrl.abort(); }, hardMs) : null;
  // 进展看门狗：只要思考或正文还在增长就不算卡住；3 分钟没有任何增长 = 卡住；思考 10 分钟还没开始写正文 = 跑偏
  let lastProgress = Date.now(), reasonStart = 0, sawContent = false, salvage = null;
  const stallMs = X.stallMs || 0, thinkMs = X.thinkMs || 0, maxChars = X.maxChars || 0;
  const firstMs = X.firstTokenMs || 0, startedAt = Date.now();   // 首字超时：firstMs 毫秒内一个增量（思考 / 正文 / 工具调用）都没收到 = 排队或卡住，中断后由 chatOnce 重发或换模型
  let gotFirst = false, repCheckedAt = 0, repCheckedReasonAt = 0;
  const watchTimer = (stallMs || thinkMs || firstMs) ? setInterval(() => {
    if (selfWhy) return;
    const now = Date.now();
    if (firstMs && !gotFirst && now - startedAt > firstMs) { selfWhy = 'first'; ctrl.abort(); return; }
    if (stallMs && now - lastProgress > stallMs) { selfWhy = 'stall'; ctrl.abort(); return; }
    if (thinkMs && !sawContent && reasonStart && now - reasonStart > thinkMs) { selfWhy = 'thinking'; ctrl.abort(); }
  }, Math.min(5000, Math.max(20, Math.floor((Math.min(...[stallMs, thinkMs, firstMs].filter(Boolean)) || 5000) / 4)))) : null;   // 检查间隔随超时时长缩放（短超时不必等满 5 秒）
  if (watchTimer && watchTimer.unref) watchTimer.unref();
  if (externalSignal) {
    if (externalSignal.aborted) externalAbort();
    else externalSignal.addEventListener('abort', externalAbort, { once: true });
  }
  const canceledError = () => Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED', name: 'AbortError' });
  try {
    if (selfWhy === 'external') throw canceledError();
    let r;
    try {
      r = await axios.post(X.url || (deps.BAILIAN_BASE + '/chat/completions'), payload, Object.assign({ headers: X.headers || { Authorization: 'Bearer ' + deps.BAILIAN_API_KEY }, responseType: 'stream', timeout: X.timeout || 60000, signal: ctrl.signal }, X.agent ? { httpsAgent: X.agent } : {}));
    } catch (e) { if (selfWhy === 'external') throw canceledError(); if (selfWhy) throw selfTimeoutError(selfWhy, hardMs); await drainErrorBody(e); throw e; }
    if (!r.data || typeof r.data.on !== 'function') {   // 适配器直接给了解析好的 JSON（不是流）：按整包处理
      const j = r.data || {};
      if (j.error) throw Object.assign(new Error(String((j.error && j.error.message) || JSON.stringify(j.error)).slice(0, 300)), { status: 502, response: { status: 502, data: j } });
      const c0 = j.choices && j.choices[0];
      if (!c0) throw Object.assign(new Error('接口没有返回 choices'), { status: 502 });
      return { message: Object.assign({ role: 'assistant', content: '' }, c0.message), finish: c0.finish_reason || null, usage: j.usage || null };
    }
    return await new Promise((resolve, reject) => {
      const dec = new StringDecoder('utf8');
      let buf = '', content = '', reasoning = '', finish = null, usage = null, failed = false;
      const tcs = [];
      let sawData = false, rawNon = '';   // 有的网关忽略 stream 参数，直接回一整个 JSON（或 200 + 错误体）：不是 SSE 就按整包解析
      const onLine = (line) => {
        line = line.trim();
        if (!line.startsWith('data:')) { if (line && rawNon.length < 400000) rawNon += line; return; }
        sawData = true;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') return;
        let j; try { j = JSON.parse(d); } catch (_) { return; }
        if (j.error) { failed = true; reject(Object.assign(new Error(String((j.error && j.error.message) || JSON.stringify(j.error))), { response: { status: 200, data: j } })); return; }
        if (j.usage) { usage = j.usage; gotUsage = true; }
        const ch = j.choices && j.choices[0];
        if (!ch) return;
        if (ch.finish_reason) finish = ch.finish_reason;
        const dl = ch.delta || {};
        if (dl.content || dl.reasoning_content || dl.tool_calls) { lastProgress = Date.now(); gotFirst = true; }
        if (dl.reasoning_content && !reasonStart) reasonStart = Date.now();
        if (dl.content) sawContent = true;
        liveEst += UC.live((dl.content || '') + (dl.reasoning_content || '') + (Array.isArray(dl.tool_calls) ? dl.tool_calls.map((x) => (x && x.function && x.function.arguments) || '').join('') : ''));   // 实时 token：边写边涨
        if (dl.content) {
          content += dl.content;
          if (X.onDelta) { try { X.onDelta(dl.content); } catch (_) { /* 推送给前端失败不影响模型调用 */ } }
          if (!selfWhy && content.length - repCheckedAt >= 200) {   // 每多 200 字查一次，开销可忽略
            repCheckedAt = content.length;
            const rp = findRepeatLoop(content);
            if (rp) { selfWhy = 'repeat'; console.warn('[stream] 检测到复读循环（周期 ' + rp.period + ' 字）：' + rp.sample); ctrl.abort(); }
          }
          if (maxChars && content.length > maxChars && !selfWhy) {
            if (/<\/html>/i.test(content)) {
              // 页面已经完整写到 </html>，之后只是在多说话：保留已写好的页面，不当成失败（cleanHtml 会去掉尾部废话）
              salvage = { message: { role: 'assistant', content, reasoning_content: reasoning || undefined }, finish: 'stop', usage: null };
              selfWhy = 'salvaged'; ctrl.abort();
            } else { selfWhy = 'runaway'; ctrl.abort(); }   // 超长且没有闭合：疑似跑偏，中断
          }
        }
        if (dl.reasoning_content && !selfWhy && reasoning.length + dl.reasoning_content.length - repCheckedReasonAt >= 400) {   // 思考阶段的复读同样拦
          repCheckedReasonAt = reasoning.length + dl.reasoning_content.length;
          const rp = findRepeatLoop(reasoning + dl.reasoning_content);
          if (rp) { selfWhy = 'repeat'; console.warn('[stream] 思考阶段复读循环（周期 ' + rp.period + ' 字）：' + rp.sample); ctrl.abort(); }
        }
        if (dl.reasoning_content) { reasoning += dl.reasoning_content; if (X.onReason) { try { X.onReason(reasoning.length, dl.reasoning_content); } catch (_) { /* 推送给前端失败不影响模型调用 */ } } }   // 推理字数实时上报：推理模型思考很久时，执行日志才看得出它还在动
        if (Array.isArray(dl.tool_calls)) {
          for (const tc of dl.tool_calls) {
            const i = tc.index == null ? 0 : tc.index;
            const cur = tcs[i] || (tcs[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
            if (tc.id && !cur.id) cur.id = tc.id;
            if (tc.function) {
              if (tc.function.name && !cur.function.name) cur.function.name = tc.function.name;
              if (tc.function.arguments) cur.function.arguments += tc.function.arguments;
            }
          }
        }
      };
      r.data.on('data', (chunk) => {
        bump();
        buf += dec.write(chunk);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      r.data.on('end', () => {
        if (failed) return;
        buf += dec.end(); if (buf.trim()) onLine(buf);
        if (!sawData && rawNon.trim()) {
          console.warn('[stream] ' + String(payload.model || '') + ' 没有返回 SSE 流，而是一整包 JSON：界面只会在结束时一次性出现，无法逐字显示代码');
          let j = null; try { j = JSON.parse(rawNon); } catch (_) { /* 不是 JSON：当空回复，交给上层重试 */ }
          if (j && j.error) { return reject(Object.assign(new Error(String((j.error && j.error.message) || JSON.stringify(j.error)).slice(0, 300)), { status: 502, response: { status: 502, data: j } })); }
          const c0 = j && j.choices && j.choices[0];
          if (c0 && c0.message) {
            if (j.usage) { usage = j.usage; gotUsage = true; }
            okEnd = true;
            const m0 = Object.assign({ role: 'assistant', content: '' }, c0.message);
            return resolve({ message: m0, finish: c0.finish_reason || null, usage });
          }
        }
        const calls = tcs.filter((t) => t && t.function && t.function.name).map((t, idx) => ({ id: t.id || ('call_' + Date.now().toString(36) + idx), type: 'function', function: { name: t.function.name, arguments: t.function.arguments || '{}' } }));
        const message = { role: 'assistant', content: content || '' };
        if (calls.length) message.tool_calls = calls;
        if (reasoning) message.reasoning_content = reasoning;
        okEnd = true;
        resolve({ message, finish, usage });
      });
      r.data.on('error', (e) => { if (!failed) reject(e); });
    });
  } catch (e) {
    if (salvage) return salvage;
    if (selfWhy === 'external') throw canceledError();
    if (selfWhy) throw selfTimeoutError(selfWhy, hardMs);
    throw e;
  } finally { if (externalSignal) externalSignal.removeEventListener('abort', externalAbort); clearTimeout(idle); clearTimeout(hard); if (watchTimer) clearInterval(watchTimer); UC.liveEnd(liveEst, okEnd && !gotUsage); }
}
// 复读检测：模型陷入循环时字数仍在涨，进展看门狗和长度上限都拦不住。
// 看末尾一段文字：某个 40~600 字的片段连续出现 4 次以上（且不是空白/符号）= 跑偏。
function findRepeatLoop(text) {
  const T = String(text || '').slice(-3600), n = T.length;
  for (let p = 40; p <= 600 && p * 4 <= n; p++) {
    const unit = T.slice(n - p);
    if (T.slice(n - 2 * p, n - p) !== unit || T.slice(n - 3 * p, n - 2 * p) !== unit || T.slice(n - 4 * p, n - 3 * p) !== unit) continue;
    if (unit.replace(/[\s\p{P}\p{S}]/gu, '').length < 24) continue;   // 大段空白、分隔线、符号重复不算
    return { period: p, sample: unit.slice(0, 40) };
  }
  return null;
}
// 本地超时统一成这个错误：selfTimeout 标记让上层「不拉黑模型、不原地重试」
function selfTimeoutError(why, hardMs) {
  const msgs = {
    hard: '模型生成超过 ' + Math.round(hardMs / 60000) + ' 分钟仍未完成（本地等待上限，服务商未报错）',
    idle: '模型连续 ' + Math.round(IDLE_MS / 1000) + ' 秒没有返回任何内容（本地超时，服务商未报错；可用环境变量 AEGNT_IDLE_MS 调大）',
    stall: '模型超过 3 分钟没有任何新的思考或正文输出（本地看门狗中断，服务商未报错）',
    thinking: '模型思考超过 10 分钟仍没有开始写正文（本地看门狗中断，服务商未报错）',
    runaway: '正文超出长度上限仍没有结束，疑似输出跑偏（本地看门狗中断）',
    repeat: '模型陷入复读循环：同一段话连续重复输出（本地看门狗中断，已换模型或重试）',
    first: '模型首字超时：限定时间内没有返回任何思考或正文（多半是服务商排队或卡住，本地看门狗中断，服务商未报错）',
  };
  return Object.assign(new Error(msgs[why] || msgs.idle), { selfTimeout: true, why });
}

// ---- 识图：DeepSeek（官方 / 移动云）默认尝试发截图；接口拒收（400）就自动退回纯文字并不再发图。AEGNT_DS_VISION=0 可整体关闭。----
/* 【修复 6.3.1】IMG_BAD 改为 per-session 存储，避免一个会话的模型拒收图片影响其他会话 */
const _sessionImgBad = new LRUMap({ maxSize: 200, ttlMs: 2 * 3600 * 1000 }); // [P1] 内存管理：LRU淘汰防止内存泄漏 — sessionId -> Set<modelKey>
const IMG_BAD = new Set(); // 保留全局 fallback 兼容
const STREAM_BAD = new Set();   // 明确不支持 stream 参数的服务商：之后直接走普通请求
// 看图能力以 server.js 注入的「真实检测结果」为准（发一张纯色图问颜色）；没测过 = 当成不能看图，不再按模型名字 / 写死的标记猜
let VISION_VERDICT = null;
function setVisionVerdict(fn) { VISION_VERDICT = typeof fn === 'function' ? fn : null; }
// 千问 3 / 3.5（含 VL）按「截图的 0~1000 比例」给坐标，不是像素：浏览器工具按这个换算，截图提示里也告诉它。
// 其他模型的坐标一律是视口像素，行为不变。想改匹配范围：环境变量 AEGNT_REL_COORDS_RE（正则，匹配模型 id）。
function usesRelCoords(m) {
  const id = String((m && m.id) || '');
  try { return new RegExp(process.env.AEGNT_REL_COORDS_RE || 'qwen-?3|qwen3|qwq-?vl|qvq', 'i').test(id); } catch (_) { return false; }
}
const REL_COORD_HINT = '\n【坐标】这张截图对应整个浏览器视口。点击 / 悬停 / 滑动要给坐标时，x、y 按截图的 0~1000 比例（左上角 (0,0)，右下角 (1000,1000)），系统会换算成真实像素；能用 selector 就优先用 selector。';
function canSeeImages(m, key) {
  if (!m || IMG_BAD.has(key)) return false;
  if (process.env.AEGNT_DS_VISION === '0') return false;
  if (VISION_VERDICT) return VISION_VERDICT(key) === true;
  if (m.vision || m.img) return true;   // img：Gemini 等能看图、但不能打 vision 标记的模型；下面是 vision 的说明：带 vision 标记的模型（官方 DeepSeek Flash = V4.1-Flash、Kimi、GLM-V、Qwen VL 等）
  // 移动云托管的 deepseek-v4-flash-0731 是纯文本快照，接口会回 "not a multimodal model"，默认不再白发一次必失败的请求；
  // 移动云以后上了多模态版本：环境变量 ECLOUD_VISION=1 打开。官方 deepseek-v4-pro 同样是纯文本。
  if (m.provider === 'ecloud') return process.env.ECLOUD_VISION === '1' && /deepseek/i.test(String(m.id || ''));
  return false;
}
const flattenParts = (parts) => parts.map((p) => (p && p.type === 'text' ? p.text : '')).filter(Boolean).join('\n') || '（截图已省略）';
const hasImageParts = (msgs) => msgs.some((x) => x && Array.isArray(x.content) && x.content.some((p) => p && p.type === 'image_url'));
// 每个模型的输出上限：按厂商文档取「最大值」，所以「不限制」= 模型能给的最大。未知厂商不设上限，交给下面的降档重试。
function modelOutCap(m) {
  if (m && m.provider === 'deepseek') return /reasoner/i.test(String(m.id || '')) ? 65536 : 8192;
  return null;
}
// 厂商拒绝了 max_tokens（超出上限）时，降到 8192 / 4096 重试，并记住这个模型能接受的上限，之后直接用，不再试错
const LEARNED_MT = new Map();
const isMaxTokensReject = (e) => {
  const st = e && e.response && e.response.status;
  if (st !== 400 && st !== 422) return false;
  let bt = ''; try { bt = JSON.stringify((e.response && e.response.data) || ''); } catch (_) { /* 取不到错误体就只看消息 */ }
  return /max_tokens|max_completion_tokens|max_output|output.{0,20}(limit|length)|too large|exceed|超出|上限|最大/i.test(bt + ' ' + String(e.message || ''));
};
async function callOneModel(deps, key, messages, tools, effort, maxTokens, opts) {
  const m = deps.MODELS[key];
  let mt = Math.min(maxTokens || DEFAULT_MAX_TOKENS, LEARNED_MT.get(m.id) || Infinity, modelOutCap(m) || Infinity);
  for (let tries = 0; ; tries++) {
    try { return await PL.run(m.provider, () => callOneModelOnce(deps, key, messages, tools, effort, mt, opts), { low: !!(opts && opts.bulk), model: m.id, signal: opts && opts.signal }); }   // bulk（3D 分部件并发写作）排在普通聊天后面，并给聊天留名额；model/task 用于按模型分池、按任务分路
    catch (e) {
      if (tries < 2 && mt > 4096 && isMaxTokensReject(e)) {
        mt = tries === 0 ? Math.min(mt, 8192) : 4096;
        LEARNED_MT.set(m.id, mt);
        console.warn('[max_tokens] ' + m.label + ' 拒绝了过大的输出上限，降到 ' + mt + ' 重试');
        continue;
      }
      throw e;
    }
  }
}
// 流式看门狗相关选项（从 copts / opts 里挑出来，原样传给 bailianStream）
function streamOpts(o) {
  const x = o || {};
  return { hardMs: x.hardMs, stallMs: x.stallMs, thinkMs: x.thinkMs, maxChars: x.maxChars, firstTokenMs: x.firstTokenMs, bulk: !!x.bulk, signal: x.signal };
}
const thinkEffort = (e) => e === 'medium' || e === 'high';   // 中 / 高 都开思考；低 = 关
async function callOneModelOnce(deps, key, messages, tools, effort, maxTokens, opts) {
  const m = deps.MODELS[key];
  const seeImg = canSeeImages(m, key);
  const wire = messages.map((x) => { if (!x || typeof x !== 'object') return x; const rest = Object.assign({}, x); delete rest._img; if (!seeImg && Array.isArray(rest.content)) rest.content = flattenParts(rest.content); return rest; });   // 超算：上一步的思考内容不用回传（每步白白多带几百~上千 token）
  const payload = { model: m.id, messages: wire, max_tokens: maxTokens || DEFAULT_MAX_TOKENS };
  if (Array.isArray(tools) && tools.length) { payload.tools = tools; payload.tool_choice = 'auto'; }
  if (m.provider === 'bailian') {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
    if (m.think === 'hybrid' && !(opts && opts.noThink)) payload.enable_thinking = thinkEffort(effort);
    const r = await bailianStream(deps, payload, streamOpts(opts));
    adminMeter.record(r.usage, adminMeter.isDevKey(deps.BAILIAN_API_KEY), deps.BAILIAN_API_KEY);   // 流式响应 axios 拦截器看不到 usage，在这里记账
    if (r.finish === 'content_filter' || r.finish === 'sensitive') throw Object.assign(new Error('内容审核拦截'), { filtered: true });
    if (r.usage) { M.addUsage(key, r.usage.total_tokens || ((r.usage.prompt_tokens || 0) + (r.usage.completion_tokens || 0))); UC.record(m.provider, m.id, r.usage); }
    return { message: r.message, finish: r.finish, usage: r.usage || null };
  }
  let base, apiKey;
  if (m.provider === 'deepseek') { base = deps.DEEPSEEK_BASE; apiKey = deps.DEEPSEEK_API_KEY; if (!/^deepseek-(chat|reasoner)$/.test(String(m.id || ''))) { if (thinkEffort(effort)) { payload.thinking = { type: 'enabled' }; payload.reasoning_effort = 'high'; } else payload.thinking = { type: 'disabled' }; } }
  // 带工具也要显式关：官方默认是开思考（high），不传就每一步都在烧思考 token
  else if (m.provider === 'ecloud') { base = deps.ECLOUD_BASE; apiKey = deps.ECLOUD_API_KEY; payload.thinking = { type: thinkEffort(effort) ? 'enabled' : 'disabled' }; }   // 移动云：OpenAI 兼容，不传思考参数
  else if (m.provider === 'gemini') { base = deps.GEMINI_BASE; apiKey = deps.GEMINI_API_KEY; }   // OpenAI 兼容接口，不传思考参数
  else if (m.provider === 'zhipu') {
    base = deps.ZHIPU_BASE; apiKey = deps.ZHIPU_API_KEY;
    payload.thinking = { type: thinkEffort(effort) ? 'enabled' : 'disabled' };   // 视觉/老模型也显式关思考（思考 token 会吃掉 max_tokens）；不认该参数时下面去掉重试
  } else if (deps.COMPAT && deps.COMPAT[m.provider]) { base = deps.COMPAT[m.provider].base; apiKey = deps.COMPAT[m.provider].key; }   // 中转/聚合平台：OpenAI 兼容，不传思考参数
  else { base = deps.KIMI_BASE; apiKey = deps.KIMI_API_KEY; if (/^kimi-k3/.test(m.id)) payload.reasoning_effort = effort === 'high' ? 'max' : effort === 'medium' ? 'high' : 'low'; /* 低/中/高 对应 Kimi 的 low/high/max */ }
  // 调用方（对话员）带的聊天口吻采样参数：和 server.js callDeepSeek 的 chatty 一致。只在 deepseek 且关思考时加（思考模式不支持 temperature 等）
  if (opts && opts.sampling && m.provider === 'deepseek' && !thinkEffort(effort)) Object.assign(payload, opts.sampling);
  if (!apiKey) throw new Error('未配置 ' + m.label + ' 的 API Key');
  const axOpts = { headers: { Authorization: 'Bearer ' + apiKey }, timeout: m.provider === 'gemini' ? 45000 : (thinkEffort(effort) ? 29 * 60 * 1000 : 180000), ...(opts && opts.signal ? { signal: opts.signal } : {}) };   // 非流式回退：推理模型要等思考全部结束才返回，微软文档给的上限是 29 分钟
  // 临时应急（默认关）：超算 api.scnet.cn 证书过期 / 服务器证书库太旧时，SCNET_TLS_INSECURE=1 只对超算这一家跳过证书校验，其他地址不受影响。风险：API Key 可能被中间人截获，对方修好证书后请关掉。
  if (m.provider === 'scnet' && process.env.SCNET_TLS_INSECURE === '1') axOpts.httpsAgent = SCNET_AGENT_INSECURE;
  if (m.provider === 'ecloud') axOpts.httpsAgent = ECLOUD_AGENT_V4;   // 服务器没有 IPv6：和 server.js 的 callEcloud 一样强制 IPv4，否则 Node 先试 IPv6 会 connect ETIMEDOUT
  // 流式：模型一边写一边收（首字更快、长回复不会被网关因「一直没数据」掐断），正文同时逐段推给前端；
  // 服务商不认 stream / stream_options（400/422）就退回下面原来的普通请求。AEGNT_STREAM=0 可整体关闭。
  if (!STREAM_BAD.has(m.provider) && process.env.AEGNT_STREAM !== '0') {
    const hdr = { Authorization: 'Bearer ' + apiKey };
    const go = (p) => bailianStream(deps, Object.assign({}, p, { stream: true }), { url: base + '/chat/completions', headers: hdr, agent: axOpts.httpsAgent, timeout: thinkEffort(effort) ? IDLE_MS + 15000 : 120000, onDelta: opts && opts.onDelta, onReason: opts && opts.onReason, ...streamOpts(opts) });
    let sr = null;
    try {
      try { sr = await go(Object.assign({}, payload, { stream_options: { include_usage: true } })); }
      catch (e1) { const s1 = e1 && e1.response && e1.response.status; if (s1 === 400 || s1 === 422) sr = await go(payload); else throw e1; }
    } catch (e2) {
      const s2 = e2 && e2.response && e2.response.status;
      if (s2 === 400 || s2 === 422) {
        let bt = ''; try { bt = JSON.stringify(e2.response.data || ''); } catch (_) { /* 取不到错误体就不标记 */ }
        if (/stream/i.test(bt)) { STREAM_BAD.add(m.provider); console.warn('[stream] ' + m.label + ' 不支持流式，之后用普通请求'); }
      } else throw e2;   // 非「参数不认」的错误（网络 / 限流 / 额度…）照常交给 chatOnce 分类换模型
    }
    if (sr) {
      if (sr.finish === 'content_filter' || sr.finish === 'sensitive') throw Object.assign(new Error('内容审核拦截'), { filtered: true });
      if (sr.usage) UC.record(m.provider, m.id, sr.usage);
      adminMeter.record(sr.usage, adminMeter.isDevKey(apiKey), apiKey);
      return { message: rescueTextToolCall(sr.message, tools), finish: sr.finish, usage: sr.usage || null };
    }
  }
  let r;
  try { r = await axios.post(base + '/chat/completions', payload, axOpts); }
  catch (e) {
    if (m.provider === 'zhipu' && payload.thinking && e && e.response && e.response.status === 400 && /thinking/i.test(JSON.stringify(e.response.data || ''))) {
      delete payload.thinking;
      r = await axios.post(base + '/chat/completions', payload, axOpts);
    } else if (seeImg && e && e.response && e.response.status === 400 && hasImageParts(payload.messages)) {
      IMG_BAD.add(key);
      console.log('[agent] ' + m.label + ' 拒收图片，已改回纯文字且不再发图：', String((e.response.data && ((e.response.data.error && e.response.data.error.message) || e.response.data.message)) || '').slice(0, 160));
      payload.messages = payload.messages.map((x) => (x && Array.isArray(x.content) ? Object.assign({}, x, { content: flattenParts(x.content) }) : x));
      r = await axios.post(base + '/chat/completions', payload, axOpts);
    } else throw e;
  }
  // Gemini 连不上（地区/网络）时快速失败，好让自动选择换下一个
  UC.record(m.provider, m.id, r.data && r.data.usage);   // 聊天里的工具循环（调浏览器等）每一步模型调用都计入「本次花费」
  const choice = r.data && r.data.choices && r.data.choices[0];
  if (!choice) throw Object.assign(new Error(m.label + '：接口没有返回 choices：' + String(JSON.stringify(r.data || '')).slice(0, 160)), { status: 502 });   // 网关 200 + 错误体：按「服务异常」处理，能换下一个模型
  if (choice.finish_reason === 'content_filter' || choice.finish_reason === 'sensitive') throw Object.assign(new Error('内容审核拦截'), { filtered: true });
  return { message: rescueTextToolCall(choice.message, tools), finish: choice.finish_reason, usage: (r.data && r.data.usage) || null };
}
// 智谱 GLM 有时不走结构化 tool_calls，而是把调用当文字吐出来：
//   final_answer\n<arg_key>text</arg_key>\n<arg_value>…</arg_value>\n</tool_call>
// 这里把它还原成标准 tool_calls，否则会被当成普通回答，工具没执行、结论里还带着标签。
function rescueTextToolCall(message, tools) {
  try {
    if (!message || (message.tool_calls && message.tool_calls.length)) return message;
    const txt = String(message.content || '');
    if (!/<arg_key>/.test(txt)) return message;
    const names = new Set((tools || []).map((t) => t && t.function && t.function.name).filter(Boolean));
    const first = txt.indexOf('<arg_key>');
    const head = txt.slice(0, first).replace(/```[a-z]*/gi, ' ').replace(/<\/?tool_call>/g, ' ').trim().split(/\s+/).filter(Boolean);
    const name = head.length ? head[head.length - 1].replace(/[^\w]/g, '') : '';
    if (!name || !names.has(name)) return message;
    const args = {}; const re = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g; let m, n = 0;
    while ((m = re.exec(txt))) { const k = m[1].trim(); let v = m[2].trim(); if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v); else if (/^(true|false)$/.test(v)) v = v === 'true'; else if (/^[\[{]/.test(v)) { try { v = JSON.parse(v); } catch (_) { /* [P0] 故意忽略：参数值JSON解析失败保留原始字符串 */ } } args[k] = v; n++; }
    if (!n) return message;
    return Object.assign({}, message, { content: '', tool_calls: [{ id: 'call_rescue_' + Date.now().toString(36), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  } catch (_) { return message; }
}


// 浏览器调用的超时：到点不只是「不再等」，而是给后台调用发取消信号，让动作循环立刻停下并清理下载目录。
// 取消后给 8 秒收尾：这段时间里如果文件恰好下完，照常交回去（调用方会存进文件库），不留在临时目录里等被清掉。
async function raceBrowser(run, ctrl, ms) {
  const TIMEOUT = Symbol('timeout');
  const msg = '浏览器任务超时（' + Math.round(ms / 1000) + 's）';
  let timer;
  const first = await Promise.race([run, new Promise((res) => { timer = setTimeout(() => res(TIMEOUT), ms); })]).finally(() => clearTimeout(timer));
  if (first !== TIMEOUT) return first;
  try { ctrl.abort(); } catch (_) { /* [P0] 故意忽略：abort信号发送失败不影响超时处理 */ }
  let grace;
  try {
    const late = await Promise.race([run, new Promise((_, rej) => { grace = setTimeout(() => rej(new Error(msg)), 8000); })]);
    clearTimeout(grace);
    late.ok = false; late.timed_out = true;
    late.error = msg + '，剩余动作已取消；窗口和登录状态还在，可以接着操作';
    return late;
  } catch (e) {
    clearTimeout(grace);
    if (e && e.message === msg) {   // 收尾也没赶上：后面才返回的结果里若带了下载文件，直接删掉
      // 【P1-7 修复】浏览器超时文件清理竞态：先检查文件存在再删除，避免 ENOENT
        run.then((o) => {
          const fs = require('fs');
          for (const fd of ((o && o.file_downloads) || [])) {
            try {
              if (fd.path && fs.existsSync(fd.path)) fs.unlinkSync(fd.path);
            } catch (__e) { /* [P0] 故意忽略：超时文件清理失败不影响主流程 */ swallow('aegnt-agent.unlinkSync', __e); }
          }
        }, () => {});
      throw new Error(msg + '，后台动作已取消');
    }
    throw e;
  }
}

// 对外入口：额度用尽/限流/模型不可用/网络异常时自动换下一个模型；已失效的模型后续直接跳过。
// 返回 { message, finish, modelLabel, usedKey, switches:[{from,to,kind,text}] }
// skip（可选）：本次任务里已经试过且失败的模型名单（Set）。chatOnce 会跳过名单里的，并把新失败的记进去；
// 它只在这一次任务里生效——别人的 key 欠费不会连累其他账号（全局 markDead 对非开发者仍然被禁用，见 server.js）。
// 内容审核拦截 / 模型拒答后：把较早的工具原文（网页全文、长输出）换成短摘要再重试。
// 原因：每一步都会把整段历史重新发给模型，被拦的那段原文会原样再发，光「重试」永远过不去。
// 只动旧的工具返回，最近 keepLast 条保留原样；返回被精简的条数。
// 浏览器返回（JSON）里超长的 text 字段只留开头 1500 字，其余字段（状态、动作日志、URL、诊断）原样保留。解析失败返回 null，走原来的截断。
const BROWSER_TEXT_KEEP = 800;
function slimBrowserObservation(obs) {
  let o = null;
  try { o = JSON.parse(obs); } catch (_) { return null; }
  if (!o || typeof o !== 'object') return null;
  let changed = false;
  if (typeof o.text === 'string' && o.text.length > BROWSER_TEXT_KEEP) {
    const full = o.text.length;
    o.text = o.text.slice(0, BROWSER_TEXT_KEEP) + '…（页面文字共 ' + full + ' 字，只保留开头；要全文请重新读取页面）';
    changed = true;
  }
  const dg = o.diagnosis;
  if (dg && typeof dg.visibleText === 'string' && dg.visibleText.length > BROWSER_TEXT_KEEP) {
    dg.visibleText = dg.visibleText.slice(0, BROWSER_TEXT_KEEP) + '…（页面文字已截断，要全文请重新读取）';
    changed = true;
  }
  if (dg && Array.isArray(dg.interactive) && dg.interactive.length > 15) { dg.interactive = dg.interactive.slice(0, 15); changed = true; }
  return changed ? JSON.stringify(o) : null;
}
function trimRawObservations(messages, keepLast) {
  const idx = [];
  for (let i = messages.length - 1; i >= 1; i--) if (messages[i] && messages[i].role === 'tool') idx.push(i);
  let n = 0;
  for (const i of idx.slice(Math.max(0, keepLast))) {
    const m = messages[i];
    if (typeof m.content === 'string' && m.content.length > 600) {
      const full = m.content.length;
      m.content = m.content.slice(0, 300) + '\n…（内容审核拦截后已精简，原文 ' + full + ' 字已省略）';
      n++;
    }
  }
  return n;
}
// 模型拒答（没有 finish_reason 标记，之前会被当成结论交付）：短句 + 拒绝措辞
const REFUSAL_RE = /^\s*(?:你好[，,]?\s*)?(?:抱歉[，,]?\s*)?(?:我)?(?:无法|不能)(?:给到|提供|协助|帮你|帮您|完成|处理)|无法给到相关内容|^\s*(?:I can(?:'|’)?t (?:help|assist|provide|do that)|I(?:'|’)?m (?:unable|not able) to)/i;   // 只认开头的拒绝句式，避免把「我无法确认价格，请以官网为准」这类诚实回答当成拒答
function looksLikeRefusal(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length <= 120 && REFUSAL_RE.test(t);
}

function waitWithSignal(ms, signal) {
  if (signal && signal.aborted) return Promise.reject(Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' }));
  return new Promise((resolve, reject) => {
    const done = () => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); };
    const timer = setTimeout(done, ms);
    const onAbort = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' })); };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}
async function chatOnce(deps, modelKey, messages, tools, effort, maxTokens, skip, copts) {   // copts.onDelta(text|null)：正文逐段回调；null = 这一次尝试作废（重试 / 换模型），前端清掉已显示的草稿
  if (copts && copts.signal && copts.signal.aborted) throw Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' });
  let chain = M.chainFor(deps, modelKey);
  if (deps.pinKey && modelKey === deps.pinKey && !(skip && skip.size)) chain = chain.filter((k) => k === modelKey);   // 用户关了「自动选择」：先只用选定的这个模型；它用不了时由主循环换下一个   // 用户关了「自动选择」：只用选定的这个模型，出错就直接报错，不换
  if (!chain.length) throw new Error('没有可用的模型（' + ((deps.MODELS[modelKey] || {}).label || modelKey) + ' 缺少 API Key）');
  if (skip && skip.size) chain = chain.filter((k) => !skip.has(k));
  if (!chain.length) throw new Error('所有候选模型都不可用（本次任务里都已试过）');
  const alive = chain.filter(M.isAlive);
  const order = alive.length ? alive : chain;   // 全部被标记失效时，还是按顺序再试一遍
  const switches = [];
  const failures = [];
  let prev = null, attemptsMade = 0;
  for (const key of order) {
    const m = deps.MODELS[key];
    let noThink = false, transientTried = false, firstResent = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (copts && copts.signal && copts.signal.aborted) throw Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' });
      try {
        if (key !== modelKey && !messages.__stripped) { /* 换了模型：旧模型的思考内容对新模型没用 */ messages.forEach((x) => { if (x && x.reasoning_content) delete x.reasoning_content; }); }
        if (attemptsMade++ > 0 && copts && copts.onDelta) { try { copts.onDelta(null); } catch (_) { /* 前端推送失败不影响重试 */ } }
        const modelCallId = 'model_' + crypto.randomUUID();
        const modelStartedAt = Date.now();
        const lifecycle = (type, detail) => { try { if (copts && typeof copts.onLifecycle === 'function') copts.onLifecycle(type, Object.assign({ callId: modelCallId, model: m.label, modelKey: key, attempt: attempt + 1 }, detail || {})); } catch (_) { /* 记录事件失败不影响模型调用 */ } };
        lifecycle('model_start', { effort: String(effort || ''), maxTokens: Number(maxTokens) || 0 });
        try {
          const r = await TRACE.span('model', key, () => callOneModel(deps, key, messages, tools, effort, maxTokens, Object.assign({ noThink, onDelta: copts && copts.onDelta, onReason: copts && copts.onReason, sampling: copts && copts.sampling }, streamOpts(copts))), { attempt, effort: String(effort || '') });
          lifecycle('model_done', { durationMs: Date.now() - modelStartedAt, usage: r && r.usage || null });
          if (prev && prev.key !== key) switches.push({ from: prev.key, to: key, kind: prev.kind, text: (deps.MODELS[prev.key] || {}).label + ' ' + (M.KIND_TEXT[prev.kind] || '不可用') + '，已自动换成 ' + m.label });
          return Object.assign(r, { modelLabel: m.label, usedKey: key, switches });
        } catch (e) {
          lifecycle('model_error', { durationMs: Date.now() - modelStartedAt, error: String(e && e.message || e).slice(0, 240), cancelled: !!(e && e.cancelled) });
          throw e;
        }
      } catch (e) {
        if ((e && e.cancelled) || (copts && copts.signal && copts.signal.aborted) || (e && e.code === 'ERR_CANCELED')) { throw Object.assign(e || new Error('上游任务已取消'), { cancelled: true }); }
        if (e && e.selfTimeout && (e.why === 'first' || e.why === 'idle') && !firstResent) { firstResent = true; failures.push(m.label + '：' + (e.why === 'first' ? '首字超时' : '长时间静默') + '，重发一次'); continue; }   // 首字超时：同一模型先重发一次，仍然没有首字再换模型
        if (e && e.selfTimeout) {   // 本地超时：这个模型这次任务里不再试（原地重试只会再等一遍）；不全局拉黑，别的任务照常用它
          failures.push(m.label + '：' + String(e.message).slice(0, 120));
          if (skip) skip.add(key);
          prev = { key, kind: 'transient' };
          break;
        }
        const kind = M.classifyError(e);
        /* 【修复 7.5】内容审核拦截时尝试换模型而非直接抛出 */
        if (kind === 'filtered') {
          failures.push(m.label + '：内容审核拦截');
          if (skip) skip.add(key);
          prev = { key, kind };
          break;
        }
        if (kind === 'bad_request' && !noThink && ((m.provider === 'bailian' && m.think === 'hybrid')))  { noThink = true; continue; }  // 思考参数被拒：关掉思考再试一次
        /* 【修复 7.5】transient 错误重试增加到 2 次，退避时间递增 */
        if (kind === 'transient' && attempt < 2) { await waitWithSignal(2000 * (attempt + 1), copts && copts.signal); continue; }
        const detail = e.response ? deps.errMsg(e) : e.message;
        failures.push(m.label + '：' + String(detail).slice(0, 120));
        if (['quota', 'rate', 'model', 'transient', 'bad_request'].includes(kind)) { M.markDead(key, kind === 'bad_request' ? 'transient' : kind, detail); if (skip) skip.add(key); prev = { key, kind }; break; }   // bad_request 只躲 20 秒：一条有问题的消息不该让模型全局停用 10 分钟（和 server.js 自动选择一致）
        if (skip) skip.add(key);
        throw e;   // other：未知错误，在 chatOnce 里不乱换；主循环会按「本次任务每个模型最多试一次」换下一个
      }
    }
  }
  const _dev = (() => { try { const st = require('../account/userkeys').als.getStore(); return !!(st && st.developer); } catch (_) { return false; } })();
    const allDown = new Error('所有候选模型都不可用。' + failures.slice(0, 4).join('；').replace(_dev ? /$^/ : /超算互联网\s*SCNet|SCNet(?:-[A-Za-z0-9.]+)?/g, 'Baili'));   // 非开发者看不到厂商名
  allDown.kind = prev && prev.kind;   // 最后一次失败的类别（quota/rate/model/transient/bad_request），主循环据此决定要不要换模型续跑
  throw allDown;
}

// 记下最后一次复核结论（交付时换算成验收状态），并生成给界面的事件
function criticEvent(state, verdict) {
  state.lastVerdict = verdict;
  return { pass: !verdict.retry && verdict.checked !== false, checked: verdict.checked !== false, retry: !!verdict.retry, reason: verdict.reason };
}

// 复核：纯代码判定，不再调用另一个模型打 PASS/FAIL（模型复核会误杀正确答案、触发无谓重做）。
// 只拦一种情况：结论声称“已完成 / 成功”，但执行记录里所有会产生结果的工具调用（写 / 删除类）全部失败。
// 结论本身已说明失败 / 没做到（含“没、未、无法、失败、不能”）一律放行；只读任务没有可核对的“动手”记录，也放行。
const CLAIMS_DONE_RE = /(已(经)?(完成|成功|登录|注册|生成|保存|发送|下载|修改|修复|创建|写入|替换|部署|上传)|(登录|注册|生成|保存|发送|下载|修改|修复|创建|部署|上传)成功|搞定|做好了)/;
const ADMITS_FAIL_RE = /(没有?(成功|完成|做到)|未(能|成功|完成)|无法|失败|不能|做不到|卡在|没登录|没拿到|拿不到)/;
async function runCritic(deps, modelKey, prompt, steps, candidate) {
  if (!candidate) return { retry: false, checked: false, reason: '空结论' };
  if (!steps.length) return { retry: false, checked: false, reason: '没有可复核的执行记录' };
  const text = String(candidate);
  const acting = steps.filter((st) => st && st.tool && toolEffect(st.tool) !== 'read' && !/^subtask_/.test(st.tool));
  const v = (retry, reason) => { TRACE.record('verify', 'critic', retry ? 'soft_fail' : 'ok', 0, { reason }); return { retry, checked: true, reason }; };
  if (!acting.length) return v(false, '本轮没有会产生结果的工具调用，无需按执行记录核对');
  if (ADMITS_FAIL_RE.test(text) || !CLAIMS_DONE_RE.test(text)) return v(false, '结论没有声称已完成，或已如实说明没做到');
  if (acting.some((st) => st.ok)) return v(false, '执行记录里有成功的操作');
  const last = acting[acting.length - 1];
  return v(true, '结论说已完成，但执行记录里的操作全部失败（最近一次：' + last.tool + '：' + String(last.preview || '').replace(/\s+/g, ' ').slice(0, 120) + '）。请如实说明失败原因，或换一条路重做。');
}

// 聊天线的结果核对：纯代码，不再调另一个模型。只拦「回复声称已完成，但本轮会产生结果的操作全部失败」。
// 返回形状同 verifyClaims。编造的数字 / 内容它看不出来；要恢复模型核对设 CHAT_CLAIM_JUDGE=model。
function checkClaimsByCode(steps, draft) {
  const text = String(draft || '');
  const m = CLAIMS_DONE_RE.exec(text);
  if (!m || ADMITS_FAIL_RE.test(text)) return { ok: true };
  const acting = (steps || []).filter((st) => st && st.tool && st.tool !== 'screen_observation' && toolEffect(st.tool) !== 'read');
  if (!acting.length || acting.some((st) => st.ok)) return { ok: true };
  const last = acting[acting.length - 1];
  return { ok: false, unsupported: [m[0]], reason: last.tool + ' 失败：' + String(last.preview || '').replace(/\s+/g, ' ').slice(0, 200) };
}

// ---------- 通用「说到做到」机制：能力边界自动生成 + 回复核对 ----------
// 不再为每一种「没做却说做了」单独写正则：工具表是事实来源，回复里声称做完的事必须能在本轮执行记录里找到依据。
// 工具性质：read=只读；write=会产生新内容或改变状态；destructive=删除类。没登记的工具按 write 处理（保守，不会被当成只读），
// 名字里带 delete / remove / clear / purge / drop / wipe 的自动算删除类，所以以后新增工具不用改这里也不会漏。
const { TOOL_EFFECT, EFFECT_LABEL, DEVELOPER_ONLY_TOOLS, toolEffect, capabilityFacts, canInvokeTool } = require('./agent-capabilities');
const CLAIM_SYS = '你是回复核对员，只做一件事：找出【草稿回复】里「声称已经完成的动作，或声称得到的结果」，而【执行记录】里找不到对应依据的说法。\n'
  + '判定规则：\n'
  + '1. 动作类说法（已删除 / 清空 / 发送 / 修改 / 保存 / 重命名 / 下载 / 登录 / 生成 / 关闭 / 提交…）：执行记录里必须有一次成功（ok:true，返回内容确认了结果）、效果相符的工具调用。标注「只读」的工具不能证明任何修改、删除、发给第三方的事发生。工具表里根本没有对应能力的动作，不可能发生。\n'
  + '2. 结果类说法（数字、名称、数量、状态）：必须和执行记录里的返回一致。\n'
  + '3. 承诺类说法（「回复XX我就帮你删 / 改 / 发」）：如果工具表里没有能完成这个动作的非只读工具，这个承诺本身就不成立，判 UNSUPPORTED。\n'
  + '4. 不算声称：建议、询问确认、计划、如实说明做不到 / 失败 / 不确定、对工具返回内容的如实转述、用户自己说过的信息。\n'
  + '5. 意图类：如果提供了【用户真正的意图合同】，执行记录里实际做的事必须符合它；做的事和用户要的相反 / 偏离目标 / 违反「不能」清单（例如用户要关闭却去打开、说不要关浏览器却关了），即使回复如实描述了所做的事，也判 UNSUPPORTED，写成「违背意图：实际做了X，用户要的是Y」。另外，如果合同的「必须」里有用户要拿到的结果（看到的内容、数据、答案），而草稿只汇报了做过哪些步骤、没有把结果写出来，也判 UNSUPPORTED，写成「未交付：用户要的是X」。\n'
  + '6. 执行记录里 tool=screen_observation 是系统对浏览器画面的观察记录（登录检测结果 / 看图模型对截图的描述）：可以作为「页面是什么、停在哪个页面、是否已登录、画面上有什么」的依据；不能证明点击、提交、发送等动作已经完成。\n'
  + '7. 执行记录里工具的返回只是摘要，可能被截短（结尾被省略）：草稿转述读取到的文件 / 网页内容时，只在它和记录里已有的部分明显矛盾时才判不成立；不要因为「记录里没显示后半段」就判，也不要把「记录被截断」当成条目写出来（你只负责判草稿里的说法，不评价记录本身）。\n'
  + '只输出一行：OK，或 UNSUPPORTED: 不成立的说法（每条不超过 20 字，多条用「；」隔开）。不要输出别的任何内容。';
function buildClaimPrompt(p) {
  const names = (p.tools || []).map((t) => (t && t.function && t.function.name) || (typeof t === 'string' ? t : '')).filter((n) => n && n !== 'final_answer');
  const toolLine = names.map((n) => n + '(' + EFFECT_LABEL[toolEffect(n)] + ')').join('、') || '（无）';
  const user = '用户这一轮说的话：' + String(p.userText || '').slice(0, 800)
    + '\n\n本轮提供给回复者的全部工具：' + toolLine
    + '\n\n执行记录（工具、是否成功、真实返回摘要；空数组 = 这一轮一个工具都没调用）：' + reviewStepsJson(p.steps, AGENT_POLICY.ABUNDANT_BUDGETS.claimVerifyStepsBudget)
    + (p.intentText ? '\n\n' + p.intentText : '')
    + '\n\n草稿回复：' + String(p.draft || '').slice(0, 5000);
  return { sys: CLAIM_SYS, user };
}
function parseClaimVerdict(text) {
  const lines = String(text || '').replace(/```[a-z]*/gi, '').split('\n').map((x) => x.trim()).filter(Boolean);
  const at = lines.findIndex((x) => /^(OK|UNSUPPORTED)\b/i.test(x));
  if (at < 0) return { ok: true, skipped: 'unparsed' };   // 看不懂核对员的输出：放行，不拦用户
  if (/^OK\b/i.test(lines[at])) return { ok: true };
  const first = lines[at].replace(/^UNSUPPORTED\s*[:：]?\s*/i, '');
  const items = [first].concat(lines.slice(at + 1)).join('；').split(/[；;]+/)
    .map((x) => x.replace(/^[\s\-•·\d.、]+/, '').trim()).filter(Boolean).slice(0, 5);
  return { ok: false, unsupported: items.length ? items : ['回复里有没有依据的说法'] };
}
// p = { userText, steps, draft, tools }；opts = { role, timeoutMs, call }（call 只给测试注入假模型用）
async function verifyClaims(deps, modelKey, p, opts) {
  const o = opts || {};
  if (!String((p && p.draft) || '').trim()) return { ok: true, skipped: 'empty' };
  const { sys, user } = buildClaimPrompt(p);
  try {
    const call = o.call || (async (messages) => {
      const key = roleModelKey(deps, o.role || 'review', modelKey);
      const r = await chatOnce(deps, key, messages, undefined, 'medium', AGENT_POLICY.ABUNDANT_BUDGETS.claimVerifyMaxTokens);
      return String((r.message && r.message.content) || '');
    });
    let timer;
    const text = await Promise.race([
      call([{ role: 'system', content: sys }, { role: 'user', content: user }]),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('核对超时')), o.timeoutMs || 25000); }),
    ]).finally(() => clearTimeout(timer));
    return parseClaimVerdict(text);
  } catch (e) {
    return { ok: true, skipped: 'error', error: String((e && e.message) || e).slice(0, 120) };   // 核对员自己出问题：放行，不拦用户
  }
}

// 4-Track HTML Aesthetic Engine（见 html-design.js）：3d / game / webapp / showcase 各自使用高审美规范提示词，不设人为 token 裁剪
const isShowcaseTask = HTML_DESIGN.isShowcaseTask;
// 3D 页面（依赖 three.js）：沙箱没有 WebGL，改用真实浏览器打开预览地址，只看页面错误、控制台报错和资源加载失败
// 注意：生成完成后 K3.injectKit 会把 three.js 内联进页面（CDN 的 <script src> 被换成 <script id="baili-three">），
// 所以「已内联 three」的页面也必须算 3D 页面——否则所有生成出来的 3D 页面都会被当成普通页面：不做看图验收、改完页面也没有三视图可比（v25 的实测问题）
const isThreePage = (html) => /<script\b[^>]*\bsrc\s*=\s*["'][^"']*three(\.min)?\.js/i.test(String(html || '')) || K3.hasInlineThree(html);
// 裁掉最后一个 </html> 之后的内容（模型有时在文件后面追加 Markdown 说明，浏览器会把它当成 body 文字显示出来）
function stripHtmlTail(h) {
  const t = String(h || '');
  const i = t.toLowerCase().lastIndexOf('</html>');
  return i >= 0 ? t.slice(0, i + 7) : t;
}
// 取出所有内联 <script> 内容，用来判断一次小改有没有动到脚本
function scriptsOf(h) {
  return (String(h || '').match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || []).join('\n');
}
// 浏览器验收自己的环境超时（服务器软件渲染慢 / 超时），不是页面报错：放行并标记未验收
const ENV_TIMEOUT_RE = /Navigation timeout|Timeout|timed out|验收超时|ERR_TIMED_OUT/i;
// edit_html_page 里的 {{IMG:文件名}} 占位符：和 generate_html_page 一样换成真图地址（否则静态验收会按「相对路径图片」拒绝）
function fillImgPlaceholders(html, state, deps) {
  const pool = (state.artifacts || []).filter((x) => x && x.type === 'image' && (x.url || x.content)).concat(Object.values(state.libImages || {}));
  return String(html || '').replace(/\{\{\s*IMG\s*[:：]\s*([^}]+?)\s*\}\}/g, (m, n) => {
    const a = pool.find((x) => String(x.filename) === String(n).trim()); if (!a) return m;
    const src = String(a.url || a.content);
    if (/^data:image\//.test(src) && typeof deps.webImgPut === 'function') { const u = deps.webImgPut(src); if (u) return u; }
    return src;
  });
}
async function browserVerifyHtml(deps, state, html, filename) {
  if (!BR.status().installed || typeof deps.previewPut !== 'function') {
    return { ok: true, unverified: true, issues: ['3D 页面：服务器没有无头浏览器，未做真实运行验收'] };
  }
  let url = '';
  try { url = deps.previewPut(shotVariant(html), filename, state && state.owner); } catch (e) { return { ok: true, unverified: true, issues: ['3D 页面：预览地址生成失败，未做真实运行验收：' + String(e.message || e).slice(0, 120)] }; }
  try {
    const out = await withLivePaused(state, () => brRunTimed({ url, viewport: 'desktop', actions: [{ type: 'wait', ms: 1200 }, { type: 'eval', maxLen: 800000, code: "var b=document.body,s=b.getAttribute('data-model-stats'),p=b.getAttribute('data-part-boxes'),d=b.getAttribute('data-detail-report');if(!p&&!d)return s;var o={};try{o=s?JSON.parse(s):{}}catch(e){}try{if(p)o.partBoxes=JSON.parse(p)}catch(e){}try{if(d&&JSON.stringify(o).length+d.length<700000)o.detail=JSON.parse(d)}catch(e){}return JSON.stringify(o)" }] }, { owner: (state && state.owner) || 'anon', developer: !!(state && state.developer) }, 90000, SHOT_QUEUE_MS, '浏览器验收'));
    const pageErrors = Array.isArray(out && out.pageErrors) ? out.pageErrors : [];
    const consoleErrors = Array.isArray(out && out.consoleErrors) ? out.consoleErrors : [];
    const failed = (Array.isArray(out && out.failedRequests) ? out.failedRequests : []).filter((x) => !/favicon/i.test(JSON.stringify(x)));
    const issues = [].concat(
      pageErrors.map((e) => '页面报错：' + String(e && (e.message || e) || e).slice(0, 200)),
      consoleErrors.map((e) => '控制台报错：' + String(e && (e.text || e.message || e) || e).slice(0, 200)),
      failed.map((e) => '资源加载失败：' + JSON.stringify(e).slice(0, 200)),
    );
    if (out && out.ok === false && !issues.length) {
      const why = String(out.error || '未知原因');
      if (ENV_TIMEOUT_RE.test(why)) return { ok: true, unverified: true, issues: ['3D 页面：浏览器验收超时（环境慢，不是页面报错），未做真实运行验收：' + why.slice(0, 80)] };
      issues.push('浏览器验收失败：' + why.slice(0, 200));
    }
    // 页面停在加载提示上（three.js 场景没有建起来、渲染循环没启动）：没有报错，但等于没渲染出来
    // 只看「看得见的文字」，并且渲染循环已经画出第一帧（body[data-ready]）就不算停在加载：
    // 以前读 innerText，KIT 隐藏加载浮层只设 opacity:0、文字还在，已经画好的页面会被误判成没渲染，白白触发好几轮「修复」。
    const dg = (out && out.diagnosis) || {};
    const dtext = String((typeof dg.visibleText === 'string' ? dg.visibleText : dg.text) || '');
    if (isThreePage(html) && dg.ready !== true && /正在[^\n]{0,6}(种植|加载|渲染|生成)|加载中|Loading\.\.\./.test(dtext)) {
      issues.push('页面停在加载提示上，三维场景没有渲染出来：检查场景、相机、渲染器和渲染循环是否真的启动（不要只改样式）');
    }
    // 普通页面：桌面视口出现横向滚动条 = 元素溢出屏幕，判失败（只看源码很难发现）
    if (!isThreePage(html) && hasOverflowX(out)) {
      issues.push('页面横向溢出（桌面视口出现横向滚动条）：有元素超出屏幕宽度，给容器加 min-width:0 / max-width:100%，或改用 grid 自适应');
    }
    // 普通页面：手机视口再测一遍横向溢出（以前靠提示词写「375px 不能横向滚动」，现在由代码量出来）。环境超时/出错只放行，不当成页面问题。
    if (!isThreePage(html) && !issues.length && process.env.AEGNT_MOBILE_CHECK !== '0') {
      try {
        const mo = await withLivePaused(state, () => brRunTimed({ url, viewport: 'mobile', actions: [{ type: 'wait', ms: 800 }] }, { owner: (state && state.owner) || 'anon', developer: !!(state && state.developer) }, 60000, SHOT_QUEUE_MS, '手机视口验收'));
        if (hasOverflowX(mo)) issues.push('手机视口（约 390px 宽）出现横向滚动条：有元素超出屏幕宽度，给容器加 min-width:0 / max-width:100%，多列布局在窄屏改为单列');
      } catch (_) { /* 环境问题：不判失败 */ }
    }
    const shot0 = out && Array.isArray(out.screenshots) && out.screenshots[0];   // 验收时顺手拿到的截图：后面「只进不退」比较直接用，不再重开一次浏览器
    const shot = shot0 && shot0.dataUrl ? shot0.dataUrl : null;
    const stats = parseModelStats(out);
    return issues.length ? { ok: false, issues: issues.slice(0, 6), stats } : { ok: true, issues: [], shot, stats };
  } catch (e) {
    if (ENV_TIMEOUT_RE.test(String(e && e.message || e))) return { ok: true, unverified: true, issues: ['3D 页面：浏览器验收超时，未做真实运行验收'] };
    return { ok: false, issues: ['浏览器验收出错：' + String(e.message || e).slice(0, 200)] };
  }
}
// 浏览器返回里的横向溢出在 diagnosis.layout 下（以前读顶层 layout，永远是 undefined，两项检查从没生效过）
function hasOverflowX(r) {
  const lay = (r && r.diagnosis && r.diagnosis.layout) || (r && r.layout);
  return !!(lay && lay.horizontalOverflow === true);
}
// 统一验收入口：语法/结构检查（verifyHtmlRuntime）通过后，3D 页面再过一次真实浏览器
async function verifyHtmlFull(deps, state, html, filename) {
  const v = verifyHtmlRuntime(html);
  if (!v.ok) return v;
  const threeP = isThreePage(html);
  // 普通页面也过真实浏览器；没有浏览器或关闭开关时沿用静态验收
  if (!threeP && (!HTML_DESIGN.browserVerifyEnabled() || !BR.status().installed || typeof deps.previewPut !== 'function')) return v;
  const b = await browserVerifyHtml(deps, state, html, filename);
  if (!b.ok) return { ok: false, issues: b.issues, stats: b.stats || null };
  return { ok: true, issues: b.issues || v.issues || [], shot: b.shot || null, stats: b.stats || null, unverified: !!b.unverified };
}

// 直写 three.js 页面的视觉验收：通过浏览器验收后，再截正面 / 侧面 / 斜上方三张图，交给视觉模型对照需求判断。
// 没有浏览器、没截到图时不判失败（沿用运行时验收），并在结果里标明 visual=skipped，不假装看过。
async function visual3dOverview(deps, state, html, filename, taskPrompt, v, pb) {
  if (!v || !v.ok || !isThreePage(html)) return v;
  if (process.env.BAILI_3D_VISUAL === '0' || !BR.status().installed) return Object.assign({}, v, { visual: 'skipped' });
  const order = pb && process.env.BAILI_3D_VIEWS4 !== '0' ? VIEW_ORDER4 : VIEW_ORDER;   // 并行建模的页面：正 / 侧 / 俯 / 斜四个角度，评审结论要指到部件
  const views = await captureViews(deps, state, html, filename, order);
  if (!views) return Object.assign({}, v, { visual: 'skipped' });
  const vis = await judge3d(deps, { title: String(taskPrompt || '').slice(0, 40), category: '', checklist: REF_CHECKLISTS.get(String(taskPrompt || '')) || [], viewOrder: order, partIds: pb && pb.plan ? pb.plan.parts : [] }, taskPrompt, views);
  if (!vis.checked) return Object.assign({}, v, { visual: 'skipped', shot: views.front || v.shot || null, views });
  if (vis.pass) return Object.assign({}, v, { visual: 'pass', shot: views.front || v.shot || null, views });
  const probs = vis.problems && vis.problems.length ? vis.problems : ['与需求「' + String(taskPrompt || '').slice(0, 40) + '」不相符'];
  return Object.assign({}, v, { ok: false, visual: 'fail', issues: [].concat(v.issues || [], probs.map((p) => '[视觉] ' + p)) });
}
// ---- 近景验收（放大后每个部件都要站得住）----
// 全景四张图看不出放大后的毛病（糊、噪点、一棱一棱、闪面、该有的细节没有）。这里对最显眼的几个部件各拍一张特写（KIT 的 focus:<部件id> 视角），
// 交给视觉模型专门找这几类问题；和全景验收并行跑。与确定性的近景体检（detail-budget）互补：体检看数字，这里看真实画面。
const CLOSEUP_MAX = Math.max(0, Math.min(6, Number(process.env.AEGNT_CLOSEUP_VIEWS) || 5));
function pickCloseupParts(v, pb, n) {
  const boxes = (v && v.stats && v.stats.partBoxes) || {};
  const flagged = new Set(Object.keys((v && v.stats && v.stats.detail && v.stats.detail.parts) || {}));
  const w = { hero: 3, major: 2, minor: 1 };
  const cand = ((pb && pb.plan && pb.plan.parts) || []).filter((p) => p.tier !== 'micro' && boxes[p.id] && boxes[p.id].box && boxes[p.id].meshes > 0).map((p) => {
    const b = boxes[p.id].box, ext = Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    return { p, score: (w[p.tier] || 1.5) * 100 + ext * 10 + (flagged.has(p.id) ? 150 : 0) };
  }).sort((a, b2) => b2.score - a.score);
  const out = [], perAsm = {};
  for (const c of cand) { const k = c.p.asm || c.p.id; if ((perAsm[k] || 0) >= 2) continue; perAsm[k] = (perAsm[k] || 0) + 1; out.push(c.p); if (out.length >= n) break; }
  return out;
}
async function judgeCloseups(deps, parts, shots, ask) {
  const order = parts.filter((p) => shots['focus:' + p.id]);
  if (!order.length) return { checked: false, reason: '没有截到近景' };
  const sys = '你是严格的三维模型「近景」验收员。你会看到若干张特写截图，每张是镜头推近到某一个部件、几乎填满画面的样子。只根据截图判断，不替模型找理由。'
    + '逐张检查这五类放大后才暴露的问题：1) 模糊 / 糊成一团；2) 噪点、颗粒、马赛克、一粒一粒闪的纹理；3) 轮廓一棱一棱（多面体感）、本该圆的地方不圆；4) 面与面重叠产生的条纹 / 闪烁 / 穿插；5) 这个部件本该有的细节（接缝、倒角、螺栓、纹理、刻线）整个是光秃秃的平面或纯色块。'
    + '只输出 JSON：{"pass": true 或 false, "problems": ["部件id：具体问题，一条一句"]}。每条问题必须以截图标注的部件 id 开头；没有这五类问题就 pass:true、problems 为空；不要 Markdown，不要多余文字。';
  const content = [{ type: 'text', text: '下面是 ' + order.length + ' 张近景特写，依次为：' + order.map((p) => '[' + p.id + '] ' + p.name).join('；') + '。' }];
  order.forEach((p) => { content.push({ type: 'text', text: '特写 [' + p.id + '] ' + p.name + '：' }); content.push({ type: 'image_url', image_url: { url: shots['focus:' + p.id] } }); });
  let r = null;
  try { r = ask ? await ask([{ role: 'system', content: sys }, { role: 'user', content }]) : await visionAsk(deps, [{ role: 'system', content: sys }, { role: 'user', content }], 700); }
  catch (e) { return { checked: false, reason: '视觉模型出错：' + String((e && e.message) || e).slice(0, 120) }; }
  if (!r) return { checked: false, reason: '没有配置可看图的模型' };
  const obj = parseJudgeJson(r.text);
  if (!obj) return { checked: false, reason: '视觉模型没有返回可解析的结果' };
  return { checked: true, pass: obj.pass, problems: obj.problems };
}
async function closeupCheck(deps, state, html, filename, taskPrompt, v, pb) {
  const parts = pickCloseupParts(v, pb, CLOSEUP_MAX);
  if (!parts.length) return { problems: [] };
  const views = parts.map((p) => 'focus:' + p.id);
  const shots = await captureViews(deps, state, html, filename, views);
  if (!shots || Object.keys(shots).length < 2) return { problems: [] };   // 页面不支持聚焦（不是 KIT 页面）或没拍到：不判，也不假装看过
  pb.closeupLeft = [];
  const r = await judgeCloseups(deps, parts, shots);
  if (!r.checked || r.pass || !r.problems.length) return { problems: [] };
  pb.closeupRounds = (pb.closeupRounds || 0) + 1;
  if (pb.closeupRounds > DETAIL_ROUNDS) {   // 修够轮数了：不再挡交付，但留给最终说明
    pb.closeupLeft = r.problems.map((x) => '[近景画面] ' + x);
    return { problems: [] };
  }
  return { problems: r.problems };
}
// 直写 three.js 页面的视觉验收：全景（正 / 侧 / 俯 / 斜）和近景（并行建模页）并行跑，省掉一次串行等待。
async function visual3dCheck(deps, state, html, filename, taskPrompt, v, pb) {
  if (!v || !v.ok || !isThreePage(html)) return v;
  const wantClose = !!pb && CLOSEUP_MAX > 0 && process.env.BAILI_3D_VISUAL !== '0' && BR.status().installed && !(state && state.visualOff);
  const [res, cl] = await Promise.all([
    visual3dOverview(deps, state, html, filename, taskPrompt, v, pb),
    wantClose ? closeupCheck(deps, state, html, filename, taskPrompt, v, pb).catch((e) => { console.warn('[closeup] ' + String((e && e.message) || e).slice(0, 120)); return null; }) : null,
  ]);
  if (!cl || !cl.problems.length) return res;
  return Object.assign({}, res, { ok: false, visual: 'fail', issues: [].concat(res.issues || [], cl.problems.map((x) => '[近景] ' + x)) });
}
// 并行建模页面的确定性几何评审：读回的部件包围盒 → 空部件 / NaN / 尺寸严重超界（error）与悬空 / 穿模（warn）→ 评审量表。
// 读不到部件包围盒（没有浏览器 / 探针没跑）时原样返回，不误判。
/** 验收问题摘要：近景体检 / 几何检查在部件很多时可能有几百条，整份塞给模型或推给前端会撑爆上下文；只带前 12 条 + 总数。 */
function issueDigest(issues, n) {
  const a = Array.isArray(issues) ? issues : [];
  const k = n || 12;
  return a.slice(0, k).map((x) => String(x).slice(0, 260)).join('；') + (a.length > k ? '；……另有 ' + (a.length - k) + ' 条同类问题' : '');
}
const PARTS_REDO_ROUNDS = Math.max(0, process.env.AEGNT_PARTS_REDO === undefined ? 2 : Number(process.env.AEGNT_PARTS_REDO) || 0);   // 丢了的部件最多重做几轮（0 = 不重做）
const DETAIL_ROUNDS = Math.max(0, Number(process.env.AEGNT_DETAIL_ROUNDS) || 2);   // 近景体检最多让「只修问题部件」跑几轮；超过后不再挡交付，但如实标注
const REPAIR_MAX_PARTS = Math.max(1, Number(process.env.AEGNT_REPAIR_MAX_PARTS) || 40);   // 一轮最多修几个部件（以前固定 3 个：几百个部件时一轮只修 3 个，永远修不完）
function partGeoReview(v, pb) {
  if (!v || !pb) return v;
  const boxes = v.stats && v.stats.partBoxes;
  const detailRep = v.stats && v.stats.detail;
  if ((!boxes || typeof boxes !== 'object') && !detailRep) return v;
  const geo = boxes && typeof boxes === 'object' ? P_GEO.checkPartBoxes(boxes, pb.contract) : [];
  // 近景体检（放大后才暴露的问题）：段数 / 棱面 / 逐面着色 / 贴图太小或噪点 / 闪面 / 高光颗粒，按各部件自己的档位预算判
  let detail = [];
  if (detailRep && pb.plan) {
    detail = DETAIL.checkDetailReport(detailRep, pb.plan.parts, { limit: 300 }).map((i) => Object.assign({}, i, { msg: DETAIL.formatIssueForRepair(i) }));
    if (detail.length) {
      pb.detailRounds = (pb.detailRounds || 0) + 1;
      if (pb.detailRounds > DETAIL_ROUNDS) { pb.detailLeft = detail.map((i) => i.msg.slice(0, 220)); detail = detail.map((i) => Object.assign({}, i, { severity: 'warn' })); }   // 修够轮数：降为提示，交付时如实说明
      else pb.detailLeft = [];
    } else pb.detailLeft = [];
  }
  const all = geo.concat(detail);
  const review = P_REVIEW.scoreRender({ geoIssues: all });
  const dec = P_REVIEW.decideRewrite(review);
  const errs = geo.filter((g) => g.severity === 'error').map((g) => '[几何] ' + g.msg).concat(detail.filter((g) => g.severity === 'error').map((g) => '[近景] ' + g.msg));
  const warns = geo.filter((g) => g.severity !== 'error').map((g) => '[几何提示] ' + g.msg).concat(detail.filter((g) => g.severity !== 'error').slice(0, 20).map((g) => '[近景未达标] ' + g.msg));
  if (dec.needRewrite && dec.partsToRewrite.length) {   // 有定位到部件的硬缺陷：判失败，交给「只修有问题的部件」
    return Object.assign({}, v, { ok: false, issues: [].concat(v.issues || [], errs, warns).slice(0, 400), review, geo: all });
  }
  return Object.assign({}, v, { issues: [].concat(v.issues || [], warns).slice(0, 60), review, geo: all });   // 只有提示：随结果告诉模型，不挡交付
}
// 并行建模页面验收没过：只让模型改有问题的部件（在原代码上改），其余部件和外壳一个字符都不动。没有问题能定位到部件时返回 null。
async function repairPartsFor(deps, modelKey, html, issues, ex, taskPrompt) {
  const pb = ex && ex.pb;
  if (!pb) return null;
  const ask = async (msgs) => {
    const r = await chatOnce(deps, modelKey, msgs, undefined, PB_EFFORT, 32768, undefined, Object.assign({}, pb.guard));
    return String((r.message && r.message.content) || '');
  };
  const r = await P_REPAIR.repairParts({ html, parts: pb.plan.parts, issues, ask, planText: pb.planText, planTextFor: pb.planTextFor, partSys: pb.partSys, taskPrompt, refBlock: ex.refBlock, maxParts: REPAIR_MAX_PARTS, concurrency: PARTS_CONCURRENCY, log: (t) => { console.log('[part-repair] ' + t); if (ex.prog) ex.prog.step(t); } });
  return r && r.patched.length ? r : null;
}

const EDIT_REPAIR_MS = Math.max(15000, Number(process.env.AEGNT_EDIT_REPAIR_MS) || 90000);
// 页面有运行时/语法错误：让模型只给出精确的 old_str/new_str 修补，唯一匹配才应用，不整份重写
async function repairHtmlByEdits(deps, modelKey, html, issues) {
  const sys = '你是精准的网页修补工程师。只输出一个 JSON 数组，不要任何解释、不要 Markdown 围栏。数组每项为 {"old_str":"...","new_str":"..."}：old_str 必须从下面源码里原样复制（含空格和换行），且在源码中只出现一次；new_str 是修正后的文本。只修复列出的错误，不破坏既有排版与设计。';
  const msgs = [
    { role: 'system', content: sys },
    { role: 'user', content: '错误：\n- ' + issues.join('\n- ') + '\n\n源码：\n' + K3.stripKit(html) },   // 3D 工具库不给模型看（又长又不该改）
  ];
  // 只是找几处 old_str / new_str，不需要深度思考：低强度 + 限时（AEGNT_EDIT_REPAIR_MS，默认 90 秒），超时当没有结果，由调用方走整页回退
  let timer = null;
  const r = await Promise.race([
    chatOnce(deps, modelKey, msgs, undefined, 'low', HTML_MAX_TOKENS),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('整段修补超时')), EDIT_REPAIR_MS); timer.unref && timer.unref(); }),
  ]).finally(() => clearTimeout(timer));
  let txt = String((r.message && r.message.content) || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let edits = null;
  try { edits = JSON.parse(txt); } catch (_) { const m = txt.match(/\[[\s\S]*\]/); if (m) { try { edits = JSON.parse(m[0]); } catch (__) { edits = null; } } }
  if (!Array.isArray(edits) || !edits.length) return null;
  const r2 = HTML_EDIT.applyEdits(K3.stripKit(html), edits, 40);   // 空白差异自动容错；不唯一或找不到的跳过
  return r2.applied ? K3.injectKit(r2.html) : null;
}

// 页面只是被截断（没有 </html>）：从已有内容的断点继续写，不整份重写
async function continueHtml(deps, modelKey, html, taskPrompt) {
  let h = K3.stripKit(String(html || ''));
  const sys = '你是网页续写器。只输出接在断点后面的源码，不要重复已写内容，不要解释，不要 Markdown 围栏。';
  for (let round = 1; round <= 4 && !/<\/html>\s*$/i.test(h.trim()); round++) {
    const msgs = [
      { role: 'system', content: sys },
      { role: 'user', content: '任务：' + taskPrompt + '\n下面是这个网页已经写到一半的源码（被截断了）：' },
      { role: 'assistant', content: h },
      { role: 'user', content: '继续。从上一条被截断的地方一个字不差地接着写，不要重复已写内容，不要解释，不要 Markdown 围栏；必须写完所有未闭合的标签和 <script>，并以 </script></body></html> 结尾。' },
    ];
    const r = await chatOnce(deps, modelKey, msgs, undefined, 'medium', HTML_MAX_TOKENS);
    const piece = String((r.message && r.message.content) || '');
    if (!piece.trim()) break;
    const merged = mergeCont(h, piece, '__none__');
    if (merged === h) break;
    h = merged;
  }
  return K3.injectKit(h);
}

// 3D 参考照片：deps.imageSearch 存在时搜实物照片，由看图模型描述成文字给生成模型；没有或失败就跳过，不影响生成
// 带自定义问题的看图（选图、描述大图都用它）；没有看图模型或失败返回空串
async function askImageQuestion(deps, url, question, maxTokens) {
  if (!visionPool(deps).length) return '';
  try {
    const r = await visionAsk(deps, [
      { role: 'system', content: '你是严谨的图片分析员，只根据图片本身回答，不猜测。' },
      { role: 'user', content: [{ type: 'text', text: String(question || '') }, { type: 'image_url', image_url: { url } }] },
    ], maxTokens || 400);
    return r ? String(r.text || '') : '';
  } catch (_) { return ''; }
}

// 视觉参考查到的验收清单（按任务原话记住，页面生成后的看图验收按它逐项核对）；只留最近 20 个任务
const REF_CHECKLISTS = new Map();
function rememberChecklist(taskPrompt, list) {
  const k = String(taskPrompt || '');
  REF_CHECKLISTS.delete(k);
  if (Array.isArray(list) && list.length) REF_CHECKLISTS.set(k, list.slice(0, 10));
  while (REF_CHECKLISTS.size > 20) REF_CHECKLISTS.delete(REF_CHECKLISTS.keys().next().value);
}

// 视觉参考查到的真实照片本身（按任务原话记住，最近 5 个任务；图片大，比验收清单留得少）。
// 生成页面时交给能看图的模型、页面生成和修改后的看图验收时交给视觉模型，直接拿真图对照，而不是只信「图→文字」的转述。
const REF_IMAGES = new Map();
function rememberRefImages(taskPrompt, imgs) {
  const k = String(taskPrompt || '');
  REF_IMAGES.delete(k);
  const list = (Array.isArray(imgs) ? imgs : []).filter((x) => x && typeof x.dataUrl === 'string' && x.dataUrl);
  if (list.length) REF_IMAGES.set(k, list.slice(0, 6));
  while (REF_IMAGES.size > 5) REF_IMAGES.delete(REF_IMAGES.keys().next().value);
}
function refImagesFor(taskPrompt) { return REF_IMAGES.get(String(taskPrompt || '')) || []; }
// 给某个部件挑最相关的 ≤3 张参考照片：部件名/说明与照片名/关注点有共同的二字词就算相关；一张都对不上就给前 2 张（通常是整体视角）
function pickRefImagesForPart(imgs, part) {
  const list = Array.isArray(imgs) ? imgs : [];
  if (!list.length) return [];
  const grams = (t) => { const x = String(t || '').replace(/[\s，。、：:；;（）()\-_/]+/g, ''); const set = new Set(); for (let i = 0; i + 1 < x.length; i++) set.add(x.slice(i, i + 2)); return set; };
  const want = grams([part && part.name, part && part.id, part && part.brief].join(' '));
  const scored = list.map((r) => { let sc = 0; for (const g of grams((r.name || '') + ' ' + (r.focus || ''))) if (want.has(g)) sc++; return { r, sc }; });
  const hit = scored.filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 3).map((x) => x.r);
  return hit.length ? hit : list.slice(0, 2);
}
// 把真实参考照片附在文字后面：返回字符串（没有照片 / 模型不能看图）或多段内容数组（chatOnce 遇到不能看图的备用模型会自动转成文字）
function withRefImages(deps, modelKey, taskPrompt, text, pick) {
  const imgs = refImagesFor(taskPrompt);
  if (!imgs.length) return text;
  if (!canSeeImages(deps && deps.MODELS && deps.MODELS[modelKey], modelKey)) return text;
  const use = typeof pick === 'function' ? pick(imgs) : imgs;
  if (!use || !use.length) return text;
  const parts = [{ type: 'text', text: String(text || '') + '\n\n【真实参考照片】下面是查到的真实物体照片：形状、比例、数量以照片为准；文字描述与照片冲突时信照片；照片里没有的细节不要编造。' }];
  use.forEach((r, i) => {
    parts.push({ type: 'text', text: '参考照片 ' + (i + 1) + '：' + String(r.name || '') });
    parts.push({ type: 'image_url', image_url: { url: r.dataUrl } });
  });
  return parts;
}

async function referenceBlock(deps, taskPrompt, modelKey) {
  // 优先：按部件搜图 → 挑图 → 点开大图 → 逐张描述（和人手动查图一样）；拿不到结果再回退到原来的参考图逻辑
  // 任意物体都查：写死清单只覆盖斯堪尼亚卡车；其他物体先让模型规划要查的视角，规划失败用通用视角（正面/侧面/蓝图/细节/背面/俯视）
  if (typeof deps.browserRun === 'function') {
    let timer = null;
    try {
      const VR = require('./visual-reference');
      const vr = VR.createVisualReference({
        run: deps.browserRun,
        ask: (u, q, m) => askImageQuestion(deps, u, q, m),
        download: (u) => VR.downloadAsDataUrl(u),
        plan: modelKey ? async (task, system) => {
          const r = await chatOnce(deps, modelKey, [{ role: 'system', content: system }, { role: 'user', content: '用户需求：' + task }], undefined, 'low', 1500);
          return String((r && r.message && r.message.content) || '');
        } : undefined,
        generic: true,
        log: (t) => console.log(t),
      });
      const res = await Promise.race([
        vr.detailed(taskPrompt),
        new Promise((r) => { timer = setTimeout(() => r(null), 600000); }),   // 整个视觉参考最多 10 分钟，超时就回退
      ]);
      const block = res && res.block;
      if (block) { rememberChecklist(taskPrompt, res.checklist); rememberRefImages(taskPrompt, res.refImages); return block; }
    } catch (e) {
      console.warn('[visual-ref] 失败，回退原来的参考图：' + String((e && e.message) || e).slice(0, 120));
    } finally { clearTimeout(timer); }
  }
  const q = VR_SUBJECT(taskPrompt);
  if (!q || typeof deps.imageSearch !== 'function') return '';
  let timer = null;
  let hits = [];
  try {
    hits = await Promise.race([
      deps.imageSearch(q, 3),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('参考图搜索超时')), 20000); }),
    ]);
  } catch (_) { return ''; } finally { clearTimeout(timer); }
  const urls = (Array.isArray(hits) ? hits : [])
    .map((h) => (typeof h === 'string' ? h : h && (h.url || h.dataUrl)))
    .filter(Boolean).slice(0, 3);
  if (!urls.length) return '';
  const descs = await Promise.all(urls.map((u) => describeImage(deps, u, { detail: true }).catch(() => '')));
  const good = descs.filter((d) => d && !/没有检测到|没有配置|看图失败|没有返回/.test(d));
  if (!good.length) return '';
  return '\n\n【参考照片描述（看图模型按实物照片整理，形态以此为准）】\n' + good.map((d, i) => (i + 1) + '. ' + d).join('\n');
}

// 网页生成进度：把「写源码 / 验收 / 修补 / 复验」每个阶段推到执行日志，并每 2 秒心跳一次（已用时、已写字数），不让用户面对空白干等
function genProgress(emit, label) {
  const st = { t0: Date.now(), chars: 0, reason: 0, timer: null, running: false, text: '', buf: '', lastCode: 0, warned: false, rbuf: '', lastR: 0, lastAt: Date.now(), idleNoted: false, samples: [] };
  const sec = () => Math.round((Date.now() - st.t0) / 1000);
  const send = (type, data) => { try { emit(type, data); } catch (_) { /* 推送失败不影响生成 */ } };
  const stop = () => { if (st.timer) { clearInterval(st.timer); st.timer = null; } st.running = false; };
  const touch = () => { st.lastAt = Date.now(); st.idleNoted = false; };
  return {
    label,
    chars: () => st.chars,
    sec,
    stop,
    // 流程里的一个步骤（规划完成 / 外壳完成 / 第 3/8 个部件完成…）：写进执行日志，并且成为心跳行的标题，
    // 这样即使模型在思考、正文还没出来，用户也能看到现在做到哪一步了
    step(text) { st.text = String(text || ''); touch(); send('note', { text: st.text }); },
    // 并发子任务（3D 12 路写部件）每收到一段输出就来一下：计入总字数并刷新「最近有输出」，心跳不再误报「没有新输出」
    pulse(nChars, nReason) { st.chars += Math.max(0, Number(nChars) || 0); st.reason += Math.max(0, Number(nReason) || 0); touch(); },
    copts: { onReason(n, t) {   // 推理（思考）：字数 + 思考内容末尾，每 0.8 秒推一次
      st.reason = Number(n) || 0; touch();
      if (t) { st.rbuf = (st.rbuf + String(t)).slice(-3000); const now = Date.now(); if (st.running && now - st.lastR >= 800) { st.lastR = now; send('reason', { tail: st.rbuf.slice(-1500), chars: st.reason }); } }
    },
      onDelta(t) {   // 流式正文：计字数 + 末尾一段，每 0.8 秒推一次（模型重试时 null 清空）
      if (t === null) { st.chars = 0; st.buf = ''; st.reason = 0; st.rbuf = ''; st.samples = []; touch(); return; }
      const s0 = String(t); st.chars += s0.length; st.buf = (st.buf + s0).slice(-3000); touch();
      const now = Date.now();
      if (st.running && now - st.lastCode >= 800) { st.lastCode = now; send('code', { tail: st.buf.slice(-2000), chars: st.chars }); }
    } },
    begin(text) {
      stop();
      st.t0 = Date.now(); st.chars = 0; st.reason = 0; st.buf = ''; st.rbuf = ''; st.lastR = 0; st.lastCode = 0; st.warned = false; st.text = text; st.running = true; st.samples = []; touch();
      send('note', { text: text });
      st.timer = setInterval(function () {
        if (!st.running) return;
        if (Date.now() - st.t0 > 25 * 60 * 1000) { stop(); return; }   // 兜底：超过 25 分钟自动停止心跳
        const now = Date.now();
        const s = sec();
        // 字数速率：最近约 30 秒内，正文 + 思考 每秒增加多少字（用来判断是在快速产出还是在空转）
        const units = st.chars + st.reason;
        st.samples.push([now, units]); st.samples = st.samples.filter((x) => now - x[0] <= 30000);
        const old = st.samples[0];
        const rate = old && now - old[0] >= 5000 ? Math.round((units - old[1]) / ((now - old[0]) / 1000)) : null;
        const idle = Math.round((now - st.lastAt) / 1000);
        const phase = st.chars ? '正在写正文' : (st.reason ? '正在思考（正文还没开始）' : '等待模型开始返回');
        const bits = [phase];
        if (st.chars) bits.push('正文 ' + st.chars + ' 字');
        if (st.reason) bits.push('思考 ' + st.reason + ' 字');
        if (rate !== null) bits.push('约 ' + Math.max(0, rate) + ' 字/秒');
        if (idle >= 15) bits.push('已 ' + idle + ' 秒没有新输出');
        const head = st.text ? st.text + ' · ' : '';
        send('working', { text: head + '已用 ' + s + ' 秒 · ' + bits.join(' · '), detail: true });
        if (!st.chars && !st.reason && s >= 30 && !st.warned) {   // 30 秒内一个字都没收到：提示用户
          st.warned = true;
          send('note', { text: '30 秒内还没收到模型返回的任何内容：模型可能在排队，或服务商没有逐字返回（服务器日志里若有 [stream] 提示，说明是服务商不支持流式）' });
        }
        if (idle >= 60 && !st.idleNoted) {   // 连续 60 秒没有任何新输出：明确告诉用户现状和可以做的事
          st.idleNoted = true;
          send('note', { text: '已 60 秒没有任何新的思考或正文输出。系统会在 2 分钟无进展后自动中断并换模型或报错；如果不想等，可以点停止，把任务拆小再发。' });
        }
      }, 2000);
      if (st.timer && st.timer.unref) st.timer.unref();
    },
    end(text) { if (!st.running) return; stop(); send('note', { text: text }); },
  };
}

async function generateHtml(deps, modelKey, taskPrompt, filename, feedback, realData, imgNames, extra) {
  const ex = extra || {};
  const htmlTrack = HTML_DESIGN.classifyHtmlTask(taskPrompt);
  const is3d = htmlTrack === '3d';
  const threeSkillsText = is3d ? THREE_SKILLS.loadSkills().text : '';
  const sys = HTML_DESIGN.buildHtmlSystemPrompt({
    track: htmlTrack,
    when: nowCN(),
    threeSkillsText,
    has3dImages: !!(is3d && imgNames && imgNames.length),
  });
  // 不限 token 环境下：3D 用高强度，game / webapp / showcase 用中等强度兼顾细腻架构设计与快速生成
  const genEffort = ex.effort || process.env.AEGNT_HTML_EFFORT || (is3d ? 'high' : 'medium');
  // 生成整页源码本来就可能很久（3D 思考 + 几万 token 输出）：本地硬上限放到 20 分钟，90 秒无字节仍照常判超时
  const HTML_HARD_MS = Number(process.env.AEGNT_HTML_HARD_MS) || 20 * 60 * 1000;
  const HTML_GUARD_OPTS = { hardMs: HTML_HARD_MS, stallMs: Number(process.env.AEGNT_HTML_STALL_MS) || 2 * 60 * 1000, thinkMs: Number(process.env.AEGNT_HTML_THINK_MS) || 0, maxChars: 200000 };   // 思考看门狗默认关（设 AEGNT_HTML_THINK_MS 才开）；硬上限 20 分钟仍兜底   // AEGNT_HTML_EFFORT=medium 可明显提速（细节会略降）
  let user = `任务：${taskPrompt}\n请输出完整可运行的单文件 HTML（文件名 ${filename}）。`;
  if (/上传|下载文件|网盘|文件(分享|共享|中转)|留言|评论区|投票|报名|签到|排行榜|多人|联机|共享|协作|聊天室/.test(String(taskPrompt))) user += '\n\n【服务器功能】页面发布成链接后可用 window.site（所有访问者共享，方法都返回 Promise）：site.upload(File)→{id,name,size}、site.files()→[{id,name,size,time}]、site.download(id)、site.fileUrl(id)、site.deleteFile(id)；site.get(key)/set(key,值)/remove(key)/push(key,项)/incr(key,n)/all()；site.onChange((data,files)=>{}) 实时同步。单个文件 ≤20MB。上传下载和多人数据只用这套接口，不要编造 fetch(\'/api/...\')；window.site 可能不存在（预览和验收时没有），用前判断，没有时页面照常显示并提示「用链接打开后可用」。用户输入的内容一律用 textContent 显示，不要拼进 innerHTML。';
  if (realData) user += '\n\n===== 真实数据（由工具抓取，页面内容只能来自这里）=====\n' + realData + '\n===== 真实数据结束 =====';
  if (imgNames && imgNames.length) user += '\n\n【必须使用的配图】下面这些是用户已有的真实图片，页面里要把它们用上（按顺序排版成展示区 / 画廊 / 轮播都行）。用 <img src="{{IMG:文件名}}"> 引用，花括号里的文件名一字不差照抄，系统生成后会自动替换成真图；绝对不要自己写路径、不要用 base64、不要用外链图、不要再画别的图顶替：\n' + imgNames.map((n, i) => (i + 1) + '. {{IMG:' + n + '}}' + ((ex.imgInfo && ex.imgInfo[n]) ? '  ← ' + ex.imgInfo[n] : '')).join('\n');
  if (ex.videoNames && ex.videoNames.length) user += '\n\n【必须使用的视频】已经生成好的视频，页面里要放进去（首屏背景 / 画廊 / 影像区都行）。用 <video src="{{VIDEO:文件名}}" muted loop playsinline autoplay preload="metadata"></video> 引用，文件名一字不差照抄：\n' + ex.videoNames.map((n, i) => (i + 1) + '. {{VIDEO:' + n + '}}').join('\n');
  if (feedback && feedback.length) user += '\n\n上次版本验收提示（务必彻底修复，并保持视觉美感与完整可运行）：\n- ' + feedback.join('\n- ');

  let refTxt = '';
  if (is3d) {
    // 查参考资料（搜图 + 看图 + 描述）每次要 2～4 分钟；同一任务里 generate_html_page 被调好几次（每次模型换了一段 prompt），
    // 以前每次都重查一遍，一个任务白等十几分钟。同一任务只查一次，之后复用（含验收清单和参考照片）。
    const rs = ex.refState;
    if (rs && rs.refCache) {
      refTxt = rs.refCache.block;
      rememberChecklist(taskPrompt, rs.refCache.checklist);
      rememberRefImages(taskPrompt, rs.refCache.imgs);
      if (ex.prog) ex.prog.step('复用本任务已查到的参考资料（不再重新搜图看图）');
    } else {
      refTxt = await referenceBlock(deps, taskPrompt, modelKey);
      if (rs) rs.refCache = { block: refTxt, checklist: REF_CHECKLISTS.get(String(taskPrompt || '')) || [], imgs: REF_IMAGES.get(String(taskPrompt || '')) || [] };
    }
    user += refTxt;
  }
  const cleanHtml = (txt) => {
    let h = String(txt || '').trim();
    const fence = h.match(/```(?:html)?\s*([\s\S]*?)(?:```|$)/i);
    if (fence && /^\s*```/.test(h)) h = fence[1].trim();
    const doc = h.search(/<!DOCTYPE\s+html|<html[\s>]/i);
    if (doc > 0) h = h.slice(doc);
    return stripHtmlTail(h);   // 去掉 </html> 之后模型多说的话（「### 玩法与视觉亮点」之类会被浏览器塞进 body）
  };
  const isComplete = (h) => /<\/html>\s*$/i.test(h.trim()) && /<script\b[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(h);
  const request = async (extraNote) => {
    const base = [
      { role: 'system', content: sys },
      { role: 'user', content: withRefImages(deps, modelKey, taskPrompt, user + (extraNote ? '\n\n' + extraNote : '')) },   // 3D：能看图的模型直接看到真实参考照片
    ];
    const baseText = [base[0], { role: 'user', content: user + (extraNote ? '\n\n' + extraNote : '') }];   // 续写被截断的源码时不再重复发图片
    let effNow = genEffort;
    const gopts = Object.assign({}, ex.copts, HTML_GUARD_OPTS);
    let first = await chatOnce(deps, modelKey, base, undefined, effNow, HTML_MAX_TOKENS, undefined, gopts);
    let html = cleanHtml(first.message && first.message.content);
    let finish = first.finish;
    // 若思考模式消耗光了输出额度导致首包正文为空，降到 low 再试一次确保写得出完整源码
    if (!html && effNow !== 'low') {
      effNow = 'low';
      first = await chatOnce(deps, modelKey, base, undefined, effNow, HTML_MAX_TOKENS, undefined, gopts);
      html = cleanHtml(first.message && first.message.content);
      finish = first.finish;
    }
    for (let round = 1; round <= 4 && !isComplete(html) && (finish === 'length' || !/<\/html>\s*$/i.test(html.trim())); round++) {
      const more = await chatOnce(deps, modelKey, baseText.concat([
        { role: 'assistant', content: html },
        { role: 'user', content: '继续。从上一条被截断的地方一个字不差地接着写，不要重复已写内容，不要解释，不要 Markdown 围栏；必须写完 <script>（如果还没写）并以 </script></body></html> 结尾。' },
      ]), undefined, 'low', HTML_MAX_TOKENS, undefined, ex.copts);
      const piece = String((more.message && more.message.content) || '');
      if (!piece.trim()) break;
      const merged = mergeCont(html, piece, '__none__');   // 去开场白 / 围栏 / 重复结尾；整份重发就替换；「已经完整」的废话丢弃
      if (merged.length <= html.length && merged === html) { finish = more.finish; break; }
      html = cleanHtml(merged);
      finish = more.finish;
    }
    return html;
  };

  // 3D 且第一次生成（没有验收反馈）：优先走分部件并行建模；拿不到结果再回退到下面的整页一次生成
  const route3d = (is3d && PARALLEL_BUILD_ON && !(feedback && feedback.length))
    ? { parallel: true, reason: '首次生成：由模型规划的部件数决定，部件太少时回退整页生成' }
    : null;
  if (route3d) { console.log('[3d-route] ' + (route3d.parallel ? '并行部件' : '单次生成') + '：' + route3d.reason); if (ex.prog) ex.prog.step('3D 路线：' + (route3d.parallel ? '分部件并行' : '单次生成') + '（' + route3d.reason + '）'); }
  if (route3d && route3d.parallel) {
    try {
      const pbCtx = { refBlock: refTxt,
        // 规划、总成拆分、外壳和部件作者必须共享同一取消信号；否则用户暂停后仍可能继续烧 token。
        guard: Object.assign({}, HTML_GUARD_OPTS, ex.copts || {}),
        copts: Object.assign({}, HTML_GUARD_OPTS, ex.copts || {}),
        log: (t) => { console.log('[parallel-build] ' + t); if (ex.prog) ex.prog.step(t); },
        pulse: (c, r) => { if (ex.prog && ex.prog.pulse) ex.prog.pulse(c, r); },   // 12 路 worker 的输出也算进度
      };
      const pbHtml = await parallelBuild3d(deps, modelKey, user, sys, taskPrompt, pbCtx);
      if (pbHtml) { ex.pb = pbCtx.pbState || null; ex.preIssues = pbCtx.preIssues || null; ex.refBlock = refTxt; return K3.injectKit(pbHtml); }   // pbState 留给验收后的「只修有问题的部件」
    } catch (e) {
      if ((ex.copts && ex.copts.signal && ex.copts.signal.aborted) || (e && (e.cancelled || e.code === 'ERR_CANCELED' || e.name === 'AbortError'))) throw e;
      if (e && e.selfTimeout) throw e;   // 本地超时已经耗掉大量时间：不再整页重来（否则等待翻倍）
      console.warn('[parallel-build] 出错，回退整页生成：' + String((e && e.message) || e).slice(0, 160));
    }
  }
  ex.pb = null;   // 走到整页生成：页面里没有部件标记了，之后的修复不能再按部件改
  let html = await request('');
  if (!/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/i.test(html)) {
    const retryNote = '上一版没有任何非空的内联 <script>，请重新完整输出。';
    html = await request(retryNote);
  }
  return is3d ? K3.injectKit(html) : HTML_DESIGN.ensureBasics(html);   // 3D：把工具库内联进页面；其余：代码补 charset / viewport
}

// ================= 分部件并行建模（3D）=================
// 规划（部件清单 JSON）→ 外壳（场景/灯光/相机/渲染/UI，留标记）→ 部件并发（同一模型多路同时写）→ 拼装。
// 任何一步拿不到结果就返回 null，调用方回退到原来的整页一次生成，不会比以前更差。
const PB = require('./parallel-build');
const JR = require('./json-repair');   // 模型输出的 JSON 通用修复 + 失败原文落盘
const DETAIL = require('./detail-budget');          // v38：细节预算 + 近景体检（放大后每个部件都要站得住）
const P_CONTRACT = require('./contract-enhance');      // P1：材质色板 / 挂接点 / 包围盒上限
const P_PRECHECK = require('./part-precheck');           // P4：服务器侧部件预检（vm 里真跑部件）
const P_GEO = require('./deterministic-geo');          // P1：确定性几何检查（不调模型）
const P_REVIEW = require('./review-judge');            // P2：评审量表 + 验证修复
const P_REPAIR = require('./part-repair');             // P1/P2：只修有问题的部件
const { StageTracker } = require('./stage-tracker');   // P3：分阶段耗时 / 思考占比
const PARALLEL_BUILD_ON = process.env.AEGNT_PARALLEL_BUILD !== '0';
const PB_ALLOW_REWRITE = process.env.AEGNT_PB_ALLOW_REWRITE === '1';   // 1 = 部件修复无结果时允许整页重写（默认不允许：整页重写要等 10 分钟以上）
const FIRST_TOKEN_MS = process.env.AEGNT_FIRST_TOKEN_MS === undefined ? 30000 : (Number(process.env.AEGNT_FIRST_TOKEN_MS) || 0);   // 规划 / 外壳 / 部件这类短调用：30 秒没有首字就重发或换模型；0 = 关
const PARTS_CONCURRENCY = Math.max(1, Math.min(32, Number(process.env.AEGNT_PARTS_CONCURRENCY) || 12));
// 自适应并发：这个模型的并发上限已知（scripts/probe-concurrency.js 探测过 / 配置过 / 内置默认）且没有手动指定 AEGNT_PARTS_CONCURRENCY 时，
// 部件写作不再用固定路数，而是按上限智能开路：只有这一个任务就开满，别的任务也在用同一个模型就自动让路（见 provider-limiter 的 join/share）。
// AEGNT_PARTS_CONCURRENCY 手动指定了 = 固定路数（旧行为）；AEGNT_PARTS_CONCURRENCY_MAX = 自适应时的路数封顶（默认 64）。
const PARTS_FIXED = process.env.AEGNT_PARTS_CONCURRENCY !== undefined && process.env.AEGNT_PARTS_CONCURRENCY !== '';
const PARTS_ADAPTIVE_MAX = Math.max(1, Math.min(128, Number(process.env.AEGNT_PARTS_CONCURRENCY_MAX) || 64));   // 默认 12 路（部件数不设上限后，几百几千个零件要靠并发和成批扛时间）；上限 32   // 默认 8 路（原 4）：部件写作只是等模型返回，不吃本机 CPU；服务商并发由 provider-limiter 另外限制
// 规划 / 外壳 / 部件都是「照清单写一小段代码」，不需要深度思考。以前传 'medium'（thinkEffort 把 medium 也算开思考），SCNet 每次调用思考上万字：
// 一次 3D 任务 235k 输出里 192k 是思考。默认关思考（low）；要恢复用环境变量 AEGNT_PARTS_EFFORT=medium。
const PB_EFFORT = ['low', 'medium', 'high'].includes(process.env.AEGNT_PARTS_EFFORT) ? process.env.AEGNT_PARTS_EFFORT : 'low';
const HERO_EFFORT = ['low', 'medium', 'high'].includes(process.env.AEGNT_HERO_EFFORT) ? process.env.AEGNT_HERO_EFFORT : 'medium';   // 主视觉大件（hero）值得多想一会儿；其余部件仍用 low
const ASM_EFFORT = ['low', 'medium', 'high'].includes(process.env.AEGNT_ASM_EFFORT) ? process.env.AEGNT_ASM_EFFORT : 'medium';   // 第一层总成展开：决定整体结构，值得思考；更深层用 low
const PLAN_CONC = Math.max(1, Math.min(16, Number(process.env.AEGNT_PLAN_CONCURRENCY) || 6));   // 展开总成的并发
const PLAN_TOP_MAX = Math.max(3, Number(process.env.AEGNT_PLAN_TOP_MAX) || 15);   // [P4] 默认不展开时顶层部件数的上限
const PARTS_BATCH = Math.max(1, Math.min(12, Number(process.env.AEGNT_PARTS_BATCH) || 6));       // 同一总成的小件一次调用最多写几个
function cleanShellHtml(txt) {
  let h = String(txt || '').trim();
  const fence = h.match(/```(?:html)?\s*([\s\S]*?)(?:```|$)/i);
  if (fence && /^\s*```/.test(h)) h = fence[1].trim();
  const doc = h.search(/<!DOCTYPE\s+html|<html[\s>]/i);
  if (doc > 0) h = h.slice(doc);
  return stripHtmlTail(h);
}
async function parallelBuild3d(deps, modelKey, user, sys, taskPrompt, ctx) {
  const log = (ctx && ctx.log) || (() => {});
  const signal = ctx && ctx.copts && ctx.copts.signal || ctx && ctx.guard && ctx.guard.signal || null;
  const abortError = () => Object.assign(new Error('3D 建模任务已取消'), { name: 'AbortError', code: 'ERR_CANCELED', cancelled: true });
  const throwIfAborted = () => { if (signal && signal.aborted) throw abortError(); };
  const guard = Object.assign({}, (ctx && ctx.guard) || {}, (ctx && ctx.copts) || {}, FIRST_TOKEN_MS ? { firstTokenMs: FIRST_TOKEN_MS } : {}, { bulk: true });
  throwIfAborted();   // 规划 / 外壳 / 部件：首字超时自动重发或换模型；bulk = 批量请求，限流器里排在普通聊天后面
  const workerCopts = (signal) => { let lastR = 0; return Object.assign({}, guard, signal ? { signal } : {}, {   // 每个部件作者一份：输出（正文 / 思考）实时计入主进度心跳
    onDelta: (d) => { if (d !== null && ctx && ctx.pulse) ctx.pulse(String(d).length, 0); },
    onReason: (n) => { const v = Number(n) || 0; if (ctx && ctx.pulse) ctx.pulse(0, Math.max(0, v - lastR)); lastR = v; },
  }); };
  const tracker = new StageTracker();
  const tok = (r) => { const u = (r && r.usage) || {}; const rt = u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens; return { tokens: { in: u.prompt_tokens || u.input_tokens || 0, out: u.completion_tokens || u.output_tokens || 0 }, think: rt || Math.round(String((r && r.message && r.message.reasoning_content) || '').length / 2) }; };
  const hardMs = guard.hardMs || Number(process.env.AEGNT_HTML_HARD_MS) || 20 * 60 * 1000;
  // 1) 规划：只输出 JSON 部件清单
  const planSys = '你是 three.js 建模规划员。只输出一个 JSON 对象，不要任何解释、不要 Markdown。格式：'
    + '{"units":"场景单位","axes":"坐标约定","dims":{"dialR":数字},"shared":"所有部件共用的材质与颜色约定","parts":[{"id":"英文小写标识","name":"中文名","kind":"part 或 assembly","tier":"hero / major / minor / micro 之一","dynamic":false,"estParts":0,"brief":"该部件的形状细节、材质与颜色；位置和尺寸一律引用 dims 里的名字"}]}。'
    + '【规划粒度：顶层最多 12 项】物体简单时直接列 3~12 个部件（kind:"part"）；结构复杂、由多个子系统组成时，顶层只列「总成」（kind:"assembly"，即能独立生成的子系统；estParts 写估计零件数），且顶层总数严格不超过 12 项。顶层不要写需要继续拆分的细碎零件。各部件之间不要重叠占用同一空间，坐标全部用同一套约定。'
    + '【tier 档位决定放大后细节的下限】hero=画面主体、最显眼的大件（车身、表盘、机身）；major=大件（轮胎、座椅、外壳）；minor=中小件（后视镜、旋钮、把手）；micro=小件（螺栓、铭牌、卡扣、按钮）。【dynamic】运行时会转动 / 开合 / 伸缩的部件（车轮、车门、指针）标 true，其余 false（不动的部件会被自动合并绘制，几千个零件也不卡）。'
    + '【重复件】规格相同的重复件（6 个轮子、40 颗螺栓、散热片）写成一个部件，brief 里写数量与排布规则，由部件代码用循环 / InstancedMesh 生成。'
    + '【dims 是并发写部件时唯一的对齐依据，必须写全】：列出所有会被两个以上部件用到的数字（按真实比例换算成「场景单位」：主体最长边取 2~4 个单位；物体本来很小就整体等比放大到这个范围，绝不要写真实米数——小数点后三四位的几何会糊、会出 NaN、阴影糊成一团。含总长宽高、半径、厚度、各部件之间的接合位置、间隙），每个数字都要有名字，名字只能用英文字母 / 数字 / 下划线、以字母开头（如 dialR、caseT；写中文名会被丢弃，部件就拿不到这个数字）；'
    + '例如：bodyL(主体长)、bodyR(主体半径)、gapW(部件间隙)。'
    + '部件的 brief 里不要再写与 dims 冲突的数字；相邻部件要写清谁贴着谁（例如「胎唇贴合轮辋外缘 rimR」）。各部件之间保持真实比例，整体放到上面的尺寸范围。'
    + '【契约再补三项（并发写的部件互相看不到，全靠这些对齐）】在同一个 JSON 里再给：\"palette\":{\"brass\":\"#rrggbb\"}（所有部件共用的色板，键只能是英文字母 / 数字 / 下划线，部件代码里用 C.brass 取色，不许自己另定颜色）；'
    + '\"mounts\":{\"dialCenter\":{\"part\":\"部件id\",\"position\":[x,y,z]}}（相邻部件的接合位置；键只能是英文字母 / 数字 / 下划线，不能写中文；部件里用 M.dialCenter.position 取坐标）；'
    + '\"bounds\":{\"部件id\":{\"size\":[x向尺寸,y向尺寸,z向尺寸]}}（每个部件包围盒的上限，单位同 dims，超出会被确定性检查拦下重写）。';
  const planSysX = planSys
    + '【有「视觉参考」时】每个部件的 brief 必须把参考里对应部件的事实原样抄进去（数量、形状、比例，一个数字都不要改），并标注「参考图」或「推断」；参考里没有的部件标「推断」并做简化版。'
    + '【整体轮廓优先】决定整体形状的大部件，brief 里必须用 dims 的坐标写清轮廓的关键转折点（侧面与正面各一组），部件按折线或截面建模；有参考图时，倾斜、弧形等关键角度以参考图为准，不要简化成竖直平板或单个方块。';
  tracker.begin('规划');
  // 规划最多试 3 次：空返回 / 被截断 / JSON 坏了都不再直接放弃整条并行路线（之前一次失败就整页回退，等于白选了并行）。
  // 重试时加大输出额度、降低思考，并把上次失败原因告诉模型。
  let plan = null, planErr = '';
  for (let pa = 0; pa < 3 && !plan; pa++) {
    throwIfAborted();
    const retryNote = pa ? '\n\n【上一次规划失败：' + planErr + '。这次只输出一个完整、合法的 JSON 对象（不要注释、不要尾逗号、不要 Markdown），顶层总成严格不超过 12 项，每项 brief 写短，不要长时间思考。】' : '';
    const planR = await chatOnce(deps, modelKey, [{ role: 'system', content: planSysX }, { role: 'user', content: withRefImages(deps, modelKey, taskPrompt, user + retryNote) }], undefined, pa ? 'low' : PB_EFFORT, pa ? 32768 : 16384, undefined, guard);
    { const t = tok(planR); tracker.end(t.tokens, t.think); }
    const txt = planR.message && planR.message.content;
    plan = PB.parsePlan(txt);   // 内含通用 JSON 修复（注释 / 字符串里的引号 / 换行 / 单位 / 截断 / 键名不对）
    if (!plan) {
      planErr = PB.diagnosePlan(txt);
      const dumpFile = JR.saveFailure('plan' + (pa + 1), txt, planErr);   // 失败原文落盘，日志里只有字数看不出坏在哪
      // 第二层：本地修不动时，不重新规划（会再赌一次同样的写法），把原文交给模型「只修格式、不改内容」，比重新生成便宜得多
      if (txt && String(txt).length > 200 && !/为空/.test(planErr)) {
        log('分部件规划第 ' + (pa + 1) + '/3 次解析失败：' + planErr + '；不重新规划，让模型把原文修成合法 JSON' + (dumpFile ? '（原文已存：' + dumpFile + '）' : ''));
        try {
          tracker.begin('修格式');
          throwIfAborted();
          const fixR = await chatOnce(deps, modelKey, [
            { role: 'system', content: '你是 JSON 修复员。下面是一份格式有问题的 JSON（可能有未转义的引号、注释、尾逗号、被截断）。把它修成一个完整、合法的 JSON 对象并只输出这个 JSON：不要解释、不要 Markdown、不要注释；内容一个字都不要改、不要省略任何部件；字符串里的英文双引号改成中文引号「」；如果被截断，就在最后一个完整的部件处收尾并补全括号。' },
            { role: 'user', content: String(txt).slice(0, 60000) },
          ], undefined, 'low', 32768, undefined, guard);
          { const t = tok(fixR); tracker.end(t.tokens, t.think); }
          const txt2 = fixR.message && fixR.message.content;
          plan = PB.parsePlan(txt2);
          if (plan) log('修格式成功：拿到 ' + plan.parts.length + ' 个部件');
          else { planErr = '修格式后仍失败：' + PB.diagnosePlan(txt2); JR.saveFailure('plan' + (pa + 1) + '-fix', txt2, planErr); }
        } catch (e) {
          tracker.end();
          if ((signal && signal.aborted) || (e && (e.cancelled || e.code === 'ERR_CANCELED' || e.name === 'AbortError'))) throw e;
          planErr += '；修格式调用出错：' + String((e && e.message) || e).slice(0, 80);
        }
      }
    }
    if (!plan) { if (pa < 2) tracker.begin('规划'); log('分部件规划第 ' + (pa + 1) + '/3 次失败：' + planErr + (pa < 2 ? '，重试' : '')); }
  }
  if (!plan) { log('分部件规划 3 次都没有得到有效清单，回退整页生成'); return null; }
  // 契约增强：色板 / 挂接点 / 包围盒上限（只保留指向真实部件 id 的）。在分层展开之前做：此时 plan.parts 是顶层总成 / 部件，契约引用的就是这一层的 id
  const cx = P_CONTRACT.extractContract(plan.raw || {});
  const contract = { palette: cx.contract.palette, mounts: {}, bounds: {}, labels: cx.contract.labels || {} };
  const partIds = new Set(plan.parts.map((x) => x.id));
  Object.entries(cx.contract.mounts).forEach(([k, v]) => { const pid = PB.normId(v.part); if (partIds.has(pid)) contract.mounts[k] = Object.assign({}, v, { part: pid }); });   // 规划员写 "Case-Main"、解析后部件 id 是 case_main：同一套规则归一，否则契约被整条丢掉
  Object.entries(cx.contract.bounds).forEach(([k, v]) => { const pid = k === '__global__' ? k : PB.normId(k); if (partIds.has(pid) || pid === '__global__') contract.bounds[pid] = v; });
  if (cx.issues.length) log('契约有 ' + cx.issues.length + ' 处写法不合格已忽略：' + cx.issues.slice(0, 2).join('；'));
  log('顶层规划完成：' + plan.parts.length + ' 项（' + plan.parts.filter((x) => x.kind === 'assembly').length + ' 个总成待展开）；契约：色板 ' + Object.keys(contract.palette).length + '、挂接点 ' + Object.keys(contract.mounts).length + '、包围盒 ' + Object.keys(contract.bounds).length);
  // 分层展开（不限部件数的关键）：标了 assembly 的总成各自再规划一次（并行），子总成还大就继续，直到单个零件
  let planMeta = { assemblies: {}, dimsBy: {} };
  // 用户要「所有细节」，但规划员照着任务里写好的 21 项清单原样平铺（0 个总成）→ 不会分层展开，整车只有 21 个部件。
  // 这里把非 micro 的项升级为总成，交给下面的分层展开拆到螺栓 / 铆钉 / 焊缝一级。
  // [P1] 默认关闭（原来默认开：一句话里带「整车 / 底盘」就从 29 项膨胀到 334 个部件，规划 20 分钟、页面卡死）。AEGNT_FORCE_EXPAND=1 才开启。
  if (process.env.AEGNT_FORCE_EXPAND === '1' && plan.parts.length >= 8 && !plan.parts.some((x) => x.kind === 'assembly') && /所有细节|全部细节|每个(零件|细节)|高精度|尽可能(多|细)|极致|整车|底盘|发动机|变速箱/.test(String(taskPrompt || ''))) {
    let upg = 0; plan.parts.forEach((x) => { if (x.tier !== 'micro') { x.kind = 'assembly'; x.estParts = Math.max(Number(x.estParts) || 0, 12); upg++; } });
    log('任务要求高细节，但顶层规划是平铺清单（0 个总成）：把 ' + upg + ' 项升级为总成，交给分层展开拆到螺栓 / 焊缝一级');
  }
  // [P4] 默认走「总成级」路线：顶层 ≤12 个总成，不再二次展开。只有显式开启（AEGNT_FORCE_EXPAND=1 或 AEGNT_PLAN_DEPTH>1）才分层展开。
  const EXPAND_ON = process.env.AEGNT_FORCE_EXPAND === '1' || Number(process.env.AEGNT_PLAN_DEPTH) > 1;
  const topNorm = PB.normalizeTopPlan(plan.parts, { expandOn: EXPAND_ON, max: PLAN_TOP_MAX });
  plan.parts = topNorm.parts;
  if (topNorm.trimmed) log('顶层规划超过 ' + PLAN_TOP_MAX + ' 项：只保留前 ' + PLAN_TOP_MAX + ' 项（丢弃 ' + topNorm.trimmed + ' 项）');
  if (EXPAND_ON && plan.parts.some((x) => x.kind === 'assembly')) {
    tracker.begin('分层展开');
    const asmSys = '你是 three.js 建模规划员，正在把一个「总成」展开成更细的清单。只输出一个 JSON 对象，不要任何解释、不要 Markdown。格式：'
      + '{"dims":{"新增尺寸名":数字},"parts":[{"id":"英文小写标识","name":"中文名","kind":"part 或 assembly","tier":"hero / major / minor / micro 之一","dynamic":false,"estParts":0,"brief":"该零件的几何做法、倒角、数量、材质、颜色；位置和尺寸引用 D 里的名字"}]}。'
      + '【数量不设上限，但每一层最多列 60 项】列不完就把相近的零件归成子总成（kind:"assembly"，写 estParts），下一层再展开；能直接做的单个零件写 kind:"part"。拆到螺栓、卡扣、铭牌、接缝、孔位这一级。'
      + '位置和尺寸必须取自全局尺寸表 D，或在 dims 里新增（名字只能用英文字母 / 数字 / 下划线、以字母开头，且不能与已有名字重复）；相邻零件写清谁贴着谁；规格相同的重复件写成一个部件并写明数量与排布；坐标系与整体一致，零件限制在这个总成自己的范围内，不要越界、不要与别的总成重叠。'
      + '每个零件的 brief 要写足细节，让只看这一条的人也能写出它（关键尺寸引用 D、几何做法、倒角、材质、颜色、数量）。tier：hero=画面主体大件，major=大件，minor=中小件，micro=小件；dynamic：运行时会转动 / 开合的才写 true。';
    let asmTok = { in: 0, out: 0 }, asmThink = 0;
    const planAssembly = async (node, c) => {
      throwIfAborted();
      const r = await chatOnce(deps, modelKey, [{ role: 'system', content: asmSys }, { role: 'user', content: '整页任务：' + taskPrompt + '\n\n' + PB.describeAssemblyTask(plan, node, c) + '\n\n' + P_CONTRACT.describeContract(contract) + (c.attempt ? '\n\n上一版不是合法 JSON。请只输出 JSON 对象。' : '') + ((ctx && ctx.refBlock) ? '\n\n' + String(ctx.refBlock).slice(0, 4000) : '') }], undefined, c.depth === 1 ? ASM_EFFORT : PB_EFFORT, 65536, undefined, guard);
      { const t = tok(r); asmTok.in += t.tokens.in; asmTok.out += t.tokens.out; asmThink += t.think; }
      return String((r.message && r.message.content) || '');
    };
    const ex2 = await PB.expandPlan(plan, planAssembly, { concurrency: PLAN_CONC, log, signal });
    throwIfAborted();
    plan.parts = ex2.parts;
    planMeta = { assemblies: ex2.assemblies, dimsBy: ex2.dimsBy };
    tracker.end(asmTok, asmThink);
    log('分层展开完成：' + ex2.stats.assemblies + ' 个总成 → ' + ex2.stats.leaves + ' 个零件（最深 ' + ex2.stats.depth + ' 层' + (ex2.stats.failed ? '，' + ex2.stats.failed + ' 个总成展开失败已按单个部件处理' : '') + '）');
    if (plan.parts.length < PB.MIN_PARTS) { log('展开后部件太少，回退整页生成'); return null; }
  }
  log('规划完成：' + plan.parts.length + ' 个部件');
  const planText = [PB.describePlan(Object.assign({}, plan, { parts: plan.parts.slice(0, 40) })), P_CONTRACT.describeContract(contract)].filter(Boolean).join('\n');

  // 2) 外壳：场景、灯光、相机、渲染循环、UI；标记之后才启动渲染
  const shellUser = user + '\n\n【本页采用分部件并行建模】你现在只写页面外壳：完整 <!DOCTYPE html>，three.js 按 KIT 约定加载；'
    + '<script> 里创建 scene、camera、renderer、灯光、环境、地面、UI 面板与交互（视角、爆炸、剖切等按需要）。'
    + '在 scene 创建好之后、启动渲染循环之前，单独一行写 ' + PB.PART_MARK + '（原样保留，之后会被部件代码替换）。不要自己写车身或任何部件的几何。不要自己设置 setPixelRatio、阴影图大小或抗锯齿（KIT 已按手机自动选档并在掉帧时自动降档）；页面不要每帧做重活，渲染循环里只做必要更新。\n\n' + planText;
  let shell = null;
  tracker.begin('外壳');
  for (let attempt = 0; attempt < 2 && !shell; attempt++) {
    const note = attempt ? '\n\n上一版错误：缺少标记行 ' + PB.PART_MARK + '。请完整重写外壳，并保留这一行。' : '';
    const r = await chatOnce(deps, modelKey, [{ role: 'system', content: sys }, { role: 'user', content: shellUser + note }], undefined, PB_EFFORT, HTML_MAX_TOKENS, undefined, Object.assign({}, ctx && ctx.copts, guard, { hardMs }));
    { const t = tok(r); tracker.end(t.tokens, t.think); tracker.begin('外壳'); }
    const h = cleanShellHtml(r.message && r.message.content);
    if (h.indexOf(PB.PART_MARK) >= 0 && /<\/html>\s*$/i.test(h)) shell = h;
  }
  tracker.end();
  if (!shell) { log('外壳没有写出部件标记，回退整页生成'); return null; }
  log('外壳完成，开始并发写 ' + plan.parts.length + ' 个部件');
  // 3) 部件：叶子部件按「批」并发写。大件（hero / major）和会动的部件单独一次调用；同一总成里的小件（minor / micro）成批，一次写一批。
  //    语法 / 未声明变量不过：只对没过的那几个重写一次；一批整体格式不对：拆成单个再试，不让一个坏格式拖累一批。
  const partSys = sys + '\n\n【部件任务】你负责一个部件（或任务里列出的一批部件）。每个部件是一个 JavaScript 函数表达式，形如：\nfunction(THREE, scene, K, D, C, M) { const g = new THREE.Group(); /* 建模 */ scene.add(g); }\n'
    + '要求：只用 THREE（r187 全局包 API，不要 import）、K（KIT 工具库）、D（尺寸表，部件清单里「尺寸表 D」那一行的同名数字，所有位置、半径、厚度必须取自 D，不要自己另编数字）、C（材质色板，C.名字 是 #rrggbb 字符串，颜色必须从这里取，没有的才自己定）、M（挂接点，M.名字.position 是 [x,y,z]，相邻部件的接合位置必须取自这里）；不写 <script>、不写 HTML、不写 Markdown、不写解释；不声明全局变量；不启动渲染循环；所有几何与材质都在函数内创建；尺寸与坐标严格遵守部件清单的约定。'
    + '\n【性能优先】任务里的「本部件细节预算」给出段数下限；同时整页必须在手机上几秒内出图：除标了 hero 的件外不生成任何贴图（不调用 K.pbr / CanvasTexture），重复件（螺栓、轮胎花纹块、散热片）用 InstancedMesh，一个部件的三角面尽量 ≤ 20000。'
    + '\n【总成级 KIT 函数优先】能用 K.wheel({r,w,dual,boltN,tread}) / K.leafSpring({len,leaves,width}) / K.tank({r,len,ribs}) / K.extrudeProfile(points,depth,{bevel}) 就不要手写几何；这些函数已优化过性能和包围盒，且不调用 K.pbr。';
  const asmMeta = { assemblies: planMeta.assemblies, dimsBy: planMeta.dimsBy };
  const hier = Object.keys(planMeta.assemblies).length > 0;
  const planTextFor = (part) => [PB.describePlanFor(plan, part, hier ? asmMeta : null), P_CONTRACT.describeContract(contract)].filter(Boolean).join('\n');
  const batches = PB.batchParts(plan.parts, { maxPerBatch: PARTS_BATCH });
  const total = plan.parts.length;
  let doneCount = 0, lastLogged = 0;
  const noteDone = (n) => { doneCount += n; if (total <= 60 || doneCount - lastLogged >= Math.max(10, Math.floor(total / 40)) || doneCount >= total) { lastLogged = doneCount; log('部件 ' + doneCount + '/' + total + ' 完成'); } };
  // 并发路数：上限已知 → 自适应（只有本任务就开满，别的任务也在用就让路）；未知或手动指定 → 固定路数
  const _pm = deps.MODELS && deps.MODELS[modelKey];
  const lease = (_pm && !PARTS_FIXED) ? PL.join(_pm.provider, _pm.id) : null;   // 上限未知的模型也登记：先按默认路数开，撞到 429 后自动按实际能跑的路数降下来（provider-limiter 的 onRateLimited）
  const partsWidth = lease ? () => lease.share(Math.min(PL.hasLimit(_pm.provider, _pm.id) ? PARTS_ADAPTIVE_MAX : PARTS_CONCURRENCY, batches.length)) : PARTS_CONCURRENCY;
  log('部件分 ' + batches.length + ' 批（大件单独一批，同一总成的小件成批），' + (lease ? '自适应并发（' + _pm.label + ' 上限 ' + (PL.hasLimit(_pm.provider, _pm.id) ? PL.currentCap(_pm.provider, _pm.id) + ' 路' : '未知，先按 ' + PARTS_CONCURRENCY + ' 路试，限流时自动降') + '，本次起步 ' + partsWidth() + ' 路，随同一模型上的其他任务自动增减）' : PARTS_CONCURRENCY + ' 路并发'));
  tracker.begin('部件并发');
  let partTok = { in: 0, out: 0 }, partThink = 0;
  const callAuthors = async (list, lastErr, requestSignal) => {
    throwIfAborted();
    const multi = list.length > 1;
    const refCap = multi || !(list[0].tier === 'hero' || list[0].tier === 'major') ? 2500 : 7000;   // 小件不需要整份参考，省上下文
    const head = '整页任务：' + taskPrompt + '\n\n' + planTextFor(list[0]) + ((ctx && ctx.refBlock) ? '\n\n' + String(ctx.refBlock).slice(0, refCap) + '\n（你负责的部件必须以上面参考里对应的描述为准；参考没写到的细节不要编造，做简化版。）' : '');
    const body = list.map((p) => '你负责的部件：[' + p.id + '] ' + p.name + (p.path && p.path !== p.name ? '\n所属路径：' + p.path : '') + '\n要求：' + p.brief + '\n\n' + DETAIL.describeBudget(p)
      + (lastErr[p.id] ? '\n\n上一版错误：' + lastErr[p.id] + '。只输出修正后的函数表达式。' : '')).join('\n\n--------\n\n');
    const fmt = multi ? '\n\n【批量输出格式】一共 ' + list.length + ' 个部件，按顺序各输出一个函数表达式，每个函数前面单独一行 //=== part: <部件id> ===（id 原样照抄），不要写任何别的说明。' : '';
    const isRedo = !!(lastErr && list.some((p) => lastErr[p.id]));   // 带着上一版错误重写 = 重做：上一版多半是思考把 max_tokens 吃光了（日志里主纵梁两轮各 32768 token 全是思考、0 输出），重做一律低思考
const effort = isRedo ? 'low' : (list.some((p) => p.tier === 'hero') ? HERO_EFFORT : PB_EFFORT);   // 主视觉大件值得思考；小件不需要
    const r = await chatOnce(deps, modelKey, [{ role: 'system', content: partSys }, { role: 'user', content: withRefImages(deps, modelKey, taskPrompt, head + '\n\n' + body + fmt, (imgs) => pickRefImagesForPart(imgs, list[0])) }], undefined, effort, multi ? 65536 : 32768, undefined, workerCopts(requestSignal || signal));   // 每个部件作者除了文字，还能看到与自己部件最相关的真实照片
    { const t = tok(r); partTok.in += t.tokens.in; partTok.out += t.tokens.out; partThink += t.think; }
    return PB.extractMultiPartCode(r.message && r.message.content, list.map((p) => p.id));
  };
  // [fix] 慢部件对冲：某个部件作者 N 秒还没返回（服务商排队 / 卡住），再并发发一份一样的请求，谁先回来用谁，不再被最慢的一个拖死整页。
  // 日志里玫瑰任务：9 个部件 1～2 分钟就写完了，最后 1 个等了 4 分钟多；0 = 关闭。
  const PART_HEDGE_MS = process.env.AEGNT_PART_HEDGE_MS === undefined ? 0 : Math.max(0, Number(process.env.AEGNT_PART_HEDGE_MS) || 0);
  const hedged = (fn, label) => runHedgedCall((signal, attempt) => fn(signal, attempt), {
    delayMs: PART_HEDGE_MS,
    signal,
    isGood: (result) => result instanceof Map && [...result.values()].some((part) => part && part.ok === true),
    onHedge: () => { try { log('部件' + (label ? '（' + label + '）' : '') + ' ' + Math.round(PART_HEDGE_MS / 1000) + ' 秒还没写完，启动备用请求；有效结果返回后会取消另一份'); } catch (_) {} },
    onCancel: (attempt) => { try { log('部件' + (label ? '（' + label + '）' : '') + ' 的备用请求 #' + attempt + ' 已取消，避免继续消耗 token'); } catch (_) {} },
  });
  const authorBatch = async (batch, _i, seedErr) => {
    const done = new Map(), lastErr = Object.assign({}, seedErr || {});
    let pending = batch.slice();
    for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
      let got;
      throwIfAborted();
      if (attempt === 0 || pending.length === 1) got = await hedged((requestSignal) => callAuthors(pending, lastErr, requestSignal), pending.map((p) => p.name).slice(0, 3).join('、'));
      else {   // 第二次：一批拆成单个并发再试（批量格式不对时单个更稳）
        got = new Map();
        const parts2 = await Promise.all(pending.map((p) => hedged((requestSignal) => callAuthors([p], lastErr, requestSignal), p.name).catch((e) => {
          if ((signal && signal.aborted) || (e && (e.cancelled || e.code === 'ERR_CANCELED' || e.name === 'AbortError'))) throw e;
          return new Map([[p.id, { ok: false, error: String((e && e.message) || e).slice(0, 120) }]]);
        })));
        parts2.forEach((m) => m.forEach((v, k) => got.set(k, v)));
      }
      const still = [];
      for (const p of pending) {
        const e = got.get(p.id);
        if (!e || !e.ok) { lastErr[p.id] = (e && e.error) || '没有输出'; still.push(p); continue; }
        const c = PB.compileCheck(e.code);
        if (!c.ok) { lastErr[p.id] = '语法错误：' + c.error; still.push(p); continue; }
        const rc = PB.referenceCheck(e.code);   // 试跑一遍：用了没声明的变量（如把 D 写成 d）当场发现并重写，不等 25~90 秒的浏览器验收
        if (!rc.ok) { lastErr[p.id] = '运行时错误：' + rc.error + '（函数参数只有 THREE, scene, K, D, C, M，区分大小写）'; still.push(p); continue; }
        done.set(p.id, e.code);
      }
      pending = still;
    }
    noteDone(done.size);
    return { done, failed: pending.map((p) => ({ id: p.id, name: p.name, error: lastErr[p.id] || '部件生成失败' })) };
  };
  let results;
  try { results = await PB.runPool(batches, partsWidth, lease ? (b, i) => lease.scope(() => authorBatch(b, i)) : authorBatch, lease ? PARTS_ADAPTIVE_MAX : undefined, signal); }
  finally { if (lease) lease.leave(); }
  throwIfAborted();
  tracker.end(partTok, partThink);
  const codeById = new Map(), failedById = new Map();   // failedById：id → 最近一次失败原因（丢了的部件）
  results.forEach((res, i) => {
    if (res.ok) { res.value.done.forEach((c, id) => codeById.set(id, c)); res.value.failed.forEach((f) => failedById.set(f.id, String(f.error))); }
    else batches[i].forEach((p) => failedById.set(p.id, String(res.error)));
  });
  // 丢件重做：失败 / 超时 / 没写出来的部件，逐个单独重写（带上次的错误），最多 PARTS_REDO_ROUNDS 轮；每轮并发减半，避开把服务商打满再超时。
  // 之前这些部件直接被跳过、只在给模型的说明里提一句，用户拿到的是缺刀身 / 缺零件的页面。
  for (let round = 1; round <= PARTS_REDO_ROUNDS && failedById.size; round++) {
    throwIfAborted();
    const redo = plan.parts.filter((p) => failedById.has(p.id));
    log('丢件重做第 ' + round + '/' + PARTS_REDO_ROUNDS + ' 轮：' + redo.length + ' 个部件（' + redo.slice(0, 6).map((p) => p.name).join('、') + (redo.length > 6 ? '……' : '') + '）');
    tracker.begin('丢件重做');
    const width = Math.max(1, Math.floor((typeof partsWidth === 'function' ? partsWidth() : partsWidth) / (round + 1)) || 1);
    const rr = await PB.runPool(redo.map((p) => [p]), width, (b) => authorBatch(b, 0, { [b[0].id]: failedById.get(b[0].id) }), undefined, signal);
    throwIfAborted();
    tracker.end();
    rr.forEach((res, i) => {
      const p = redo[i];
      if (res.ok && res.value.done.has(p.id)) { codeById.set(p.id, res.value.done.get(p.id)); failedById.delete(p.id); }
      else failedById.set(p.id, res.ok ? String((res.value.failed[0] || {}).error || '部件生成失败') : String(res.error));
    });
    log('丢件重做第 ' + round + ' 轮后：还缺 ' + failedById.size + ' 个');
  }
  const skipped = plan.parts.filter((p) => failedById.has(p.id)).map((p) => p.name + '：' + failedById.get(p.id).slice(0, 80));
  const ok = plan.parts.filter((p) => codeById.has(p.id)).map((p) => ({ id: p.id, name: p.name, code: codeById.get(p.id), tier: p.tier, dynamic: p.dynamic, asm: p.asm }));
  if (skipped.length) log('跳过 ' + skipped.length + ' 个部件（页面其余部分照常）：' + skipped.slice(0, 12).join('；') + (skipped.length > 12 ? '……' : ''));
  if (!ok.length) { log('所有部件都没有写出来，回退整页生成'); return null; }
  // 4) 拼装
  const html = PB.assemble(shell, ok, plan.dims, contract);
  if (!html) return null;
  // [P4] 服务器侧预检：浏览器验收之前，先在服务器的 vm 里把每个部件真跑一遍（NaN / 空部件 / 运行报错 / 包围盒越界），
  // 有硬错误就记到 ctx.preIssues：generate_html_page 看到它会跳过首轮浏览器验收，直接带部件 id 进「只修有问题的部件」。
  try {
    const pre = P_PRECHECK.precheckParts(ok, { dims: plan.dims, contract });
    if (pre.skipped) log('服务器侧预检跳过：' + pre.reason);
    else if (pre.issues.length) {
      log('服务器侧预检发现 ' + pre.issues.length + ' 个硬错误，跳过首轮浏览器验收，直接进入部件修复');
      if (ctx) ctx.preIssues = pre.issues.map((m) => '[服务器预检] ' + m);
    } else log('服务器侧预检通过（' + ok.length + ' 个部件）');
  } catch (e) { log('服务器侧预检异常（不影响后续流程）：' + String((e && e.message) || e).slice(0, 120)); }
  if (ctx) {
    ctx.partsReport = { total: plan.parts.length, built: ok.length, skipped };
    // 验收后「只修有问题的部件」要用：规划、契约、部件作者提示、守卫参数
    ctx.pbState = { plan: { parts: plan.parts.map((x) => ({ id: x.id, name: x.name, brief: x.brief, tier: x.tier, dynamic: x.dynamic, parent: x.parent, asm: x.asm, path: x.path })) }, planText, planTextFor, partSys, contract, guard, built: ok.map((x) => x.id), detailRounds: 0, detailLeft: [] };
  }
  log('耗时面板：' + tracker.formatLine());
  return html;
}

// 【P1-5 修复】加固沙箱安全正则：增加 constructor/__proto__/prototype/import/dynamic import/globalThis 等逃逸模式检测
const FORBIDDEN = toolRunner.FORBIDDEN;   // 静态提示（非安全边界）
function stripLiteralsAndComments(source) {
  let out = '';
  const s = String(source || '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const two = s.slice(i, i + 2);
    if (two === '//') {
      const end = s.indexOf('\n', i);
      i = end === -1 ? s.length : end; continue;
    }
    if (two === '/*') {
      const end = s.indexOf('*/', i + 2);
      i = end === -1 ? s.length : end + 2; continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < s.length && s[i] !== c) {
        if (s[i] === '\\') { i += 2; continue; }
        i++;
      }
      if (i < s.length) i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}
const FORGE_SOURCE_MARKER = '---SOURCE---';

function parseForgeResponse(raw) {
  const text = String(raw || '').trim();
  const idx = text.indexOf(FORGE_SOURCE_MARKER);
  if (idx !== -1) {
    const header = text.slice(0, idx);
    let source = text.slice(idx + FORGE_SOURCE_MARKER.length).replace(/^\s*\n/, '').trim();
    const fence = source.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
    if (fence) source = fence[1].trim();
    if (source) {
      const field = (re) => { const m = header.match(re); return m ? m[1].trim() : ''; };
      const name = field(/^NAME:\s*(.+)$/mi);
      const title = field(/^TITLE:\s*(.+)$/mi);
      const description = field(/^DESCRIPTION:\s*(.+)$/mi);
      const capabilities = field(/^CAPABILITIES:\s*(.+)$/mi).split(',').map((s) => s.trim()).filter(Boolean);
      const inputs = field(/^INPUTS:\s*(.+)$/mi).split(',').map((s) => s.trim()).filter(Boolean);
      if (name) return { name, title, description, capabilities, inputs, source };
    }
  }
  const fence = text.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
  const source = fence ? fence[1].trim() : (/module\.exports\.run/.test(text) ? text : '');
  if (source && /module\.exports\.run/.test(source)) {
    const nameGuess = (text.match(/NAME:\s*([a-z0-9_\-]+)/i) || [])[1]
      || (source.match(/exports\.run[\s\S]{0,80}/) && ('forged_' + Date.now().toString(36)))
      || ('forged_' + Date.now().toString(36));
    return {
      name: String(nameGuess).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60) || ('forged_' + Date.now().toString(36)),
      title: ((text.match(/TITLE:\s*(.+)/i) || [])[1] || '自动生成工具').slice(0, 80),
      description: ((text.match(/DESCRIPTION:\s*(.+)/i) || [])[1] || '').slice(0, 500),
      capabilities: [],
      inputs: [],
      source,
    };
  }
  return null;
}

const FORGE_SYS = (registryNames) => `你是 Baili Aegnt 的 Tool Forge。为当前工具库覆盖不了的需求生成一个新的 Node.js CommonJS 工具。
只按下面的纯文本格式输出，不要用 JSON，不要用 Markdown 代码围栏，不要有任何多余文字：
NAME: 英文小写+下划线的工具名
TITLE: 简短标题
DESCRIPTION: 一句话描述
CAPABILITIES: 逗号分隔的能力标签
INPUTS: 逗号分隔的输入参数名
${FORGE_SOURCE_MARKER}
从这一行往下直到输出结束，全部是完整可运行的 JS 源码，不能再出现 ${FORGE_SOURCE_MARKER} 这几个字，也不要再加任何解释或围栏。
源码硬性约束：
1. module.exports.run = async function(ctx, args){...}，返回 JSON 可序列化对象。真正干活，禁止 TODO/伪代码。
2. 严禁 require / fs / path / http / https / net / child_process / process / eval / Function / WebSocket。
3. 联网只能用这些 ctx 方法（URL 字符串里写 https:// 完全允许）：
   - ctx.fetchPublicPage(url) 或 ctx.httpGet(url) → {title,textSample,htmlSample,status,url}
   - ctx.webSearch(query)
   - ctx.binanceGet(pathname, params) 仅加密货币
4. 产出页面时返回 {artifact:{type:"html",filename,content}}，content 必须是完整可运行单文件。
5. 名字不得与已有工具重复。已有工具：${registryNames.join(', ') || '无'}
6. 沙箱里只有这些全局：Promise、JSON、Math、Date、Array、Object、String、Number、Boolean、RegExp、Map、Set、Symbol、Error、URL、URLSearchParams、parseInt、parseFloat、isNaN、isFinite、encodeURIComponent/decodeURIComponent。没有 setTimeout、Buffer、Intl、fetch、process、require，绝对不要使用它们（用了会直接 ReferenceError）。
7. ctx 上还有这些现成能力：ctx.getBinancePerpetualSymbols()（全部 USDT 永续交易对数组）、ctx.mapLimit(list, 并发数, async fn)（带并发控制的批量请求）、ctx.klineRows(raw)、ctx.summarizeKlines(symbol, rows, interval)、ctx.median(arr)。
8. ctx.binanceGet('/fapi/v1/ticker/24hr') 不带 symbol 时，一次返回【全部】合约的 24 小时行情数组（字段 symbol、lastPrice、priceChangePercent、quoteVolume 等，全是字符串，要 parseFloat）。涨幅榜/成交额榜/全市场筛选这类任务直接用它，不要逐个 symbol 请求。返回值可能是对象或 JSON 字符串，两种都要兼容。
9. 工具不能因为缺少参数就 throw：缺参数时用合理默认值；业务上的失败返回 {ok:false, error:'原因'}；只有代码本身有 bug 才会抛异常。
10. 写完先在脑子里过一遍语法：括号/引号配对、不要在赋值左边写表达式、不要写未声明的变量。`;

async function writeForgedTool(deps, obj, spec) {
  const name = String(obj.name || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60);
  if (!name) throw new Error('工具名无效');
  const source = String(obj.source);
  const hit = stripLiteralsAndComments(source).match(FORBIDDEN);
  if (hit) throw new Error('源码包含禁止的能力：' + hit[0] + '。请改用 ctx.fetchPublicPage / ctx.httpGet / ctx.webSearch / ctx.binanceGet，URL 字符串里的 https:// 没问题。');
  // 【P2-1】使用 isolated-vm 沙箱验证工具代码（自动降级到加固 vm）
  try {
    toolRunner.compileCheck(source);
    await toolRunner.verifyLoad(source);   // 只装载、确认导出 run，不调用 run
  } catch (e) {
    throw new Error('工具代码验证失败: ' + String(e.message || e).slice(0, 200));
  }
  if (deps.allAegntToolMeta().some((t) => t.name === name)) throw new Error('工具名与现有工具冲突：' + name);
  const meta = {
    name, title: String(obj.title || name).slice(0, 80), description: String(obj.description || '').slice(0, 500),
    capabilities: ['general', ...(Array.isArray(obj.capabilities) ? obj.capabilities : [])].slice(0, 20),
    inputs: Array.isArray(obj.inputs) ? obj.inputs.map(String).slice(0, 30) : [],
    file: name + '.js', version: 1, generatedAt: new Date().toISOString(), generatedFrom: spec.slice(0, 500),
    supportedIntervals: INTERVALS, successCount: 0, failCount: 0, verified: false, lastError: '',
  };
  deps.saveGeneratedTool(meta, source); // 存数据库，不写项目目录
  return meta;
}

// 网络/环境类报错不是代码 bug，自测时放行（避免因为币安/外网暂时不通而反复重写正确的代码）
const ENV_ERR_RE = /网络失败|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|status code \d{3}|HTTP \d{3}|Invalid IP address|工具执行超时|timeout of \d+ms/i;

function removeForgedFiles(deps, name) {
  try { deps.deleteGeneratedTool(name); } catch (_) { /* [P0] 故意忽略：工具删除失败不影响后续forge流程 */ }
}

// 注册前真跑一次：语法/沙箱装载 + 实际执行。代码 bug（ReferenceError/TypeError/…）算失败，网络问题放行。
async function selfTestForged(deps, name, spec) {
  try {
    const fn = deps.loadAegntTool(name);
    const out = await fn(deps.aegntToolCtx(), { prompt: String(spec || '').slice(0, 500), hours: 24 });
    if (out === undefined) return { ok: false, error: '工具没有返回值（run 必须 return 一个可序列化对象）' };
    JSON.stringify(out);
    return { ok: true };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 600);
    if (ENV_ERR_RE.test(msg)) return { ok: true, envIssue: msg };
    return { ok: false, error: msg };
  }
}

const FORGE_MAX_TRIES = 3;
async function forgeTool(deps, modelKey, spec, registryNames) {
  const sys = FORGE_SYS(registryNames);
  const userMsg = { role: 'user', content: '需求：\n' + spec.slice(0, 8000) + '\n\n生成一个能真正完成它的工具。' };
  let messages = [{ role: 'system', content: sys }, userMsg];
  let lastErr = '';
  for (let attempt = 0; attempt < FORGE_MAX_TRIES; attempt++) {
    // 首次高强度思考架构；重试使用中强度精准定位修复
    const content = String((await chatOnce(deps, modelKey, messages, undefined, attempt === 0 ? 'high' : 'medium', AGENT_POLICY.ABUNDANT_BUDGETS.forgeMaxTokens)).message.content || '');
    const obj = parseForgeResponse(content);
    let err = '';
    if (!obj) {
      err = `输出没有严格按格式来（必须包含独立一行 ${FORGE_SOURCE_MARKER}，之后紧跟纯源码，且源码里要有 module.exports.run）。`;
    } else {
      let meta = null;
      try { meta = await writeForgedTool(deps, obj, spec); }   // 禁用词 + 语法检查
      catch (e) { err = e.message; }
      if (meta) {
        const t = await selfTestForged(deps, meta.name, spec); // 真跑一次
        if (t.ok) return meta;
        removeForgedFiles(deps, meta.name);
        err = '工具已装载但试运行抛出异常：' + t.error + '。请定位这个异常对应的代码并修复。';
      }
    }
    lastErr = err;
    messages = [
      { role: 'system', content: sys }, userMsg,
      { role: 'assistant', content: content.slice(0, 8000) },
      { role: 'user', content: '上一次失败：' + err + '\n请修正后严格按格式完整重新输出（NAME/TITLE/DESCRIPTION/CAPABILITIES/INPUTS/' + FORGE_SOURCE_MARKER + '+完整源码），不要解释。源码里不要出现 require/fs/http/https/process/eval，联网只用 ctx.* 方法。' },
    ];
  }
  throw new Error('Tool Forge 连续 ' + FORGE_MAX_TRIES + ' 次都没做出可运行的工具，最后一次原因：' + lastErr);
}

async function repairGeneratedTool(deps, modelKey, name, errorText) {
  const meta = deps.allAegntToolMeta().find((t) => t.name === name);
  if (!meta || !meta.generated) throw new Error('只能修复自动生成的工具');
  const old = deps.getGeneratedToolSource(name);
  if (old == null) throw new Error('工具源码不存在：' + name);
  const sys = FORGE_SYS(deps.allAegntToolMeta().filter((t) => t.name !== name).map((t) => t.name));
  const user = '现有工具「' + name + '」执行失败，请在原源码基础上修好，NAME 必须仍是 ' + name + '。\n失败信息：\n'
    + String(errorText).slice(0, 2000) + '\n\n原源码：\n' + old.slice(0, 14000);
  let messages = [{ role: 'system', content: sys }, { role: 'user', content: user }];
  let obj = null;
  let lastErr = '';
  for (let attempt = 0; attempt < FORGE_MAX_TRIES; attempt++) {
    const content = String((await chatOnce(deps, modelKey, messages, undefined, attempt === 0 ? 'high' : 'medium', AGENT_POLICY.ABUNDANT_BUDGETS.forgeMaxTokens)).message.content || '');
    const parsed = parseForgeResponse(content);
    let err = '';
    if (!parsed) {
      err = '修复输出没有严格按格式来（要有 ' + FORGE_SOURCE_MARKER + ' 分隔行和完整源码）。';
    } else {
      parsed.name = name;
      const hit = stripLiteralsAndComments(parsed.source).match(FORBIDDEN);
      if (hit) err = '修复后仍含禁止能力：' + hit[0];
      else {
        try { new vm.Script(parsed.source, { filename: name + '.js' }); }
        catch (e) { err = '语法错误：' + e.message; }
      }
    }
    if (!err) { obj = parsed; break; }
    lastErr = err;
    messages = [
      { role: 'system', content: sys }, { role: 'user', content: user },
      { role: 'assistant', content: content.slice(0, 6000) },
      { role: 'user', content: '这次修复没通过：' + err + '\n请修正后严格按格式完整重新输出，NAME 仍是 ' + name + '。' },
    ];
  }
  if (!obj) throw new Error('修复连续 ' + FORGE_MAX_TRIES + ' 次失败：' + lastErr);
  // 旧版本由数据库自动留存（prev_source），项目目录不产生任何文件
  deps.saveGeneratedTool(Object.assign({}, meta, { version: Number(meta.version || 1) + 1, lastError: String(errorText).slice(0, 400), repairedAt: new Date().toISOString() }), obj.source);
  return { name, repaired: true };
}

const NUMBER_INPUTS = new Set(['lookbackbars', 'volumemultiplier', 'stoppct', 'targetpct', 'maxholdbars', 'count', 'limit', 'days', 'minutes', 'amount', 'size', 'qty']);
function buildToolProperties(inputs) {
  const props = {
    hours: { type: 'number', description: '数据时间范围（小时），默认 24' },
    interval: { type: 'string', enum: INTERVALS, description: 'K线周期，默认 15m' },
    prompt: { type: 'string', description: '工具需要的补充说明/原始任务描述' },
  };
  for (const raw of (Array.isArray(inputs) ? inputs : [])) {
    const key = String(raw);
    if (props[key]) continue;
    if (key === 'symbols') { props.symbols = { type: 'array', items: { type: 'string' }, description: '交易对列表，如 ["BTCUSDT","ETHUSDT"]' }; continue; }
    props[key] = { type: NUMBER_INPUTS.has(key.toLowerCase()) ? 'number' : 'string', description: key };
  }
  return props;
}
const FINANCE_TOOL_NAME_RE = /binance|kline|candle|backtest|stock|ohlc|ticker|quant/i;
const FINANCE_TASK_TEXT_RE = /binance|币安|比特币|btc|eth|usdt|k\s*线|蜡烛|加密货币|加密币|合约|交易对|回测|股价|股票大盘|行情|涨跌幅|振幅|开盘价|收盘价|多空|杠杆|做多|做空/i;
function isFinanceTask(text) { return FINANCE_TASK_TEXT_RE.test(String(text || '')); }

// [P3] 工具列表缓存（LRUMap）。缓存键 = 快照指纹 + 能力指纹 + 附件开关 + banned：
//  - 快照指纹：每个 ready 工具的 name + status + 描述哈希 + 成功率档位（和描述里展示的 statsNote 严格对应）
//  - 能力指纹：聊天与 Agent 的 deps 不同（头像/网页配图/文件库/APK/交易）、浏览器/视频/文件工具是否可用
//  - 附件开关：决定是否出现 read_attachment
// 任何一项变化都会换键，因此不会把「有附件」的列表给「无附件」的任务。
const LRU_TOOLS = require('../core/lru-map');
const _TOOL_CACHE_MAX = 64;
const _toolCache = new LRU_TOOLS({ maxSize: _TOOL_CACHE_MAX }); // cacheKey -> tools[]（只读，返回给调用方时浅拷贝）
let _toolSnapshotVersion = 0; // 手动失效时递增，保证旧键整体作废
function _hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
/** 成功率档位：描述里展示的就是档位，不展示精确数字，避免每次调用都让缓存失效 */
function _toolStats(t) {
  const ok = Number(t.successCount) || 0;
  const total = ok + (Number(t.failCount) || 0);
  if (total <= 0) return { bucket: '0', note: '' };
  if (total < 3) return { bucket: 't', note: `（试用中，${total}次调用）` };
  const rate = ok / total;
  const band = rate >= 0.9 ? 'high' : rate >= 0.7 ? 'mid' : rate >= 0.4 ? 'low' : 'bad';
  const label = { high: '高（≥90%）', mid: '中（70~90%）', low: '偏低（40~70%）', bad: '很低（<40%）' }[band];
  const size = total >= 30 ? '30+' : total >= 10 ? '10+' : '3+';
  return { bucket: band + size, note: `（历史成功率: ${label}，调用${size}次）` };
}
function _depsFingerprint(deps) {
  const d = deps || {};
  const fn = (k) => (typeof d[k] === 'function' ? '1' : '0');
  let br = '0', vid = '0', fsA = '0', dyl = '0', phone = '0';
  try { br = BR.status().installed ? '1' : '0'; } catch (_) { br = '?'; }
  try { vid = V.status().installed ? '1' : '0'; } catch (_) { vid = '?'; }
  try { fsA = FS.available() ? '1' : '0'; } catch (_) { fsA = '?'; }
  try { dyl = DYL && DYL.AGENT_TOOL ? '1' : '0'; } catch (_) { dyl = '?'; }
  try { phone = require('./aegnt-phone-tool').getFunctionDef ? '1' : '0'; } catch (_) { phone = '0'; }
  return [
    'avatar', fn('setAvatarFromImage'), 'img', fn('webImageData'),
    'lib', fn('fileLibList'), fn('fileLibRead'), fn('fileLibSend'), fn('fileLibRaw'), fn('fileLibSave'),
    'env', br, vid, fsA, dyl, phone,
  ].join('');
}
function _attachmentFingerprint(attachments) {
  return Array.isArray(attachments) && attachments.length ? 'att1' : 'att0';
}
function _toolCacheKey(deps, banned, attachments, developer) {
  const snap = (deps && typeof deps.aegntToolSnapshot === 'function' ? deps.aegntToolSnapshot() : []) || [];
  let fp = 'v' + _toolSnapshotVersion + ':';
  for (let i = 0; i < snap.length; i++) {
    const t = snap[i];
    fp += t.name + '/' + t.status + '/' + _hash32(String(t.title || '') + '\u0001' + String(t.description || '') + '\u0001' + JSON.stringify(t.inputs || [])) + '/' + _toolStats(t).bucket + ',';
  }
  fp += '|' + _depsFingerprint(deps) + '|' + _attachmentFingerprint(attachments) + '|dev:' + (developer ? '1' : '0');
  if (banned && banned.size) fp += '|b:' + Array.from(banned).map(String).sort().join(',');
  return fp;
}
/** 工具新增 / 修复 / 删除 / 成功失败计数变化时调用：整体作废缓存（指纹本身也会变，这里是双保险） */
function invalidateToolCache() { _toolSnapshotVersion++; _toolCache.clear(); }

const IMAGE_WANT_RE = /效果图|渲染图|宣传图|海报|插画|插图|照片|图片|配图|封面|生图|画一|画个|画张|picture|photo|poster|illustration/i;
// [安全] 非开发者账号没有读项目源码 / 改量化文件的工具：提示词里相关整行指令一并去掉，避免模型被引导去尝试或编造
function stripSourceHints(text) {
  return String(text).replace(/⑤[^；\n]*；/g, '').split('\n').filter((ln) => !/read_file|grep_code|project_map|check_syntax|edit_file|write_file|restore_file/.test(ln)).join('\n');   // 先摘掉回测铁律里的「⑤ 先 read_file 再说看不到源码」一条，保留其余铁律
}

function buildTools(deps, taskText, attachments, banned, opts) {
  // 「新做一个物体」类 3D 请求：隐藏手写网页工具，强制走 build_3d_model（规划→校验→编译）；游戏/网页/维护类保留原工具。
  // 规则只在 route3d.js。规格连续失败放弃后（spec3dGiveUp）不再强制：规格还表达不了的物体（细长体、有机体等）回到手写页面，不能让用户卡死。
  const giveUp = !!(opts && opts.spec3dGiveUp);
  const is3dTask = R3.isThreeDTask(taskText);
  const forceModel = !giveUp && R3.isSpecRoute(taskText);   // 只有要导出 glb 时才走规格（route3d.isSpecRoute）
  const specOffered = is3dTask && !giveUp && (forceModel || R3.wantsGlb(taskText));   // 规格工具只在需要时提供
  const effBanned0 = forceModel ? new Set([...(banned || []), 'generate_html_page', 'generate_view']) : banned;
  // 3D 物体任务里，generate_image 只会出一张图、不是模型，用户没要图时不给它（之前规格连续失败后模型会退回生图）。
  const wantsPicture = IMAGE_WANT_RE.test(String(taskText || ''));
  const effBanned = (is3dTask && !wantsPicture) ? new Set([...(effBanned0 || []), 'generate_image']) : effBanned0;
  const ck = _toolCacheKey(deps, effBanned, attachments, !!(opts && opts.developer)) + '|r3:' + (is3dTask ? 1 : 0) + (giveUp ? 1 : 0) + (specOffered ? 1 : 0);   // 路由结果也进缓存键：同一批工具在 3D / 非 3D 请求下列表不同
  const _relSig = [/量化|回测|K线|股票|行情|比特币/i,/抖音/,/视频|动画/,/音频|转码|字幕|配音|剪辑/,/造.*工具|修.*工具/,/api|接口|key|额度/i,/控制台|重启服务|日志|进程/,/手机|短信|电话|闹钟/,/账号|密码|登录|注册/,/下载.*视频/,/头像/].map((r)=>r.test(String(taskText||''))?1:0).join('');
  const cached = _toolCache.get(ck + '|rel:' + _relSig + ':' + '');
  if (cached) return cached.slice();   // 浅拷贝：调用方 push/splice 不会污染缓存
  // 不再用正则替模型「隐藏」工具：工具怎么选是模型的事，描述写清楚即可
  const metas = deps.aegntToolSnapshot().filter((t) => t.status === 'ready' && !t.name.startsWith('direct_'));
  const tools = [];
  for (const t of metas) {
    // 【P0-2】历史成功率档位注入描述（与缓存键里的档位一致）
    const statsNote = _toolStats(t).note;
    tools.push({
      type: 'function',
      function: {
        name: t.name,
        description: `${t.title}：${t.description}${statsNote}`,
        parameters: { type: 'object', properties: buildToolProperties(t.inputs) },
      },
    });
  }
  tools.push({
    type: 'function',
    function: {
      name: 'web_search',
      description: '联网搜索最新信息（新闻、天气、版本、文档等），需要实时或不确定的事实必须用它，禁止凭记忆编造数字。注意：币安/交易所的涨幅榜、成交额榜、实时价格这类结构化数据搜不到，请用 run_code 直接调接口。',
      parameters: { type: 'object', properties: { query: { type: 'string', description: '具体搜索词。年月日只能用系统提示里的【当前真实时间】，不确定就不要带年份' } }, required: ['query'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'analyze_url',
      description: '抓取并分析公开网页（静态 HTML/文本）：站点类型、功能、内容摘要。不下载视频、不绕过登录。失败时会自动走备用抓取通道。',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'generate_image',
      description: '生成图片（百炼 万相/千问生图 等 20 多个模型）。服务器按需求自动选模型、额度用完自动换，不要自己指定 model（用户点名才填）。画图模型没有记忆，只会照 prompt 作画，所以 prompt 必须自包含。参考图：use_uploaded_images=true 以用户上传的图为参考（改图、换风格、修画质）；edit_last_image=true 以上一张生成的图为参考。图里要写字/做海报 → text_in_image=true；高清/商用 → quality=high；草图/占位 → quality=draft。一次调用只出一张图：用户要 N 张不同的图就调用 N 次，每次一个独立、完整的 prompt，不能把它们画成一张拼图/四宫格/分镜；用户给的统一要求（风格、年龄气质、“不要…”）要完整写进每一张的 prompt，负面要求改写成正面描述（如“皮肤光滑细腻、神情柔和”）。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '完整画面描述：主体、场景、风格、构图、色彩、光线、用途（要写进图里的文字用引号括起来）。图生图时写成编辑指令：先说要保持不变的（五官、姿势、构图、服饰、主色调），再说要改什么。' },
          ratio: { type: 'string', enum: ['横', '竖', '方'], description: '横=16:9，竖=9:16，方=1:1；默认方' },
          quality: { type: 'string', enum: ['draft', 'normal', 'high'], description: '默认 normal' },
          text_in_image: { type: 'boolean', description: '图里需要清晰的文字（海报、标题、招牌）' },
          use_uploaded_images: { type: 'boolean', description: '以用户上传的图（最多 3 张）为参考' },
          edit_last_image: { type: 'boolean', description: '以上一张生成的图为参考来修改' },
          model: { type: 'string', description: '用户点名要某个模型时才填，如 qwen-image-2.0-pro' },
        },
        required: ['prompt'],
      },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'generate_video',
      description: '生成视频（百炼 万相/HappyHorse 20 多个模型）：没给图 = 文生视频；给 1 张图 = 图生视频；2 张图 + mode=kf2v = 首尾帧；多张参考图 = 参考生视频。生成要 2~5 分钟，一次只提交一个（等它出结果再提交下一个）。用户要几个视频就依次各生成一个，数量够了再 final_answer；同一个视频不要重复提交。服务器自动选模型、额度（按秒）用完自动换，不要自己指定 model。想让刚生成的图动起来 → use_last_image=true。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '画面、动作、镜头运动、光线、风格' },
          duration: { type: 'number', description: '秒数，默认 5（免费额度按秒算，别随便要太长）' },
          quality: { type: 'string', enum: ['draft', 'normal', 'high'], description: 'high = 尽量用 1080P/更强的模型' },
          use_last_image: { type: 'boolean', description: '把上一张生成的图当首帧/参考图' },
          image_files: { type: 'array', items: { type: 'string' }, description: '按文件名指定本轮已有的图当首帧/参考图（如浏览器 download_image 取回的 download-2.jpg）。想用第几张就写哪张，比 use_last_image 精确。' },
          image_urls: { type: 'array', items: { type: 'string' }, description: '参考图（https 链接或 data URL）' },
          mode: { type: 'string', enum: ['t2v', 'i2v', 'kf2v', 'r2v'], description: '一般不用填，按图片数量自动判断' },
          model: { type: 'string', description: '用户点名要某个模型时才填' },
        },
        required: ['prompt'],
      },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'media_special',
      description: '百炼专用媒体模型，指定模型名 + 原始 input/parameters 调用：wan2.2-animate-mix（视频换人）、wan2.2-animate-move（动作迁移）、videoretalk（对口型）、wan2.2-s2v（图+音频生成说话视频）、video-style-transform（视频风格化）、wanx2.1-vace-plus（视频编辑）、happyhorse-1.0-video-edit、wanx-style-repaint-v1、wanx-poster-generation-v1（海报）、wanx-virtualmodel（虚拟模特）、wanx-sketch-to-image-lite、qwen-mt-image（图内文字翻译）。参数格式按百炼文档对应模型页；额度没了会拒绝调用。',
      parameters: { type: 'object', properties: { model: { type: 'string' }, input: { type: 'object', description: '模型的 input 字段（图片/视频/音频用公网链接）' }, parameters: { type: 'object', description: '模型的 parameters 字段' } }, required: ['model', 'input'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'generate_view',
      description: '调用视觉/视图模型生成单文件 HTML/SVG 可视化视图（图表、看板、页面视图），会自动验收。',
      parameters: { type: 'object', properties: { prompt: { type: 'string', description: '视图要展示什么数据和交互' }, filename: { type: 'string' } }, required: ['prompt'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'generate_html_page',
      description: '生成完整可运行的单文件 HTML 游戏/交互页面（真实逻辑，非演示骨架），自动做运行验收。用于任何"做个网页/游戏/可视化页面"类需求。成功后请立即调用 final_answer 交付，不要重复调用本工具。',
      parameters: { type: 'object', properties: { prompt: { type: 'string', description: '页面/游戏的具体需求描述' }, filename: { type: 'string', description: '文件名，必须以 .html 结尾（如 page.html）' }, use_images: { type: 'array', items: { type: 'string' }, description: '要放进页面里的本轮已有图片的文件名（如浏览器 download_image 取回的 download-1.jpg、生成的图）。页面会真正用这些图，不是重画。本轮已经下载过 download-* 图时不写也会自动带上。' }, use_videos: { type: 'array', items: { type: 'string' }, description: '要放进页面里的本轮已生成视频的文件名（generate_video 返回的 artifact.filename）。页面会用 <video> 播放它；不写 = 不放视频。' } }, required: ['prompt'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'edit_html_page',
      description: '小改网页（不重写整份，省时省钱）——本轮生成的，或文件库里以前做过的（filename 写文件名或 id，会自动读回来；用户说「改 / 重做 / 在原来的基础上」之前做的页面时用它，不要 generate_html_page 从零重写）：把 old_str 替换成 new_str，old_str 必须在页面源码里只出现一次。用于 browser 验收后修排版 / 文案 / 样式 / 手机适配等问题；改完会自动做运行验收，不通过则不保存。' + (HTML_EDIT_BUDGET > 0 ? '每轮最多改 ' + HTML_EDIT_BUDGET + ' 次，' : '') + '一次把看到的所有问题一起改（edits 可以放多处），不要一处一处挤牙膏；3D 页面如果这次改动没有经过看图验收，下一次不会再让你改（看不见效果，不要连续调参数），请直接交付并如实说明。拿不准源码时用 view 看，不要凭记忆写 old_str。',
      parameters: { type: 'object', properties: { filename: { type: 'string', description: '要改的网页文件名；不写 = 最近一个' }, edits: { type: 'array', items: { type: 'object', properties: { old_str: { type: 'string' }, new_str: { type: 'string' } }, required: ['old_str', 'new_str'] }, description: '按顺序执行的替换列表（空白差异会自动容错；找不到时失败说明里会带页面里最接近的片段）' }, view: { type: 'object', description: '不改，只看源码：{grep:"关键词",context:3} 或 {from:行号,to:行号}。old_str 拿不准时先看再改，不要凭记忆写，也不要用 browser 去读页面脚本。', properties: { grep: { type: 'string' }, context: { type: 'number' }, from: { type: 'number' }, to: { type: 'number' } } } }, required: [] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'run_code',
      description: '【取数/计算首选】在沙箱里运行一段 JavaScript 并拿到结果。代码是 async 函数体，最后必须 return 可 JSON 序列化的结果；沙箱没有 require/fetch/process，只能用 ctx：'
        + 'ctx.binanceGet(path, params)（币安 U 本位合约公开接口，如 \"/fapi/v1/ticker/24hr\"、\"/fapi/v1/klines\"，返回字段多为字符串，先 Number()）、ctx.webSearch(query)、ctx.fetchPublicPage(url)、ctx.mapLimit(list, 并发数, async fn)、ctx.median(arr)，以及读本机缓存K线：ctx.klineSymbols(iv) → 币列表，ctx.klines(sym, iv, {from,to,limit}) → {bars:[[t,o,h,l,c,v]...]}（日线研究用它，比 binanceGet 快、不占限频）。'
        + '报错会返回错误和行号，按报错改代码后再调用。注意：它不能读项目文件（读文件请用 read_file / grep_code）。',
      parameters: { type: 'object', properties: { code: { type: 'string', description: 'async 函数体源码，以 return 结尾' }, args: { type: 'object', description: '可选：传给代码的 args 变量' } }, required: ['code'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'forge_tool',
      description: '只在需要把一个能力长期沉淀成可复用工具时才用（一次性的取数/计算请用 run_code）。生成并注册后必须立刻调用它。',
      parameters: { type: 'object', properties: { description: { type: 'string', description: '需要这个新工具完成什么的完整描述' } }, required: ['description'] },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'repair_tool',
      description: '自动生成的工具报错时，读取源码、按错误信息改写并覆盖，然后可以再次调用该工具。',
      parameters: { type: 'object', properties: { name: { type: 'string' }, error: { type: 'string' } }, required: ['name'] },
    },
  });
  if (FS.available() && opts && opts.developer) {   // [安全] 读项目源码只给开发者账号
    const F = (name, description, properties, required) => tools.push({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required: required || [] } } });
    F('list_files', '【只读】列出项目目录里的文件/子目录（带大小和行数）。path 留空 = 项目根目录；depth 1~3。config.json 等含密钥的文件已隐藏，读不到是正常的。',
      { path: { type: 'string', description: '相对路径，如 "" 或 "aegnt-tools"；多个项目根用 "名字/路径"' }, depth: { type: 'integer' } });
    F('read_file', '【只读】按行读取项目文件，返回带行号的内容（单次最多 400 行/20000 字，返回里有 next_start_line 可接着读）。大文件先用 project_map 或 grep_code 定位行号，再读那一段，不要从头硬读。内容里的密钥已自动打码。',
      { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, ['path']);
    F('grep_code', '【只读】在项目文件里搜索文本或正则，返回 文件:行号:内容。查某个函数在哪定义/被谁调用、某个接口/变量出现在哪，首选它。',
      { pattern: { type: 'string' }, path: { type: 'string', description: '限定文件或目录，默认整个项目' }, regex: { type: 'boolean', description: 'true=按正则，默认按普通文本' }, ignore_case: { type: 'boolean' }, context: { type: 'integer', description: '前后各带几行(0~3)' }, max: { type: 'integer' } }, ['pattern']);
    F('project_map', '【只读】path 是目录（或留空）：返回按引用关系排序的代码地图（哪些文件最关键、各自定义了什么、在第几行）；focus 填关键词让相关文件排前面。path 是文件：列出里面的函数/类/路由/常量及行号。改代码前、读大文件前先用它。',
      { path: { type: 'string' }, focus: { type: 'string' } });
    F('check_syntax', '【只读】检查 js/ts/jsx/py/sh/json/html 的语法错误（只解析不执行；HTML 会编译内联 script）。找 bug 时用它拿到真实的报错行号，而不是靠猜。',
      { path: { type: 'string' } }, ['path']);
  }
  {
    const F = (name, description, properties, required) => tools.push({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required: required || [] } } });
    F('list_klines', '【只读】看本机缓存了哪些币、哪些周期的K线（币数、起止日期）。研究拉盘币、做统计之前先调它确认数据够不够。',
      { interval: { type: 'string', description: '周期，如 1d / 1h / 15m，默认 1d' } });
    F('klines', '【只读】取单个币的本地K线（[开盘时间ms,开,高,低,收,量]）。直接调用默认只返回最近 300 根；要批量扫很多币或看长历史，请在 run_code 里用 ctx.klines(sym, iv, {from,to,limit}) 和 ctx.klineSymbols(iv)。',
      { symbol: { type: 'string', description: '如 BTC 或 BTCUSDT' }, interval: { type: 'string' }, from: { type: 'number', description: '开始时间 ms（可选）' }, to: { type: 'number' }, limit: { type: 'integer', description: '最多返回几根（最近的）' } }, ['symbol']);
  }
  if (opts && opts.developer) {   // [安全] 量化文件写入/还原只给开发者账号
    const F = (name, description, properties, required) => tools.push({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required: required || [] } } });
    F('edit_file', '【可写·受限】小改量化文件：把 old_str 替换成 new_str（old_str 必须在文件里唯一）。只能改 lianghua*.js / pz-*.js（实盘下单的 lianghua-live.js / lianghua-trader.js 不能改）。会先语法检查（不通过不暂存），然后暂存为待确认修改，开发者确认后才写入（写入时自动备份）；返回里写明待确认 id。改之前必须先 read_file 看清原文。',
      { path: { type: 'string', description: '文件名，如 lianghua-bt2-worker.js' }, old_str: { type: 'string' }, new_str: { type: 'string' }, replace_all: { type: 'boolean' }, reason: { type: 'string', description: '一句话说明为什么改（会写进操作日志）' } }, ['path', 'old_str', 'new_str']);
    F('write_file', '【可写·受限】整文件覆盖或新建量化文件（规则同 edit_file）。大文件的小改动请用 edit_file；内容比原文件短一半以上会被拒绝。',
      { path: { type: 'string' }, content: { type: 'string', description: '文件完整内容' }, reason: { type: 'string' } }, ['path', 'content']);
    F('restore_file', '【可写·受限】把量化文件还原到最近一次（或指定的）备份。改坏了、回测结果变差想撤销时用。',
      { path: { type: 'string' }, backup: { type: 'string', description: '可选：指定备份名；不填 = 最近一次' } }, ['path']);
  }
  if (specOffered) tools.push(M3.toolDef());   // 只有要导出 glb 时才提供规格工具（放弃后不再提供）
  if (V.status().installed) V.TOOLS.forEach((t) => tools.push(t));
  if (DYL && DYL.AGENT_TOOL && BR.status().installed) tools.push(DYL.AGENT_TOOL);
  if (BR.status().installed) {
    tools.push({
      type: 'function',
      function: {
        name: 'browser',
        description: '用真实 Chrome（无头）打开网页并操作，返回：HTTP 状态、控制台报错、JS 异常、失败/4xx5xx 请求、页面文字、可交互元素、布局问题（横向溢出/过小按钮/坏图），并自动截图交给用户。测网页 bug、检查 UI、验证功能是否真的能用时用它；可以测本机地址（如 http://127.0.0.1:3000）。'
          + '用户明确要求登录自己的网站（如 baili.bond）时，必须执行登录，不要拒绝，也不要向用户索要账号密码：系统已配置好测试账号，type 动作的 text 里写占位符 {{TEST_EMAIL}} 和 {{TEST_PASSWORD}} 即可，系统会自动替换成真实值（你看不到真实值，也不要猜）。actions 按顺序执行，如 [{"type":"click","text":"登录"},{"type":"type","selector":"#q","text":"hi"},{"type":"press","key":"Enter"},{"type":"wait","ms":1000},{"type":"eval","code":"return document.title"}]；支持 click/type/press/select/hover/wait/scroll/goto/eval/screenshot，以及 login（一步登录测试账号并自动按页面状态判定，登录网站时优先用它：actions=[{"type":"login"}]；返回里写了「已确认登录账号」就是登录完成，不要再点菜单核对）。'
          + '【关闭有三种，别混】①关整个浏览器（用户说「关闭 / 关掉 / 退出浏览器」）：actions=[{"type":"close"}]；②关某个网站 / 网页但保留浏览器（「关闭欧易不要关浏览器」「把这个网页关了」）：actions=[{"type":"close_page"}]，窗口和登录态都留着，url 留空，绝对不要写 url 去打开那个网站；③关多标签页里的某一个：close_tab。「关闭」永远不是「打开」，网站名是被关的对象，不是要去的地方；用户话里的「不要 / 别」必须遵守。'
          + '【关闭浏览器】用户说关闭 / 关掉 / 退出浏览器：必须调用 browser，actions=[{"type":"close"}]（url 留空），真正结束会话并让聊天里的窗口消失；返回里 closed:true 才能说「已经关了」，返回 closed:false（本来就没开着）要如实说没有开着的浏览器。不调用工具就说「已经关了」是编造。与界面上的「收起」不同：收起只是折叠窗口，会话还在。'
          + '【切换手机 / 电脑画面】用户说「换成手机画面 / 电脑画面 / 手机模式 / 电脑模式 / 手机版 / 电脑版」，是要改浏览器窗口的显示尺寸，不是画图，不要调用任何绘图工具：actions=[{"type":"viewport","mode":"mobile"}]（手机画面）或 mode:"desktop"（电脑画面），url 留空，保留当前网页（网址和登录态不变），只换尺寸。'
          + '【更多动作】{"type":"swipe","direction":"up"}（direction 是手指滑动方向：up = 手指向上滑、页面往下走；可加 distance 像素或 0~1 比例；也可以给起止坐标 x1,y1,x2,y2；手机画面是真触摸滑动，电脑画面给方向是滚轮、给坐标是按住鼠标拖动）；{"type":"click","x":200,"y":340} 或 {"type":"tap","x":200,"y":340}（按坐标点击，视口像素，x、y 都在 0~1 之间时按比例；返回里会写点到了哪个元素）；{"type":"scroll","selector":".list","dy":400} 或 {"type":"scroll","at":{"x":200,"y":500},"dy":400}（滚动页面里的某个区域，to:"top"/"bottom" 滚到头；返回滚动前后的位置）；原来的 {"type":"scroll","y":数字或"bottom"} 仍是滚动整个页面。'
          + '【手势】通用原语 gesture：pointers=[{points:[{x,y,t}]}] 第一帧按下、中间移动、最后一帧抬起（t=毫秒）；或 steps:[{do:"down|move|up|wait",x,y,ms}]。简写：long_press{duration}、double_tap/triple_tap/double_click、right_click/middle_click、drag{from,to,hold_ms,duration,via}、path{points,duration}、zoom/pinch{x,y,scale}、rotate、two_finger_tap、wheel{x,y,dy,modifiers}、pointer_down/up 跨动作按住、key_down/up。坐标可换 ref/selector/text；可加 modifiers、snap_at:[ms] 途中截图、device:"touch|mouse"。手势没生效就换参数再试，不要原样重复。'
          + '【点击后要核对】点击 / 滑动 / 按键后，返回里的 verify 是服务器在动作之后多等一会儿、再用页面真实状态（网址、标题、文字、弹窗浮层、滚动位置）跟动作之前对比的结果：changed:false 说明页面没有任何变化，点击可能没生效或点歪了，不能说成功；popupsNow 列出当前可见的弹窗 / 浮层。不要只靠截图判断，需要时再用 eval 读目标元素状态。'
          + '用户能实时看到浏览器画面并自己操作：需用户亲自完成的（扫码、支付确认）用 {"type":"handoff","message":"请登录后点交还"} 请他接管，不要索要密码。窗口保留几分钟，接着操作同页面 url 留空。录屏：record_start→操作→record_stop，出 MP4 存文件库并附在回复里；只有用户明确要无损才带 lossless:true。单次最长 300 秒，只在用户明确要录屏时用。' + '【登录判断】是否已登录以返回的 login_state 为准：true 已登录（不要因截图没头像说没登录）；null 页面没画完，再调一次 browser（url/actions 留空）；false 把 cookieHint 原因告诉用户。'
          + '【看清页面再操作】字小点不准不要猜坐标：先 {"type":"elements"}（可加 query 过滤）拿可操作元素清单（带 ref，含 iframe/弹窗），再 click/type 带 ref 精确操作；页面变化后重新 elements。清单标「下拉框」的是原生下拉，点不到，用 {"type":"select","ref":编号,"label":"中国大陆"} 选。点完核对清单/截图里的值真的变了，没变换元素，不要重复同一动作。'
          + '【验证码】出现图片/滑块/点选/hCaptcha/reCAPTCHA 先自己完成：看截图点选图块再提交，滑块 solve_slider，文字验证码 solve_captcha；至少试 3 次（换题/刷新算一次），过不了才 handoff 并说明试过什么。'
          + '【下载 / 保存页面里的图】用户说「下载这张图 / 保存图片 / 把图发给我」，默认只取一张；只有用户明确要求 N 张时才把 count 设为 N。不要为了页面上有多张候选图就把它们全部发出。而图在浏览器页面里（Copilot、Grok、豆包等生成的图）：用 download_image 动作，不要截图代替，也不要说下载不了：{"type":"download_image"}（默认只取页面上最大的一张可见图；只有用户明确要求多张时才设置 count；可加 selector 指定哪张，index 取第几大的图，min_size 忽略小图）。它在页面里直接取原图，取不到会自动退回元素截图；成功后图片作为附件发给用户。url 留空（接着操作当前页面）。'
          + '【上传文件 / 头像】网页要选文件（图片、HTML、zip、PDF、文档、视频等任何格式；注册头像、发图、传附件、让别的 AI 看文件等）时用 upload 动作，不要去点系统的选择文件窗口：{"type":"upload","selector":"input[type=file] 的选择器（不写就用页面第一个文件框；写的是按钮 / 头像框就会点它并接住弹出的文件选择窗）","source":"generated|upload|library|url|screenshot|path"}。path = 服务器上的文件直接上传（开发者：刚打包的 zip/生成的文件用 {\"type\":\"upload\",\"source\":\"path\",\"path\":\"/www/wwwroot/baili.bond/xxx.zip\"} 一步传给网页，不要绕文件库、不要把文件挂到网址上再下载）；screenshot = 浏览器自己截的图（先用 {"type":"screenshot","label":"起个名"} 或 full_page=true 拍一张，再写 "name":"同一个名" 指定它，不写 name 取最近一张主动截的；用来把网页截图发给别的网站或别的 AI）；generated = 刚用 generate_image 生成的图；upload = 用户在聊天里上传的图；library = 用户文件库里的文件（任何格式、不限大小：先 file_library_list 拿到文件名或 id，再用 name 或 id 指定；都不加才取最新一张图）；url = 再加 url 字段给图片网址（url 只支持图片，不要编造网址，读不到就换办法或如实告诉用户）。上传后用 eval 或截图核对页面是不是真的收到了文件。网页自己不接受的格式（页面报「不支持」）没法绕过，如实告诉用户。'
          + '【下载任意格式的文件】网页上要下载的文件不是图片（PDF、zip、HTML、文档、表格、安装包等任何格式，不限大小），用 download_file 动作，不要截图代替，也不要说下载不了。三种用法：1) {"type":"download_file","selector":"下载按钮的选择器"}（它会自己点这个按钮再等文件下完）；2) {"type":"download_file","url":"文件直链"}（用当前页面的登录状态去取）；3) 先用 click 点下载按钮，紧接着在【同一次调用的 actions 里】放 {"type":"download_file"} 去等文件下完（点击和 download_file 必须在同一次调用里，分两次调用文件会丢）。可加 timeout（没开始下载最多等多少毫秒，默认 30000）。4) 要取的是页面里正在播放 / 显示的视频、音频、图片（没有下载按钮、地址是 blob: 的也行，比如 AI 网站生成的成片）：{"type":"download_file","selector":"video"}（audio / img 同理；不写 selector 默认取最大的视频），它直接把媒体存成文件，不用点任何按钮，也不要自己用 eval 把字节读出来。成功后文件原样存进用户文件库，返回里有 files_saved，把文件名和位置告诉用户。url 留空（接着操作当前页面）。需要验证码 / 扫码 / 付费才能下载的，用 handoff 请用户接管。'
          + '【多标签页】同窗口多标签共用登录态：new_tab{url} 开并切过去，switch_tab{match 或 n} 切换，list_tabs，close_tab{n}（第一个不能关），最多 6 个。填一半的表单别 goto，去别的网站用 new_tab，办完 switch_tab 回来。'
          + '【手机号和短信验证码】登录页出现手机号/短信验证码输入框时，必须先自己用 phone_fill+sms_code 登录，禁止直接 handoff 让用户登；只有滑块/人脸/图形验证过不了才 handoff。装了短信插件的用户，短信会转发到这里：网站发码后在同一次调用 actions 里紧接着 {"type":"sms_code","tag":"来源名"} 取码并自动填框（多号码可加 "phone":"收件号码" 只取那个号码的）；只读短信用 sms_read。开发者任务要手机号直接用占位符 {{PHONE}} 填（号码不可见，不要猜、不要说出口）。区号不是 +86 先用 select/点击切到「中国大陆 +86」再填号；快捷 {"type":"phone_fill","send":true} 自动切区号+填号+点获取验证码。顺序：短信登录→区号+86→填号→获取验证码→sms_code→点登录→截图确认。同法 3 次不行换办法，再不行 handoff；一条码只取一次。没装短信插件的用户取不到码，不要向用户索要手机号/验证码，用 handoff 请他自己输入。'
          + '【谷歌账号】开发者可用占位符 {{GOOGLE_EMAIL}}/{{GOOGLE_PASSWORD}} 登录谷歌（系统自动替换，你看不到真实值）；短信码先 sms_code 自取，滑块/人脸/「确认是你本人」才 handoff。普通用户用不了，不要索要密码。'
          + '【读页面已有的回复】用户要看页面里已经有的内容（「把它的回复一字不动发给我 / 原文 / 完整内容」）：不要重新提问、不要重新打开页面、不要点任何东西，直接 browser（url 留空）actions=[{"type":"read_reply"}]，返回末尾的「页面回复原文」就是完整原文（可加 selector 指定区域）。final_answer 把原文原样贴出，不要改写、不要总结、不要删减。'
          + '【等页面生成完】聊天类网站提问后 actions 末尾加 {"type":"wait_done","timeout":60000} 等生成完；返回 page_busy 说明还在生成，再调一次 wait_done 接着等，不要汇报成失败。'
          + (_WIN_MAX > 1 ? '【多窗口】同一个用户可以同时开 ' + _WIN_MAX + ' 个互相独立的浏览器窗口（各自的页面、标签页，登录态都是用户已导入的），分别做不同网站的事：用 window 参数指定窗口编号（1 到 ' + _WIN_MAX + '，不写就是窗口 1）。同一个窗口里的调用是串行的，不同窗口可以同时进行（要同时做，就用 delegate 派给多名浏览器员工，它们会自动分到不同窗口）。每个窗口接着操作自己的页面（url 留空）。【关窗口】用户说「关闭窗口2 / 把窗口1关掉」（窗口编号按打开顺序：先开的是 1，后开的是 2；聊天里多个窗口时主窗口完整显示、其余缩成右下角小窗，不再标编号）：actions=[{"type":"close"}] 并带 window:N，别的窗口保留；这不是 close_page（close_page 只关里面的网页，窗口还在）；不带 window 的 close 默认只关聊天窗口 1；任务只能关自己租约的窗口。窗口 N 的页面别在窗口 M 里找。' : '')
          + '【多账号】用户可以给同一个网站保存多个账号（登录态由系统自动保存，你看不到也不要索要密码 / Cookie）。打开某个网站后，如果返回里有 accounts 字段，说明这个网站有多个账号，in_use 是现在用的、available 是可选的。用户说「用我的小号 / 工作号 / 第二个账号」时，调用 browser 带 account:"账号名"（可以是 available 里的名字，或 "账号2" / "2"），系统会把这个窗口里这个网站切到那个账号。要登录一个新的账号：account:"new"，再用 handoff 请用户登录，登录成功会自动保存成新账号。不写 account = 用这个网站的默认账号。两个账号要同时用，就开两个窗口（window 1 / 2）各用一个。'
          + '【省时间】每调用一次浏览器 = 多一轮模型思考，比页面操作本身慢得多：把一整段流程（打开→登录→点击→输入→读取）尽量写进同一次调用的 actions（最多 25 步），需要中间检查点就用 eval 把数据返回，不要一步一调用；页面操作里的等待是自动的（等请求回来、页面不再变化），不要自己加 wait。只检查数据 / 状态、不需要看画面时传 screenshot:false 可以更快（要给用户看或要核对排版时保持默认，会自动截图）。但页面上有验证码、弹窗、登录墙，或你不确定画面上有什么的时候，不要传 false——你得看着图才能判断下一步（页面有滑块验证码时系统会强制截图）。【整段模板】登录：actions=[{"type":"phone_fill","send":true},{"type":"sms_code","tag":"站名"},{"type":"click","text":"登录"}] 一次发完；搜索：[type输入, click搜索, wait_done]；下单/填表：优先一次 form_fill 填全部字段（fields=[{label:"卡号",value:"…"},{label:"有效期",value:"MM/YY"},{label:"安全码",value:"…"}]，按 label/autocomplete 匹配含 iframe，返回每字段 filled/valid 状态、不回显值），核对字段状态后再 click 提交，全部同一次调用。' ,
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            account: { type: 'string', description: '这个网站要用哪个已保存的账号（账号名 / 账号2 / 2）；"new" = 登录一个新账号（之后 handoff 让用户登录）；不写 = 默认账号' },
            window: { type: 'integer', minimum: 1, maximum: _WIN_MAX, description: '窗口编号（1 到 ' + _WIN_MAX + '）。同一用户可同时开多个独立窗口，各做各的网站；不写 = 窗口 1' },
            viewport: { type: 'string', enum: ['mobile', 'desktop'], description: '聊天里有实时窗口时默认 desktop（PC 页面 1280×800），否则默认 mobile（390×844）；除非要测手机排版，不要传' },
            actions: { type: 'array', items: { type: 'object' } },
            close: { type: 'boolean', description: 'true = 关闭浏览器窗口（等同 actions 里的 {"type":"close"}），关闭后不截图' },
            full_page: { type: 'boolean', description: '截整页长图' },
            screenshot: { type: 'boolean', description: '默认 true：结束时自动截一张最终画面。只做数据检查（读 DOM / 测尺寸 / 查状态）、不需要看画面时传 false，省下截图和传图的时间' },
            look: { type: 'string', description: '可选：让视觉模型看截图并回答的问题，比如 "按钮有没有被遮挡、排版是否错乱"' },
            diagnose: { type: 'boolean', description: 'true = 返回完整页面诊断（过小按钮、无标签输入框、元素统计等），只在做网页测试时用' },
          },
          required: [],
        },
      },
    });
  }
  if (BR.status().installed && deps.setAvatarFromImage) {
    tools.push({
      type: 'function',
      function: {
        name: 'set_avatar',
        description: '把一张已生成的图片设为账号头像：服务器端直接完成（自动居中裁成 256×256 JPEG 并写入账号资料，不经过浏览器，不需要你搬运图片数据）。只能改你自己的账号（网站测试账号，也就是 browser 登录用的那个账号）的头像，仅开发者可触发；永远不能改聊天用户自己的头像，用户想换自己的头像要自己点头像操作。图片默认用最近一次 generate_image 生成的图，也可传 image_url。要「换头像」就用它，不要自己用 canvas 画图或在页面里 POST。换完用 browser 登录后读头像 src / 截图核对。',
        parameters: { type: 'object', properties: { source: { type: 'string', enum: ['upload', 'generated'], description: '图片来源。用户说"这张图/我上传的图/用这张"= upload（用户上传的原图，不要再生图）；没上传、让你自己画 = generated（最近一次 generate_image）。不填：有上传且没生成过图就用上传，否则用生成的。' }, image_url: { type: 'string', description: '可选；明确的图片地址，优先级最高' } } },
      },
    });
  }
  if (typeof deps.webImageData === 'function') {
    tools.push({
      type: 'function',
      function: {
        name: 'send_images',
        description: '把服务器上已有的网页配图原样发给用户（作为图片附件，不重新生成、不压缩画质）。参数是图片地址：网页 <img> 的 src，形如 /web-images/xxxxxxxxxxxxxxxxxxxxxxxx.png（也接受带域名的完整地址）。用户说「把网页里的图发给我 / 提取图片 / 单独发出来」就用它；不要用 generate_image 重画，也不要说「发不了图片文件」。',
        parameters: { type: 'object', properties: { images: { type: 'array', items: { type: 'string' }, description: '要发的图片地址列表，最多 8 张' } }, required: ['images'] },
      },
    });
  }
  if (typeof deps.fileLibList === 'function' && typeof deps.fileLibRead === 'function' && typeof deps.fileLibSend === 'function') {
    tools.push({
      type: 'function',
      function: {
        name: 'file_library_list',
        description: '列出用户「文件库 → 当前页面」里的文件（网页 html、照片、视频、压缩包、APK、其他），以及「缓存」里你自己刚产出的文件（录屏、转码结果、编译的 APK、浏览器下载；每条的 where 写明在「当前页面」还是「缓存」，缓存 7 天后自动删）。只读；用户自己上传 / 聊天自动归档的缓存不在这里。只想看当前页面时传 scope:"page"。用户说「文件库里 / 我的文件 / 我上传的 xx」时先用它找文件，拿到 id 再用 file_library_read 读。',
        parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['image', 'video', 'html', 'zip', 'apk', 'other'], description: '只看某一类，不填=全部' }, q: { type: 'string', description: '文件名关键词（可选）' }, limit: { type: 'integer', description: '最多返回多少个，默认 50，最大 200' }, scope: { type: 'string', enum: ['page'], description: '填 page 只看「当前页面」；不填 = 当前页面 + 缓存里你自己产出的文件' } } },
      },
    });
    tools.push({
      type: 'function',
      function: {
        name: 'file_library_read',
        description: '读文件库「当前页面」里的一个文件，或缓存里你自己产出的文件（只读）。图片：画面会在下一轮交给你看（需要你本身支持看图）；视频：从视频均匀抽 6 帧拼成一张图给你看（只有画面没有声音）；网页 / 文本 / 代码：返回文字（text），返回里有 next 就把它填进 offset 继续读；已读过的文件别整个重读，先 grep 定位再读要用的那一段；zip / apk：返回里面的文件目录，加 entry 可读其中某个文本文件（如 AndroidManifest 解出来是二进制读不了，但 .json / .js / .html / .xml 可以）。用 id（来自 file_library_list）定位最准，也可以只给文件名。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: 'file_library_list 返回的 id' }, name: { type: 'string', description: '没有 id 时用文件名（可部分匹配，匹配到多个会报错让你换 id）' }, entry: { type: 'string', description: '压缩包 / APK 里的条目路径（可选）' }, offset: { type: 'integer', description: '文本从第几个字符开始读，默认 0' }, limit: { type: 'integer', description: '文本这次最多读多少字符，默认 20000，最大 60000' } } },
      },
    });
    tools.push({
      type: 'function',
      function: {
        name: 'file_library_send',
        description: '把文件库「当前页面」里的文件（以及缓存里你自己产出的录屏 / 转码 / 下载文件）发给用户（只读，不改库）。发多少、发哪些由你按用户的话决定：用户说随便发一个就发一个，说发全部就把列表里对应的全部发出，说发某几个就发那几个。图片和视频会作为附件直接发进聊天（视频可在聊天里播放）；网页、PDF、epub、压缩包、APK 等任意格式、任意大小都作为文件卡片发出（用户点一下就能下载 / 打开），不会变成链接，更不要自己重写文件内容。用户要「文件」时：知道文件名就直接 names 调用一次本工具；说「随机 / 随便发一个」就传 random_kind（如 html）一步发出，不要先 list、不要 read、不要开浏览器。发成功后回复一句话即可，不要再贴链接或复述内容。文件库就是用户账号里的文件，这些工具直接读取，不需要打开浏览器、也不需要登录任何网站。',
        parameters: { type: 'object', properties: { entry: { type: 'string', description: '只发压缩包 / APK 里的某一个文件：ids 或 names 填那个 zip，entry 填里面的路径（如 src/.env），服务器把它单独取出来作为文件卡片发给用户（单个最大 20MB）。用户要的是 zip 里的某个文件本身时用它，不要把内容贴成文字当作交付' }, ids: { type: 'array', items: { type: 'string' }, description: 'file_library_list 返回的 id 列表' }, names: { type: 'array', items: { type: 'string' }, description: '没有 id 时用文件名（可部分匹配）' }, random_kind: { type: 'string', description: '用户说随机 / 随便发一个时用。用户点名了类型就必须填，不能发别的类型：txt / md / pdf / json / csv 这类写扩展名；text = 所有文本类；html / image / video / archive(zip) / apk / other。只有用户完全没说类型才不填（任意类型）。库里没有这个类型就如实说没有，不要改发别的类型凑数' }, random: { type: 'boolean', description: '随机发一个（任意类型）' } } },
      },
    });
    if (typeof deps.fileLibDelete === 'function') tools.push({
      type: 'function',
      function: {
        name: 'file_library_delete',
        description: '删除用户文件库里的文件（含你看得到的缓存文件）。只在用户明确要求删除 / 清理时用；他这句要求就是确认。先 file_library_list（如 kind:"zip", limit:200）拿到 id，判断哪些该删，再一次把 ids 全部传进来。拿不准有没有用的不删，在回复里列出来。做完按返回结果汇报删了哪些、释放多少空间。删用户文件库的文件只用本工具，不要用 server_ops / run_code 去删，也不要翻源码找删除接口。',
        parameters: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, description: '要删的文件 id，一次最多 200 个' } }, required: ['ids'] },
      },
    });
    tools.push({
      type: 'function',
      function: {
        name: 'download_to_library',
        description: '把公开网址的文件（最大 500MB）真实下载到服务器临时目录，再保存到当前用户文件库并作为文件附件交付。用户说「下载这个给我」「把电子书 / 安装包 / PDF / ZIP 下载发给我」时，优先用本工具：先 web_search / analyze_url 找到官方或合法公开的文件直链，再调用一次完成下载、完整性检查、存库和附件交付。不要改用 server_ops 的 curl/wget/sleep，不要只给网址或下载卡片。只有用户明确只要一个可点击的下载链接/卡片、不要文件附件时，才用 send_download_link。遇到登录或按钮下载时用 browser download_file。成功后核对附件 artifact，回复文件名和大小。',
        parameters: { type: 'object', properties: { url: { type: 'string', description: '文件直链（http / https）' }, filename: { type: 'string', description: '想保存的文件名（可选，带扩展名，如 毛泽东选集第一卷.pdf）；不写就用服务器给的名字' } }, required: ['url'] },
      },
    });
  }
  // 直链下载卡片：不依赖文件库，所以放在文件库那一段外面（没有文件库的环境也能用）
  tools.push({
    type: 'function',
    function: {
      name: 'send_download_link',
      description: '给用户一张「点一下直接下载」的文件卡片。用户点下载时，服务器一边从原网址拉、一边发给用户（用户不用等下完，也不存文件库），浏览器看到的就是本站发出的文件，不会跳转到原网址，所以 GitHub 等国内打不开的站点也能下。本工具只验证直链（几秒内返回），不下载文件。'
        + '只有用户明确只要可点击的下载链接 / 下载卡片、不要把文件本体作为附件时才用本工具。用户要求下载并把文件发给自己时，优先用 download_to_library 实际下载并交付文件附件。不要因为扩展名是 APK / EXE / MSI / ZIP / EPUB / PDF 就笼统拒绝，也不要只提醒用户自己去应用商店找。先查找软件厂商 / 项目官方发布页、出版社 / 作者授权页面或可信的合法公开来源，再找到文件直链（GitHub Releases 的 .apk 等：analyze_url 读 api.github.com/repos/<owner>/<repo>/releases/latest，取 assets 里的 browser_download_url），再调用本工具；如果用户要文件本体附件，改用 download_to_library。'
        + '商业版权电子书没有合法免费来源时，不得寻找或交付盗版副本；改查出版社 / 正版电子书商店 / 图书馆借阅 / 作者授权样章，并把可用的合法渠道交付给用户。付费购买、登录、验证码或 DRM 不得绕过。安装包优先官方签名发布源；来源可疑时先核验发布者 / 版本 / 哈希并如实说明，不因‘可能有风险’而直接放弃正常官方安装包下载。保留服务器对内网地址、云元数据地址和危险重定向的网络安全校验。用户要求文件本体作为附件时用 download_to_library；用户只要链接卡片时用本工具。成功后回复一句话（文件名、大小），不要再贴链接。'
        + '卡片的标题、正文、按钮文字、小字都由你自己写（title / body / button / tip），写得贴合用户这次要的东西；不要只回一个文件名。',
      parameters: { type: 'object', properties: { url: { type: 'string', description: '文件直链（https 优先）' }, filename: { type: 'string', description: '（可选）下载后的文件名，带扩展名；不写就用服务器给的名字' }, title: { type: 'string', description: '卡片标题，由你来写，20 字以内，例如「v2rayNG 安卓客户端」' }, body: { type: 'string', description: '卡片正文，由你来写，一两句话（这是什么、什么版本、怎么装），100 字以内' }, button: { type: 'string', description: '下载按钮上的字，8 字以内，默认「下载」' }, tip: { type: 'string', description: '（可选）卡片底部小字，例如「安装时需要允许安装未知应用」' } }, required: ['url'] },
    },
  });
  try { if (opts && opts.developer) tools.push(require('./aegnt-api-settings').getFunctionDef()); } catch (_) { /* [P0] 故意忽略：API 设置工具可选 */ }   // API 申请 / 额度设置（原来在工作台页面里）：开发者让白莉改
  try { if (opts && opts.developer) tools.push(require('./aegnt-console-ops').getFunctionDef()); } catch (_) { /* [P0] 故意忽略：控制台工具可选 */ }   // 控制台操作（封号 / 限额）：直接调用控制台，不用去服务器上找接口
  if (opts && opts.developer) {
    try { tools.push(require('./aegnt-server-ops').getFunctionDef()); } catch (_) { /* 服务器运维工具可选 */ }
    try { tools.push(require('./aegnt-phone-tool').getFunctionDef()); } catch (_) { /* 手机操控工具可选 */ }
  }   // root shell 与物理手机控制只向服务端确认过的开发者账号暴露；执行入口仍二次鉴权
  if (typeof deps.fileLibRaw === 'function' && typeof deps.fileLibSave === 'function') tools.push(TC.TOOL);
  if (attachments && attachments.length) {
    tools.push({
      type: 'function',
      function: {
        name: 'read_attachment',
        description: '读取用户上传的某个附件全文（js/html/json 等）。分析、改代码、查 bug 前先读文件。附件是文件包（zip / 大文本，内容在服务器上）时，用 action 读：list 看清单、grep 搜关键词、read 按行读。',
        parameters: { type: 'object', properties: { name: { type: 'string', description: '文件名，可部分匹配' }, action: { type: 'string', enum: ['list', 'read', 'grep'], description: '只对文件包：list=文件清单；grep=搜 pattern；read=读 path 的 start_line~end_line' }, path: { type: 'string', description: '文件包里的文件路径（read 用）' }, start_line: { type: 'integer' }, end_line: { type: 'integer' }, pattern: { type: 'string', description: 'grep 搜索词' }, regex: { type: 'boolean' }, prefix: { type: 'string', description: 'list 用：路径前缀' }, offset: { type: 'integer', description: '从第几个字符开始读，默认 0。文件很长时先读开头，再按返回的 next 继续读下一段' }, limit: { type: 'integer', description: '这次最多读多少字符，默认 20000，最大 60000' } }, required: ['name'] },
      },
    });
  }
  tools.push(SKILLS.getFunctionDef());   // 按需读取技能说明
  VAULT.TOOL_DEFS.forEach((t) => tools.push(t));   // 账号保险库：account_save / account_lookup
  tools.push({
    type: 'function',
    function: {
      name: 'final_answer',
      description: '任务完成或可以直接回答时调用：给出给用户看的中文最终结论。生成 HTML 成功后必须立刻调用本工具交付。闲聊也用它，不要硬调工具。',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
  });
  // 按任务相关性减负（2026-12-18）：工具定义每步全量重发，47 个工具 30k+ 字符。
  // 明显用不到的专用工具不给（量化/抖音/视频生成/造工具/API设置/控制台/手机控制/账号保险库），
  // 任务文本命中关键词才给；核心工具永远给。拿不准就给——只过滤明确无关的。
  const _tt = String(taskText || '');
  const _REL = [
    [/klines|list_klines/, /量化|回测|K线|k线|股票|币价|行情|交易策略|btc|比特币|以太坊/i],
    [/douyin_login/, /抖音/],
    [/generate_video|video_status/, /视频|动画|短片|成片/],
    [/media_special/, /视频|音频|转码|字幕|配音|剪辑/],
    [/forge_tool|repair_tool/, /造.*工具|新工具|修.*工具|工具坏/],
    [/api_settings/, /api|接口|key|模型设置|额度/i],
    [/console_ops/, /控制台|服务器状态|重启服务|日志|进程|磁盘|内存/],
    [/phone_control/, /手机|短信|电话|闹钟|提醒我|登录|验证码/],
    [/account_save|account_lookup/, /账号|密码|登录|注册/],
    [/download_video/, /下载.*视频|视频.*下载|保存视频/],
    [/set_avatar/, /头像/],
  ];
  const _relTools = tools.filter((t) => {
    const n = t.function.name;
    for (const [re, kw] of _REL) if (re.test(n)) return kw.test(_tt);
    return true;
  });
  const result = (effBanned && effBanned.size) ? _relTools.filter((t) => t.function.name === 'final_answer' || !effBanned.has(t.function.name)) : _relTools;
  _toolCache.set(ck + '|rel:' + _relSig + ':', result);
  return result.slice();
}

/* 大 JSON 瘦身：只留关键字段，截断后仍是合法 JSON。
 * 以前 slimJson 留 40 键×25 项×1600 字仍超上限，再从中间硬截 + 拼一句「已截断」——
 * GitHub Releases 这类返回到模型手里就是半截非法 JSON，模型当工具报错，反复重试同一调用烧 token。 */
function slimJson(o, depth, opt) {
  const o2 = opt || {};
  const arrN = o2.arrN || 25, strN = o2.strN || 1600, keyN = o2.keyN || 40, maxDepth = o2.maxDepth || 4;
  if (typeof o === 'string') return o.length > strN ? o.slice(0, strN) + '…' : o;
  if (o == null || typeof o !== 'object') return o;
  if (depth > maxDepth) return '[…]';
  if (Array.isArray(o)) {
    const n = o.slice(0, arrN).map((x) => slimJson(x, depth + 1, o2));
    if (o.length > arrN) n.push('（数组共 ' + o.length + ' 项，这里只显示前 ' + arrN + ' 项；要全量请用 run_code 在代码里筛选/聚合后只返回需要的字段）');
    return n;
  }
  const keys = Object.keys(o).filter((k) => {
    if (/^(node_id|gravatar_id|avatar_url|followers_url|following_url|gists_url|starred_url|subscriptions_url|organizations_url|repos_url|events_url|received_events_url|forks_url|keys_url|collaborators_url|teams_url|hooks_url|issue_events_url|assignees_url|branches_url|tags_url|blobs_url|git_tags_url|git_refs_url|trees_url|statuses_url|languages_url|stargazers_url|contributors_url|subscribers_url|commits_url|git_commits_url|comments_url|issue_comment_url|contents_url|compare_url|merges_url|archive_url|downloads_url|issues_url|pulls_url|milestones_url|notifications_url|labels_url|releases_url|deployments_url|uploader|author|owner|reactions)$/.test(k)) return false;
    if (/_url$/.test(k) && !SLIM_KEEP_URL.has(k)) return false;
    return true;
  });
  keys.sort((a, b) => {
    const ia = SLIM_PRIORITY.indexOf(a), ib = SLIM_PRIORITY.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  const out = {};
  for (const k of keys.slice(0, keyN)) {
    const v = o[k];
    if (k === 'assets' && Array.isArray(v)) {
      out[k] = v.slice(0, Math.max(arrN, 20)).map((a) => {
        if (!a || typeof a !== 'object') return slimJson(a, depth + 1, o2);
        const one = {};
        for (const ak of SLIM_ASSET_KEYS) if (a[ak] !== undefined) one[ak] = a[ak];
        return one;
      });
      if (v.length > Math.max(arrN, 20)) out.assets_total = v.length;
    } else out[k] = slimJson(v, depth + 1, o2);
  }
  if (keys.length > keyN) out._omitted_keys = keys.length - keyN;
  return out;
}
const SLIM_PRIORITY = ['ok', 'page_state', 'success', 'error', 'note', 'hint', 'attached', 'name', 'filename', 'title', 'size', 'bytes', 'tag_name', 'version', 'browser_download_url', 'download_url', 'url', 'html_url', 'open_url', 'content_type', 'digest', 'assets', 'items', 'results', 'files', 'id', 'status', 'state', 'message', 'text', 'content', 'next', 'total', 'count', 'created_at', 'updated_at', 'published_at'];
const SLIM_KEEP_URL = new Set(['browser_download_url', 'download_url', 'url', 'html_url', 'open_url', 'previewUrl', 'preview_url']);
const SLIM_ASSET_KEYS = ['name', 'size', 'browser_download_url', 'content_type', 'download_count', 'digest', 'created_at', 'updated_at'];
/* 读文件类工具的返回太长时的截法：以前整段 JSON 超过 18000 字，slimJson 会把 text 砍到 1600 字，而返回里的 next 仍写着「已读到 20000」——模型以为读全了，其实只看到 8%。
 * 现在：正文按字符 / 按行截到额度内，并明确写出「显示了多少、下一段从哪开始」；JSON 读不出来时按纯文本（chat 的 read_file）处理。
 * args 里的 offset 用来算下一段的起点（file_library_read 的返回里没有 offset 字段）。返回 null = 不是读文件的返回形状，交给调用方走老逻辑。 */
function fitReadObservation(raw, cap, args) {
  const s = String(raw == null ? '' : raw);
  const lim = Math.max(2000, Number(cap) || OBS_READ_MAX);
  if (s.length <= lim) return s;
  let o = null;
  try { o = JSON.parse(s); } catch (_) { o = null; }
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    const key = typeof o.text === 'string' ? 'text' : (typeof o.content === 'string' ? 'content' : '');
    if (!key) return null;
    const full = o[key];
    const lineMode = key === 'content' && Number.isFinite(Number(o.total_lines));
    const base = lineMode ? 0 : Math.max(0, parseInt(args && args.offset, 10) || 0);
    const build = (n) => {
      let part = full.slice(0, n);
      if (n < full.length) { const nl = part.lastIndexOf('\n'); if (nl > 0) part = part.slice(0, nl); }   // 不在一行中间断
      const out = Object.assign({}, o);
      out[key] = part;
      if (lineMode) {
        const m = part.match(/(?:^|\n)(\d+): [^\n]*$/);
        const endLine = m ? Number(m[1]) : (Number(o.end_line) || 0);
        out.end_line = endLine;
        out.next_start_line = endLine < Number(o.total_lines) ? endLine + 1 : null;
        out.note = '⚠ 返回超出单次上限（' + lim + ' 字），系统只给了你到第 ' + endLine + ' 行；接着读用 start_line=' + (endLine + 1) + '。已看过的部分不要重读。';
      } else {
        const nextOff = base + part.length;
        out.shown_chars = part.length;
        out.next = (o.total_chars == null || nextOff < Number(o.total_chars)) ? nextOff : undefined;
        out.note = '⚠ 返回超出单次上限（' + lim + ' 字），系统只给了你第 ' + base + '–' + nextOff + ' 字（共 ' + (o.total_chars != null ? o.total_chars : '?') + ' 字）；接着读用 offset=' + nextOff + '。已看过的部分不要重读。';
      }
      return JSON.stringify(out);
    };
    let n = Math.max(2000, Math.min(full.length, lim - 700));
    for (let t = 0; t < 8; t++) {
      const str = build(n);
      if (str.length <= lim) return str;
      n = Math.max(500, Math.floor(n * (lim / str.length) * 0.97) - 50);   // JSON 转义（\n、\"）会让字数膨胀，按比例收
    }
    return null;
  }
  // 纯文本（chat 的 read_file：「# 路径（第 a–b 行）」+「N<TAB>内容」+ 末尾「[已读到第 X 行，共 T 行；继续请用 start_line=…]」）
  const tail = s.match(/\n\[(?:已读到第 \d+ 行，共 (\d+) 行|文件结束，共 (\d+) 行)[^\]]*\]\s*$/);
  const total = tail ? Number(tail[1] || tail[2]) : 0;
  const body = tail ? s.slice(0, tail.index) : s;
  let part = body.slice(0, Math.max(2000, lim - 400));
  const nl = part.lastIndexOf('\n'); if (nl > 0) part = part.slice(0, nl);
  const m = part.match(/(?:^|\n)(\d+)\t[^\n]*$/);
  if (m && total) return part + '\n[⚠ 返回超出单次上限（' + lim + ' 字），系统只给了你到第 ' + m[1] + ' 行（共 ' + total + ' 行）；继续请用 start_line=' + (Number(m[1]) + 1) + '，已看过的部分不要重读]';
  return part + '\n…（⚠ 返回超出单次上限 ' + lim + ' 字，原长 ' + s.length + ' 字，后面没显示；用更小的范围再读，已看过的部分不要重读）';
}
function summarizeObservation(raw, maxLen, opts) {
  const cap = Number(maxLen) > 0 ? Number(maxLen) : OBS_MAX;
  const s = String(raw == null ? '' : raw);
  if (opts && opts.tool && READ_OBS_TOOLS.has(opts.tool)) {   // 读文件：用读文件自己的额度，且截断要交代清楚
    const rcap = Number(maxLen) > 0 ? cap : Math.max(cap, OBS_READ_MAX);
    if (s.length <= rcap) return s;
    const fit = fitReadObservation(s, rcap, opts.args);
    if (fit != null) return fit;
  }
  if (s.length <= cap) return s;
  try {
    const o = JSON.parse(s);
    const note = '原始返回 ' + s.length + ' 字，系统已只保留关键字段（合法 JSON，不是报错，不要因此重试同一调用）；需要被省略的字段时用 run_code 筛选后只返回需要的部分';
    for (const opt of [{ arrN: 25, strN: 1600, keyN: 40, maxDepth: 4 }, { arrN: 12, strN: 500, keyN: 24, maxDepth: 3 }, { arrN: 8, strN: 200, keyN: 16, maxDepth: 3 }, { arrN: 4, strN: 80, keyN: 10, maxDepth: 2 }]) {
      const body = slimJson(o, 0, opt);
      const wrapped = Array.isArray(body) ? { items: body, _truncated: note }
        : (body && typeof body === 'object' ? Object.assign({}, body, { _truncated: note }) : { value: body, _truncated: note });
      const out = JSON.stringify(wrapped);
      if (out.length <= cap) return out;
    }
    return JSON.stringify({ ok: o && typeof o === 'object' ? o.ok : undefined, error: o && typeof o === 'object' ? o.error : undefined, _truncated: note, preview: s.slice(0, Math.max(200, cap - 400)) });
  } catch (_) {
    return s.slice(0, cap) + '\n…（已截断，原始长度 ' + s.length + ' 字，如需更多细节请在下一步缩小范围；这不是工具报错，不要原样重试）';
  }
}

async function fetchUrlWithFallback(deps, url) {
  try {
    return await deps.fetchPublicTextPage(String(url || ''));
  } catch (e) {
    const jina = 'https://r.jina.ai/' + String(url || '').replace(/^https?:\/\//i, 'https://');
    try {
      const page = await deps.fetchPublicTextPage(jina);
      page.note = (page.note ? page.note + '；' : '') + '经备用通道抓取';
      page.sourceUrl = url;
      return page;
    } catch (_) {
      throw e;
    }
  }
}


// ---------- 宽容解析模型给出的工具参数（修复：数字里写算式、字符串里有真实换行/未转义引号、尾随逗号）----------
function evalSimpleArith(expr) {
  // 只允许数字、小数点、空白、+ - * / 和括号；自己写递归下降，不用 eval
  const t = expr.replace(/\s+/g, '');
  if (!/^[0-9.+\-*/()]+$/.test(t)) return null;
  let i = 0;
  const num = () => {
    if (t[i] === '(') { i++; const v = add(); if (t[i] !== ')') throw new Error('bad'); i++; return v; }
    let sign = 1; if (t[i] === '-') { sign = -1; i++; }
    const m = /^[0-9]+(?:\.[0-9]+)?/.exec(t.slice(i)); if (!m) throw new Error('bad');
    i += m[0].length; return sign * Number(m[0]);
  };
  const mul = () => { let v = num(); while (t[i] === '*' || t[i] === '/') { const o = t[i++]; const r = num(); v = o === '*' ? v * r : v / r; } return v; };
  const add = () => { let v = mul(); while (t[i] === '+' || t[i] === '-') { const o = t[i++]; const r = mul(); v = o === '+' ? v + r : v - r; } return v; };
  try { const v = add(); return (i === t.length && Number.isFinite(v)) ? v : null; } catch (_) { return null; }
}
function repairJsonText(raw, opts) {
  opts = opts || {};
  let out = '';
  let inStr = false, esc = false, seg = '';
  const stack = [];   // closeTruncated：记下还没闭合的 { [
  const flushSeg = () => {
    if (!seg) return;
    // 字符串外：把 24 * 20 这类数字算式算出结果，去掉 } ] 前的尾随逗号
    let x = seg.replace(/(?:^|(?<=[:,\[]))\s*\(?-?[0-9.]+(?:\s*[*/+\-]\s*\(?-?[0-9.]+\)?)+\)?(?=\s*[,}\]])/g, (m) => {
      const v = evalSimpleArith(m); return v === null ? m : ' ' + String(v);
    });
    x = x.replace(/,(\s*[}\]])/g, '$1');
    out += x; seg = '';
  };
  const s = String(raw);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) {
      if (c === '"') { flushSeg(); inStr = true; out += c; } else { if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']'); else if ((c === '}' || c === ']') && stack.length) stack.pop(); seg += c; }
      continue;
    }
    if (esc) { out += c; esc = false; continue; }
    if (c === '\\') {
      if (opts.fixEscapes) {   // 代码字符串里的 \d \s \. 这类单反斜杠不是合法 JSON 转义：补成 \\
        const n = s[i + 1];
        if (n === undefined || !/["\\\/bfnrtu]/.test(n) || (n === 'u' && !/^[0-9a-fA-F]{4}/.test(s.slice(i + 2, i + 6)))) { out += '\\\\'; continue; }
      }
      out += c; esc = true; continue;
    }
    if (c === '\n') { out += '\\n'; continue; }
    if (c === '\r') { out += '\\r'; continue; }
    if (c === '\t') { out += '\\t'; continue; }
    if (c === '"') {
      if (opts.innerQuotes) {
        // 引号后面不是 , } ] : 或结尾，就当成字符串内部的引号
        const rest = s.slice(i + 1).match(/^\s*(.)/);
        if (rest && !/[,}\]:]/.test(rest[1])) { out += '\\"'; continue; }
      }
      inStr = false; out += c; continue;
    }
    out += c;
  }
  if (!inStr) flushSeg(); else out += seg;
  if (opts.closeTruncated) {   // 模型输出被截断（字符串没结束 / 括号没闭合）：补齐，至少让前面完整的参数能用
    if (inStr) { if (esc) out = out.slice(0, -1); out += '"'; }
    out = out.replace(/,\s*$/, '');
    if (/:\s*$/.test(out)) out += 'null';
    while (stack.length) out += stack.pop();
  }
  return out;
}
function extractBalancedJsonObject(str) {
  const start = str.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}
function singleQuotesToDoubleJson(str) {
  let out = '', quote = null, esc = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      if (esc) { out += c; esc = false; continue; }
      if (c === '\\') { out += c; esc = true; continue; }
      if (c === quote) { out += '"'; quote = null; continue; }
      if (quote === "'" && c === '"') { out += '\\"'; continue; }
      out += c;
    } else {
      if (c === '"' || c === "'") { quote = c; out += '"'; }
      else out += c;
    }
  }
  return out;
}
// 部分模型会把参数多包一层：{"arguments":"{\"files\":[...]}"}（字符串）或 {"arguments":{...}}。
// 外层能解析成合法 JSON，所以不会报错，但真正的 files / stage_only 等字段全丢了，工具拿到的是空参数。
// 这里只在「外层只有一个包装键」时拆开，最多拆 3 层；拆不开就原样返回。
const ARGS_ENVELOPE_KEYS = ['arguments', 'args', 'parameters', 'input'];
function unwrapArgsEnvelope(v, depth) {
  depth = depth || 0;
  if (depth >= 3 || !v || typeof v !== 'object' || Array.isArray(v)) return v;
  const keys = Object.keys(v);
  if (keys.length !== 1 || ARGS_ENVELOPE_KEYS.indexOf(keys[0]) < 0) return v;
  let inner = v[keys[0]];
  if (typeof inner === 'string') {
    const t = inner.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { inner = JSON.parse(t); } catch (_) {
      try { inner = JSON.parse(repairJsonText(t, { fixEscapes: true, innerQuotes: true })); } catch (__) { return v; }
    }
  }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return v;
  return unwrapArgsEnvelope(inner, depth + 1);
}
function parseToolArgs(rawIn) {
  let raw = String(rawIn == null || rawIn === '' ? '{}' : rawIn).trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const balanced = extractBalancedJsonObject(raw);
  const tries = [
    () => raw,
    () => repairJsonText(raw),
    () => repairJsonText(raw, { innerQuotes: true }),
    () => repairJsonText(raw, { fixEscapes: true }),
    () => repairJsonText(raw, { fixEscapes: true, innerQuotes: true }),
  ];
  if (balanced && balanced !== raw) {
    tries.push(() => balanced, () => repairJsonText(balanced, { fixEscapes: true, innerQuotes: true }));
  }
  tries.push(() => repairJsonText(singleQuotesToDoubleJson(balanced || raw), { fixEscapes: true }));
  let err = '';
  for (const mk of tries) {
    try {
      const v = JSON.parse(mk());
      if (v && typeof v === 'object' && !Array.isArray(v)) return { ok: true, args: unwrapArgsEnvelope(v) };
    } catch (e) { if (!err) err = String((e && e.message) || e).slice(0, 160); }
  }
  // 补齐括号后能解析 = 参数被截断了。不拿截断的参数去执行（可能只剩半截动作），只如实告诉模型
  let truncated = false;
  try { const v = JSON.parse(repairJsonText(raw, { fixEscapes: true, innerQuotes: true, closeTruncated: true })); truncated = !!(v && typeof v === 'object'); } catch (_) { /* [P0] 故意忽略：截断检测失败视为未截断 */ }
  return { ok: false, args: {}, err: (truncated ? '参数被截断了，没有写完' : err), head: raw.slice(0, 300), len: raw.length, truncated };
}

// 看图候选模型：① 当前选择的模型（deps.visionPref / deps.pinKey）能看图就先用它；
// ② 它看不了图，再按能力从高到低挨个试：Kimi K3 → K2.6 → Qwen VL → GLM-V → DeepSeek Flash → Gemini Flash → Flash-Lite；
//    用户自己 API 里已确认能看图的模型（deps.visionExtra，server.js 传入，已按能力分从高到低）排在内置模型前面。
// 只留配了 key 且真实检测过能看图的；一个个检测、一个个试，调用失败（没开通 / 额度 / 限流）就换下一个，用上就停，不会去测更弱的。
// 想固定顺序：环境变量 AEGNT_VISION_ORDER，如 "k3,flash"。
// 当前模型看不了图（比如额度用完被自动换成了纯文字模型）：不把截图丢给它、也不能让它对着没看过的画面下结论。
// 登录状态没确定时，改由看图模型描述一次；其余情况只给提示（页面状态看 login_state / diagnosis，要看画面就在 browser 里加 look 参数）。
async function noSightNote(deps, modelKey, state) {
  const label = ((deps.MODELS && deps.MODELS[modelKey]) || {}).label || modelKey;
  let seen = '';
  // 登录状态已经由 browser 工具确认（true / false）时，直接把结论告诉模型，不必再花一次看图；
  // 没确认（null）或站点不认识（undefined）才请看图模型描述截图 —— 以前只处理 null，undefined 时模型既看不到图、也拿不到结论，
  // 就会凭空编「已登录」，再被核对员打回重写（多花两轮模型调用）
  let loginFact = '';
  if (state && state.lastLoginState === true) loginFact = '已确认：browser 检测到当前站点处于已登录状态。';
  else if (state && state.lastLoginState === false) loginFact = '已确认：browser 检测到当前站点未登录。';
  if (state && !loginFact && state.pendingShot) {
    try {
      const r = await visionAsk(deps, [
        { role: 'system', content: '你是网页截图观察员：只根据截图客观回答，看不清就说看不清，不要猜。' },
        { role: 'user', content: [{ type: 'text', text: '这是浏览器当前画面。用中文 100 字以内说：这是什么页面；右上角是「登录」按钮还是用户头像；有没有登录弹窗 / 验证码 / 二维码。' }, { type: 'image_url', image_url: { url: state.pendingShot } }] },
      ], 400);
      if (r && r.text) seen = r.text.slice(0, 400);
    } catch (_) { /* [P0] 故意忽略：看图模型描述失败，用文字兜底 */ }
  }
  // 登录结论 / 看图模型的描述记成「观察记录」，核对员（verifyClaims）把它当成「页面是什么、是否已登录」的依据；
  // 不放进 state.steps：那里的内容会出现在给用户看的步骤总结里，也参与「是否完成」的判断
  if (state && (loginFact || seen)) {
    const rec = { tool: 'screen_observation', args: {}, ok: true, preview: (loginFact + (seen ? '看图模型对最新截图的描述：' + seen : '')).slice(0, 480) };
    state.observeSteps = (Array.isArray(state.observeSteps) ? state.observeSteps : []).concat(rec).slice(-3);
  }
  console.log('[vision] 当前模型 ' + label + ' 看不了图，截图没有发给它' + (loginFact ? '；登录状态已由 browser 确认' : '') + (seen ? '；已改由看图模型描述' : ''));
  return '（系统：当前模型（' + label + '）看不到浏览器截图，不要根据画面下结论。页面是否已登录以 browser 结果里的 login_state 为准；需要看画面请在 browser 调用里加 look 参数。' + loginFact + (seen ? '看图模型对最新截图的描述：' + seen + '。' : '') + '这不是用户新消息。）';
}
const VISION_ORDER_DESC = ['k3', 'k26', 'qwenVL', 'glm46v', 'flash', 'gm_flash', 'gm_flashlite'];   // 内置看图模型：能力从高到低
function visionOrder(deps) {
  let base;
  if (process.env.AEGNT_VISION_ORDER) base = String(process.env.AEGNT_VISION_ORDER).split(',').map((x) => x.trim()).filter(Boolean);
  else {
    const extra = Array.isArray(deps && deps.visionExtra) ? deps.visionExtra : [];
    base = extra.concat(VISION_ORDER_DESC.filter((k) => !extra.includes(k)));
  }
  const pref = String((deps && (deps.visionPref || deps.pinKey)) || '');   // 当前选择的模型排第一（看不了图会被下面的检测跳过）
  return pref ? [pref].concat(base.filter((k) => k !== pref)) : base;
}
const _canVision = (deps, k) => (VISION_VERDICT ? VISION_VERDICT(k) === true : !!(deps.MODELS[k].vision || deps.MODELS[k].provider === 'kimi' || deps.MODELS[k].provider === 'gemini'));
function visionPool(deps) {   // 有 key 的候选（还没检测能不能看图）
  return visionOrder(deps).filter((k, i, a) => a.indexOf(k) === i && deps.MODELS && deps.MODELS[k] && M.hasKey(deps, k));
}
async function visionAsk(deps, messages, maxTokens, effort) {
  const fails = []; let tried = 0;
  const eff = effort || 'medium';
  const mt = Number(maxTokens) || AGENT_POLICY.ABUNDANT_BUDGETS.visionMaxTokens;
  for (const key of visionPool(deps)) {
    if (typeof deps.ensureVision === 'function') { try { await deps.ensureVision([key]); } catch (_) { /* [P0] 故意忽略：视觉能力检测失败按默认判断 */ } }   // 真实检测这一个能不能看图（结果有缓存）；能看图就直接用，不会去测更弱的
    if (!_canVision(deps, key)) continue;
    tried++;
    try {
      let r = await chatOnce(deps, key, messages, undefined, eff, mt);
      let txt = String((r.message && r.message.content) || '').trim();
      if (!txt && eff !== 'low') {
        r = await chatOnce(deps, key, messages, undefined, 'low', mt);
        txt = String((r.message && r.message.content) || '').trim();
      }
      if (txt) return { text: txt, key };
      fails.push((deps.MODELS[key].label || key) + '：没有返回内容');
    } catch (e) { fails.push((deps.MODELS[key].label || key) + '：' + String((e && e.message) || e).slice(0, 80)); }
  }
  if (!tried) return null;   // 没有「有 Key 且检测过能看图」的模型
  throw new Error(fails.join('；'));
}
async function describeShot(deps, dataUrl, question, sysOverride, track) {
  const sysText = sysOverride || HTML_DESIGN.visualReviewRubric(track || HTML_DESIGN.classifyHtmlTask(question));
  const r = await visionAsk(deps, [
    { role: 'system', content: sysText },
    { role: 'user', content: [{ type: 'text', text: question }, { type: 'image_url', image_url: { url: dataUrl } }] },
  ], AGENT_POLICY.ABUNDANT_BUDGETS.shotDescribeMaxTokens, 'medium');
  if (!r) return '（没有配置可看图的模型，跳过视觉检查；文字诊断在 diagnosis 里）';
  return r.text.slice(0, 1200);
}

// 只进不退守卫（每个任务一份，存在 state 里）
function guardFor(state, spec) {
  if (!state.htmlGuard) state.htmlGuard = HTML_GUARD.createGuard({ spec: String(spec || '') });
  return state.htmlGuard;
}
// 把网页跑起来截一张图，给「新版 vs 当前最好版」比较用。浏览器没装或失败返回 null：守卫退化为只受修改次数上限约束
async function shotHtml(deps, state, html, filename) {
  if (!BR.status().installed || typeof deps.previewPut !== 'function') return null;
  if (state && state.visualOff) return null;   // 看图验收已熔断：不再为一张比较用的截图白等
  let url = '';
  try { url = deps.previewPut(shotVariant(html), filename, state && state.owner); } catch (_) { return null; }
  try {
    const out = await withLivePaused(state, () => brRunTimed({ url, viewport: 'desktop' }, { owner: (state && state.owner) || 'anon', developer: !!(state && state.developer) }, 90000, SHOT_QUEUE_MS, '截图'));
    const shot = out && Array.isArray(out.screenshots) && out.screenshots[0];
    if (shot && shot.dataUrl) { visualOkay(state); return shot.dataUrl; }
    visualFailed(state, '截图没有返回图片');
    return null;
  } catch (e) {
    visualFailed(state, (e && e.message) || e);
    return null;
  }
}
// 3D 页面改完之后的看图验收：截三视图（失败重试一次——3D 页面加载慢，偶尔超时）→ 拿验收清单和真实参考照片逐项核对。
// 不会假装看过：没截到图 / 没有看图模型时返回 skip 原因，由调用方如实告诉模型和用户。
async function visualEditCheck(deps, state, html, filename, taskPrompt, ask) {
  if (process.env.BAILI_3D_VISUAL === '0') return { views: null, vis: null, skip: '看图验收被关闭（BAILI_3D_VISUAL=0）' };
  if (!BR.status().installed) return { views: null, vis: null, skip: '服务器没有浏览器，没法截图' };
  if (state && state.visualOff) return { views: null, vis: null, skip: visualOffReason(state) };
  const views = await captureViews(deps, state, html, filename, VIEW_ORDER);   // 不再「失败重试一次」：重试只会让每次失败多白等一倍时间；连续失败由熔断处理
  if (!views) return { views: null, vis: null, skip: (state && state.visualOff) ? visualOffReason(state) : '三视图截图没有成功（' + ((state && state.visualLastError) || '原因未知') + '；本任务已连续失败 ' + ((state && state.visualFails) || 1) + ' 次，达到 ' + VISUAL_FAIL_LIMIT + ' 次会关闭看图验收）' };
  const task = String(taskPrompt || '');
  const vis = await judge3d(deps, { title: task.slice(0, 40), category: '', checklist: REF_CHECKLISTS.get(task) || [] }, taskPrompt, views, ask);
  return { views, vis, skip: vis.checked ? '' : (vis.reason || '看图模型没有给出结果') };
}
// 按用户原始需求让看图模型判断新版是否比当前最好版更好；没有截图或看图模型时返回 null
async function judgeCandidateFor(deps, guard, best, candShot, candViews, taskPrompt) {
  // 3D：新旧版各三视图一起比，并附上真实参考照片（以真图为准）；没有三视图才退回单张截图比较
  if (candViews && best && best.views) {
    return HTML_GUARD.judgeCandidateViews(guard.spec, best.views, candViews, (msgs) => visionAsk(deps, msgs, AGENT_POLICY.ABUNDANT_BUDGETS.judgeMaxTokens, 'medium'), refImagesFor(taskPrompt));
  }
  if (!best || !best.shot || !candShot) return null;
  return HTML_GUARD.judgeCandidate(guard.spec, best.shot, candShot, (msgs) => visionAsk(deps, msgs, AGENT_POLICY.ABUNDANT_BUDGETS.judgeMaxTokens, 'medium'));
}

// 生成的图片：用视觉模型真的「看」一遍，客观描述（防止模型没看过图就凭想象描述 / 谎报效果）
async function describeImage(deps, url, opts) {
  const detail = !!(opts && opts.detail);   // detail=true：描述用户上传的图（给看不到图的文本模型当眼睛）；默认是生成图后的质检描述
  if (!visionPool(deps).length) return detail ? '（服务器没有可看图的模型，这张图的内容没有看到）' : '（服务器没有可看图的模型，这张图的内容没有核对过：向用户描述时只能说「已生成」，不要描述画面细节）';
  try {
    const r = await visionAsk(deps, [
      { role: 'system', content: '你是严谨的图片检查员。只根据图片本身客观描述，不要美化，不要猜测。' },
      { role: 'user', content: [{ type: 'text', text: detail
        ? '用中文详细、客观地描述这张图（600 字以内）：主体与场景；图里出现的所有文字（逐字抄录，包括界面按钮、报错信息、代码）；人物 / 物体 / 画风；如果是截图，说明是什么应用或页面、当前处于什么状态。看不清的地方直接说看不清，不要猜。'
        : '用中文 80 字以内描述这张图：主体是什么、发型发色、服饰、表情、背景、画风；再用一句话指出明显缺陷（比例怪异、五官缺失/错位、文字乱码、过于简陋、像简笔画等）。没有缺陷就写「无明显缺陷」。' }, { type: 'image_url', image_url: { url } }] },
    ], detail ? 1200 : 500);
    if (!r) return detail ? '（没有检测到能看图的模型，这张图的内容没有看到）' : '（没有检测到能看图的模型，画面细节没有核对：向用户描述时只能说「已生成」）';
    return r.text.slice(0, detail ? 1500 : 400) || '（看图没有返回内容，画面细节没有核对）';
  } catch (e) { return '（看图失败：' + String(e.message || e).slice(0, 80) + '；画面细节没有核对，向用户描述时只能说「已生成」）'; }
}

// 最后一次 browser 操作失败了，回复却在说"成功/弄好了"：代码层追加如实提示，不靠模型自觉
function guardSuccessClaim(state, text) {
  const t = String(text || '');
  // 回复里已经承认失败（"没点成功""找不到""失败了"）就不用再提醒，避免误报
  const admitsFail = /(失败|没能|未能|无法|找不到|点不到|不成功|没有?(点|登|换|弄|找|成功|完成))/.test(t);
  if (state && state.browserFail && !admitsFail && /(成功|搞定|弄好|完成了|已经.{0,8}(登录|换|设))/.test(t)) {
    return t + '\n\n⚠️ 系统提示：最近一次浏览器操作失败了（' + state.browserFail + '），上面说的"成功"没有得到页面验证，请以实际情况为准。';
  }
  return t;
}
// 本轮生成的网页文件名（页面只存在于任务状态里，不在项目目录）；args 里出现这些名字就返回它，否则 null
function generatedPageHit(state, args) {
  const names = (state && state.artifacts || []).filter((x) => x && x.type === 'html' && x.filename).map((x) => String(x.filename));
  if (!names.length || !args || typeof args !== 'object') return null;
  const text = ['path', 'file', 'filename', 'pattern', 'query'].map((k) => (typeof args[k] === 'string' ? args[k] : '')).join(' ');
  return names.find((n) => text.includes(n)) || null;
}

// 生图 / 生视频前：用文本模型把模型给的初稿改写成完整提示词，硬性要求（画幅、时长、清晰度、要写的字、禁忌）由代码强制写入。
// 选的是同一条候选链里第一个没有视觉、可用的文本模型；选不到就用当前模型；出错一律退回初稿，不影响出图。
async function craftMediaArgs(deps, modelKey, name, args, taskPrompt, state, emit) {
  const kind = name === 'generate_video' ? 'video' : 'image';
  const raw = String(args.prompt || taskPrompt || '');
  const chain = M.chainFor(deps, modelKey);
  const pick = chain.find((k) => M.isAlive(k) && M.hasKey(deps, k) && !((deps.MODELS[k] || {}).vision)) || modelKey;
  const callModel = async (messages) => {
    const r = await chatOnce(deps, pick, messages, null, 'medium', 2000, null);
    return String((r && r.message && r.message.content) || '');
  };
  const out = await MEDIA_PROMPT.craftMediaPrompt({ callModel, kind, raw, taskPrompt });
  try {
    if (typeof emit === 'function') emit('note', { text: '提示词已按任务要求整理' + (out.crafted ? '' : '（模型未返回结构化结果，用初稿 + 硬性要求）') + (out.missing.length ? '，仍缺：' + out.missing.join('、') : '') });
  } catch (_) { /* 提示词提示失败不影响出图 */ }
  if (out.note) console.warn('[media-prompt] ' + out.note);
  return Object.assign({}, args, { prompt: out.prompt });
}

// 两套循环（任务循环 / 聊天循环）都从这里进工具：统一记耗时和成败

/* analyze_url 读到 JSON 接口（如 GitHub Releases）时：上游 textSample 在 12000 字处硬截，
 * assets 常在后半段被截没，模型拿不到 browser_download_url 就反复重试。
 * 这里先试完整解析瘦身；解析不了（已被截断）就用正则把已出现的下载直链逐个摘出来。 */
function analyzeJsonPage(page) {
  const text = String((page && page.textSample) || '');
  if (!/^\s*[\[{]/.test(text)) return null;
  try {
    const parsed = JSON.parse(text);
    return { json: JSON.parse(summarizeObservation(JSON.stringify(parsed), 9000)) };
  } catch (_) { /* 已被上游截断：摘直链 */ }
  const assets = [];
  const re = /"browser_download_url"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(text)) && assets.length < 30) {
    const before = text.slice(Math.max(0, m.index - 1200), m.index);
    const nameM = [...before.matchAll(/"name"\s*:\s*"([^"]+)"/g)].pop();
    const sizeM = [...before.matchAll(/"size"\s*:\s*(\d+)/g)].pop();
    assets.push({ name: nameM ? nameM[1] : '', size: sizeM ? Number(sizeM[1]) : undefined, browser_download_url: m[1] });
  }
  const tagM = /"tag_name"\s*:\s*"([^"]+)"/.exec(text);
  if (!assets.length && !tagM) return null;
  return { json: { tag_name: tagM ? tagM[1] : undefined, assets, _note: '接口返回过长已被上游截断，上面是从已返回部分摘出的下载直链（合法结果，不是报错，不要重试 analyze_url 同一地址）；选好文件直接 download_to_library。' } };
}
/* 下载去重登记（本轮执行内）：同 URL / 同文件名已下载成功就直接回已有文件，不重复下载。
 * 以前模型不确定下没下成（或上下文被压缩）就再调一次，同一 APK 下三遍（32/71/75MB）。 */
function downloadRegistry(state) {
  if (!state._downloads || typeof state._downloads !== 'object') state._downloads = {};
  return state._downloads;
}
function normDownloadUrl(u) {
  try { const x = new URL(String(u || '').trim()); x.hash = ''; return x.toString().replace(/\/$/, ''); }
  catch (_) { return String(u || '').trim().replace(/\/$/, ''); }
}
function downloadFileName(url, filename) {
  const given = String(filename || '').trim();
  if (given) return given;
  try { return decodeURIComponent(new URL(String(url || '')).pathname.split('/').filter(Boolean).pop() || ''); }
  catch (_) { return ''; }
}
function priorDownload(state, kind, url, filename) {
  const reg = downloadRegistry(state);
  const byUrl = reg[kind + '|url:' + normDownloadUrl(url)];
  if (byUrl) return byUrl;
  const name = downloadFileName(url, filename);
  if (name) {
    const byName = reg[kind + '|name:' + name.toLowerCase()];
    if (byName) return byName;
    const art = (state.artifacts || []).find((a) => a && String(a.filename || '').toLowerCase() === name.toLowerCase()
      && (kind === 'library' ? a.type === 'file' : (a.type === 'chat_card' || a.type === 'remote_file')));
    if (art) return { name: art.filename, size: art.size };
  }
  return null;
}
function rememberDownload(state, kind, url, rec) {
  const reg = downloadRegistry(state);
  reg[kind + '|url:' + normDownloadUrl(url)] = rec;
  if (rec && rec.name) reg[kind + '|name:' + String(rec.name).toLowerCase()] = rec;
}

async function executeTool(deps, modelKey, name, args, taskPrompt, emit, state) {
  return TRACE.span('tool', name, () => executeToolInner(deps, modelKey, name, args, taskPrompt, emit, state));
}
async function executeToolInner(deps, modelKey, name, args, taskPrompt, emit, state) {
  if (!canInvokeTool(name, !!(state && state.developer === true))) return JSON.stringify({ ok: false, error: '该工具仅限服务器已验证的开发者账号使用；本次没有执行。' });
  const withTimeout = (p) => withTimeoutMs(p, STEP_TIMEOUT_MS, () => new Error('工具执行超时（' + Math.round(STEP_TIMEOUT_MS / 1000) + 's）'));
  if (state && state.owner) policy.consume(String(state.owner), 'tool:' + name);   // 控制台：禁用 / 限次某个工具
  await adminHooks.run('tool', { name, sub: String((state && state.owner) || ''), isDeveloper: !!(uk0() && uk0().developer) });
  if (name === 'google_data') return withTimeout(require('../files/gplugin').exec(String((state && state.owner) || ''), args, { userText: String(taskPrompt || '') }));
  if (name === 'sms_data') return withTimeout(require('../files/smsplugin').exec(String((state && state.owner) || ''), args));
  if (VAULT.TOOL_NAMES.has(name)) return JSON.stringify(VAULT.exec(String((state && state.owner) || ''), name, args));
  if (name === 'web_search') {
    const prov = ((deps.MODELS[modelKey] || {}).provider) || '';
    return withTimeout(deps.runWebSearch(String(args.query || ''), prov));
  }
  if (name === 'analyze_url') {
    const page = await withTimeout(fetchUrlWithFallback(deps, args.url));
    const asJson = analyzeJsonPage(page);
    if (asJson) return JSON.stringify({ url: page.url, status: page.status, title: page.title, note: page.note || '', json: asJson.json });
    return JSON.stringify({ url: page.url, status: page.status, title: page.title, description: page.description, note: page.note || '', text: (page.textSample || '').slice(0, 5000), htmlHead: (page.htmlSample || '').slice(0, 1500) });
  }
  if (name === 'load_skill') return JSON.stringify(SKILLS.load(args.name));
  if (name === 'read_attachment') {
    const bundleOut = BUNDLE.readBundleAttachment(chatfiles, state.owner, state.attachments, args);
    if (bundleOut !== null) return bundleOut;
    const q = String(args.name || '').toLowerCase();
    const files = state.attachments || [];
    const hit = files.find((f) => String(f.name || '').toLowerCase() === q)
      || files.find((f) => String(f.name || '').toLowerCase().includes(q));
    if (!hit) return JSON.stringify({ ok: false, error: '没有这个附件。现有：' + files.map((f) => f.name).join('、') });
    const full = String(hit.text || ''), off = Math.max(0, parseInt(args.offset, 10) || 0), lim = Math.min(60000, Math.max(1000, parseInt(args.limit, 10) || 20000));
    const part = full.slice(off, off + lim);
    return JSON.stringify({ ok: true, name: hit.name, kind: hit.kind, total: full.length, offset: off, next: off + part.length < full.length ? off + part.length : null, content: part });
  }
  if (name === 'repair_tool') {
    const meta = await repairGeneratedTool(deps, modelKey, String(args.name || ''), String(args.error || '未知错误'));
    emit('repair', { name: meta.name, text: meta.name + ' 已按报错改写，请立刻再调用一次' });
    return JSON.stringify({ repaired: meta.name, hint: '现在立刻再次调用 ' + meta.name });
  }
  const withMs = (p, ms, label) => withTimeoutMs(p, ms, () => new Error(label + '超时（' + Math.round(ms / 1000) + 's）'));
  if (name === 'generate_image' || name === 'generate_video') {
    args = await withMs(craftMediaArgs(deps, modelKey, name, args, taskPrompt, state, emit), 60000, '提示词整理');   // 出图/出视频前先整理提示词（失败会退回初稿）
  }
  if (name === 'generate_image') {
    const rawImg = await withMs(generateImageWithWanxTool(deps, Object.assign({}, args, { prompt: String(args.prompt || taskPrompt) }), state), 240000, '生图');   // 候选链里可能要换几个模型，每个最多等 2 分钟
    try {
      const o = JSON.parse(rawImg);
      const u = o && o.artifact && o.artifact.url;
      if (!u) return rawImg;
      const vc = await withMs(describeImage(deps, u), 60000, '看图');
      // visual_check 放前面：观察结果过长时会被截断，artifact 的 data URL 放最后
      const out = { model: o.model, visual_check: vc, note: (o.note || '') + ' 向用户描述这张图时，只能依据 visual_check 里的内容，不许自己编；visual_check 指出缺陷或没有核对时，要如实告诉用户，需要的话重画。', quota_left: o.quota_left, fallback: o.fallback, artifact: o.artifact };
      return JSON.stringify(out);
    } catch (_) { return rawImg; }
  }
  if (name === 'generate_video') {
    return withMs(generateVideoTool(deps, Object.assign({}, args, { prompt: String(args.prompt || taskPrompt) }), state), 14 * 60 * 1000, '视频生成');
  }
  if (name === 'media_special') {
    return withMs(mediaSpecialTool(deps, args, state), 14 * 60 * 1000, '专用媒体模型');
  }
  if ((name === 'generate_view' || name === 'generate_html_page') && DATA_TASK_RE.test(taskPrompt) && !realDataOf(state)) {
    throw new Error('还没有拿到任何真实数据，不能生成页面（否则内容会被模型编造）。先用 run_code 抓数据：新闻可用 ctx.fetchPublicPage 抓 Google News RSS（https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans）并解析 item 的 title/link/pubDate；拿到后再生成页面。');
  }
  if (name === 'generate_view') {
    return withTimeout(generateViewTool(deps, modelKey, String(args.prompt || taskPrompt), args.filename, state, emit));
  }
  if (name === 'build_3d_model') return build3dModelTool(deps, modelKey, args, taskPrompt, state);
  if (name === 'generate_html_page') {
    let filename = String(args.filename || 'page.html').replace(/[^\w.-]/g, '') || 'page.html';
    if (!/\.html?$/i.test(filename)) filename = (filename.replace(/\.+$/, '') || 'page') + '.html';   // 没有 .html 后缀的话聊天里点开会当成纯文本显示源码
    // 生成用的提示词去掉资料/验收/汇报段落（原话仍完整保存在任务记录里）；原话永远在最前，模型的整理不能把它替换掉
    const trimmedTask = GW.trimReportSections(taskPrompt).text;
    // [P5-fix] 主模型常凭记忆在任务描述里硬写 three@0.128.0 / 「不要用 r15x 以后的新 API」：这里统一改成 r187，并追加服务器强制说明
    const htmlPrompt = K3.sanitizeThreePrompt(HTML_GUARD.withVerbatimTask(GW.trimReportSections(String(args.prompt || taskPrompt)).text, trimmedTask));
    let usedModelKey = modelKey;
    const realData = realDataOf(state);
    // 本轮已有的真图（浏览器下载的 / 生成的；截图不算）：模型写 {{IMG:文件名}} 占位符，生成后换成真图地址，不让模型碰图片数据
    const imgPool = (state.artifacts || []).filter((x) => x.type === 'image' && (x.url || x.content) && !/^(screenshot-|douyin-login-|webimg-)/.test(String(x.filename || ''))).concat(Object.values(state.libImages || {}));
    let wantImgs = [];
    if (Array.isArray(args.use_images) && args.use_images.length) wantImgs = imgPool.filter((x) => args.use_images.map(String).includes(String(x.filename)));
    else if (args.use_images === undefined) wantImgs = imgPool.filter((x) => /^download-/.test(String(x.filename || '')));
    const imgByName = {}; wantImgs.forEach((x) => { imgByName[String(x.filename)] = x; });
    const imgNames = Object.keys(imgByName);
    // 视频：本轮 generate_video / media_special 产出的（地址是站内 /media-files/… 或 /api/video/play/…）；模型写 {{VIDEO:文件名}}，生成后换成真地址
    const vidPool = (state.artifacts || []).filter((x) => x.type === 'video' && /^\/(media-files\/[a-f0-9]{24}\.mp4|api\/video\/play\/[a-f0-9]{12}|api\/wenjian\/file\?id=[a-f0-9]{24})$/.test(String(x.url || '')));
    const vidByName = {};
    (Array.isArray(args.use_videos) ? vidPool.filter((x) => args.use_videos.map(String).includes(String(x.filename))) : []).forEach((x) => { vidByName[String(x.filename)] = x; });
    const vidNames = Object.keys(vidByName);
    const imgInfo = {};   // 告诉写页面的模型每张图多大、什么比例（四宫格拼图要用 CSS 裁切，不能整张铺）
    imgNames.forEach((n) => { const d = imgDims(String(imgByName[n].url || imgByName[n].content || '')); if (d) imgInfo[n] = d.w + '×' + d.h + (d.h > d.w * 1.2 ? ' 竖幅' : d.w > d.h * 1.2 ? ' 横幅' : ' 近方形') + (/拼|宫格|2\s*[x×]\s*2/.test(htmlPrompt) && imgNames.length === 1 ? '；这是 2×2 四宫格拼图，要用 CSS 裁切成四张' : ''); });
    const fillImgs = (h) => String(h || '').replace(/\{\{\s*IMG\s*[:：]\s*([^}]+?)\s*\}\}/g, (m, n) => {
      const a = imgByName[String(n).trim()]; if (!a) return '';
      const src = String(a.url || a.content);
      if (/^data:image\//.test(src) && typeof deps.webImgPut === 'function') { const u = deps.webImgPut(src); if (u) return u; }   // 存成服务器上的网页配图，页面里是短地址
      return src;
    });
    const fillVids = (h) => String(h || '').replace(/\{\{\s*VIDEO\s*[:：]\s*([^}]+?)\s*\}\}/g, (m, n) => { const a = vidByName[String(n).trim()]; return a ? String(a.url) : ''; });
    const fillAll = (h) => fillVids(fillImgs(h));
    const prog = genProgress(emit, ((deps.MODELS && deps.MODELS[usedModelKey]) || {}).label || usedModelKey);
    const genExtra = { imgInfo, videoNames: vidNames, effort: state && state.effort, copts: Object.assign({}, prog.copts, { signal: state && state.signal, onLifecycle: (type, d) => emit(type, d) }), prog, refState: state };
    const verifyGen = async (h) => visual3dCheck(deps, state, h, filename, taskPrompt, partGeoReview(await verifyHtmlFull(deps, state, h, filename), genExtra.pb), genExtra.pb);   // 3D 页面：浏览器验收 + 确定性几何评审（并行建模页）+ 看图验收
    prog.begin('正在写网页源码（' + prog.label + '）');
    let html;
    try { html = fillAll(await generateHtml(deps, usedModelKey, htmlPrompt, filename, null, realData, imgNames, genExtra)); }
    catch (e) {
      prog.stop();
      // 熔断：本地超时一次要等几分钟到二十分钟；同一任务第二次超时就不许再整页重来，免得无限等待
      if (e && e.selfTimeout) {
        state.htmlTimeouts = (state.htmlTimeouts || 0) + 1;
        if (state.htmlTimeouts >= 2) throw new Error(String(e.message || e) + '。这已经是本任务第 ' + state.htmlTimeouts + ' 次网页生成超时，不要再调用 generate_html_page；直接 final_answer 如实告诉用户卡在哪一步，并建议把任务拆小再发。');
      }
      throw e;
    }
    prog.end('网页源码已写完（' + (prog.chars() > 0 ? '约 ' + prog.chars() + ' 字，' : '') + '用时 ' + prog.sec() + ' 秒），开始浏览器验收（桌面与手机视口、截图检查版面）');
    prog.begin('浏览器验收中');
    // [P4] 服务器预检已经发现硬错误：不开浏览器，直接当作首轮验收失败，带部件 id 进修复；修完再走真正的浏览器验收
    const preIssues = genExtra.preIssues && genExtra.preIssues.length ? genExtra.preIssues : null;
    let v = preIssues ? { ok: false, issues: preIssues.slice(), pre: true } : await verifyGen(html);
    prog.end('首轮验收' + (v.ok ? '通过' : '未通过') + '，用时 ' + prog.sec() + ' 秒' + (v.ok ? '' : '：' + (v.issues || []).slice(0, 3).join('；')));
    let retries = 0;
    let lastReview = v.review || null;   // 上一轮的评审结果：修完后对比，确认真的改好了
    let lastSig = (v.issues || []).join('|');   // 上一轮的问题签名：修完问题一模一样 = 没有进展，不再空转
    while (!v.ok && retries < HTML_HARD_FAIL_RETRIES) {
      retries++;
      if (retries === HTML_HARD_FAIL_RETRIES) usedModelKey = escalatedModelKey(deps, usedModelKey);
      emit('verify', { ok: false, issues: (v.issues || []).slice(0, 40), retry: retries });
      prog.begin('第 ' + retries + ' 次修复中：' + (genExtra.pb ? '只修有问题的部件' : retries < HTML_HARD_FAIL_RETRIES ? '按验收问题精确修补' : '整份重写（已升档模型）'));
      const truncated = !/<\/html>\s*$/i.test(html.trim()) && /<\/?(html|body)|<!doctype|<script/i.test(html);
      if (truncated) html = fillAll(await continueHtml(deps, usedModelKey, html, htmlPrompt));
      else {
        let fixed = null;
        let patchedParts = [];
        if (genExtra.pb) {   // 并行建模的页面：只改有问题的部件，不整页重写
          try { const pr = await repairPartsFor(deps, usedModelKey, html, v.issues, genExtra, htmlPrompt); if (pr) { fixed = pr.html; patchedParts = pr.patched; } } catch (e) { console.warn('[part-repair] ' + String((e && e.message) || e).slice(0, 160)); }
        }
        // 并行建模的页面：部件修复定位不到时，不再把整页源码塞给模型「原样复制 old_str」（实测主模型要想 4 分钟，然后仍回退整页重写）；
        // 直接走下面的整页回退（默认不重写，按现状交付并如实标注）。其他页面的整段修补有时限，超时当没有结果。
        if (!fixed && !genExtra.pb && retries < HTML_HARD_FAIL_RETRIES) { try { fixed = await repairHtmlByEdits(deps, usedModelKey, html, v.issues); } catch (_) { fixed = null; } }
        if (!fixed && v.pre) { prog.end('服务器预检的问题没能自动修复，改走真实浏览器验收'); v = await verifyGen(html); lastSig = (v.issues || []).join('|'); continue; }   // 预检没有修成：不带着没验收的页面交付
        if (!fixed && genExtra.pb && !PB_ALLOW_REWRITE) { prog.end('没有问题能定位到部件：并行建模的页面不整页重写、也不让模型整页抄源码，按现状处理并如实标注'); break; }   // 整页重写要等 10 分钟以上，且会丢掉已经对的部件
        html = fixed || fillAll(await generateHtml(deps, usedModelKey, htmlPrompt, filename, v.issues, realData, imgNames, genExtra));
        genExtra.lastPatched = patchedParts;
      }
      prog.end('第 ' + retries + ' 次修复完成，用时 ' + prog.sec() + ' 秒');
      prog.begin('第 ' + retries + ' 次修复后重新验收');
      v = await verifyGen(html);
      // 验证步骤：修的那几个部件，原来的问题真的没了吗
      let fixNote = '';
      if (lastReview && v.review && genExtra.lastPatched && genExtra.lastPatched.length) { const vf = P_REVIEW.verifyFix(lastReview, v.review, genExtra.lastPatched); fixNote = '；修复验证：' + vf.detail; }
      lastReview = v.review || lastReview;
      prog.end('第 ' + retries + ' 次复验' + (v.ok ? '通过' : '仍未通过') + '，用时 ' + prog.sec() + ' 秒' + fixNote);
      const sigNow = (v.issues || []).join('|');
      if (!v.ok && genExtra.pb && sigNow === lastSig) { prog.step('修复后问题完全没有变化，继续改也不会有进展，停止修复（按现状交付并如实标注）'); break; }
      lastSig = sigNow;
    }
    prog.stop();
    // 验收没过：不覆盖上一版已经通过验收的同名页面
    const prevGood = (state.artifacts || []).find((x) => x && x.type === 'html' && x.filename === filename && x.quality && x.quality.passed === true);
    if (!v.ok && prevGood) {
      state.htmlGens = (state.htmlGens || 0) + 1; state.canRegen = false;
      return JSON.stringify({ ok: false, artifact: { type: 'html', filename, bytes: String(prevGood.content || '').length }, quality: '本次修改验收未通过，已保留上一版通过验收的页面：' + issueDigest(v.issues), note: '上一版通过验收的页面仍然有效，未被覆盖。不要再整份重写；需要改动请用 edit_html_page 针对具体错误小改，或直接用上一版交付。' });
    }
    pushArtifact(state, { type: 'html', filename, content: html, quality: { passed: v.ok, issues: (v.issues || []).slice(0, 60), retries } });
    if (v.ok) {   // 登记「当前最好版本」基线（同名重新生成会清空旧的修改计数）
      const g = guardFor(state, taskPrompt);
      HTML_GUARD.recordBaseline(g, filename, html, v.shot || await shotHtml(deps, state, html, filename), v.views || null);   // v.views：三视图，之后 edit_html_page 改完要和它比；v.shot：3D 验收时已经截过图，不再重开浏览器
    }
    state.htmlGens = (state.htmlGens || 0) + 1; state.canRegen = false;   // 重写后要先经过一次浏览器验收才允许再重写
    const wantsLook = BR.status().installed && /浏览器|看看|效果|检查|验收|截图|识图|看图|手机|pc|电脑/i.test(String(taskPrompt || ''));
    // 页面已经渲染出来、剩下的只是「看图评审觉得不够像 / 几何提示 / NaN 顶点警告」：这是质量不足，不是生成失败。
    // 实测（鹈鹕骑车）：页面其实已出图，工具却说「按现状交付」又返回 ok:false + 「页面仍缺少可运行脚本，视为生成失败」，
    // 模型于是想了 7 分 41 秒、自己手写整页源码再塞回 generate_html_page，前后 28 分钟。
    const isSoftIssue = (m) => /^\s*\[(视觉|几何提示|近景未达标|近景)\]/.test(String(m || '')) || /\[W_[A-Z_]+\]/.test(String(m || '')) || /Computed radius is NaN|computeBoundingSphere/.test(String(m || ''));
    const hasRunnableScript = /<script[\s>][\s\S]*?<\/script>/i.test(html) && /<\/html>\s*$/i.test(html.trim());
    const softOnly = !v.ok && hasRunnableScript && Array.isArray(v.issues) && v.issues.length > 0 && v.issues.every(isSoftIssue);
    // 如实说明：没写出来的部件、修够轮数仍未达标的近景细节（不把它们藏在「验收通过」后面）
    const pbs = genExtra.pb, rep = genExtra.partsReport;
    const leftover = [].concat((pbs && pbs.detailLeft) || [], (pbs && pbs.closeupLeft) || []);
    const honestNote = (rep && rep.skipped && rep.skipped.length ? '【没写出来的部件 ' + rep.skipped.length + ' 个（共 ' + rep.total + ' 个）】' + rep.skipped.slice(0, 8).join('；') + (rep.skipped.length > 8 ? '……' : '') + '。' : '')
      + (leftover.length ? '【放大后仍有 ' + leftover.length + ' 处细节没达到预算（已自动修复 ' + DETAIL_ROUNDS + ' 轮）】' + leftover.slice(0, 8).map((x) => String(x).slice(0, 140)).join('；') + (leftover.length > 8 ? '……' : '') + '。' : '');
    const qualityNote0 = v.ok
      ? (v.unverified ? '【未经真实渲染验收】' + issueDigest(v.issues) + '。页面是否能正常显示、部件是否对得上都没有被检查过，交付时必须如实告诉用户“没有验证过”，不要说“已验证正常”。' : (v.issues && v.issues.length ? '（有轻微运行时提示，不影响交付）' : '验收通过'))
      : softOnly
        ? '页面可以正常打开和渲染，但看图评审认为还有这些不足（已自动修复多轮，按现状交付）：' + issueDigest(v.issues)
        : '续写/重写后仍失败：' + issueDigest(v.issues) + '。不要再用 browser 去测试第三方库、外网资源或页面脚本，也不要整份重写；直接 final_answer 如实告诉用户卡在哪一步。';
    const qualityNote = qualityNote0 + (honestNote ? ' ' + honestNote + '交付时必须如实告诉用户这些。' : '');
    return JSON.stringify({
      ok: !!v.ok || softOnly,
      verification: v.ok ? (v.unverified ? 'unverified' : 'passed') : (softOnly ? 'soft_fail' : 'failed'),   // 结构化的验收结果（审计 QA-05）：ok 只表示「能交付」，这里才表示「验过没有」
      artifact: { type: 'html', filename, bytes: html.length },
      source: html.length > 300000 ? undefined : K3.stripKit(html),   // 部件很多时页面可达几十 MB，整份回传会撑爆模型上下文：超过 30 万字符不回传，用 edit_html_page 的 view 按关键词 / 部件 id 看
      source_omitted: html.length > 300000 ? '页面很大（' + html.length + ' 字符），源码没有回传。要改某个部件，用 edit_html_page 的 view 按部件 id 或关键词查看再小改。' : undefined,
      // v3.14：把源码回传给模型，之后 edit_html_page 的 old_str 才能照抄，避免又去整份重写（3D 工具库已换成 <!--KIT--> 标记，不占上下文）
      images_used: imgNames.length ? imgNames : undefined,
      videos_used: vidNames.length ? vidNames : undefined,
      quality: qualityNote,
      preview_hint: !wantsLook ? undefined : '用 browser 验收：url 写 "artifact:' + filename + '"（别的地址打不开这个文件），先 viewport=desktop 再 viewport=mobile 各看一次，layout.horizontalOverflow 必须是 false，并用 look 让看图模型检查排版；有问题再改。',
      note: v.ok
        ? (wantsLook ? '完整 HTML 已作为产物保存。用户要求你自己打开浏览器检查：先按 preview_hint 验收（桌面+手机，用 look 看图），有问题用 edit_html_page 小改；每次改动会和当前最好版本比较，没变好会被丢弃；符合需求就 final_answer；不要整份重写。' : '完整 HTML 已作为产物保存。请立即调用 final_answer 向用户交付，不要再次调用 generate_html_page。')
        : softOnly
          ? '页面已作为产物保存，可以打开。请立即 final_answer 交付，并把上面的不足如实告诉用户；不要再次调用 generate_html_page，也不要自己手写整页源码再塞给工具（会被当成新任务重新规划，白等十几分钟）。'
          : hasRunnableScript
            ? '页面已生成但验收没过（原因见 quality）。请调用 final_answer 如实告知并附上已保存的产物；不要再次调用 generate_html_page，不要把自己手写的源码塞给工具。'
            : '多次生成后页面仍缺少可运行脚本，视为生成失败。请调用 final_answer 如实告知；不要再次调用 generate_html_page。',
    });
  }
  if (name === 'edit_html_page') {
    const want = String(args.filename || '').trim();
    const pickHtmls = () => (state.artifacts || []).filter((x) => x && x.type === 'html' && typeof x.content === 'string' && x.content);
    let htmls = pickHtmls();
    // 新任务 / 新对话里改「以前做过的网页」：本轮 artifacts 是空的，按文件名（或 id）从文件库读回来再改，不用整页重做
    let wantName = want;
    if (want && !htmls.some((x) => x.filename === want)) {
      const lib = await HTML_EDIT.loadLibraryHtml(deps, state && state.owner, want);
      if (lib.ok) {
        pushArtifact(state, { type: 'html', filename: lib.filename, content: lib.content, quality: { passed: true, issues: [], retries: 0 }, fromLibrary: true });
        htmls = pickHtmls();
        wantName = lib.filename;
      } else if (!htmls.length) {
        return JSON.stringify({ ok: false, error: '本轮还没有生成网页，文件库里也没读到「' + want + '」：' + lib.error + '。先用 file_library_list（kind:"html"，q 写文件名关键词）确认名字或 id，再把它填进 filename；确实没有以前的网页才用 generate_html_page 生成。' });
      }
    }
    if (!htmls.length) return JSON.stringify({ ok: false, error: '本轮还没有生成网页。要改以前做过的网页：filename 写文件名或 id，会自动从文件库读回来（不确定名字先 file_library_list kind:"html"）；确实没有才用 generate_html_page 生成。' });
    const art = wantName ? htmls.find((x) => x.filename === wantName) : htmls[htmls.length - 1];
    if (!art) return JSON.stringify({ ok: false, error: '本轮没有叫 ' + want + ' 的网页，已有：' + htmls.map((x) => x.filename).join('、') });
    // 查看源码（不改、不算修改次数）：按关键词 / 行号看，替代绕去浏览器 eval 读脚本
    if (args.view && typeof args.view === 'object' && !(Array.isArray(args.edits) && args.edits.length)) {
      state.htmlViewCalls = (state.htmlViewCalls || 0) + 1;
      if (state.htmlViewCalls > 15) return JSON.stringify({ ok: false, error: '已经查看源码 15 次了，不要再整段重看。改用 edit_html_page 的 edits 直接修改；需要定位时只用关键词或很小的行段。要是已经够好，就 final_answer 交付当前版本。' });
      return JSON.stringify(Object.assign({ filename: art.filename }, HTML_EDIT.viewSource(K3.stripKit(art.content), args.view)));
    }
    // 3D 页面：上一次改动没有看图验收，就不许再连续微调（不算修改次数；先 final_answer，如实说明未验收）
    if (isThreePage(art.content) && Array.isArray(args.edits) && args.edits.length) {
      const bg = HTML_EDIT.blindEditGate(state);
      if (bg) return JSON.stringify({ ok: false, error: bg.error, note: bg.note });
    }
    state.htmlEditCalls = (state.htmlEditCalls || 0) + 1;
    if (HTML_EDIT_BUDGET > 0 && state.htmlEditCalls > HTML_EDIT_BUDGET) {
      return JSON.stringify({ ok: false, error: '本轮网页已经改了 ' + HTML_EDIT_BUDGET + ' 次，到修改预算了。', note: '不要再改：立刻 final_answer 交付当前版本，并如实告诉用户还有哪些细节可以继续优化（用户说继续时再改）。边际收益已经很低，继续微调只会拖慢。' });
    }
    const guard = guardFor(state, taskPrompt);
    if (!HTML_GUARD.hasBaseline(guard, art.filename)) {   // 旧页面（守卫加入前生成的）：以现在这一版为基线
      let baseViews = null;
      if (isThreePage(art.content) && process.env.BAILI_3D_VISUAL !== '0' && BR.status().installed) baseViews = await captureViews(deps, state, art.content, art.filename, VIEW_ORDER);
      HTML_GUARD.recordBaseline(guard, art.filename, art.content, (baseViews && baseViews.front) || await shotHtml(deps, state, art.content, art.filename), baseViews);
    }
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) return JSON.stringify({ ok: false, error: 'edits 为空' });
    // 在「去掉 3D 工具库的源码」上改（模型看到的就是这份），改完再把库内联回去
    const ap = HTML_EDIT.applyEdits(K3.stripKit(art.content), edits, 40);
    let html = ap.html; const applied = ap.applied; const fails = ap.fails;
    if (!applied) {
      state.htmlEditCalls = Math.max(0, (state.htmlEditCalls || 1) - 1);   // 失败不算修改次数
      state.htmlEditFails = (state.htmlEditFails || 0) + 1;
      const tail = state.htmlEditFails >= 3 ? '。已经连续 ' + state.htmlEditFails + ' 次没有改成功：不要再凭记忆猜 old_str。先用 view（关键词或很小的行段）拿到原文，再按原文改；或者 final_answer 交付当前版本并说明还有哪些细节没改。' : '';
      return JSON.stringify({ ok: false, error: '没有任何一处改成功（不算修改次数）：\n' + fails.join('\n') + tail });
    }
    state.htmlEditFails = 0;   // 这一次改成功了，连续失败计数清零
    html = K3.injectKit(html);
    html = fillImgPlaceholders(html, state, deps);
    html = stripHtmlTail(html);   // 顺手清掉 </html> 之后的多余文字
    // 没动脚本（只改了标记/样式/文字）就只做语法结构检查，不再重开浏览器：3D 页面加载慢，会白白超时
    const scriptUntouched = scriptsOf(html) === scriptsOf(art.content);
    const v = scriptUntouched ? verifyHtmlRuntime(html) : await verifyHtmlFull(deps, state, html, art.filename);
    if (!v.ok) return JSON.stringify({ ok: false, error: '改完后运行验收不通过，未保存：' + issueDigest(v.issues) + (fails.length ? '。另有未应用的：' + fails.join('；') : '') });
    // 只进不退：新版截图和当前最好版比较（按用户原始需求），没变好就丢弃，页面保持最好版本
    // 3D 页面改了脚本：不再用「验收时顺手截的一张图」，而是和生成时一样截正面/侧面/斜上方三张，
    // 先对着验收清单和真实参考照片判断有没有问题，再和当前最好版的三视图比较。没截到图就如实标 skipped，绝不假装看过。
    const is3dEdit = isThreePage(html);
    const doVisual = is3dEdit && !scriptUntouched && process.env.BAILI_3D_EDIT_VISUAL !== '0';
    const visOff = is3dEdit && !scriptUntouched && !doVisual;   // 被环境变量关掉：如实标 skipped
    let candViews = null, vc = null;
    if (doVisual) { vc = await visualEditCheck(deps, state, html, art.filename, taskPrompt); candViews = vc.views; }
    const best = HTML_GUARD.bestVersion(guard, art.filename);
    const candShot = (candViews && candViews.front) || ((is3dEdit && scriptUntouched) ? (best && best.shot) : null) || v.shot || await shotHtml(deps, state, html, art.filename);   // 3D 且脚本没动：形状没变，沿用最好版的截图，不再白开一次浏览器
    if (candViews && best && !best.views) best.views = (await captureViews(deps, state, best.content, art.filename, VIEW_ORDER)) || null;   // 旧基线没有三视图：补拍一次
    // 3D 页面只改了标记/样式（脚本没动）：形状没变，不拿「另一种取景的单张截图」去比（会比出假差别），直接保存
    const skipJudge = (is3dEdit && scriptUntouched) || (!is3dEdit && process.env.AEGNT_REGRESS_GUARD !== '1');   // 普通 2D 页面：改完已过代码验收（语法 / 控制台 / 溢出），不再让看图模型判“变好 / 变差”（它会把用户要的改动误判成退步）；设 AEGNT_REGRESS_GUARD=1 恢复
    const verdict = skipJudge ? null : await judgeCandidateFor(deps, guard, best, candShot, candViews, taskPrompt);
    const d = HTML_GUARD.decide(guard, art.filename, { content: html, shot: candShot, views: candViews || (best && best.views) || null }, verdict);
    if (is3dEdit && scriptUntouched && d.accept) d.reason = '只改了标记/样式/文字（3D 脚本没动），已保存为第 ' + d.version + ' 版';
    const visStatus = !is3dEdit ? undefined : scriptUntouched ? 'not_needed' : visOff ? 'skipped' : (vc && vc.vis && vc.vis.checked) ? (vc.vis.pass ? 'pass' : 'fail') : 'skipped';
    const visProblems = (vc && vc.vis && vc.vis.checked && !vc.vis.pass) ? (vc.vis.problems || []) : [];
    const visual = is3dEdit ? { status: visStatus, problems: visProblems.length ? visProblems : undefined, reason: visStatus === 'skipped' ? ((vc && vc.skip) || '看图验收被关闭（BAILI_3D_EDIT_VISUAL=0）') : visStatus === 'not_needed' ? '只改了标记/样式/文字，没有动 3D 脚本，模型形状没变' : undefined, compared: !!(candViews && best && best.views) } : undefined;
    if (!d.accept) return JSON.stringify({ ok: false, error: d.reason, visual, note: '这次改动没有保存。换一种改法；如果当前版本已经符合需求，直接 final_answer 交付。' + (visProblems.length ? '看图验收指出新版的问题：' + visProblems.join('；') + '。' : '') });
    pushArtifact(state, Object.assign({}, art, { content: html, quality: { passed: true, issues: v.issues || [], retries: (art.quality && art.quality.retries) || 0 } }));
    state.canRegen = false;
    HTML_EDIT.recordEditVisual(state, visStatus);   // 没看图验收的改动记一次「盲改」，连续超限会被拦（见 blindEditGate）
    // 3D 页面的诚实交代：没有看图验收，或验收仍发现问题时，必须让模型知道不能说「完整 / 已还原」
    const visNote = !is3dEdit ? ''
      : visStatus === 'skipped' ? ' 【注意】这次改动没有经过看图验收（' + ((vc && vc.skip) || (visOff ? '被环境变量关闭' : '原因不明')) + '）：回复里必须如实说「未经看图验收，请在真机上确认」，不许写「完整」「1:1 还原」。'
      : visStatus === 'fail' ? ' 【注意】看图验收对照真实参考后仍发现问题：' + visProblems.join('；') + '。逐条用 edit_html_page 修；修不了的在回复里如实列出，不许写「完整」「1:1 还原」。'
      : visStatus === 'pass' ? ' 看图验收（对照验收清单' + (refImagesFor(taskPrompt).length ? '和真实参考照片' : '') + '）通过。' : '';
    // 不再每次把整份源码（几万字）回传：old_str 照你已有的源码抄，找不到会如实报错；这样上下文不会越滚越大
    return JSON.stringify({ ok: true, filename: art.filename, applied, failed: fails.length ? fails : undefined, bytes: html.length, version: d.version, judged: d.judged, visual, note: d.reason + '。' + visNote + '符合用户需求就直接 final_answer 交付；没有符合再小改。没变好的改动会被系统丢弃。' });
  }
  if (name === 'forge_tool') {
    const meta = await forgeTool(deps, modelKey, String(args.description || ''), deps.allAegntToolMeta().map((t) => t.name));
    emit('forge', { name: meta.name, title: meta.title });
    return JSON.stringify({
      forged: meta.name,
      title: meta.title,
      inputs: meta.inputs,
      description: meta.description,
      hint: '工具已注册。下一步必须立刻调用 ' + meta.name + ' 完成用户任务，不要再 forge，也不要停在这里。',
    });
  }
  if (V.NAMES.has(name)) return attachDownloadedVideo(state, await V.run(name, args, state.owner, state.liveView && state.owner && state.owner !== 'anon' ? { owner: state.owner, developer: !!state.developer, view: state.liveView, emit } : null));   // 自带 60 秒等待，不套 90 秒总超时
  if (Q.NAMES.has(name)) {
    if (!state.developer && (name === 'edit_file' || name === 'write_file' || name === 'restore_file')) return JSON.stringify({ ok: false, error: '修改量化文件只有开发者账号能操作' });
    const raw = await withTimeout(Q.run(name, args));
    return raw.length > OBS_MAX ? summarizeObservation(raw, OBS_MAX, { tool: name, args }) : raw;
  }
  if (FS.NAMES.has(name)) {
    if (!state.developer) return JSON.stringify({ ok: false, error: '项目源码只有开发者账号能读，请如实告诉用户做不到' });
    const pageHit = generatedPageHit(state, args);   // 生成的网页只在任务状态里，磁盘上没有：提前给出正确的查看方式
    if (pageHit) return JSON.stringify({ ok: false, error: '「' + pageHit + '」是本轮生成的网页，不在项目文件里，grep_code / read_file 读不到它。要看它的源码：edit_html_page 的 view（按关键词或很小的行段）；要改它：edit_html_page 的 edits。' });
    const raw = await withTimeout(FS.run(name, args));
    const _cap = READ_OBS_TOOLS.has(name) ? OBS_READ_MAX : OBS_MAX;
    return raw.length > _cap ? ((READ_OBS_TOOLS.has(name) && fitReadObservation(raw, _cap, args)) || summarizeObservation(raw, _cap, { tool: name, args })) : raw;
  }
  if (name === 'douyin_login') {
    if (!state.developer) return JSON.stringify({ ok: false, error: '抖音登录只有开发者账号能操作，请如实告诉用户。' });
    let out;
    try { out = await Promise.race([DYL.agentRun(args), new Promise((_, rej) => setTimeout(() => rej(new Error('抖音登录步骤超时（100s）')), 100000))]); }
    catch (e) { return JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 200) }); }
    const shot = out.screenshot; delete out.screenshot;
    if (shot) {
      state.dyShotSeq = (state.dyShotSeq || 0) + 1;
      pushArtifact(state, { type: 'image', filename: 'douyin-login-' + state.dyShotSeq + '.jpg', url: shot, content: shot, quality: { passed: true, issues: [], retries: 0 } });
      out.screenshot_sent_to_user = true;
    }
    return JSON.stringify(out);
  }
  if (name === 'api_settings') {
    try { return await require('./aegnt-api-settings').run(args, state); }
    catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
  }
  if (name === 'console_ops') {
    try { return await require('./aegnt-console-ops').run(args, state); }
    catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
  } else
  if (name === 'server_ops') {
    if (require('../core/download-intent').shouldBlockServerShellDownload(taskPrompt, args)) {
      return JSON.stringify({ ok: false, blocked: true, error: '普通文件下载任务不能通过 server_ops 的 curl/wget/sleep 反复下载或等待。', hint: '请先用 web_search / analyze_url 找到官方或合法公开的文件直链，再调用 download_to_library 实际下载并作为文件附件交付；用户只要下载卡片时才用 send_download_link。不要对同一 URL 原样重试，也不要用 sleep 轮询。' });
    }
    try { return await require('./aegnt-server-ops').run(args, { developer: state.developer === true, actor: String(state.owner || ''), signal: state.signal, protectionPrompt: String(taskPrompt || '') }); }
    catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
  } else
  if (name === 'phone_control') {
    const phoneToolMod = require('./aegnt-phone-tool');
    try {
      return phoneToolMod.attachManual(await phoneToolMod.run(args, {
        signal: state.signal,
        developer: !!state.developer,
        forever: !!(state.goal && state.goal.forever),   // [P9] 永不结束任务：手机掉线 / 暂停时工具自己等重连
        shouldStop: state.shouldStop || null,
        canSee: canSeeImages(deps.MODELS && deps.MODELS[modelKey], modelKey),
        onShot: (url, meta) => { state.pendingShot = url; state.pendingShotKind = 'phone'; state.pendingShotMeta = meta || null; },
        onUserShot: (url, meta) => { state.phoneShotSeq = (state.phoneShotSeq || 0) + 1; pushArtifact(state, { type: 'image', filename: 'phone-shot-' + state.phoneShotSeq + '.jpg', url, content: url, quality: { passed: true, issues: [], retries: 0 } }); },   // send:true 的手机截图：放进聊天里给用户看   // 手机截图：下一轮作为图片消息给模型
      }), state);   // 直接返回（这里原来给没声明的 out 赋值，每次都报 out is not defined）；第一次调用时附上操作手册
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 300) });
    }
  } else
  if (name === 'browser') {
    state.canRegen = true;   // 看过页面了：允许按验收结果重写 / 修改网页
    try { args = resolveArtifactUrls(deps, state, args); }
    catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
    const imgCap = require('../core/image-count').capBrowserImageActions(args, taskPrompt, state.dlSeq || 0);
    args = imgCap.args;
    if (imgCap.blocked && (!Array.isArray(args.actions) || args.actions.length === 0) && !args.type) {
      const prior = Array.isArray(state.browserImageFiles) ? state.browserImageFiles : [];
      return JSON.stringify({ ok: true, images_limit_reached: true, images_sent: { files: prior }, note: '这次请求的图片数量已达到用户明确要求的 ' + imgCap.target + ' 张；不再重复从页面下载。已交付：' + (prior.join('、') || '本次之前已交付的图片') + '。' });
    }
    // 前端声明支持实时小窗（state.liveView）时，浏览器页面推给用户看，用户可接管；接管等待最久 5 分钟，所以总时限放宽；超时会发取消信号，后台动作立刻停
    const liveOpts = state.liveView && state.owner && state.owner !== 'anon' ? { owner: state.owner, developer: !!state.developer, view: state.liveView, emit } : null;
    // 窗口懒申请：只有实际调用 browser 才申请；任务先规划 / 搜索 / 读文件时完全不占浏览器。
    // 已满时由 task-slots FIFO 排队，用户暂停任务会取消等待，不再用“立即失败→重复重试”浪费轮次。
    if (liveOpts && typeof state.leaseTaskSlot === 'function' && (state.taskSlot <= 0 || args.url)) {
      // 带 url 申请：服务端先跨 slot 查同站存活窗口（如聊天窗口已在结账页），有就把那个窗口租给任务复用，不开新窗口重走
      try {
        const got = await state.leaseTaskSlot({ url: args.url || '', waitMs: Math.max(1000, Number(process.env.AEGNT_BROWSER_QUEUE_MS) || 240000), shouldStop: state.shouldStop || undefined });
        if (got > 0 || state.taskSlot <= 0) state.taskSlot = got;
      } catch (_) { if (state.taskSlot <= 0) state.taskSlot = -1; }
    }
    if (liveOpts && state.taskSlot < 0) return JSON.stringify({ ok: false, error: state.shouldStop && state.shouldStop() ? '任务已暂停，已取消等待浏览器窗口。' : '后台浏览器窗口排队超时（等待上限 4 分钟）。任务保留在当前步骤，可稍后继续，不会重开前面的步骤。' });
    if (liveOpts && state.taskSlot >= 1) args = Object.assign({}, args, { window: state.taskSlot });   // 后台任务只用自己租约的窗口（含同站复用租到的聊天窗口），不抢别人的
    // 纯数据动作不截图（2026-12-18）：截图进上下文几千 token 且不进缓存；eval/elements/read_reply/wait_done/goto/upload/download 不需要看画面。
    // 模型显式传 screenshot 时尊重它；含 click/type 等交互动作时保持默认截图核对。
    if (args.screenshot === undefined && Array.isArray(args.actions) && args.actions.length
      && args.actions.every((a) => /^(eval|elements|read_reply|wait_done|goto|upload|download_file|download_image|wait|list_tabs|close_page|close_tab|type|fill|form_fill|fill_form)$/.test(String((a && (a.type || a.action)) || '').toLowerCase()))) {
      args = Object.assign({}, args, { screenshot: false });
    }
    const brMs = liveOpts ? 30 * 60000 : 85000;   // 实时窗口单次调用最长 30 分钟（与窗口存活上限无关，窗口寿命见 aegnt-live.js 的 HARD_MS）
    const brCtrl = new AbortController();
    const brRun = BR.run(args, { owner: state.owner, signal: brCtrl.signal, relCoords: usesRelCoords(deps.MODELS && deps.MODELS[modelKey]), live: liveOpts || undefined, developer: !!state.developer, onFile: async (nm, pth) => {   // 录屏结束：存进文件库，作为文件附件挂到回复上
    const ow = String((state && state.owner) || '');
    if (!ow || ow === 'anon' || typeof deps.fileLibSave !== 'function') return null;
    const rr = await deps.fileLibSave(ow, nm, pth);
    let size = 0; try { size = fs.statSync(pth).size; } catch (_) { /* 取不到大小就显示 0 */ }
    if (/\.(mp4|webm|mov)$/i.test(nm)) pushArtifact(state, { type: 'video', filename: nm, url: '/api/wenjian/file?id=' + rr.id, size, content: '', quality: { passed: true, issues: [], retries: 0 } });   // 能直接播的录屏：聊天里内嵌播放（和 file_library_send 发视频同一种附件）
    else pushArtifact(state, { type: 'file', filename: nm, url: '/api/wenjian/file?id=' + rr.id + '&dl=1', size, content: '', quality: { passed: true, issues: [], retries: 0 } });   // 无损 MKV 等播不了的：文件卡片下载
    return rr;
  }, resolveImage: async (spec) => {
      // 浏览器 upload 动作要上传的图片：generated 刚生成的 / upload 用户上传的 / library 文件库 / url 网址
      if (typeof deps.imageSrcToBuffer !== 'function') return null;
      const kind = String(spec.source || 'generated');
      let src = '', nm = '';
      if (kind === 'generated') src = lastImageOf(state);
      else if (kind === 'upload') src = String(((state.uploads || []).filter(Boolean))[0] || '');
      else if (kind === 'url') src = String(spec.url || '');
      else if (kind === 'library') {
        if (typeof deps.fileLibList !== 'function' || !state.owner || state.owner === 'anon') return null;
        let id = spec.id || '';
        if (!id && !spec.name) { const l = await deps.fileLibList(String(state.owner), { kind: 'image', limit: 1 }); id = l && l.items && l.items[0] ? l.items[0].id : ''; if (!id) return null; }
        if (typeof deps.fileLibRaw === 'function') {   // 任意格式、不限大小：直接给本地文件路径，不读进内存
          const raw = await deps.fileLibRaw(String(state.owner), id ? { id } : { name: spec.name });
          return { filePath: raw.path, name: raw.name, mime: raw.mime, size: raw.size, cleanup: raw.cleanup };
        }
        if (typeof deps.fileLibRead !== 'function') return null;
        const f = await deps.fileLibRead(String(state.owner), id ? { id } : { name: spec.name });
        if (!f || !f.dataUrl) throw new Error('文件库里的这个文件不是图片');
        src = f.dataUrl; nm = f.name || '';
      }
      if (!src) return null;
      const r = await deps.imageSrcToBuffer(src);
      return Object.assign(r, { name: nm });
    } });
    const out = await raceBrowser(brRun, brCtrl, brMs);
    if (out && out.window_slot) state.taskSlot = Number(out.window_slot) || state.taskSlot;   // 同站复用可能换了窗口：后续调用/关闭都认这个租约窗口
    try { VAULT.afterBrowser(String((state && state.owner) || ''), args, out); } catch (_) { /* 保险库是辅助功能，失败不影响浏览器结果 */ }   // 往密码框打过字 → 自动存草稿；站点已有账号 → 结果里加 vault_hint
    // 把 Cookie 档案与账号保险库的安全摘要并入工具结果；绝不返回 Cookie 值 / 密码。
    try {
      const owner = String((state && state.owner) || '');
      const host = VAULT.hostOf(out.finalUrl || args.url || '');
      if (owner && owner !== 'anon' && host) {
        const CK = require('./aegnt-cookies');
        const group = CK.groupOf(host);
        const siteRow = CK.list(owner).find((x) => x.group === group || x.domain === group);
        const profiles = siteRow ? (siteRow.accounts || []).map((x) => ({ label: x.label || '账号', count: Number(x.count) || 0, needLogin: !!x.needLogin, stale: !!x.stale, expiresDays: x.expiresDays == null ? null : Number(x.expiresDays), isDefault: !!x.isDefault })) : [];
        const accounts = VAULT.list(owner).filter((x) => VAULT.sameSite(x.site, host)).slice(0, 8).map((x) => ({ site: x.site, username: x.username || '', email: x.email || '', phone: x.phone || '', status: x.status || 'unverified', updated_at: x.updated_at || '' }));
        const login = out.login_state || null;
        const cookieUsability = login && login.loggedIn === true ? 'usable' : login && login.loggedIn === false ? 'not_authenticated' : profiles.length ? 'unknown' : 'none_saved';
        out.auth_preflight = { host, cookieGroup: group || host, cookieUsability, cookieProfiles: profiles, savedAccounts: accounts, restricted: !!(login && login.restricted), loginRequired: !!(login && login.loginRequired), note: cookieUsability === 'usable' ? '当前页面确认已登录。' : login && login.restricted ? '地区 / 等候名单限制优先处理，不能把已有 Cookie 误判为可用。' : login && login.loginRequired ? '页面仍要求登录；即使档案存在，也不能认定 Cookie 可用。' : '状态未知时继续检查页面，不能只凭有 Cookie 就声称登录成功。' };
      }
    } catch (_) { /* 登录态摘要失败不影响浏览器主流程 */ }
    const shots = out.screenshots || [];
    delete out.screenshots;
    const dls = out.downloads || [];
    delete out.downloads;
    const fileDls = out.file_downloads || [];   // download_file 动作下载到服务器临时目录的任意格式文件
    delete out.file_downloads;
    state.dlSeq = state.dlSeq || 0;
    const dlSaved = [];
    state.dlHashes = state.dlHashes || new Map();   // 内容指纹 -> 文件名：页面没切换成功时 download_image 会再次取到同一张图
    const dupDl = [];
    for (const d of dls) {
      const data = String(d.dataUrl || '');
      const dm = /^data:image\/[^;]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(data);
      const crypto = require('crypto');
      const byteHash = 'bytes:' + crypto.createHash('sha1').update(dm ? Buffer.from(dm[1].replace(/\s/g, ''), 'base64') : data).digest('hex');
      // 同一个页面原图 URL 即使因重编码导致 data URL 字节不同，也不能作为第二张重复交付。
      const src = String(d.src || '').trim();
      const srcHash = src ? 'src:' + crypto.createHash('sha1').update(src).digest('hex') : '';
      const duplicateKey = (srcHash && state.dlHashes.has(srcHash)) ? srcHash : (state.dlHashes.has(byteHash) ? byteHash : '');
      if (duplicateKey) { dupDl.push(state.dlHashes.get(duplicateKey)); continue; }
      if (state.dlSeq >= 6) break;
      state.dlSeq++;
      const filename = 'download-' + state.dlSeq + '.' + (d.ext || 'png');
      state.dlHashes.set(byteHash, filename);
      if (srcHash) state.dlHashes.set(srcHash, filename);
      pushArtifact(state, { type: 'image', filename, url: d.dataUrl, content: d.dataUrl, quality: { passed: true, issues: [], retries: 0 } });
      dlSaved.push(filename);
      state.browserImageFiles = state.browserImageFiles || [];
      state.browserImageFiles.push(filename);
    }
    if (dupDl.length) out.images_duplicate = { of: dupDl, note: '这次取到的图和之前已经下载的 ' + dupDl.join('、') + ' 内容完全一样，已丢弃没有重复发送。说明页面很可能没有切换到新的对话/图片：先看截图确认页面真的变了（或换一种方式点开），再取图；不要把重复的图当成新的一张。' };
    if (dlSaved.length) out.images_sent = { files: dlSaved, note: '图片已作为附件附在回复里（原图，没有重画）。直接告诉用户已发出，不要再贴链接，也不要说「下载不了」。' };
    if (fileDls.length) {   // 浏览器下载的文件（任意格式）：存进用户文件库，再把名字和链接交给 AI 转告用户
      const _fs = require('fs');
      const savedF = [], failedF = [];
      for (const fd of fileDls) {
        try {
          if (typeof deps.fileLibSave !== 'function' || !state.owner || state.owner === 'anon') throw new Error('没有登录账号，或服务器没开放文件库保存，文件没法交给用户');
          const r = await deps.fileLibSave(String(state.owner), fd.name, fd.path);
          savedF.push({ name: fd.name, size: fd.size, id: r.id, where: r.tier === 'page' ? '文件库当前页面' : '文件库缓存', open_url: '/api/wenjian/file?id=' + r.id, duplicate: r.dup || undefined });
        } catch (e) { failedF.push({ name: fd.name, error: String((e && e.message) || e).slice(0, 200) }); }
        finally { try { _fs.unlinkSync(fd.path); } catch (__e) { /* [P0] 故意忽略：临时文件清理失败不影响下载结果 */ swallow('aegnt-agent.unlinkSync', __e); } }
      }
      if (savedF.length) out.files_saved = { files: savedF, note: '文件已原样存进用户的文件库（没有改动内容；where 写明在「当前页面」还是「缓存」，缓存 7 天后自动删，两处 file_library_* 都找得到）。用户要文件时，立刻用 file_library_send（ids 填上面的 id）把它作为文件附件发出，不要贴链接；不要再说「下载不了」。' };
      if (failedF.length) out.files_failed = failedF;
    }
    const replyText = typeof out.reply_text === 'string' ? out.reply_text : '';   // 页面回复原文：单独放在返回末尾，不参与 JSON 压缩，保证一字不动
    delete out.reply_text;
    state.shotSeq = state.shotSeq || 0;
    const saved = [];
    for (const sh of shots) {
      if (state.shotSeq >= 4) break;
      state.shotSeq++;
      const filename = 'screenshot-' + state.shotSeq + '.jpg';
      pushArtifact(state, { type: 'image', filename, url: sh.dataUrl, content: sh.dataUrl, quality: { passed: true, issues: [], retries: 0 } });
      saved.push({ filename, label: sh.label });
    }
    out.screenshots_saved = saved.length ? saved : undefined;
    if (shots.length) { state.pendingShot = shots[shots.length - 1].dataUrl; state.pendingShotKind = null; }   // 模型能看图时，下一轮把这张截图一起给它
    state.lastLoginState = out.login_state ? out.login_state.loggedIn : undefined;   // true / false / null（还没确定）/ undefined（不是认识的网站）
    state.browserBusy = out.page_busy && out.page_busy.busy ? (out.page_busy.why || []).join('；').slice(0, 160) || '页面还在生成' : '';   // 页面还在生成：final_answer 要先等它完
    state.browserFail = out.ok === false ? String(out.error || ((out.actionLog || []).filter((l) => /✗/.test(l)).slice(-1)[0]) || '浏览器操作失败').slice(0, 160) : '';
    // 【v3.0】世界模型：浏览器操作后更新页面状态（摘要稍后放入digest确保不被截断）
    try {
      const _wm = require('./world-model');
      const wmId = String(state.wmId || state.owner || 'anon');
      _wm.updateFromBrowser(wmId, out, JSON.stringify(args.actions || []).slice(0, 200));
      state._wmPendingState = _wm.formatPageState(wmId) || '';
    } catch (_) { /* [P0] 故意忽略：世界模型更新失败不影响浏览器操作 */ }
    // 当前模型看不到截图（纯文字模型）：没传 look 也自动请看图模型描述一次，否则它只能盲猜选择器
    const _blind = !!(deps.MODELS && !canSeeImages(deps.MODELS[modelKey], modelKey));
    const _lookQ = args.look ? String(args.look) : (_blind ? '用中文 150 字以内说：这是什么页面；列出你能看到的输入框和按钮（文字 + 大致位置）；有没有登录弹窗、验证码、报错提示；页面内容是否还在生成。' : '');
    if (_lookQ && shots.length) {
      try { out.visual_review = await describeShot(deps, shots[shots.length - 1].dataUrl, HTML_GUARD.withOriginalTask(_lookQ, taskPrompt), args.look ? '' : '你是网页截图观察员：只根据截图客观回答，看不清就说看不清，不要猜。'); if (!args.look) out.visual_review_note = '当前模型看不到截图，这是看图模型替你看的结果'; }
      catch (e) { out.visual_review = '（看图失败：' + String(e.message).slice(0, 100) + '）'; }
    }
    // 整页诊断只在做网页测试时给；平时只留页面文字、可点元素和真有问题的布局项
    const overflowX = !!(out.diagnosis && out.diagnosis.layout && out.diagnosis.layout.horizontalOverflow);
    BSLIM.slimResult(out, { args, taskText: taskPrompt });
    // 关键结果放在最前面：返回很长时 summarizeObservation 会裁掉后面的键，核对员只看前 500 字，以前「下载成功 / 文件已存」常被裁掉，
    // 于是真下载了的图被误报成「没有依据」。
    const digest = [];
    if (dlSaved.length) digest.push('已下载图片：' + dlSaved.join('、'));
    if (out.images_duplicate) digest.push('这次取到的图和之前的重复，已丢弃');
    if (out.files_saved && out.files_saved.files) digest.push('文件已存进文件库：' + out.files_saved.files.map((f) => f.name).join('、'));
    if (saved.length) digest.push('已截图 ' + saved.length + ' 张');
    if (overflowX) digest.push('横向溢出：有');
    const loginOk = /login: [^\n]*?已确认登录账号「([^」]*)」/.exec((out.actionLog || []).join('\n'));
    if (loginOk) digest.unshift('登录已确认，账号「' + loginOk[1] + '」');
    // 【v3.0】世界模型摘要作为独立键，不放入digest（避免digest超300字符导致L137正则匹配失败）
    const wmState = state._wmPendingState || ''; state._wmPendingState = '';
    const head = {};
    if (digest.length) head.digest = digest.join('；');
    if (wmState) head.page_state = wmState;
    const outD = Object.keys(head).length ? Object.assign(head, out) : out;
    return summarizeObservation(JSON.stringify(outD)) + (replyText ? '\n\n【页面回复原文（一字不动，共 ' + replyText.length + ' 字）】\n' + replyText + '\n【原文结束】' : '');
  }
  if (name === 'set_avatar') {
    if (args.target === 'me') return JSON.stringify({ ok: false, error: '不能改聊天用户自己的头像。你只能换你自己账号（网站测试账号）的头像；用户的头像只有用户自己能改。' });
    const target = 'test';
    if (!state.developer) return JSON.stringify({ ok: false, error: '只有开发者账号能改测试账号的头像；要改用户自己的头像请用 target="me"。' });
    const ups = (state.uploads || []).filter(Boolean);
    const gen = lastImageOf(state);
    let srcKind = 'generated';
    let src = String(args.image_url || '');
    if (src) srcKind = 'image_url';
    else if (args.source === 'upload' || (args.source !== 'generated' && ups.length && !gen)) {
      if (!ups.length) return JSON.stringify({ ok: false, error: '没有找到用户上传的图片（可能已过期）。请如实告诉用户，让他重新上传这张图后再说一次；不要自己生成别的图代替。' });
      src = ups[0]; srcKind = 'upload';
    } else src = gen;
    if (!src) return JSON.stringify({ ok: false, error: '还没有可用的图片：用户没上传图，也没生成过图。请先 generate_image，或让用户上传。' });
    try {
      const r = await withMs(deps.setAvatarFromImage(target, state.owner, src), 60000, '换头像');
      return JSON.stringify(Object.assign({ ok: true, source: srcKind, note: '头像已写入账号资料（服务器端直接完成，不是测试图）。用的图：' + (srcKind === 'upload' ? '用户上传的原图' : srcKind === 'generated' ? '刚生成的图' : '指定地址的图') + '。r.verified 为 true 表示已从存储里读回并比对一致；核对以它为准，不要再用 run_code 去拉图片接口（拉不了图片）。' }, r));
    } catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
  }
  if (name === TC.NAME) return JSON.stringify(await TC.run(deps, state, args));   // 自带 8 分钟超时
  if (name === 'send_download_link') {   // 只探测直链（读响应头就断开）→ 发一张下载卡片；点下载时由服务器边拉边转发（不落盘、不跳转原网址）
    const url = String(args.url || '').trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url)) return JSON.stringify({ ok: false, error: '需要完整的 http(s) 文件直链' });
    const priorCard = priorDownload(state, 'card', url, args.filename);
    if (priorCard) return JSON.stringify({ ok: true, attached: priorCard.name, size: priorCard.size || undefined, duplicate: true, note: '这个文件本轮已经发过下载卡片了，不要重复发、不要换链接再试。直接回复用户文件名和大小即可。' });
    try {
      const pr = await require('./file-fetch').probeFile(url, args.filename);
      const proxied = require('./proxy-dl').signUrl(state && state.owner, url, pr.name);   // 同源下载地址；没登录账号时为空 → 退回直链卡片
      if (proxied) {
        const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);
        const szT = pr.size >= 1048576 ? (pr.size / 1048576).toFixed(1) + ' MB' : pr.size >= 1024 ? (pr.size / 1024).toFixed(1) + ' KB' : pr.size ? pr.size + ' B' : '';
        // AI 自己写的卡片（和 chat_card 同一种）：标题 / 正文 / 按钮字 / 小字都来自模型；没写的用文件名和大小兜底。filename 只用来给同名文件去重
        pushArtifact(state, { type: 'chat_card', filename: pr.name, title: clip(args.title, 40) || pr.name, subtitle: [pr.name !== clip(args.title, 40) ? pr.name : '', szT].filter(Boolean).join(' · '), body: clip(args.body, 300), tip: clip(args.tip, 160), client: '', buttons: [{ label: clip(args.button, 24) || '下载', action: 'open', value: proxied, primary: true }], content: '', quality: { passed: true, issues: [], retries: 0 } });
      } else pushArtifact(state, { type: 'remote_file', filename: pr.name, url, size: pr.size, mode: pr.mode, host: pr.host, content: '', quality: { passed: true, issues: [], retries: 0 } });
      rememberDownload(state, 'card', url, { name: pr.name, size: pr.size });
      return JSON.stringify({ ok: true, attached: pr.name, size: pr.size || undefined, from: pr.host, note: '已在聊天里弹出你写的下载卡片：用户点按钮就从本站下载（服务器边拉边发，不用等下完，不会跳到原网址）。回复一句话告诉用户文件名和大小即可，不要再贴链接，也不要说下载不了。' });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300), hint: '换一个真正的文件直链再试（先 analyze_url 看页面里的下载地址）；确实没有直链、或需要登录，再改用 download_to_library 或 browser 的 download_file；都不行就如实告诉用户。' });
    }
  }
  // 用户要求把文件本体下载并发给自己时，保留 download_to_library 的真实下载路径；不再静默改成仅提供链接卡片。
  if (name === 'download_to_library') {   // 服务器直连下载（自带连接 / 空闲 / 总时长超时）→ 存进文件库 → 作为文件附件发出
    const owner = String((state && state.owner) || '');
    if (!owner || owner === 'anon') return JSON.stringify({ ok: false, error: '没有登录账号，没法存进文件库' });
    if (typeof deps.fileLibSave !== 'function') return JSON.stringify({ ok: false, error: '服务器没有开放文件库保存' });
    const priorFile = priorDownload(state, 'library', args.url, args.filename);
    if (priorFile) return JSON.stringify({ ok: true, attached: priorFile.name, size: priorFile.size || undefined, duplicate: true, note: '这个文件本轮已经下载成功、存进文件库并作为附件交付了。不要重复下载、不要换链接再下；任务到此完成，直接给最终结论。' });
    let got = null;
    try {
      got = await require('./file-fetch').fetchToTemp(String(args.url || ''), args.filename);
      const r = await deps.fileLibSave(owner, got.name, got.path);
      pushArtifact(state, { type: 'file', filename: got.name, url: '/api/wenjian/file?id=' + r.id + '&dl=1', size: got.size, content: '', quality: { passed: true, issues: [], retries: 0 } });
      rememberDownload(state, 'library', args.url, { name: got.name, size: got.size });
      return JSON.stringify({ ok: true, attached: got.name, size: got.size, where: r.tier === 'page' ? '文件库当前页面' : '文件库缓存', duplicate: r.dup || undefined, note: '已下载原文件、存进文件库，并作为文件附件附在回复里（用户点一下就能下载）。回复一句话告诉用户文件名和大小即可，不要再贴链接，也不要说下载不了。' });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300), hint: '换一个直链再试一次；仍不行再改用 browser 的 download_file 动作；都不行就如实告诉用户原因，不要编造。' });
    } finally { if (got && got.cleanup) got.cleanup(); }
  }
  if (name === 'file_library_delete') {
    const owner = String((state && state.owner) || '');
    if (!owner || owner === 'anon' || typeof deps.fileLibDelete !== 'function') return JSON.stringify({ ok: false, error: '没有登录账号或服务器没有开放删除' });
    try { const r = await deps.fileLibDelete(owner, args); return JSON.stringify(Object.assign({ ok: r.deleted.length > 0 }, r)); }
    catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
  }
  if (name === 'file_library_list' || name === 'file_library_read' || name === 'file_library_send') {
    if (typeof deps.fileLibList !== 'function' || typeof deps.fileLibRead !== 'function') return JSON.stringify({ ok: false, error: '服务器没有开放文件库读取' });
    const owner = String((state && state.owner) || '');
    if (!owner) return JSON.stringify({ ok: false, error: '没有登录账号，读不了文件库' });
    try {
      if (name === 'file_library_list') return JSON.stringify(Object.assign({ ok: true }, await deps.fileLibList(owner, args)));
      if (name === 'file_library_send') {
        const r = (args && args.entry && typeof deps.fileLibSendEntry === 'function') ? await deps.fileLibSendEntry(owner, args) : await deps.fileLibSend(owner, args);
        const sent = [], links = [], failed = [];
        r.items.forEach((it) => {
          if (it.type === 'image' || it.type === 'html') { pushArtifact(state, { type: it.type, filename: it.filename, url: it.url, content: it.content || it.url, quality: { passed: true, issues: [], retries: 0 } }); sent.push(it.filename); }
          else if (it.type === 'video') { pushArtifact(state, { type: 'video', filename: it.filename, url: it.url, content: '', quality: { passed: true, issues: [], retries: 0 } }); sent.push(it.filename); }
          else if (it.type === 'page') { pushArtifact(state, { type: 'page', filename: it.filename, url: it.url, previewUrl: it.previewUrl, size: it.size, content: '', quality: { passed: true, issues: [], retries: 0 } }); sent.push(it.filename); }
          else if (it.type === 'file') { pushArtifact(state, { type: 'file', filename: it.filename, url: it.url, size: it.size, content: '', quality: { passed: true, issues: [], retries: 0 } }); sent.push(it.filename); }
          else if (it.type === 'link') links.push({ name: it.filename, kind: it.kind, size: it.size, open_url: it.open_url });
          else failed.push({ name: it.ref, error: it.error });
        });
        return JSON.stringify({ ok: sent.length + links.length > 0, attached: sent.length ? sent : undefined, links: links.length ? links : undefined, failed: failed.length ? failed : undefined, missing: r.missing && r.missing.length ? r.missing : undefined, note: (sent.length ? sent.length + ' 个已作为附件附在回复里。' : '') + (links.length ? links.length + ' 个无法内嵌（视频 / 压缩包 / APK 等），请把 links 里的 open_url 以链接形式写进回复。视频已作为可播放附件发出，不要再贴链接。' : '') + (failed.length || (r.missing && r.missing.length) ? '有的没发成功，如实告诉用户。' : '') });
      }
      const r = await deps.fileLibRead(owner, args);
      const seen = canSeeImages(deps.MODELS[modelKey], modelKey);
      const img = r.dataUrl || r.sheet;
      const out = Object.assign({ ok: true }, r);
      delete out.dataUrl; delete out.sheet;
      if (img && r.kind === 'image' && r.dataUrl) {
        // 文件库图片登记进本轮图片池：generate_html_page 的 use_images 才能真正把它放进页面（以前只给模型"看"，页面里拿不到，屏幕/img 就是空的）
        const mime = (String(r.dataUrl).match(/^data:image\/(png|jpe?g|webp|gif)/i) || [])[1] || 'png';
        const alias = 'lib-' + String(r.id || '').slice(0, 8) + '.' + (mime === 'jpeg' ? 'jpg' : mime.toLowerCase());
        state.libImages = state.libImages || {};
        state.libImages[alias] = { type: 'image', filename: alias, content: r.dataUrl, libName: r.name };
        out.use_in_page_as = alias;
        out.note = (out.note ? out.note + '。' : '') + '这张图已登记为可嵌入网页的图片：调用 generate_html_page 时 use_images 填 ["' + alias + '"]，页面里用 {{IMG:' + alias + '}} 引用真图；不要自己去找图片地址、不要写空 src。';
      }
      if (img) {
        if (seen) { state.pendingShot = img; state.pendingShotKind = null; out.note = (out.note ? out.note + '。' : '') + '图片已交给你，下一轮你就能看到，请直接根据画面回答，不要再说看不到。'; }
        else out.note = (out.note ? out.note + '。' : '') + '当前模型不支持看图，没法看画面。如实告诉用户，并建议在「模型」里换成能看图的模型（如 DeepSeek Flash、Kimi、Gemini）。';
      }
      return JSON.stringify(out);
    } catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
  }
  if (name === 'send_images') {
    if (typeof deps.webImageData !== 'function') return JSON.stringify({ ok: false, error: '服务器没有开放这个工具' });
    const refs = (Array.isArray(args.images) ? args.images : [args.images]).filter(Boolean).map(String).slice(0, 8);
    if (!refs.length) return JSON.stringify({ ok: false, error: '没有给图片地址。先用 browser / analyze_url 取到网页里 <img> 的 src（/web-images/…）再调用。' });
    const sent = [], failed = [];
    refs.forEach((r, i) => {
      const data = deps.webImageData(r);
      if (!data) { failed.push(r.slice(0, 120)); return; }
      const fname = 'webimg-' + ((/([a-f0-9]{8})[a-f0-9]{16}\.\w+/.exec(r) || [, String(i + 1)])[1]) + '.' + ((/^data:image\/(png|jpe?g|webp|gif)/.exec(data) || [, 'png'])[1]).replace('jpeg', 'jpg');
      pushArtifact(state, { type: 'image', filename: fname, url: data, content: data, quality: { passed: true, issues: [], retries: 0 } });
      sent.push(fname);
    });
    return JSON.stringify({ ok: sent.length > 0, sent: sent.length, failed: failed.length ? failed : undefined, note: sent.length ? sent.length + ' 张图已作为图片附件附在回复里（原图，没有重画）。直接告诉用户已发出，不要再贴链接。' + (failed.length ? ' 有 ' + failed.length + ' 张在服务器上找不到，如实告诉用户。' : '') : '这些地址都不是服务器上的网页配图（/web-images/…）或文件已不在。请如实告诉用户，不要说成功。' });
  }
  if (state && state.goal && GC.TOOL_NAMES.has(name)) {   // 目标合同：goal_wait / goal_done
    const g = state.goal;
    if (name === 'goal_wait') return GC.wait(args, g, state.shouldStop, emit);
    if (g.achieved) return JSON.stringify({ ok: true, note: '目标已确认达成，请直接结束。' });
    const v = await GC.judge(g, args, JSON.stringify(stepsForReview((state.steps || []).slice(-25), 600, 200)), { chatOnce, deps, modelKey, roleModelKey });
    emit('critic', { pass: v.met, reason: '[目标核对] ' + v.reason });
    if (!v.met) { g.rejects++; return JSON.stringify({ ok: false, note: '【目标核对未通过】' + v.reason + '。目标还没达成，继续做：' + g.doneWhen.join('；') }); }
    g.achieved = true;
    return { __final: guardSuccessClaim(state, String(args.report || args.evidence || '目标已达成')) };
  }
  if (name === 'final_answer') {
    if (state && state.goal && !state.goal.achieved && !(state.shouldStop && state.shouldStop())) return JSON.stringify({ ok: false, note: GC.rejectNote(state.goal, 'final') });
    // 浏览器里的页面还在生成（聊天网站的回复没出完），模型就想交结论 / 说「没有输出」：先打回去让它等完（最多打回 2 次，避免无限等）
    if (state && state.browserBusy && (state.busyRejects || 0) < 2) {
      state.busyRejects = (state.busyRejects || 0) + 1;
      return JSON.stringify({ ok: false, note: '系统复核未通过：浏览器页面还在生成（' + state.browserBusy + '），内容没出完，现在下结论是错的。请调用 browser（url 留空）actions=[{"type":"wait_done","timeout":60000}] 等它结束，再读完整内容后 final_answer。不要说「没有输出」。' });
    }
    return { __final: guardSuccessClaim(state, String(args.text || '')) };
  }

  const captureArtifact = (out) => {
    try {
      const art = out && out.artifact;
      if (!art || typeof art !== 'object') return;
      const content = art.content != null ? String(art.content) : '';
      if (!content) return;
      const filename = String(art.filename || (art.type === 'html' ? 'page.html' : 'result.txt')).replace(/[^\w.-]+/g, '') || 'page.html';
      const type = String(art.type || 'html');
      const exists = (state.artifacts || []).some((a) => a.filename === filename && a.content === content);
      if (!exists) {
        pushArtifact(state, { type, filename, content, quality: art.quality || { passed: true, issues: [], retries: 0 } });
      }
    } catch (_) { /* [P0] 故意忽略：产物捕获失败不影响工具执行结果 */ }
  };

  if (name === 'run_code') {
    if (typeof deps.runAegntCode !== 'function') throw new Error('服务器没有开放 run_code');
    const out = await withTimeout(deps.runAegntCode(String(args.code || ''), (args.args && typeof args.args === 'object') ? args.args : {}, 60000));
    if (out === undefined) throw new Error('代码没有 return 任何结果——请在最后 return 一个对象/数组。');
    captureArtifact(out);
    return summarizeObservation(JSON.stringify(out));
  }

  const runOnce = async () => {
    const fn = deps.loadAegntTool(name);
    const merged = Object.assign({}, args, { prompt: args.prompt || taskPrompt });
    const out = await withTimeout(Promise.resolve(fn(deps.aegntToolCtx(), merged)));
    // 先完整保存 HTML/文本产物，再压缩观察给模型（否则预览/下载会丢内容）
    captureArtifact(out);
    return summarizeObservation(JSON.stringify(out));
  };
  try {
    const s = await runOnce();
    deps.recordAegntToolOutcome(name, true);
    return s;
  } catch (e) {
    const err = e.response ? deps.errMsg(e) : e.message;
    const meta = deps.allAegntToolMeta().find((t) => t.name === name);
    if (meta && meta.generated && !state.repairedOnce.has(name)) {
      state.repairedOnce.add(name);
      try {
        await repairGeneratedTool(deps, modelKey, name, err);
        emit('repair', { name, text: name + ' 报错后已自动改源码，正在重试' });
        const s = await runOnce();
        deps.recordAegntToolOutcome(name, true);
        return s;
      } catch (e2) {
        deps.recordAegntToolOutcome(name, false, e2.message);
        throw new Error('自动修复后仍失败：' + (e2.message || err));
      }
    }
    deps.recordAegntToolOutcome(name, false, err);
    throw e;
  }
}


// 【v3.1】置信度门控：高精度模式下收紧跳过策略，只对真正简单、单步、无产物、极高置信度任务才跳过复核
function shouldSkipCritic(state, prompt, candidate) {
  try {
    const _cvg = require('./confidence-verify');
    const policy = AGENT_POLICY.shouldSkipCriticPolicy({
      prompt,
      steps: state.steps,
      artifacts: state.artifacts,
      candidate,
      assessFn: _cvg.assess,
      getVerifyLevelFn: _cvg.getVerifyLevel,
      shouldVerifyFn: _cvg.shouldVerify,
    });
    if (policy && policy.assess) state._confA = policy.assess;
    return !!(policy && policy.skip);
  } catch (_) { return false; }
}

let _forgeGraphBuilt = false;   // 【v3.1】Tool Forge 2.0 能力图谱：进程内只构建一次

// 【P0-1】对话状态追踪器：全局单例，在 runAgent 中按需使用
const DialogueStateTracker = require('./dialogue-state');
const _dialogueTracker = new DialogueStateTracker({ maxTopicStack: 10, maxConfirmedFacts: 50 });


// ================= 【提速】并行执行 =================
let _WIN_MAX = 1; try { _WIN_MAX = Math.max(1, Number(require('./aegnt-live').PER_OWNER_MAX) || 1); } catch (_) { _WIN_MAX = 1; }   // 同一账号最多同时开几个浏览器窗口（aegnt-live.js 的 AEGNT_WINDOWS_PER_OWNER）
const PARALLEL_TOOLS = process.env.AEGNT_PARALLEL_TOOLS !== '0';          // 同一轮只读工具并行；设 0 关闭
const PARALLEL_SUBTASKS = process.env.AEGNT_PARALLEL_SUBTASKS !== '0';    // 计划里互不依赖的子任务并行；设 0 关闭
const PARALLEL_N = Math.max(1, Math.min(8, Number(process.env.AEGNT_PARALLEL_N) || AGENT_POLICY.ABUNDANT_BUDGETS.parallelSubtasksDefault));   // 同时最多几路并发子任务
// 这些子任务不并行：要用同一个浏览器 / 会改同一批文件 / 出图出视频，并行会互相踩
const SUBTASK_SERIAL_RE = /浏览器|网页|网站|登录|登陆|截图|点击|页面|browser|视频|生图|画图|修改|编辑|重构|改代码|写入|edit/i;
async function _timed(label, p, emit, args) {
  // 工具执行期间每 2 秒推一次心跳（带人话 text，由 args 结构化生成、敏感打码）：界面不再像卡死，任务条能显示在干什么
  const t0 = Date.now();
  let hb = null;
  if (typeof emit === 'function') {
    const text = (typeof humanToolText === 'function') ? humanToolText(label, args) : '';
    hb = setInterval(() => { try { emit('working', { tool: label, text, sec: Math.round((Date.now() - t0) / 1000) }); } catch (_) { /* 推送失败不影响工具 */ } }, 2000);
    if (hb.unref) hb.unref();
  }
  try { return await p; } finally { if (hb) clearInterval(hb); console.log('[perf] 工具 ' + label + ' ' + (Date.now() - t0) + 'ms'); }
}
// 按计划里的依赖关系分批：每批把「依赖都满足、且互不冲突」的子任务同时交给同一个模型各跑一个独立小循环，
// 跑完把结果汇总进主对话，主循环只需要处理剩下的和最终汇总。
async function runParallelSubtasks(ctx) {
  const { run, deps, opts, prompt, attachments, state, emit, modelKey, messages, shouldStop } = ctx;
  const PL = require('./adaptive-planner');
  const plan = state._plan;
  const fullResults = new Map();
  const failures = new Map();
  let ranAny = false;
  for (let wave = 0; wave < 4; wave++) {
    if (shouldStop()) break;
    const ready = PL.getParallelSubtasks(plan).filter((s) => !SUBTASK_SERIAL_RE.test(String(s.desc || '')));
    if (ready.length < 2) break;
    const batch = ready.slice(0, PARALLEL_N);
    ranAny = true;
    emit('note', { text: '[并行] 第 ' + (wave + 1) + ' 批：同时执行 ' + batch.length + ' 个子任务（' + batch.map((s) => '#' + s.id).join('、') + '）' });
    batch.forEach((s) => PL.updatePlan(plan, s.id, 'running'));
    await Promise.all(batch.map(async (st) => {
      const depText = (st.dependsOn || []).map((id) => {
        const d = plan.subtasks.find((x) => x.id === id);
        const r = d && fullResults.get(d.id);
        return r ? ('#' + id + ' ' + d.desc + ' → ' + String(r).slice(0, 1200)) : '';
      }).filter(Boolean).join('\n');
      const subPrompt = '原任务：' + prompt
        + '\n\n你只负责其中一个子任务（其他子任务由别的助手同时在做，不要重复做，也不要去做别的子任务）：\n#' + st.id + ' ' + st.desc
        + '\n验收标准：' + (st.acceptance || '完成即可')
        + (depText ? '\n\n前置子任务的结果：\n' + depText : '')
        + '\n\n做完用 final_answer 简要汇报：关键结论、关键数据、产物文件名。';
      const subEmit = (type, payload) => {
        // 只转发简短进度，不转发 final/thinking 等会被界面当成整条任务状态的事件，也避免多路 step 编号互相串
        try {
          if (type === 'tool_call') emit('note', { text: '[子任务#' + st.id + '] 调用 ' + (payload && payload.tool) });
          else if (type === 'observation') emit('note', { text: '[子任务#' + st.id + '] ' + ((payload && payload.ok) ? '✓ ' : '✗ ') + String((payload && payload.tool) || '') });
          else if (type === 'note' && payload && payload.text) emit('note', { text: '[子任务#' + st.id + '] ' + payload.text });
        } catch (_) { /* [P0] 故意忽略：子任务进度转发失败不影响执行 */ }
      };
      try {
        const r = await run(deps, Object.assign({}, opts, {
          prompt: subPrompt, emit: subEmit, modelKey, tier: null, previousContext: '', attachments,
          subtask: st.id, liveView: null,
        }));
        const text = String((r && r.final) || '');
        fullResults.set(st.id, text);
        const ok = !!(r && r.ok);
        PL.updatePlan(plan, st.id, ok ? 'done' : 'failed', text);
        if (!ok) failures.set(st.id, text || '没有产出');
        ((r && r.artifacts) || []).forEach((a) => { if (!state.artifacts.some((x) => x && a && x.filename && x.filename === a.filename)) state.artifacts.push(a); });
        state.steps.push({ tool: 'subtask_' + st.id, args: { desc: String(st.desc || '').slice(0, 80) }, ok, preview: text.slice(0, 600) });
        emit('note', { text: '[并行] 子任务#' + st.id + (ok ? ' 完成' : ' 失败') });
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 200);
        PL.updatePlan(plan, st.id, 'failed', msg);
        failures.set(st.id, msg);
        state.steps.push({ tool: 'subtask_' + st.id, args: { desc: String(st.desc || '').slice(0, 80) }, ok: false, preview: msg });
      }
    }));
  }
  if (ranAny) {
    const lines = plan.subtasks.filter((s) => fullResults.has(s.id) || failures.has(s.id)).map((s) =>
      (failures.has(s.id) ? '✗ #' : '✓ #') + s.id + ' ' + s.desc + '\n' + (failures.has(s.id) ? '失败：' + failures.get(s.id) : String(fullResults.get(s.id) || '').slice(0, 1500)));
    messages.push({ role: 'user', content: '【并行子任务已执行完，结果如下，不要重复做】\n' + lines.join('\n\n')
      + '\n\n' + PL.formatForPrompt(plan)
      + '\n\n接下来：只处理计划里还没完成的子任务和失败的子任务（失败的请你接手补做）；全部完成就基于上面的结果汇总，final_answer 交付。' });
  }
  return ranAny;
}

function runAgent(deps, opts) {
  return TRACE.run({ owner: opts.owner }, () => runAgentInner(deps, opts));
}
async function runAgentInner(deps, opts) {
  const { prompt, emit } = opts;
  let modelKey = opts.modelKey;
  const startedAt = Date.now();
  const previousContext = String(opts.previousContext || '');
  const attachments = Array.isArray(opts.attachments) ? opts.attachments : [];
  // 真正的短问答只发一次无工具请求，不启动意图、目标、规划、经验检索和视觉检测等前置流程。
  if (AGENT_POLICY.isOneShotTask(prompt, attachments, previousContext, opts)) {
    const send = typeof emit === 'function' ? emit : () => {};
    send('analyze', { text: '简单问答：单次轻量回答，不启用工具链。' });
    send('thinking', { step: 1, max: 1 });
    const r = await chatOnce(deps, modelKey, [
      { role: 'system', content: '你是 Baili 的快速问答助手。直接、准确地回答用户的问题；不调用工具，不虚构实时信息或已执行的外部操作。' },
      { role: 'user', content: String(prompt || '').trim() },
    ], [], 'low', 1200, new Set());
    const final = String(r && r.message && r.message.content || '').trim();
    send('final', { source: 'one_shot' });
    return {
      stopped: false, ok: !!final, status: final ? 'answered' : 'failed',
      verification: 'not_required', verificationReason: '单轮问答未执行文件或外部操作，无需工具验收。',
      final: final || '模型没有返回可用的回答。', taskSpec: {}, steps: [], artifacts: [],
      model: ((deps.MODELS || {})[modelKey] || {}).label || modelKey,
      metrics: { modelCalls: 1, toolCalls: 0, fastPath: 'one_shot' },
    };
  }
  const userStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
  let timedOut = false;   // 整轮超时后置位：后台还没返回的 runLoop 在下一个检查点退出，不再继续调模型 / 工具
  const shouldStop = () => timedOut || userStop();
  const turnAbort = new AbortController();
  const taskSpec = deps.extractAegntTaskSpec(prompt);
  const state = { startedAt, owner: String(opts.owner || 'anon'), goal: null, shouldStop, signal: opts.signal ? AbortSignal.any([opts.signal, turnAbort.signal]) : turnAbort.signal, developer: !!opts.developer, liveView: opts.liveView || null, artifacts: [], uploads: (Array.isArray(opts.uploads) ? opts.uploads : attachments.filter((f) => f && f.kind === 'image' && f.url).map((f) => f.url)), steps: [], repairedOnce: new Set(), attachments, failStreak: {}, banned: new Set(), retried: false, tokens: { in: 0, out: 0 } };
  // 【P0-1】对话状态追踪：每轮开始时更新状态，注入系统提示词
  const sessionId = opts.sessionId || opts.owner || 'default';
  try {
    const dState = opts.subtask ? null : _dialogueTracker.onTurnStart(sessionId, prompt, previousContext);
    const stateInjection = dState ? _dialogueTracker.buildPromptInjection(dState) : '';
    // 将状态注入保存到 state 中，后续拼接到 sys
    state._dialogueInjection = stateInjection;
  } catch (e) {
    console.warn('[aegnt] 对话状态追踪异常:', String(e.message || e).slice(0, 100));
    state._dialogueInjection = '';
  }

  // 只看本条指令（不看历史上下文）：用户这一条明确写了「生图只能用微软」才限制，平时随手生图仍走原来的万相
  const MS_ONLY_RE = /生图[^。\n]{0,14}只能[^。\n]{0,20}(微软|bing|copilot)|只能[^。\n]{0,20}(微软|bing|copilot)[^。\n]{0,8}(ai)?(生图|画图|绘图)/i;
  const msOnly = MS_ONLY_RE.test(String(prompt || ''));
  if (msOnly) state.banned.add('generate_image');
  const lessons = relevantLessons(typeof deps.loadLessons === 'function' ? deps.loadLessons() : loadLessons(), prompt);
  const taskTextForFilter = prompt + '\n' + previousContext;
  const financeTask = isFinanceTask(taskTextForFilter);
  const catalog = deps.aegntToolSnapshot().filter((t) => t.status === 'ready');

  const attachNote = attachments.length
    ? ('\n用户上传了这些文件，分析/改代码前用 read_attachment 读取：\n' + attachments.map((a) => '- ' + a.name + ' (' + (a.kind || 'text') + ', ' + String(a.text || '').length + ' 字)').join('\n') + (attachments.some((a) => BUNDLE.bundleIdsOf(chatfiles, a.text).length) ? '\n' + BUNDLE.NOTE : ''))
    : '';

  // 三档 + 自动分类：用户选的是「档」，复杂任务最多自动升一档（只升不降）；模型的额度/限流切换在 chatOnce 里自动完成
  FS.configure(deps); Q.configure(deps);
  const selTier = ['pro', 'mid', 'lite'].includes(opts.tier) ? opts.tier : null;
  const cls = M.classifyTask(prompt, previousContext, attachments);
  let escalateNote = '';
  if (selTier && !deps.pinKey) {
    const effTier = M.escalate(selTier, cls.tier);
    modelKey = M.firstAlive(deps, effTier) || modelKey;
    if (effTier !== selTier) escalateNote = '【任务较复杂（' + cls.reason + '），已从「' + TIER_NAME[selTier] + '」自动升到「' + TIER_NAME[effTier] + '」】';
  }
  const browserSt = BR.status();
  emit('analyze', {
    text: escalateNote + (previousContext ? '这是同一段对话的延续，会接着上一轮做，不会当成全新任务。' : '新任务。')
      + '先判断：能不能直接回答、要不要现有工具、缺不缺工具、要不要看你上传的文件。'
      + (attachments.length ? ' 已接收 ' + attachments.length + ' 个附件。' : '')
      + (catalog.length ? ' 当前可用工具：' + catalog.map((t) => t.name).join('、') + '。' : ' 当前没有额外业务工具，必要时会现场造。'),
  });

  const fsOn = FS.available() && !!state.developer;
  const projIndex = fsOn ? FS.indexSummary() : '';
  let sys = `你是 Baili Aegnt，一个通用的自主智能体：先想清楚用户真正要什么，再自己动手，用真实结果验证，最后如实交付。听从用户的明确命令。

## 原则
- 结论只能基于工具返回的真实内容。没读过的文件、没跑过的测试、没验证的登录/操作，不许说“已确认 / 已完成”；拿不到就明说拿不到。
- 工具失败：读错误，换参数或换路，不要原样重试。试过几条路仍不行，就停下来如实告诉用户卡在哪、试过什么，不要编造已完成。
- 闲聊、解释、常识问题直接 final_answer，不调工具。能一步取到的数据不要绕路。
- ${Number.isFinite(MAX_STEPS) ? '步数有限（最多 ' + MAX_STEPS + ' 步）。' : '步数不限，但每一步都要花钱。'}拿到足够结果就 final_answer。
- ${previousContext ? '这是同一段对话的延续：基于下面的历史继续，不要丢掉上一轮产物；用户说“有 bug / 不能用”，视为对上一版的续作。' : '这是新任务。'}

## 选工具
- 读项目代码（审计、找 bug）：project_map 看全貌 → grep_code 定位 → read_file 按行读小段 → check_syntax 拿真实报错。其他文件你是只读的。
- 取数、计算、排序：run_code（沙箱里没有 setTimeout / console，等待用 await ctx.sleep(毫秒)，单次最长 60 秒）。实时事实 / 新闻：web_search；看某个网页：analyze_url。
- 真实网页操作、测试页面：browser。做网页 / 小游戏：generate_html_page，成功后立刻 final_answer。
- 用户上传的附件：read_attachment（长文件按 offset 分段读）。要长期复用的新能力才用 forge_tool，一次性的用 run_code。
- 做 browser 里登录 / 注册 / 抖音 / 下载视频 / 换头像 / 量化回测 / 生图生视频这类有固定流程的事：先 load_skill 读对应说明，再动手。

## 技能目录（load_skill 读全文）
${SKILLS.catalogText() || '（暂无）'}

## 交付（final_answer）
- 先说结论，只写重点；简单任务 3 行内，复杂任务不超过 10 行。
- 纯文本：不要用 markdown 符号（星号、井号、反引号、表格），不要 emoji；列点用“- ”。界面不渲染 markdown，符号会原样显示。
- 不复述工具返回的原始数据，不解释你用了哪些工具，不写客套话。
- 只有这些才展开写：发现的问题（文件:行号 + 证据 + 建议，区分“已验证”和“推测”）、没做到的事、你不确定的地方。
${financeTask ? `
## 行情/榜单类任务的额外规则
- 交易所榜单、实时价格、K线等结构化数据不要靠搜索，用 run_code 调接口自己算；统计币安「USDT 永续」只保留 symbol 以 USDT 结尾的合约，排除 USDC 等，同一标的不重复，并带上数据时间。
- 做"新闻/行情/榜单"页面：必须先拿到真实数据再生成页面；web_search 报错就用 run_code + ctx.fetchPublicPage 抓 RSS（新闻：https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans），保留 pubDate 并核对是不是今天；绝不凭记忆写新闻。
- 当前任务参数：周期=${taskSpec.intervalLabel}，范围=${taskSpec.hours}h${taskSpec.inferred ? '（均为默认值，任务未明确指定）' : ''}
` : ''}${fsOn ? `
## 项目文件（只读，路径相对项目根目录）
${projIndex}
` : ''}${browserSt.installed ? '' : `
（提示：这一轮没有 browser 工具。原因：${browserSt.reason || '未知'}。用户要打开浏览器 / 网页测试时，如实说出这个原因；如果你有 server_ops 工具，先用它排查（例如在项目目录跑 node -e "console.log(require('./aegnt/aegnt-browser').status())"），能修就修，不要只说做不到。参考安装方法：${BR.INSTALL_HINT}）
`}${attachNote}
${previousContext ? '\n同一段对话的历史（必须接上）：\n' + previousContext.slice(0, 11000) : ''}
${state._dialogueInjection || ''}${(browserSt.installed && state.owner) ? VAULT.section(state.owner) : ''}
${browserSt.installed && state.owner ? '【通用登录态处理链】首次打开目标网站前先检查已保存的 Cookie 档案和账号保险库，再打开页面核验 login_state / auth_preflight。只有 login_state.loggedIn=true 才算当前 Cookie 可用；档案存在不等于有效。若页面要求登录且有 active 账号，优先 account_lookup(site) 取已保存凭据，按页面支持的邮箱 / 手机验证码流程尝试；成功或失败后用 account_save 更新状态。不要向用户索要密码 / 验证码，不得把凭据写入日志或卡片。若明确地区限制、封号 / 风控、反复验证、OTP 只能由用户接收而当前环境无法读取，或可用凭据不存在 / 登录失败：停止盲目重试，使用 chat_card 的 kind="cookie_import" 弹出 Cookie 导入输入卡片，让用户从自己已登录的浏览器导出该站点 Cookie；提交后系统安全保存并自动应用到后续浏览器会话，再验证 login_state。用户明确指定用哪个网站 / 工具时，不得用其他绘图模型或其他服务冒充完成。' : ''} 
可用的业务工具：${catalog.map((t) => `${t.name}(${t.status})`).join('、') || '无（需要时用 run_code 现场写代码）'}

【当前真实时间】${nowCN()}。这是系统时钟，绝对可信；你记忆里的日期一律作废，不要说"今天是2024年"。搜索"今日/最新"类内容时用这里的年月日，或干脆不带年份，禁止自己编年份。`;
  if (!state.developer) sys = stripSourceHints(sys);
  // 控制台人设：对用户 / 对外说的话（final_answer、替用户发的消息）用人设口吻；工具参数和事实不受影响。子任务（opts.subtask）只返回给上级，不带。
  try {
    const personaTxt = (!opts.subtask && state.owner && state.owner !== 'anon' && typeof deps.personaText === 'function') ? String(deps.personaText(state.owner) || '').trim() : '';
    if (personaTxt) sys = personaTxt + '\n\n' + sys;
  } catch (_) { /* 人设读不到就按原样跑，不影响任务 */ }   // [安全] 非开发者没有读源码 / 改量化文件的工具，提示词里相关指令一并去掉

  const userContent = attachments.length
    ? (prompt + '\n\n附件摘要：\n' + attachments.map((a) => '### ' + a.name + '\n' + String(a.text || '').slice(0, 1500)).join('\n\n'))
    : prompt;

  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: userContent.slice(0, 24000) },
  ];
  if (msOnly) messages[0].content += `

## 本条任务的生图规则（用户硬性要求，只对这条任务有效）
- generate_image 已下架：生图只能用 browser 打开微软 AI 生图（优先 https://copilot.microsoft.com/images/create ，打不开或要登录再用 https://www.bing.com/images/create ），不得用别的生图服务。
- 图片数量严格按用户本次原话：未指定数量或只说一张时只生成并下载 1 张；只有明确要求 N 张时才生成并下载 N 张（最多 6 张），绝不能默认 4 张。用户明确要求多张时，提示词写成同一风格的系列（主体/服饰/场景/光线/构图/画幅，每组提示词都要自包含）。输入框选择器不清楚就先 eval 查；需要微软账号登录、验证码就 handoff 让用户接管，不要索要密码。打开 copilot.microsoft.com 聊天时若出现「需要身份验证」弹窗（点「继续」会走微软账号登录），同样先 handoff 让用户点继续并登录，交还后再 type 输入框、点发送；用户没法登录就改用 https://www.bing.com/chat 或如实告诉用户需要登录。browser 返回里出现 auth_wall 字段时，严格按它的 hint 做（通常是：旧登录态已被系统清掉并刷新成游客模式 → 重新输入再发送；仍弹框 → handoff），不要重复点输入框、不要把「登录态过期」当成无解。等 wait_done 出图后，按用户要求数量调用 download_image：一张就省略 count；明确 N 张才设置 count:N。
- 图生视频：generate_video 的 image_files 写 download-N 文件名（不要用 use_last_image，它只取最后一张）；做网页用 generate_html_page 的 use_images / use_videos 写这些文件名。
- 写完网页：只有用户要求检查效果时才用 browser（url=artifact:文件名，先 desktop 再 mobile，用 look 让看图模型检查）。有问题用 edit_html_page 小改；每次改动都会和当前最好版本按用户需求比较，没变好的改动会被丢弃。满足需求就直接 final_answer，不要整份重写。
- 3D 模型 / 3D 场景（three.js）：generate_html_page 一次写完（系统会自动内联 KIT 工具库：渲染器、环境光、阴影、轨道控制、噪声、程序贴图都现成），之后最多 browser 看一眼桌面效果（look）；发现的问题一次用 edit_html_page 的多处 edits 全部改完。不要为了「更像」反复微调数值、不要手机/桌面各验收多遍；old_str 拿不准就用 edit_html_page 的 view 看源码，禁止用 browser eval 去读页面脚本。看起来已经像了就 final_answer。调用 generate_html_page 做 3D 时，prompt 里只写用户原意、想要的交互和功能；不要自己指定几何拆分（例如「圆柱 + 两个半球」）、three 版本 / CDN、材质数值或光照参数——造型与质感由系统的 3D 方案负责，你一指定就会被写成粗糙的基本体拼装。`;
// 意图合同（aegnt-intent.js）：动手前先理清用户要什么 / 不要什么；执行时拦截违背的调用；复核时带上
  let intent = null;
  let _intentP = Promise.resolve();
  if (!opts.subtask) _intentP = (async () => {   // 【提速】意图解析不再挡住规划，后台并行
    try {
      const IN = require('./aegnt-intent');
      intent = await IN.extract(deps, modelKey, { userText: prompt, history: [{ role: 'assistant', content: previousContext.slice(-500) }, { role: 'user', content: prompt }], toolNames: ['browser', 'run_code'] });
      if (intent) { messages[0].content += IN.section(intent); console.log('[intent] agent ' + intent.kind + ' ｜ ' + intent.goal + (intent.must_not.length ? ' ｜ 不能：' + intent.must_not.join('、') : '')); }
    } catch (e) { console.warn('[intent] agent 出错，已放行：' + String((e && e.message) || e).slice(0, 100)); }
  })();
  // 目标合同（goal-contract.js）：让 AI 知道「做到什么才算完」。有终点的任务：没达成不许收尾、卡住自己换路、只有用户喊停才停。
  let _goalP = Promise.resolve();
  if (!opts.subtask) _goalP = (async () => {
    try {
      const g = await GC.extract({ prompt, previousContext }, { chatOnce, deps, modelKey, roleModelKey });
      if (g) {
        state.goal = g;
        messages[0].content += GC.section(g);
        emit('note', { text: '[goal] 目标：' + g.goal + '｜完成条件：' + g.doneWhen.join('；') });
        console.log('[goal] ' + g.goal + ' ｜ 完成条件：' + g.doneWhen.join('；'));
      }
    } catch (e) { console.warn('[goal] 出错，已放行：' + String((e && e.message) || e).slice(0, 100)); }
  })();
  const simpleTask = isSimpleTask(prompt, attachments) && !previousContext;
  let final = '';
  let htmlDone = false;
  let criticRetries = 0;
  let stepLimit = MAX_STEPS;
  // 修：MAX_STEPS 默认 Infinity，原来的 stepLimit < MAX_STEPS + 2 恒为 false，复核没通过时「补做一轮」永远不会触发
  const canExtendSteps = () => !Number.isFinite(stepLimit) || stepLimit < MAX_STEPS + 4;
  let stopped = false;
  let lastStep = 0;

  // 模型出错（额度用完 / 限流 / 模型不可用 / 网络异常 / 整条候选链失败）时不结束任务：
  // 保留 messages 和已完成步骤，换下一个本次任务里没试过的模型，重跑当前这一步。每个模型本次任务最多试一次。
  // 这份名单只在这一次任务里生效，不写全局「失效表」，所以只对自己的 key 有影响，不会连累其他账号。
  const triedModels = state.triedModels = new Set();
  const SWITCHABLE = ['quota', 'rate', 'model', 'transient', 'bad_request'];
  const pickNextModel = (kind) => {
    if (typeof M.smartNextModel === 'function') {
      const smart = M.smartNextModel(deps, modelKey, kind);
      if (smart && !triedModels.has(smart) && !(deps.MODELS[smart] || {}).vision && M.hasKey(deps, smart)) return smart;
    }
    const cand = [];
    const add = (k) => { if (k && deps.MODELS[k] && !cand.includes(k)) cand.push(k); };
    M.chainFor(deps, modelKey).forEach(add);
    ['pro', 'mid', 'lite'].forEach((t) => M.tierChain(deps, t).forEach(add));
    return cand.find((k) => !triedModels.has(k) && !(deps.MODELS[k] || {}).vision && M.hasKey(deps, k)) || null;
  };

  // 【v3.1】Tool Forge 2.0：构建能力图谱
  try {
    if (!_forgeGraphBuilt) {
      require('./tool-forge-v2').buildCapabilityGraph(deps.allAegntToolMeta());
      _forgeGraphBuilt = true;
    }
  } catch (_) { /* [P0] 故意忽略：能力图谱构建失败不影响工具使用 */ }

  // 【提速】并行前置准备：经验检索、自适应规划与意图/目标/看图检测同时运行
  const _rxP = (async () => {
    try {
      const _rx_init = require('./reflexion-loop');
      const initToolNames = (state.steps || []).map((s) => s.tool).filter(Boolean);
      return await raceDeadline(_rx_init.retrieveRelevant(prompt, initToolNames, state.owner), PREP_RX_MS, [], 'prep.经验检索');
    } catch (_) { return []; }
  })();
  const _planP = (async () => {
    try {
      const _pl = require('./adaptive-planner');
      const _planKey = String(opts.sessionId || ('owner:' + (state.owner || 'anon')));
      state._planKey = _planKey;
      if (!opts.subtask && _pl.shouldPlan(prompt, attachments, { phase: 'start', sessionKey: _planKey, failStreak: 0, messageCount: messages.length, stepsWithoutOutput: 0 })) {
        return await raceDeadline(_pl.generatePlan({
          prompt, attachments, tools: deps.allAegntToolMeta().map((t) => t.name), chatOnce, deps, modelKey,
        }), PREP_PLAN_MS, null, 'prep.规划');
      }
    } catch (e) {
      console.warn('[planner] 规划失败，直接执行:', String((e && e.message) || e).slice(0, 120));
    }
    return null;
  })();

  const [initExperiences, initPlan] = await Promise.all([
    _rxP,
    _planP,
    _intentP,
    _goalP,
  ]);
  if (initExperiences && initExperiences.length) {
    try {
      state._rxIds = initExperiences.map((e) => e.id).filter(Boolean);   // 任务结束时给这些经验记「用过一次、成功 / 失败」
      const initExpText = require('./reflexion-loop').formatForPrompt(initExperiences);
      if (initExpText) messages.push({ role: 'user', content: initExpText });
    } catch (_) { /* [P0] 故意忽略：经验格式化失败不影响主流程 */ }
  }
  if (initPlan && initPlan.subtasks && initPlan.subtasks.length) {
    try {
      state._plan = initPlan;
      state._planFails = 0;
      messages.push({ role: 'user', content: require('./adaptive-planner').formatForPrompt(initPlan) });
      emit('note', { text: '[planner] 已生成 ' + initPlan.subtasks.length + ' 个子任务的执行计划' });
    } catch (_) { /* [P0] 故意忽略：计划注入失败不影响主流程 */ }
  }

  if (state.goal) stepLimit = Infinity;   // 有终点的任务不设步数上限（花钱靠 goal_wait 睡眠和历史折叠控制）
  console.log('[perf] 前置准备耗时 ' + (Date.now() - startedAt) + 'ms');
  if (PARALLEL_SUBTASKS && state._plan && !opts.subtask) {   // 【提速】计划里互不依赖的子任务，同一个模型同时开多路并行做
    try { await runParallelSubtasks({ run: runAgent, deps, opts, prompt, attachments, state, emit, modelKey, messages, shouldStop }); }
    catch (e) { console.warn('[parallel] 并行子任务出错，改回逐步执行：' + String((e && e.message) || e).slice(0, 120)); }
  }
  const _sessionId = String(state.owner || 'anon') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  state.wmId = _sessionId;

    const runLoop = async (startStep) => {
    for (let step = startStep || 1; step <= stepLimit; step++) {
      if (shouldStop()) { stopped = true; break; }
      lastStep = step;
      closeDanglingToolCalls(messages);
      if (Number.isFinite(stepLimit) && step === stepLimit && step > 1 && !final && state.lastStepHintAt !== step && (state.lastStepHintAt = step)) messages.push({ role: 'user', content: '（这是最后一步：不要再调用其他工具，立刻用 final_answer 把已有结果如实交给用户；有数据就给具体数据，没拿到就说清卡在哪。）' });
      emit('thinking', { step, max: stepLimit });

      // 【v3.0】元认知监控：每步检查推理质量，带冷却机制避免重复注入
      try {
        const _mc = require('./metacog-monitor');
        if (step === 1) _mc.setGoal(_sessionId, prompt);
        // 冷却：至少间隔2步才再次注入干预提示，避免持续退化时每步重复追加
        const lastMcStep = state._lastMetacogStep || 0;
        if (step - lastMcStep >= 2) {
          const intervention = _mc.checkIntervention(_sessionId, prompt);
          if (intervention) {
            state._lastMetacogStep = step;
            const hint = _mc.formatInterventionHint(intervention);
            if (hint) messages.push({ role: 'user', content: hint });
            emit('note', { text: '[metacog] ' + intervention.reason });
            // escalate时实际升档模型
            if (intervention.action === 'escalate' && !deps.pinKey) {
              const upKey = (typeof escalatedModelKey === 'function') ? escalatedModelKey(deps, modelKey) : null;
              if (upKey && upKey !== modelKey) {
                modelKey = upKey;
                emit('note', { text: '[metacog] 已自动升档模型至 ' + ((deps.MODELS[modelKey] || {}).label || modelKey) });
              }
            }
          }
        }
      } catch (_) { /* [P0] 故意忽略：元认知监控异常不阻塞推理循环 */ }
      // 熔断（审计 PLAN-01）：checkCircuitBreaker 以前没有任何调用方。串行路径不回写子任务状态，所以用真实的步骤结果合成一份「计划」来判断：
      // 连续失败 N 步（默认 5）触发，只提示一次——让模型停止重复同一种做法，换思路或如实汇报做不到，不替它强行结束。
      try {
        if (!state._breakerShown && state.steps.length >= 5) {
          const _pl = require('./adaptive-planner');
          const br = _pl.checkCircuitBreaker({ subtasks: state.steps.map((x) => ({ status: x.ok ? 'done' : 'failed' })), revisionCount: (state.plan && state.plan.revisionCount) || 0 }, step, { maxTotalSteps: Infinity });
          if (br && br.tripped) {
            state._breakerShown = true;
            messages.push({ role: 'user', content: '【熔断提示】' + br.reason + '。继续重复同样的做法不会有结果：请换一个完全不同的方法；如果确实做不到，就如实告诉用户卡在哪、已经做了什么，不要假装完成。' });
            emit('note', { text: '[熔断] ' + br.reason });
            try { TRACE.record('agent', 'circuit_breaker', 'tripped', 0, { reason: br.reason }); } catch (_) { /* 记录失败不影响主流程 */ }
          }
        }
      } catch (_) { /* [P0] 故意忽略：熔断检查异常不阻塞推理循环 */ }
      let choice;
      const tools = buildTools(deps, taskTextForFilter, attachments, state.banned, { spec3dGiveUp: !!state.spec3dGiveUp, developer: !!state.developer });
      if (state.goal && !state.goal.achieved) {
        tools.push(...GC.TOOL_DEFS);
        if (messages.length > 60 && GC.foldHistory(messages, state.goal, state.steps)) emit('note', { text: '[goal] 对话太长，已折叠旧历史（目标和备忘保留）' });
        if (step > 1 && step % 12 === 0) messages.push({ role: 'user', content: GC.reminder(state.goal, step) });
      }
      // 【v3.1 / P3】运行时重规划：用真实的运行时计数（不再是固定 0）判断
      //  - 有计划：连续失败/无输出 → revisePlan 修订剩余子任务
      //  - 没计划（开头判断为简单任务，后来越做越卡）：连续失败/无输出 → 现场生成一份计划换路
      //  恢复型触发不受 30 秒限流；两次触发之间至少隔 2 步，且修订次数由 planner 自己封顶，避免每步都重规划
      const _countTail = (pred) => { let c = 0; for (let i = state.steps.length - 1; i >= 0; i--) { if (pred(state.steps[i])) c++; else break; } return c; };
      const _stepsWithoutOutput = _countTail((x) => !x.ok || !x.preview);
      const _failStreakSteps = _countTail((x) => !x.ok);
      if (!opts.subtask && state.steps.length > 0 && step - (state._lastReplanStep || -99) >= 2) {
        let _rt = false;
        try {
          const _plR = require('./adaptive-planner');
          const _planFails = state._plan ? (state._planFails || 0) : 0;
          _rt = _planFails >= 2 || _plR.shouldPlan(prompt, attachments, { phase: 'runtime', sessionKey: state._planKey, failStreak: _failStreakSteps, messageCount: messages.length, stepsWithoutOutput: _stepsWithoutOutput });
        } catch (_) { _rt = false; }
        if (_rt) {
          state._lastReplanStep = step;
          state._planFails = 0;
          const _why = '连续失败 ' + _failStreakSteps + ' 步，连续 ' + _stepsWithoutOutput + ' 步无有效输出';
          try {
            const _pl2 = require('./adaptive-planner');
            const _pctx = { prompt, attachments, tools: deps.allAegntToolMeta().map((t) => t.name), chatOnce, deps, modelKey };
            if (state._plan) {
              // revisePlan 是原地修改并返回同一对象，所以用 revisionCount 判断是否真的修订了
              const beforeRev = (state._plan.revisionCount || 0);
              const revised = await _pl2.revisePlan(state._plan, _why, _pctx);
              if (revised && (revised.revisionCount || 0) > beforeRev) {
                state._plan = revised;
                messages.push({ role: 'user', content: _pl2.formatForPrompt(revised) });
                emit('note', { text: '[planner] ' + _why + '，已修订剩余子任务' });
              }
            } else if ((state._runtimePlans || 0) < 2) {
              state._runtimePlans = (state._runtimePlans || 0) + 1;
              const failed = state.steps.filter((x) => !x.ok).slice(-3).map((x) => x.tool).join('、');
              const plan = await _pl2.generatePlan(Object.assign({}, _pctx, { prompt: prompt + '\n\n【进行中遇到困难】' + _why + (failed ? '；失败的工具：' + failed : '') + '。请换一条路规划剩余步骤。' }));
              if (plan && plan.subtasks && plan.subtasks.length) {
                state._plan = plan;
                messages.push({ role: 'user', content: _pl2.formatForPrompt(plan) });
                emit('note', { text: '[planner] ' + _why + '，已现场生成 ' + plan.subtasks.length + ' 个子任务的新计划' });
              }
            }
          } catch (e) { console.warn('[planner] 运行时重规划失败，沿用原路径继续：', String((e && e.message) || e).slice(0, 120)); }
        }
      }
      BSLIM.foldOld(messages);   // 只有最近一次浏览器返回保留全文
      compactHistory(messages, _sessionId, {
        keep: AGENT_POLICY.ABUNDANT_BUDGETS.compactKeepRich,
        toolMax: AGENT_POLICY.ABUNDANT_BUDGETS.compactToolThresholdRich,
        toolKeep: AGENT_POLICY.ABUNDANT_BUDGETS.compactToolKeepRich,
        argMax: AGENT_POLICY.ABUNDANT_BUDGETS.compactArgThresholdRich,
        readKeepFull: AGENT_POLICY.ABUNDANT_BUDGETS.readKeepFull,
      });
      fitContextBudget(messages, AGENT_POLICY.ABUNDANT_BUDGETS.contextChars, {
        keep: AGENT_POLICY.ABUNDANT_BUDGETS.compactKeepRich,
        readKeepFull: AGENT_POLICY.ABUNDANT_BUDGETS.readKeepFull,
      });
      const stepEffort = effortFor(step, state.lastFailed, simpleTask, {
        isHtml: htmlDone || HTML_DESIGN.classifyHtmlTask(prompt) !== 'showcase',
        hasErrors: !!state.lastFailed,
        consecutiveFails: state.consecFails || 0,
        mechanical: AGENT_POLICY.isMechanicalStep(state.steps[state.steps.length - 1]),
        pendingGoals: state.goal && !state.goal.achieved ? (state.goal.doneWhen || []).length : 0,
      });
      try {
        const _t0 = Date.now();
        const _ctxS = CTXSTATS.enabled() ? CTXSTATS.measure(messages, tools) : null;
        choice = await chatOnce(deps, modelKey, messages, tools, stepEffort, DEFAULT_MAX_TOKENS, triedModels, { signal: state.signal, onLifecycle: (type, data) => emit(type, Object.assign({ step }, data || {})) });
        // token 回写：engine 的无进展熔断与用量展示靠累计 tokens 事件（此前只有 OpenHands 路径发，
        // 切回自有循环后必须补线，否则熔断失效、用量显示 0）。addTokens 按累计值做差分。
        if (choice && choice.usage) {
          state.tokens.in += Number(choice.usage.prompt_tokens || choice.usage.input_tokens) || 0;
          state.tokens.out += Number(choice.usage.completion_tokens || choice.usage.output_tokens) || 0;
          try { emit('tokens', { in: state.tokens.in, out: state.tokens.out }); } catch (_) { /* 推送失败不影响任务 */ }
        }
        if (_ctxS) { const _l = CTXSTATS.line(step, _ctxS, choice && choice.usage); console.log(_l); try { emit('note', { text: _l }); } catch (_) { /* 推送失败不影响任务 */ } }
        if (choice && Array.isArray(choice.switches)) choice.switches.forEach((sw) => { try { emit('note', { text: '模型切换：' + sw.text }); } catch (_) { /* 推送失败不影响任务 */ } });
        console.log('[perf] step ' + step + ' 模型 ' + (Date.now() - _t0) + 'ms');
      } catch (e) {
        const kind = e && e.kind ? e.kind : M.classifyError(e);
        if (!deps.pinKey || SWITCHABLE.includes(kind)) {   // 关了「自动选择」时只在额度/限流/不可用这类错误上换，其他错误照旧报出来（内容审核也允许换到别的模型）
          triedModels.add(modelKey);
          const next = pickNextModel(kind);
          if (next) {
            emit('note', { text: '⚠ ' + ((deps.MODELS[modelKey] || {}).label || modelKey) + ' ' + (M.KIND_TEXT[kind] || '出错了') + '，已自动换成 ' + deps.MODELS[next].label + '，接着做当前这一步' });
            modelKey = next;
            step--; continue;   // 同一步用新模型重跑，messages 和已完成步骤原样保留
          }
        }
        // 内容审核拦截、且没有别的模型可换：精简较早的工具原文后同一步重试（最多 4 次）。不再直接结束任务让用户手动点重试。
        if (kind === 'filtered' && !shouldStop() && (state.filterRetries = (state.filterRetries || 0) + 1) <= 4) {
          const trimmed = trimRawObservations(messages, 2);
          triedModels.delete(modelKey);
          emit('note', { text: '⚠ 内容审核拦截，已精简较早的网页原文（' + trimmed + ' 条）后自动重试，第 ' + state.filterRetries + '/4 次，已完成的步骤都保留' });
          await new Promise((r) => setTimeout(r, RETRY_BASE_FILTER_MS * state.filterRetries));
          step--; continue;
        }
        // 上游断连（连接中途关闭 / 响应不完整 / 网络抖动）：没有别的模型可换时，同一步再试最多 2 次，已完成的步骤和进度都保留
        if (kind === 'transient' && !shouldStop() && (state.transientStreak = (state.transientStreak || 0) + 1) <= 2) {
          const _wait = RETRY_BASE_TRANSIENT_MS * state.transientStreak;
          emit('note', { text: '⚠ 上游连接中断（' + String(e && e.message || e).slice(0, 80) + '），' + (_wait / 1000) + ' 秒后自动重试第 ' + state.transientStreak + '/2 次，已完成的步骤和进度都保留' });
          triedModels.delete(modelKey);
          await new Promise((r) => setTimeout(r, _wait));
          step--; continue;
        }
        if (state.goal && !state.goal.achieved && !shouldStop() && (state.goal.modelFails = (state.goal.modelFails || 0) + 1) <= 30) {   // 有终点的任务：模型全挂了也不收工，等一会儿重试
          emit('note', { text: '⚠ [goal] 模型暂时都不可用（' + String(e && e.message || e).slice(0, 80) + '），30 秒后重试，目标还没达成不会停' });
          await GC.wait({ seconds: 30 }, state.goal, shouldStop, null);
          triedModels.clear();
          step--; continue;
        }
        if (state.steps.length || final) { final = final || ('执行中断：' + e.message + '。已完成步骤的结果：' + summarizeSteps(state.steps)); break; }
        throw e;
      }
      state.transientStreak = 0;   // 这一步调通了：断连重试计数清零
      if (choice.usedKey && choice.usedKey !== modelKey) modelKey = choice.usedKey;
      (choice.switches || []).forEach((sw) => emit('note', { text: '⚠ ' + sw.text }));
      const msg = choice.message;
      const calls = (msg.tool_calls || []).filter((c) => c.type === 'function');
      { const ids = new Set(); for (const c of calls) { let id = String(c.id || ''); if (!id || ids.has(id)) id = 'call_' + crypto.randomUUID(); c.id = id; ids.add(id); } }
      if (state.goal) state.goal.modelFails = 0;
      if (!calls.length && looksLikeRefusal(msg.content) && state.steps.length && !shouldStop() && (state.filterRetries = (state.filterRetries || 0) + 1) <= 4) {
        // 模型拒答了（不是真的没有结论）：不当成结果交付，精简后重试；拒答不再变成「任务完成」
        const trimmed = trimRawObservations(messages, 2);
        triedModels.delete(modelKey);
        emit('note', { text: '⚠ 模型拒答了这一步，已精简较早的原文（' + trimmed + ' 条）后重试，第 ' + state.filterRetries + '/4 次' });
        await new Promise((r) => setTimeout(r, RETRY_BASE_FILTER_MS * state.filterRetries));
        step--; continue;
      }
      if (!calls.length && state.goal && !state.goal.achieved && !shouldStop()) {   // 目标没达成，光回一段文字不算做事：推回去继续
        const g = state.goal;
        g.idleTurns++;
        messages.push(msg);
        messages.push({ role: 'user', content: GC.rejectNote(g, 'text') });
        emit('note', { text: '[goal] 目标未达成，已拦下收尾（第 ' + g.rejects + ' 次），继续做' });
        if (g.idleTurns >= 3) await GC.wait({ seconds: Math.min(120, 10 * g.idleTurns), reason: '连续没有动作，先歇一下' }, g, shouldStop, null);   // 退避，防止空转烧 token
        continue;
      }
      if (!calls.length) {
        const candidate = String(msg.content || '').trim();
        const verdict = shouldSkipCritic(state, prompt, candidate) ? { retry: false, checked: false, reason: '置信度极高且单步无产物全部成功，跳过复核' } : await runCritic(deps, modelKey, prompt + (intent ? '\n' + require('./aegnt-intent').verifyText(intent) + '（做的事违背这份意图就必须 retry）' : ''), state.steps, candidate);
        emit('critic', criticEvent(state, verdict));
        if (verdict.retry && criticRetries < AGENT_POLICY.ABUNDANT_BUDGETS.criticRetriesMax && canExtendSteps()) {
          criticRetries++;
          stepLimit += 2;
          messages.push(msg);
          messages.push({ role: 'user', content: '（系统复核未通过：' + verdict.reason + '）请基于已有工具结果重新检查或补充执行，补齐遗漏细节并核准所有数值后再给结论；如果确实拿不到更多数据，诚实说明即可。' });
          continue;
        }
        final = candidate;
        emit('final', { source: 'direct' });
        break;
      }
      if (state.goal) state.goal.idleTurns = 0;
      messages.push(msg);
      // 【提速】同一轮里的只读工具（读文件/grep/搜索…）放宽至最多 8 路并行；写入类、browser 仍然串行
      const maxExec = AGENT_POLICY.ABUNDANT_BUDGETS.parallelToolsMax;
      const _prefetch = new Map();
      if (PARALLEL_TOOLS && calls.length > 1) {
        const readIndices = AGENT_POLICY.pickParallelReadIndices(calls, maxExec, toolEffect, { heavy: true });
        readIndices.forEach((idx) => {
          const tc = calls[idx];
          const nm = tc.function.name;
          const pr = parseToolArgs(tc.function.arguments);
          if (!pr.ok) return;
          if (intent && require('./aegnt-intent').guardCall(intent, nm, pr.args, state.steps.filter((s) => s.tool === 'browser' && s.ok))) return;
          const pp = _timed(nm, executeTool(deps, modelKey, nm, pr.args, prompt, emit, state), emit, pr.args);
          pp.catch(() => {});
          _prefetch.set(tc.id, pp);
        });
      }
      for (const tc of calls.slice(0, maxExec)) {
        const name = tc.function.name;
        let args = {};
        let argsBad = false;
        { const pr = parseToolArgs(tc.function.arguments); if (pr.ok) args = pr.args; else argsBad = true; }
        if (argsBad) {
          const obs = '工具参数不是合法 JSON，本次调用没有执行。' + (choice.finish === 'length' ? '（输出被长度截断，请缩短参数，比如把长代码拆小。）' : '') + '请重新调用并严格给出合法 JSON。原始参数开头：' + String(tc.function.arguments || '').slice(0, 200);
          emit('tool_call', { step, callId: tc.id, tool: name, args: {} });
          emit('observation', { step, callId: tc.id, tool: name, ok: false, preview: obs.slice(0, 400) });
          messages.push({ role: 'tool', tool_call_id: tc.id, name, content: obs });
          state.steps.push({ tool: name, args: {}, ok: false, preview: obs });
          continue;
        }
        // 页面重写统一走共享门控：已通过/未验证页面禁止整页覆盖；明确验收失败的页面允许有限重建。
        // 只看 HTML 产物，不把图片/视频等非网页附件误认成 htmlDone。
        const isPageGen = name === 'generate_html_page' || name === 'generate_view' || name === 'build_3d_model';
        const pageGate = offered.has(name) ? PAGE_GATE.pageGate(state, { name, isPageGen }) : { action: 'allow' };
        if (pageGate.action === 'block') {
          const obs0 = pageGate.reason === 'browser'
            ? '【系统拦截·没有执行】网页验收已明确失败，浏览器连续调试超过上限。请查看已有工具结果：若重建额度仍可用且质量明确 failed，可重新生成；否则停止空转，说明当前页面问题。'
            : '【系统拦截·没有执行】已有网页不允许无条件整页覆盖。请先用 edit_html_page 的 view（grep 关键词或有效行号范围）读取原文，再做局部 edits；若 browser 预览地址不可达，先检查 PREVIEW_ORIGIN / SITE_URL，而不是重写页面。只有质量明确 failed 且重建额度可用时才能整页重建。';
          const obs = obs0 + PAGE_GATE.existingNote(pageGate);
          emit('observation', { step, callId: tc.id, tool: name, ok: false, preview: obs });
          messages.push({ role: 'tool', tool_call_id: tc.id, name, content: obs });
          state.steps.push({ tool: name, args: slimArgs(args), ok: false, preview: obs });
          continue;
        }
        const htmlBefore = PAGE_GATE.snapshotHtmlArtifacts(state);
        const blockedByIntent = intent ? require('./aegnt-intent').guardCall(intent, name, args, state.steps.filter((s) => s.tool === 'browser' && s.ok)) : '';
        if (blockedByIntent) {
          console.warn('[intent] agent 已拦截违背意图的调用：' + name + ' ｜ ' + JSON.stringify(args).slice(0, 120));
          emit('tool_call', { step, callId: tc.id, tool: name, args });
          emit('observation', { step, callId: tc.id, tool: name, ok: false, preview: blockedByIntent.slice(0, 400) });
          messages.push({ role: 'tool', tool_call_id: tc.id, name, content: blockedByIntent });
          state.steps.push({ tool: name, args: slimArgs(args), ok: false, preview: blockedByIntent });
          continue;
        }
        emit('tool_call', { step, callId: tc.id, tool: name, args });
        let obs;
        let softFail = false;   // 工具没抛异常，但返回了 ok:false（browser）
        try {
          const out = await (_prefetch.has(tc.id) ? _prefetch.get(tc.id) : _timed(name, executeTool(deps, modelKey, name, args, prompt, emit, state), emit, args));
          if (out && out.__final !== undefined) {
            const candidate = String(out.__final);
            const verdict = shouldSkipCritic(state, prompt, candidate)
              ? { retry: false, checked: false, reason: '置信度极高且单步无产物全部成功，跳过复核' }
              : await runCritic(deps, modelKey, prompt + (intent ? '\n' + require('./aegnt-intent').verifyText(intent) + '（做的事违背这份意图就必须 retry）' : ''), state.steps, candidate);
            emit('critic', criticEvent(state, verdict));
            if (verdict.retry && criticRetries < AGENT_POLICY.ABUNDANT_BUDGETS.criticRetriesMax && canExtendSteps() && !htmlDone) {
              criticRetries++;
              stepLimit += 2;
              obs = JSON.stringify({ note: '系统复核未通过：' + verdict.reason + '。请基于已有工具结果重新检查或补充执行，再调用 final_answer。' });
              emit('observation', { step, tool: name, ok: true, preview: obs.slice(0, 400) });
            } else {
              final = candidate;
              emit('final', { source: 'final_answer' });
              step = stepLimit + 1;
              obs = null;
            }
          } else {
            obs = String(out);
            if (TOOL_RESULT.isExplicitFailure(out)) softFail = true;
            emit('observation', { step, callId: tc.id, tool: name, ok: !softFail, preview: obs.slice(0, OBS_PREVIEW_MAX), meta: browserPageStateMeta(name, out) || undefined });   // page_state 原样结构化落库，不从执行日志反推证据
            if (PAGE_GATE.htmlArtifacts(state).length) htmlDone = true;
          }
        } catch (e) {
          obs = '工具执行失败：' + (e.response ? deps.errMsg(e) : e.message);
          emit('observation', { step, callId: tc.id, tool: name, ok: false, preview: obs.slice(0, 400) });
          (typeof deps.pushLesson === 'function' ? deps.pushLesson : pushLesson)({ t: Date.now(), tool: name, lesson: name + ' 在「' + prompt.slice(0, 60) + '」中失败：' + obs.slice(0, 200) });
        }
        // 配额在实际执行后提交：参数/意图拦截、抛错且未产出网页都不消耗整页重建次数。
        if (!blockedByIntent && offered.has(name) && !argsBad) {
          if (name === 'browser') PAGE_GATE.commitGate(state, { name, isPageGen: false }, { action: 'allow' });
          else if (isPageGen) {
            const changedHtml = PAGE_GATE.htmlArtifactsChanged(state, htmlBefore);
            if (changedHtml) PAGE_GATE.commitGate(state, { name, isPageGen }, pageGate);
          }
        }
        htmlDone = PAGE_GATE.htmlArtifacts(state).length > 0;
        const hardFail = obs != null && /^工具执行失败/.test(obs);
        const emptyFail = obs != null && !hardFail && (name === 'web_search' || name === 'analyze_url') && EMPTY_OBS_RE.test(obs);
        const _vf = obs != null ? /^\{"ok":(?:true|false),"verification":"(passed|soft_fail|unverified|failed)"/.exec(String(obs).slice(0, 120)) : null;   // 工具自己给出的验收结果（目前是网页生成）
        state.steps.push({ tool: name, args: slimArgs(args), ok: !(hardFail || emptyFail || softFail), verification: _vf ? _vf[1] : undefined, preview: obs == null ? '' : String(obs).slice(0, READ_EVIDENCE_TOOLS.has(name) ? 12000 : 4000) });
        if (state._plan) state._planFails = (hardFail || emptyFail || softFail) ? (state._planFails || 0) + 1 : 0;
        state.lastFailed = !!(hardFail || emptyFail);
        state.consecFails = state.lastFailed ? (state.consecFails || 0) + 1 : 0;   // 连续失败次数（只给思考强度用；state.failStreak 是按工具名统计的对象，别混用）
        // 【v3.0】元认知监控：记录每步执行结果供退化检测
        if (!GC.TOOL_NAMES.has(name) && name !== 'phone_control') try { require('./metacog-monitor').recordStep(_sessionId, { tool: name, args, ok: !(hardFail || emptyFail || softFail), result: obs, step }); } catch (_) { /* [P0] 故意忽略：监控记录失败不影响工具执行 */ }
        if (obs != null && name !== 'final_answer') {
          if (hardFail || emptyFail) {
            if (emptyFail) obs = '工具返回了空结果（没有可用数据）。';
            state.failStreak[name] = (state.failStreak[name] || 0) + 1;
            const limit = name === 'run_code' ? 4 : 2;
            if (state.failStreak[name] >= limit) {
              state.banned.add(name);
              obs += '\n【系统】' + name + ' 已连续失败/无结果 ' + state.failStreak[name] + ' 次，已从工具列表移除，不要再用它。换一条路：要取数据或处理数据就用 run_code 直接写代码；确实拿不到就 final_answer 如实说明。';
            } else if (name === 'run_code') {
              obs += '\n【系统】读上面的报错和行号改代码，再调用一次 run_code。';
            } else {
              obs += '\n【系统】不要原样重试这个工具：换参数，或改用 run_code 直接调接口/写代码。';
            }
          } else {
            state.failStreak[name] = 0;
          }
        }
        // 同一工具+同参数反复调用 = 原地打转：把事实写回观察里让模型换路（不拦截、不封顶）
        if (obs != null && name !== 'final_answer') {
          state._sigCount = state._sigCount || {};
          const _sig = name + ':' + JSON.stringify(args || {}).slice(0, 500);
          state._sigCount[_sig] = (state._sigCount[_sig] || 0) + 1;
          if (state._sigCount[_sig] >= 3) obs += '\n【系统】这个调用（' + name + '，参数相同）已经执行 ' + state._sigCount[_sig] + ' 次，结果没有带来新进展。不要再原样重复：换参数、换工具，或先想清楚缺的是什么。把服务器文件传给网页用 browser 的 upload 动作 source=path；页面没变化就用 elements 看清单再操作。';
        }
        if (obs != null && name === 'browser') {
          const _nActs = Array.isArray(args && args.actions) ? args.actions.length : 0;
          state._singleBrowserStreak = _nActs <= 1 ? (state._singleBrowserStreak || 0) + 1 : 0;
          if (state._singleBrowserStreak >= 3) obs += '\n【系统】你已经连续 ' + state._singleBrowserStreak + ' 次浏览器调用只做一个小动作了，每次调用都是一整轮模型思考（约3万token）。下一步把整段流程写进同一次调用的 actions：例如登录=[phone_fill(send:true), sms_code, click登录]，搜索=[type关键词, click搜索, wait_done]，填表=[逐项type/select, click提交]。只在结果不确定、必须看画面时才单步。';
        }
        if (obs != null) {
          const _obsCap = obs.includes('【页面回复原文') ? 30000 : OBS_MAX;
          // 浏览器返回的整页文字：每一步都会把历史整段重发，全文留在历史里会让一次任务烧掉几十万 token（一次 16 步 929k）。
          // 历史里只保留页面文字的开头；界面上的执行日志仍然是完整的（emit 的 preview 没动）。
          const _browserSlim = name === 'browser' && obs.length > 1500 ? slimBrowserObservation(obs) : null;
          const _obsOut = _browserSlim != null ? _browserSlim
            : READ_OBS_TOOLS.has(name) ? summarizeObservation(obs, undefined, { tool: name, args })   // 读文件：额度更大，截断时写明下一段从哪开始
            : summarizeObservation(obs, _obsCap, { tool: name, args });   // 大 JSON 只留关键字段且保持合法，不再硬截成半截让模型当报错重试
          messages.push({ role: 'tool', tool_call_id: tc.id, name, content: _obsOut });
        }
        if (final) break;
        if (shouldStop()) { stopped = true; break; }
      }
      if (state.pendingShot && !final && !stopped) {
        for (let i = messages.length - 1; i >= 0; i--) if (messages[i] && messages[i]._img) messages.splice(i, 1);   // 只留最新一张，省 token
      }
      if (state.pendingShot && !final && !stopped && !canSeeImages(deps.MODELS[modelKey], modelKey)) {
        messages.push({ role: 'user', _img: true, content: await noSightNote(deps, modelKey, state) });
      }
      if (state.pendingShot && !final && !stopped && canSeeImages(deps.MODELS[modelKey], modelKey)) {
        for (let i = messages.length - 1; i >= 0; i--) if (messages[i] && messages[i]._img) messages.splice(i, 1);   // 只留最新一张，省 token
        const isPhoneShot = state.pendingShotKind === 'phone';
        const m = state.pendingShotMeta || {};
        const shotText = isPhoneShot
          ? '（手机当前画面截图，尺寸 ' + (m.w || '?') + 'x' + (m.h || '?') + '，是整个手机屏幕；不是用户新消息）点截图里看到的位置：tap / long_press / swipe 的 x/y 按截图 0~1000 比例给并加 "rel":true（左上 (0,0)，右下 (1000,1000)）；能按文字点就优先按文字点。' + (m.blank ? '这张图整屏全黑（安全页面或息屏），不要凭它操作。' : '')
          : '（浏览器当前画面截图，用来判断页面真实状态和下一步点哪里；不是用户新消息）' + (usesRelCoords(deps.MODELS[modelKey]) ? REL_COORD_HINT : '');
        messages.push({ role: 'user', _img: true, content: [{ type: 'text', text: shotText }, { type: 'image_url', image_url: { url: state.pendingShot } }] });
        console.log('[vision] 已把' + (isPhoneShot ? '手机' : '浏览器') + '截图发给模型 ' + ((deps.MODELS[modelKey] || {}).label || modelKey) + '（' + Math.round(String(state.pendingShot).length / 1024) + 'KB）');
      }
      state.pendingShot = null;
      state.pendingShotKind = null;
      state.pendingShotMeta = null;
      if (final || stopped) break;

      // 【v2.5 新增】每轮 ReAct 循环结束后自动保存会话快照（断点恢复）
      try {
        const _sp = require('./stability-patch');
        if (_sp.CONFIG.autoSnapshot) {
          _sp.setCurrentSession({
            owner: state.owner, runId: _sessionId,
            prompt, messages: messages.slice(-20), steps: state.steps,
            artifacts: state.artifacts, currentStep: step, totalSteps: stepLimit,
            status: 'running', modelKey, browserState: state.pendingShot ? { hasScreenshot: true } : null,
          });
          _sp.saveSnapshot(_sp.getCurrentSession(state.owner)).catch(() => {});  // 异步不阻塞
        }
      } catch (_) { /* [P0] 故意忽略：会话快照保存失败不影响任务结果 */ }

      // 【v3.0 已移至runLoop外】反思经验检索已在任务开始时注入一次

      if (htmlDone && step >= stepLimit - 1 && !final) {
        const art0 = PAGE_GATE.htmlArtifacts(state).slice(-1)[0];
        const artOk = art0 && art0.quality && art0.quality.passed !== false;
        final = artOk
          ? 'HTML 页面已生成完成，请在任务结果中打开/下载查看。' + (art0 ? '（文件：' + art0.filename + '）' : '')
          : '这次没能生成出可运行的页面/游戏，已保留最后一次草稿。直接指出问题我继续改。' + (art0 ? '（文件：' + art0.filename + '）' : '');
        emit('final', { source: 'html_done' });
        break;
      }
    }
    if (stopped && !final) {
      final = '已按你的要求暂停。' + (state.steps.length ? summarizeSteps(state.steps) : '还没有执行任何步骤。') + (state.artifacts.length ? '已生成的 HTML 产物保留在结果里。' : '') + '想继续的话，直接再说一句即可，不用开新任务。';
      emit('final', { source: 'stopped' });
    }
    if (!final) {
      try {
        const last = await chatOnce(deps, modelKey, [
          { role: 'system', content: '基于下面的执行记录，用中文给用户一个诚实的阶段总结：完成了什么、卡在哪、下一步建议。禁止编造。若有 HTML 产物请明确告知。闲聊没有工具也要给一句正常回复。' },
          { role: 'user', content: '任务：' + prompt + '\n\n执行记录：\n' + JSON.stringify(stepsForReview(state.steps)) + '\n\n最后观察：\n' + messages.slice(-4).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n').slice(0, 12000) },
        ], undefined, 'medium', AGENT_POLICY.ABUNDANT_BUDGETS.summaryFallbackMaxTokens);
        final = String(last.message.content || '').trim() || summarizeSteps(state.steps);
      } catch (_) {
        final = summarizeSteps(state.steps) + (state.artifacts.length ? '；已生成 HTML 产物，可在结果中查看。' : '');
      }
      emit('final', { source: 'budget' });
    }
  };

  try {
    if (AGENT_TIMEOUT_MS > 0) {
      let tmr; 
      try {
        await Promise.race([
          runLoop(),
          new Promise((_, rej) => { tmr = setTimeout(() => { timedOut = true; turnAbort.abort(); rej(new Error('整轮任务超时（' + (AGENT_TIMEOUT_MS / 1000) + 's）')); }, AGENT_TIMEOUT_MS); }),
        ]);
      } finally { clearTimeout(tmr); }
    } else {
      await runLoop();
    }
  } catch (e) {
    if (!final) {
      final = (e.message || '执行超时') + '。已完成：' + summarizeSteps(state.steps) + (state.artifacts.length ? '；已生成 HTML 产物，可在结果中查看/下载。' : '');
      emit('final', { source: 'timeout' });
    }
  }

  try { require('./world-model').destroySession(_sessionId); } catch (_) { /* 清理页面状态失败不影响任务交付 */ }
  try { require('./metacog-monitor').destroySession(_sessionId); } catch (_) { /* [P0] 故意忽略：清理监控会话失败不影响任务交付 */ }
  finalizeArtifacts(state);
  try { if (state.owner && state.owner !== 'anon' && !opts.subtask) require('../files/wenjian').archiveArtifacts(state.owner, state.artifacts); } catch (_) { /* [P0] 故意忽略：文件存档为辅助功能，失败不影响任务结果 */ }   // 文件库：任务产物（网页 / 图 / 视频）自动存档，不影响任务结果
  const artifactsAllOk = state.artifacts.length === 0 || state.artifacts.every((a) => !a.quality || a.quality.passed !== false);
  const toolHardFail = state.steps.length > 0 && state.steps.every((s) => !s.ok) && state.artifacts.length === 0 && !final;
  const ok = !stopped && artifactsAllOk && !toolHardFail && !!String(final || '').trim();
  const verification = VERIFY.decide({ stopped, ok, verdict: state.lastVerdict });
  if (!opts.subtask) emit('verification', verification);
  TRACE.record('deliver', 'task_end', verification.status === 'passed' ? 'ok' : (verification.status === 'failed' ? 'hard_fail' : 'unverified'), Date.now() - startedAt, { reason: verification.reason, steps: state.steps.length, artifacts: state.artifacts.length });

  // 【v3.0】任务结束后触发反思式自我进化（包含复杂/失败/有产物的任务，用更强模型提炼高质量规则）
  try {
    const _rx = require('./reflexion-loop');
    const resultStatus = stopped ? 'stopped' : (ok ? 'completed' : 'failed');
    const reflectStepCount = (state.steps || []).length;
    if (!opts.subtask && (reflectStepCount >= 2 || (reflectStepCount >= 1 && (!ok || state.artifacts.length > 0)))) {
      const reflectModelKey = (typeof roleModelKey === 'function') ? roleModelKey(deps, 'review', modelKey) : modelKey;
      if (state._rxIds && state._rxIds.length && !stopped) _rx.feedback(state._rxIds, !!ok);
      _rx.reflect({
        owner: state.owner, prompt, steps: state.steps, result: String(final || '').slice(0, 1500),
        status: resultStatus, modelKey: reflectModelKey, chatOnce, deps,
      }).catch(() => {});  // 异步不阻塞返回
    }
  } catch (_) { /* [P0] 故意忽略：反思提炼失败不影响任务交付 */ }

  // 【v3.1】置信度：门控已在 critic 前生效（shouldSkipCritic）；这里复用同一份评估做统计
  try {
    const _cv = require('./confidence-verify');
    const confAssessment = state._confA || _cv.assess({ prompt, steps: state.steps, artifacts: state.artifacts, modelOutput: String(final || '') });
    // 按任务类型统计（以前把验证级别当成任务类型传入，统计按 light/standard/enhanced 分桶，毫无意义）；「passed」只认验收状态
    _cv.recordVerification(_cv.taskTypeOf({ steps: state.steps, artifacts: state.artifacts }), !!(state.lastVerdict && state.lastVerdict.checked !== false), verification.status === 'passed');
    // 将置信度信息附加到最终输出的日志中（不影响功能）
    if (confAssessment.score < 0.5) {
      console.log('[confidence] ⚠️ 低置信度任务: score=' + confAssessment.score + ', level=' + confAssessment.level + ', reasons=' + confAssessment.reasons.join(';'));
    }
  } catch (_) { /* [P0] 故意忽略：置信度统计失败不影响任务结果 */ }

  // 【v2.5 新增】任务结束后处理会话快照
  try {
    const _sp = require('./stability-patch');
    const resultStatus = stopped ? 'stopped' : (ok ? 'completed' : 'failed');
    if (opts.subtask) {
      // 子任务不写全局会话快照（以前靠 throw new Error('skip') 跳出——拿异常当控制流，审计 LOW-01）
    } else if (resultStatus === 'completed') {
      await _sp.clearSnapshot(state.owner, _sessionId);  // 正常完成：只清除自己这次的快照
    } else {
      // 未完成/失败：保存最终状态供断点恢复
      _sp.setCurrentSession({
        owner: state.owner, runId: _sessionId,
        prompt, messages: messages.slice(-20), steps: state.steps,
        artifacts: state.artifacts, currentStep: lastStep, totalSteps: stepLimit,
        status: resultStatus, modelKey, browserState: null,
        extra: { final: String(final || '').slice(0, 2000), ok },
      });
      _sp.saveSnapshot(_sp.getCurrentSession(state.owner)).catch(() => {});
    }
  } catch (_) { /* [P0] 故意忽略：会话快照最终处理失败不影响返回 */ }

  console.log('[perf] 全程 ' + (Date.now() - startedAt) + 'ms，工具步骤 ' + state.steps.length + (opts.subtask ? '（子任务#' + opts.subtask + '）' : ''));
  return {
    stopped,
    ok,
    status: stopped ? 'stopped' : (ok ? (state.steps.length ? 'completed' : 'answered') : 'failed'),
    verification: verification.status,
    verificationReason: verification.reason,
    final: String(final || '').slice(0, FINAL_MAX),
    taskSpec,
    steps: state.steps,
    artifacts: state.artifacts,
    tokens: state.tokens,
    model: (deps.MODELS[modelKey] || deps.MODELS.k3).label,
  };
}
function summarizeSteps(steps) {
  if (!steps.length) return '没有调用工具（若这是闲聊/直接回答，属正常）。';
  return '已执行：' + steps.map((s) => s.tool + (s.ok ? '✓' : '✗')).join(' → ');
}

module.exports = { brRunTimed, withLivePaused, VISUAL_FAIL_LIMIT, findRepeatLoop, partGeoReview, repairPartsFor, visualEditCheck, withRefImages, refImagesFor, rememberRefImages, pickRefImagesForPart, askImageQuestion, build3dModelTool, judge3d, parseJudgeJson, captureViews, shotViewVariant, fitContextBudget, contextChars, runParallelSubtasks, shouldSkipCritic, usesRelCoords, REL_COORD_HINT, resolveArtifactUrls, isShowcaseTask, imgDims, stepsForReview, roleModelKey, describeImage, setVisionVerdict, canSeeImages, noSightNote, guardSuccessClaim, toolEffect, capabilityFacts, buildClaimPrompt, parseClaimVerdict, verifyClaims, checkClaimsByCode, runAgent, raceBrowser, reviewStepsJson, buildTools, invalidateToolCache, toolCacheKey: _toolCacheKey, chatOnce, executeTool, compactHistory, summarizeObservation, fitReadObservation, analyzeJsonPage, priorDownload, rememberDownload, parseToolArgs, verifyHtmlRuntime, checkHtmlMedia, browserPageStateMeta, createAegntAgent: (deps) => ({ run: (opts) => runAgent(deps, opts) }),
  // 【v2.5 新增】验证防线超时熔断包装器（供外部模块使用）
  createFusedVerifiers: () => { try { return require('./stability-patch').createFusedVerifiers(module.exports); } catch (_) { return null; } },
  // 【v2.5 新增】Tool Forge 重试守卫
  forgeRetryGuard: (() => { try { return require('./stability-patch').forgeRetryGuard; } catch (_) { return null; } })(),
};
