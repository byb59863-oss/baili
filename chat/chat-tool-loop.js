/* 聊天里的「工具循环」：模型边说边调工具（搜索 / 画图 / 浏览器 / 文件库…），直到给出最终回复。
 * 从 server.js 原样搬出（函数体逐字相同，只整体缩进了两格）。
 * 它需要 server.js 里的几个运行时值（配置项、makeAegntDeps、errMsg），所以做成工厂：
 *   const runModelWithChatTools = createChatToolLoop({ makeAegntDeps, errMsg, CHAT_TOOL_STEPS, ... });   // 用法见 server.js 里的调用
 * 测试可以直接 require 本文件、传入假的 aegntAgentCore / makeAegntDeps，不用再从 server.js 里切源码。 */
'use strict';
const TRACE = require('../core/trace');
const { humanToolText } = require('../core/tool-progress');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const aegntModels = require('../aegnt/aegnt-models');
const aegntBrowser = require('../aegnt/aegnt-browser');
const { raceDeadline } = require('../core/deadline');
const aegntIntent = require('../aegnt/aegnt-intent');
const aegntLive = require('../aegnt/aegnt-live');
const chatGuardDefault = require('./chat-guard');
const { createFailGuard } = require('./fail-guard');   // [P8] 同类失败反复出现时提醒模型换路
const { createDraftBudget } = require('./draft-budget');   // 回复草稿被拦下重来的总预算（几种拦截器共用）
const GC = require('../aegnt/goal-contract');
const TOOL_RESULT = require('../core/tool-result');
const CHAT_MODEL_CALL = require('./chat-model-call');
// v3.14：本轮已生成过网页后，禁止 generate_html_page / generate_view 整份重写（改用 edit_html_page 小改）。
// 之前只有 aegnt-agent 的循环有这个门控，聊天循环没有，所以聊天里仍会反复整份重写。
const PAGE_GATE = require('./page-regen-gate');
const BROWSER_CAP_BLOCK = '【系统拦截·没有执行】网页验收已明确失败，浏览器连续调试超过上限。若重建额度仍可用，请根据已有 quality/verification 结果重新生成；若额度已用完，停止空转并如实说明失败原因。不要再用 browser eval 读整份脚本。';
const HTML_REWRITE_BLOCK = '【系统拦截·没有执行】已有网页不允许无条件整页覆盖。请先用 edit_html_page 的 view（grep 关键词或有效行号范围）读取原文，再做局部 edits；若 browser 预览地址不可达，先检查 PREVIEW_ORIGIN / SITE_URL，不要重写网页。只有质量明确 failed 且系统重建额度可用时才能整页重建。';   // 目标合同：有终点的任务没达成不许收尾（见 goal-contract.js）
// 仅在未注入运行时 Agent 时延迟加载，便于用轻量假实现测试转接逻辑。
const { createTeam } = require('./team');   // 多员工并行协作：delegate 工具（见 team.js）
const convmem = require('./convmem');   // 对话档案：每轮每一步都落盘，模型可用 recall_conversation 按需翻阅（见 convmem.js）
const longmem = require('./longmem');   // 长期记忆：跨对话的偏好/规矩/承诺，memory_search / memory_save（见 longmem.js）
const AGENT_POLICY = require('../aegnt/agent-policy');
const BSLIM = require('../aegnt/browser-slim');
const CTXSTATS = require('../aegnt/context-stats');
const TOOL_DEFER = require('../aegnt/tool-defer');
const reflexion = require('../aegnt/reflexion-loop');
const metacog = require('../aegnt/metacog-monitor');
const { imgMemPeek: imgMemPeekDefault } = require('./chat-image-helpers');
const {
  CHAT_TOOL_DENY, CHAT_TOOL_DEV_ONLY, CHAT_PRE_LAST_HINT, CHAT_LAST_HINT, CHAT_NO_MORE_TOOLS,
  BROWSER_CLAIM_RE, IMAGE_CLAIM_RE, promisesWithoutAction, BROWSER_TALK_RE, claimItemInDraft, CHAT_MANUAL_HINT,
  imagesOnlyViaBrowser, ONLY_BROWSER_IMG_BLOCK, pageBlockedForQuestion, PAGE_QUESTION_BLOCK,
} = require('./chat-tool-helpers');

function createChatToolLoop(env) {
  const { makeAegntDeps, errMsg, CHAT_TOOL_STEPS, DEEPSEEK_MAX_TOKENS, CHAT_CLAIM_VERIFY, CHAT_VERIFY_ROLE } = env;
  const vpn = env.vpn || null;   // VPN 订阅工具（见 chat/vpn.js）；没传就等于没有这个功能
  const apiCard = env.apiCard || null;   // 「我的 API」卡片工具 api_card（见 chat/apicard.js）；没传就没有
  const cards = env.cards || null;   // 聊天卡片工具 chat_card（见 chat/cards.js）：AI 自己做带按钮的卡片；没传就没有
  // 一次请求发给模型的上下文上限（字数）。超过就先压缩最旧的内容再发（见 aegnt-agent.js fitContextBudget）。可用环境变量 CHAT_CONTEXT_CHARS 调。
  const CHAT_CONTEXT_CHARS = Math.max(60000, Number(process.env.CHAT_CONTEXT_CHARS) || 90000);
  // 模型接口因为「上下文 / 输入太长」拒绝了这次请求：压缩后重试，而不是直接把「发送错误」丢给用户
  const isContextOverflow = (e) => /context.?(length|window)|maximum context|too long|prompt.{0,12}(exceed|too)|exceed.{0,20}(context|token|length)|input.{0,12}too (long|large)|上下文.{0,12}(超|长|限)|输入.{0,8}(过长|太长|超出)/i.test(String(errMsg(e) || ''));
  // convmem.init 是 async：这里不阻塞工厂创建，但必须 .catch，避免未处理的 Promise rejection；server.js 启动时会再 await 同一个初始化 promise
  try { Promise.resolve(convmem.init(env.DATA_DIR)).catch((e) => { console.warn('[convmem] 初始化失败，对话档案停用：' + String((e && e.message) || e).slice(0, 100)); }); } catch (e) { console.warn('[convmem] 初始化失败，对话档案停用：' + String((e && e.message) || e).slice(0, 100)); }
  const aegntAgentCore = env.aegntAgentCore || require('../aegnt/aegnt-agent');
  // ---- 断点续跑：上游断连 / 模型调用失败导致任务停下时，把「已完成的消息、工具结果、生成的网页、步骤」存盘；
  //      同一对话里用户点「重试」（同一句话再发一次）就从这份存档接着做，不从头重来。存档 12 小时有效，用一次就删。
  //      键用客户端的稳定 convKeyRaw（不用服务器解析后的 convKey：第一次发送时还没有 convId，之后 convId 出现会让键对不上，断点永远找不到）。
  const RESUME_DIR = env.DATA_DIR ? path.join(String(env.DATA_DIR), 'chat-resume') : '';
  const RESUME_TTL = 12 * 3600e3;
  const resumeFile = (ctx) => (RESUME_DIR && ctx && ctx.owner && ctx.userText) ? path.join(RESUME_DIR, crypto.createHash('sha1').update(String(ctx.owner) + '|' + String(ctx.convKeyRaw || ctx.convKey || '') + '|' + String(ctx.userText)).digest('hex') + '.json') : '';
  const slimMsgs = (arr) => arr.map((m) => (m && Array.isArray(m.content)) ? Object.assign({}, m, { content: m.content.map((p) => (p && p.type === 'image_url') ? { type: 'text', text: '[图片已省略]' } : p) }) : m);
  const trimDangling = (msgs) => {   // 末尾若有「调用了工具却还没有结果」的 assistant 消息，截掉，否则续跑时模型接口会拒绝
    const out = msgs.slice();
    for (let i = out.length - 1; i >= 0; i--) {
      const m = out[i];
      if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const ids = new Set(out.slice(i + 1).filter((x) => x && x.role === 'tool').map((x) => x.tool_call_id));
        if (m.tool_calls.some((c) => !ids.has(c.id))) return out.slice(0, i);
        break;
      }
    }
    return out;
  };
  async function saveResume(ctx, msgs, state) {
    const f = resumeFile(ctx); if (!f) return;
    const data = JSON.stringify({ t: Date.now(), msgs: slimMsgs(msgs.slice(1)), artifacts: state.artifacts || [], steps: state.steps || [] });
    if (data.length > 25e6) return;   // 太大不存
    await fs.promises.mkdir(RESUME_DIR, { recursive: true });
    await fs.promises.writeFile(f, data);
    console.log('[resume] 已存断点：' + (state.steps || []).length + ' 步，' + Math.round(data.length / 1024) + 'KB');
  }
  async function loadResume(ctx) {
    const f = resumeFile(ctx); if (!f) return null;
    let raw; try { raw = await fs.promises.readFile(f, 'utf8'); } catch (_) { return null; }
    try { await fs.promises.unlink(f); } catch (_) { /* 删不掉也不影响 */ }
    try { const d = JSON.parse(raw); return (d && Date.now() - Number(d.t) < RESUME_TTL && Array.isArray(d.msgs) && d.msgs.length) ? d : null; } catch (_) { return null; }
  }
  const chatGuard = env.chatGuard || chatGuardDefault;
  const imgMemPeek = env.imgMemPeek || imgMemPeekDefault;
  const externalTools = env.externalTools || null;
  const callToolModel = (deps, key, msgs, tools, effort, maxTokens, noTools, copts) =>
    CHAT_MODEL_CALL.callToolModel({ externalTools, aegntAgentCore, deps, key, messages: msgs, tools, effort, maxTokens, noTools, copts });

  // 外层：不管内层怎么返回（正常 / 被打断 / 抛错），都给这一轮在档案里补上收尾记录
  async function runModelWithChatTools(key, sys, messages, opts, ctx) {
    const chatSid = ctx._chatSid = 'chat_' + String((ctx && ctx.owner) || 'anon') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const holder = ctx._mem = { mem: null, turn: 0, state: null, deps: null, key };
    // 新一轮开始 = 用户已经在聊天里发了新消息。浏览器若还停在「你在操作」（之前 AI 请用户接管的验证码页），自动交还给 AI；
    // 以前只能点左边的状态文字交还，用户在聊天里说「你自己操作」没有任何效果，新一轮一开始又会再请用户接管一次。
    try {
      const L = require('../aegnt/aegnt-live');
      const mine = ctx && ctx.owner ? L.listByOwner(ctx.owner) : [];
      for (const s of mine) { if (s.taken && typeof s.userGive === 'function') { s.userGive(); ctx._liveReleased = true; } }
    } catch (_) { /* [P0] 故意忽略：没有实时窗口或模块不可用，不影响聊天 */ }
    let res;
    // 通知手机悬浮球：服务端开始 / 结束「执行任务中」（球的光效 / 红色靠它）
    let phoneTaskOn = false;
    try { require('../aegnt/phone-bridge').taskBegin(); phoneTaskOn = true; } catch (_) { /* [P0] 故意忽略：手机桥接taskBegin失败不影响聊天流程 */ }
    const phoneTaskOff = () => { if (phoneTaskOn) { phoneTaskOn = false; try { require('../aegnt/phone-bridge').taskEnd(); } catch (_) { /* [P0] 故意忽略：手机桥接taskEnd失败不影响聊天流程 */ } } };
    try { res = await runChatToolsInner(key, sys, messages, opts, ctx); }
    catch (e) {
      phoneTaskOff();
      try { metacog.destroySession(chatSid); } catch (_) { /* [P0] 故意忽略：清理元认知会话失败不影响错误处理 */ }
      // 证书 / TLS / 网络类报错：把出问题的地址带进提示里，不再只有一句「certificate has expired」
      try {
        const raw = String((e && e.message) || '');
        if (e && /certificate|cert_|ssl|tls|self.signed|unable to verify|ECONN|ENOTFOUND|EAI_AGAIN/i.test(raw + ' ' + (e.code || ''))) {
          const u = String((e.config && e.config.url) || (e.request && (e.request._currentUrl || e.request.host)) || e.hostname || e.host || '');
          const host = u.replace(/^(https?:\/\/[^/]+).*$/, '$1');
          if (host && !raw.includes(host)) e.message = raw + '（出问题的地址：' + host + '）';
          console.error('[chat] 网络/证书错误 ｜ ' + (e.code || '') + ' ｜ ' + (host || '地址未知') + ' ｜ ' + String(e.stack || '').split('\n').slice(0, 6).join(' ⏎ '));
        }
      } catch (_) { /* 标注失败不影响原错误 */ }
      // 不管错出在哪一步（模型调用 / 工具 / 收尾），都把已完成的进度存盘：用户点「重试」就从断点接着做
      try { if (ctx._resumeRef) await saveResume(ctx, trimDangling(ctx._resumeRef.msgs), ctx._resumeRef.state); } catch (e2) { console.warn('[resume] 存断点失败：' + errMsg(e2).slice(0, 100)); }
      try { if (holder.mem && holder.turn) { await holder.mem.syncArtifacts(holder.turn, holder.state && holder.state.artifacts); await holder.mem.endTurn(holder.turn, { status: 'error', final: '模型 / 工具出错：' + errMsg(e).slice(0, 300) }); } } catch (e2) { console.warn('[convmem] 出错收尾记录失败：' + errMsg(e2).slice(0, 100)); }
      throw e;
    }
    phoneTaskOff();
    try { metacog.destroySession(chatSid); } catch (_) { /* [P0] 故意忽略：清理元认知会话失败不影响返回 */ }
    try {
      if (holder.mem && holder.turn) {
        await holder.mem.syncArtifacts(holder.turn, holder.state && holder.state.artifacts);
        const aborted = !!(res && res.aborted);
        await holder.mem.endTurn(holder.turn, { status: aborted ? 'interrupted' : (res && String(res.content || '').trim() ? 'done' : 'empty'), final: res && res.content });
      }
    } catch (e2) { console.warn('[convmem] 收尾记录失败：' + errMsg(e2).slice(0, 100)); }
    // 非阻塞反思沉淀经验：仅多步工具调用、产生文件产物或出现过失败时触发
    try {
      const st = holder.state;
      const aborted = !!(res && res.aborted);
      if (!aborted && st && holder.deps && ((st.steps && st.steps.length >= 2) || (st.artifacts && st.artifacts.length > 0) || (st.steps && st.steps.some((s) => !s.ok)))) {
        const reviewModel = typeof aegntAgentCore.roleModelKey === 'function' ? aegntAgentCore.roleModelKey(holder.deps, 'review', holder.key) : holder.key;
        reflexion.reflect({
          prompt: ctx.userText,
          steps: st.steps || [],
          result: String((res && res.content) || '').slice(0, 800),
          status: (st.steps || []).some((s) => !s.ok) ? 'partial' : 'completed',
          modelKey: reviewModel,
          chatOnce: aegntAgentCore.chatOnce,
          deps: holder.deps,
        }).catch((e2) => { console.warn('[reflexion] 聊天反思失败：' + errMsg(e2).slice(0, 100)); });
      }
    } catch (_) { /* [P0] 故意忽略：异步反思失败不影响对话返回 */ }
    return res;
  }

  function depsModelFor(key) {
    const deps = makeAegntDeps({ pinKey: key });
    return deps && deps.MODELS && deps.MODELS[key];
  }

  async function runChatToolsInner(key, sys, messages, { deep, effort: effortOpt }, ctx) {
    const deps = makeAegntDeps({ pinKey: key });
    const T0 = Date.now(); const tlog = (what) => console.log('[timing] ' + what + ' ｜ 累计 ' + (Date.now() - T0) + 'ms');   // 分段计时：pm2 日志里搜 [timing]，看一轮慢在哪一段
    const tools = aegntAgentCore.buildTools(deps, ctx.userText, [], new Set(), { developer: !!ctx.developer })
      .filter((t) => !CHAT_TOOL_DENY.has(t.function.name) && (ctx.developer || !CHAT_TOOL_DEV_ONLY.has(t.function.name)));
    if (require('../files/gplugin').has(ctx.owner)) tools.push(require('../files/gplugin').toolDef);   // 授权过谷歌账号的人才带这个工具
    const smsPlug = require('../files/smsplugin');
    if (smsPlug.has(ctx.owner)) tools.push(smsPlug.toolDef);   // 装了短信插件的人才带这个工具
    const upMem = imgMemPeek(String(ctx.owner || ''));
    const state = { chat: true, signal: ctx.signal || null, prevImage: (upMem && upMem.result) || '', owner: ctx.owner, developer: !!ctx.developer, liveView: ctx.liveView || null, taskSlot: Number(ctx.taskSlot) || 0, leaseTaskSlot: typeof ctx.leaseTaskSlot === 'function' ? ctx.leaseTaskSlot : null, shouldStop: typeof ctx.aborted === 'function' ? ctx.aborted : null, artifacts: [], uploads: (upMem && Array.isArray(upMem.upload) && upMem.upload.length ? upMem.upload.slice() : (Array.isArray(ctx.uploadRefs) ? ctx.uploadRefs.slice() : [])), steps: [], repairedOnce: new Set(), attachments: [], failStreak: {}, banned: new Set(), retried: false };
    let sysTools = sys;
    if (smsPlug.has(ctx.owner)) {
      const devs = smsPlug.view(ctx.owner).filter((d) => d.connected);
      const nums = devs.flatMap((d) => d.phones && d.phones.length ? d.phones : (d.phone ? [d.phone] : []));
      sysTools += '\n\n【短信插件已安装】用户手机装了短信插件并已连接' + (nums.length ? '，本机号码是 ' + nums.join('、') : '') + '。你能用 sms_data 工具读他手机收到的短信：问最近短信就 action=list，问验证码就 action=latest_code，问号码就直接答上面这个。绝对不要说看不到短信、不知道号码——先调 sms_data 再回答。短信只在服务器留30分钟，查不到就如实说最近30分钟没有新短信。';
    }
    let dynTools = '';   // 每轮都变的块（档案目录/图片状态/能力清单/保险库/发送账本/意图/经验/计划）：拼到最后一条 user 末尾，不进 system 前缀
  if (ctx && ctx._liveReleased) dynTools += '\n\n【用户刚把浏览器交还给你】先截图确认当前页面。如果网站人机验证仍然存在，不要识图作答、点击图块、拖动滑块或提交；再次 handoff 请用户亲自完成并点击交还。只有确认人机验证已经消失后，才能继续原任务。普通短信 OTP 登录码不属于图形人机验证，可按用户授权的 phone_fill / sms_code 流程处理。';
    // 对话档案：先把「前面发生过什么」的目录放进系统提示，再开新的一轮记录；给模型 recall_conversation 工具按需读取细节
    let mem = null, turnNo = 0;
    try {
      if (ctx.convKey && ctx.owner) {
        mem = convmem.open(String(ctx.owner), String(ctx.convKey));
        if (mem) {
          dynTools += await mem.digestSection();   // async：不 await 会把 "[object Promise]" 拼进系统提示
          if (ctx.turnRef && ctx.turnRef.n) turnNo = ctx.turnRef.n;   // 同一条消息换模型重试：沿用同一轮，步骤接着记
          else { turnNo = await mem.beginTurn({ user: ctx.userText, uploads: ctx.uploadRefs }); if (ctx.turnRef) ctx.turnRef.n = turnNo; }
          tools.push(convmem.RECALL_DEF);
          if (ctx._mem) { ctx._mem.mem = mem; ctx._mem.turn = turnNo; ctx._mem.state = state; }
        }
      }
    } catch (e) { console.warn('[convmem] 本轮档案停用：' + errMsg(e).slice(0, 100)); mem = null; }
    // 长期记忆工具：登录账号都有（各自隔离）；记忆要点已由 server.js 注入系统提示，这里只给读写工具
    if (ctx.owner) { try { longmem.init(env.DATA_DIR); longmem.TOOL_DEFS.forEach((t) => tools.push(t)); } catch (_) { /* 记忆工具挂不上不影响聊天 */ } }
    // VPN 订阅：只有授权账号（开发者 / VPN_ALLOWED_EMAILS）并且服务器配了 VPN_SUB_URL 才给这个工具
    const vpnOn = !!(vpn && ctx.vpnAllowed && vpn.enabled());
    if (vpnOn) { vpn.toolDefs(ctx).forEach((t) => tools.push(t)); sysTools += vpn.systemHint(ctx); }
    // API 卡片：所有登录账号都有（申请 / 重置走 /api/quota/*，限制都在服务端）
    if (apiCard) { tools.push(apiCard.TOOL_DEF); sysTools += apiCard.systemHint(); }
    // 聊天卡片：所有登录账号都有；VPN 占位符只有授权账号能用（cards.js 里校验）
    if (cards) { tools.push(cards.TOOL_DEF); sysTools += cards.systemHint(vpnOn, !!ctx.developer); }
    // 用户在任务里规定「生图只能用浏览器调微软 AI」：代码层拦 generate_image，也不因为「没调用 generate_image」去逼模型（见 chat-tool-helpers.js）
    const onlyBrowserImg = imagesOnlyViaBrowser(ctx.userText, messages) && tools.some((t) => t.function.name === 'browser');
    const facts = [];
    if (state.uploads.length) facts.push('用户最近上传的图片（' + state.uploads.length + ' 张）保存在服务器上：generate_image 的 use_uploaded_images、browser upload 的 source="upload"、set_avatar 的 source="upload" 都能直接用，不需要用户重新发图。');
    if (state.prevImage) facts.push('上一轮生成的图还在：generate_image 的 edit_last_image=true 可以接着它改。');
    if (facts.length) dynTools += '\n\n【当前图片状态】' + facts.join('');
    if (onlyBrowserImg) dynTools += '\n\n【本轮硬性规定（来自用户）】生图只能使用浏览器调用微软 AI（Copilot）；generate_image 这一轮不能用，用了会被系统拦下。需要视频首帧也先用微软 AI 出图。';
    sysTools += '\n\n' + aegntAgentCore.capabilityFacts(tools, { manualHint: CHAT_MANUAL_HINT });   // 工具说明书基本稳定，留 system 作缓存前缀
    try { if (tools.some((t) => t.function.name === 'account_lookup') && ctx.owner && tools.some((t) => t.function.name === 'browser')) dynTools += require('../aegnt/aegnt-vault').section(String(ctx.owner)); } catch (_) { /* [P0] 故意忽略：保险库提示失败不影响系统提示构建 */ }   // 账号保险库：这个用户已存的站点列表（不含密码）+ 取用规则
    try { if (tools.some((t) => t.function.name === 'browser') && ctx.owner) dynTools += aegntBrowser.sentLedgerSection(String(ctx.owner)); } catch (_) { /* [P0] 故意忽略：发送账本获取失败不影响系统提示构建 */ }   // 发送账本：这个账号 6 小时内已发出的评论 / 回复（点「重试」/ 开新任务也看得到，不会重发）
    if (ctx._mem) { ctx._mem.deps = deps; ctx._mem.state = state; }
    // 目标解析、意图解析与历史经验检索互不依赖：同时发出，减少串行等待
    const _prevCtx = messages.slice(-7, -1).map((m) => String(typeof m.content === 'string' ? m.content : '').slice(0, 400)).join('\n');
    const _prevUser = messages.slice(-7, -1).filter((m) => m && m.role === 'user').map((m) => String(typeof m.content === 'string' ? m.content : '').slice(0, 400)).join('\n');
    const _toolNames = tools.map((t) => t.function.name);
    if (!process.env.NODE_TEST_CONTEXT && tools.some((t) => t.function.name === 'browser') && BROWSER_TALK_RE.test(String(ctx.userText || '')) && !(ctx.owner && aegntLive.byOwner(String(ctx.owner)))) {
      try { aegntBrowser.warm().catch(() => {}); } catch (_) { /* [P0] 故意忽略：浏览器预热失败不影响模型推理 */ }
    }
    const _goalP = ctx.noGoal ? Promise.resolve(null) : GC.extract({ prompt: ctx.userText, previousContext: _prevCtx, prevUser: _prevUser, resume: !!ctx.resume }, { chatOnce: aegntAgentCore.chatOnce, deps, modelKey: key, roleModelKey: aegntAgentCore.roleModelKey }).catch((e) => { console.warn('[goal] 出错，已放行：' + errMsg(e).slice(0, 100)); return null; });
    const _intentP = ctx.noGoal ? Promise.resolve(null) : aegntIntent.extract(deps, key, { userText: ctx.userText, history: messages, toolNames: _toolNames, browserOpen: !!(ctx.owner && aegntLive.byOwner(String(ctx.owner))) }).catch((e) => { console.warn('[intent] 出错，已放行：' + errMsg(e).slice(0, 100)); return null; });
    const _expP = ctx.noGoal ? Promise.resolve([]) : raceDeadline(reflexion.retrieveRelevant(ctx.userText, _toolNames), Number(process.env.AEGNT_PREP_RX_MS === undefined ? 3000 : process.env.AEGNT_PREP_RX_MS) || 0, [], 'prep.经验检索(chat)');
    const [intent, goalInit, initExps] = await Promise.all([_intentP, _goalP, _expP]);
    if (intent) { dynTools += aegntIntent.section(intent); console.log('[intent] ' + intent.kind + ' ｜ ' + intent.goal + (intent.must_not.length ? ' ｜ 不能：' + intent.must_not.join('、') : '') + ' ｜ 用户：' + String(ctx.userText || '').replace(/\s+/g, ' ').slice(0, 40)); }
    if (initExps && initExps.length) {
      try { const expTxt = reflexion.formatForPrompt(initExps); if (expTxt) dynTools += '\n' + expTxt; } catch (_) { /* [P0] 故意忽略：经验注入失败不影响对话 */ }
    }
    tlog('并行前置完成（' + (intent ? intent.kind : '无合同') + (initExps && initExps.length ? ' · 经验' + initExps.length + '条' : '') + '）');
    // 目标合同：用户给了终点（「出了一单再汇报」「没说停不要停」…）→ 没达成前不许收尾，碰壁自己换路，只有 goal_done（附证据）能结束
    let goal = goalInit || null;
    if (goal) {
      state.goal = goal; state.shouldStop = () => !!(ctx.aborted && ctx.aborted());
      if (goal.forever) {   // [P9] 永不结束的任务：落盘，服务器重启后可从备忘接着做
        if (ctx.resumeMemo) goal.memo = String(ctx.resumeMemo).slice(0, 500);
        if (typeof ctx.foreverSave === 'function') { try { ctx.foreverSave({ memo: goal.memo || '' }); } catch (_) { /* [P0] 故意忽略：落盘失败不影响任务本身 */ } }
      }
      dynTools += GC.section(goal); tools.push(...GC.TOOL_DEFS);
      console.log('[goal] 聊天 ｜ ' + goal.goal + ' ｜ 完成条件：' + goal.doneWhen.join('；'));
    }
    if (!goal && GC.isInterjection(ctx.userText)) dynTools += '\n\n【用户这一句是在向你提问 / 追问 / 催你回答】先用文字直接回答他的问题（用已有的数据；最多再查一两个必要的工具），回答完再说你接下来打算怎么做。不要闷头继续调用工具，不要不吭声。';
    const team = createTeam(aegntAgentCore);
    const teamTools = tools.slice();   // 员工只能从这份（不含 delegate 本身）里按各自白名单取工具
    if (team.enabled && teamTools.length) { tools.push(team.DELEGATE_DEF); sysTools += team.TEAM_HINT; if (intent && intent.kind === 'batch_operation') dynTools += team.TEAM_FORCE_HINT; else if (team.looksMultiTask(ctx.userText)) dynTools += team.TEAM_MULTI_HINT; }
    // 复杂任务先出执行计划（以前只有 Agent 入口有）
    try {
      const PLN = require('../aegnt/adaptive-planner');
      // 后台任务步骤已经由 TaskEngine 规划；这里再次调用规划模型只会重复拆解。
      if (!ctx.noGoal && !ctx.resume && !goal && PLN.shouldPlan(String(ctx.userText || ''), [], { phase: 'start', sessionKey: 'chat:' + String(ctx.owner || 'anon'), failStreak: 0, messageCount: messages.length, stepsWithoutOutput: 0 })) {
        const plan = await PLN.generatePlan({ prompt: String(ctx.userText || ''), attachments: [], tools: _toolNames, chatOnce: aegntAgentCore.chatOnce, deps, modelKey: key });
        dynTools += PLN.formatForPrompt(plan);
      }
    } catch (e) { console.warn('[planner] 聊天规划失败，直接执行：' + errMsg(e).slice(0, 120)); }
    // 按任务裁剪工具（目标任务 / 断点续做不裁）；员工用的 teamTools 在上面已经复制，不受影响
    const toolDefBaselineChars = JSON.stringify(tools).length;
    const deferred = TOOL_DEFER.apply(tools, [ctx.userText].concat(messages.slice(-6).map((m) => (typeof m.content === 'string' ? m.content.slice(0, 600) : ''))).join('\n'));
    if (deferred) dynTools += '\n\n【暂未加载的工具】' + deferred.names.join('、') + '：要用时先调用 load_tools 取回（它们仍属于你的能力范围）。';
    // 历史消息自带的图片不能在这里丢掉：近图追问时图挂在发图那条 user 消息上（data URL / https 才直发；
    // /chat-images/ 短链接由 server.js 转成 directImages 附到最后一条，这里跳过避免给模型无效地址）
    const msgs = [{ role: 'system', content: sysTools }].concat(messages.map((m) => {
      const imgs = (Array.isArray(m.images) ? m.images : []).filter((u) => /^(data:image\/|https?:\/\/)/.test(String(u || '')));
      if (m.role === 'user' && imgs.length && !(ctx.directImages && ctx.directImages.length)) {
        return { role: 'user', content: [{ type: 'text', text: String(m.content || '') || '请看图片' }].concat(imgs.slice(0, 3).map((u) => ({ type: 'image_url', image_url: { url: u } }))) };
      }
      return { role: m.role, content: m.content };
    }));
    if (dynTools) {   // 动态块拼到最后一条 user 末尾：system+历史前缀跨轮不变，前缀缓存可命中
      for (let i = msgs.length - 1; i >= 1; i--) {
        if (msgs[i].role === 'user' && typeof msgs[i].content === 'string') { msgs[i] = Object.assign({}, msgs[i], { content: msgs[i].content + dynTools }); break; }
      }
    }
    if (ctx.directImages && ctx.directImages.length) {   // 所选模型能看图：本条用户消息直接带图（不再先转文字）
      for (let i = msgs.length - 1; i >= 1; i--) {
        if (msgs[i].role === 'user') { msgs[i] = { role: 'user', content: [{ type: 'text', text: String(msgs[i].content || '') || '请看图片' }].concat(ctx.directImages.map((u) => ({ type: 'image_url', image_url: { url: u } }))) }; break; }
      }
    }
    ctx._resumeRef = { msgs, state };   // 外层出错时据此存断点
    const effort = effortOpt || (deep ? 'high' : 'medium');
    state.effort = effort;   // 生成网页时沿用同一档推理强度（3D 页面用）
    const maxTokens = DEEPSEEK_MAX_TOKENS;
    let overflowRetries = 0;   // 上下文超长被拒绝后，压缩重试的次数（最多 2 次）
    const offered = new Set(tools.map((t) => t.function.name));   // 只有这一轮真正给了模型的工具才允许执行（模型瞎编 / 文字里写的工具名一律不执行）
    let used = false;
    let markupRetries = 0;
    let effortNow = effort;   // 空回复重试时降成「不深度思考」：深度思考把输出额度 / 时间耗光是空回复最常见的原因
    let emptyRetries = 0;   // 模型这一步既没调用工具、也没写任何字（空回复）：最多让它接着做 2 次
    let imageUsed = false;   // 这一轮有没有真的调用过 generate_image
    let browserUsed = false;   // 这一轮有没有真的调用过 browser
    // 回复草稿被拦下重来的总预算：说了要做没做 / 没调浏览器却说做了 / 没画图却说画好了 / 核对员说没依据，四种拦截共用，见 draft-budget.js
    const draftBudget = createDraftBudget({ maxRewrites: AGENT_POLICY.ABUNDANT_BUDGETS.draftRewritesMax, maxJudgements: AGENT_POLICY.ABUNDANT_BUDGETS.draftJudgementsMax });
    // 工具生成的网页（已过 verifyHtmlRuntime 验收）按文件标签附在回复后面，交给下游统一的文件卡片流程
    const withArtifacts = (content) => {
      let out = String(content || '');
      const htmls = state.artifacts.filter((a) => a && a.type === 'html' && typeof a.content === 'string' && a.content);
      if (htmls.length && ctx.tag) {   // 模型自己写的空壳 / 同名文件标签先剥掉，否则下面看到「回复里已有文件标签」就不附真页面（曾交付 1 B 空文件）
        const sf = require('./html-deliver-gate').stripStubFileTags(out, ctx.tag, htmls);
        if (sf.stripped.length) { console.warn('[deliver] 回复里的网页文件标签被剥掉，改用工具产物：' + sf.stripped.join('、')); out = sf.out; }
      }
      if (htmls.length && ctx.tag && !out.includes('<' + ctx.tag + ' name=')) {
        // 同名文件重生成时 pushArtifact 已经替换成最新一版；不同文件名 = 用户要的是多个页面，全部附上
        // （以前只留最后一份：一次要两个页面，第一个页面生成了、验收也过了，却没附上，模型还说「都附在回复里了」）
        // 自检硬失败（空壳 / 运行报错）的页面不交付；软问题的仍附上并说明（见 html-deliver-gate.js）
        const HDG = require('./html-deliver-gate');
        const { deliver, dropped } = HDG.pickDeliverableHtml(htmls);
        deliver.forEach((keep) => { out += '\n<' + ctx.tag + ' name="' + keep.filename + '">\n' + keep.content + '\n</' + ctx.tag + '>'; });
        out += HDG.droppedNote(dropped);
        out += HDG.softFailNote(deliver);   // [P5-fix] 带着未通过项交付时，如实写出原因（不再只靠模型自己的措辞）
      }
      // 其他文本类产物（工具返回的 txt / json / csv 等）也作为文件卡片附上
      if (ctx.tag) {
        state.artifacts.filter((a) => a && a.type !== 'html' && a.type !== 'image' && a.type !== 'video' && typeof a.content === 'string' && a.content && a.filename && !out.includes('name="' + a.filename + '"'))
          .slice(-3).forEach((a) => { out += '\n<' + ctx.tag + ' name="' + a.filename + '">\n' + a.content + '\n</' + ctx.tag + '>'; });
      }
      return out;
    };
    // 浏览器截图等图片产物：作为图片附件随回复返回（聊天界面和画图结果同样显示）
    const imageAtts = () => state.artifacts.filter((a) => a && a.type === 'image' && /^(data:image\/|https?:\/\/|\/)/.test(String(a.url || a.content || '')))
      .map((a) => ({ kind: 'image', name: a.filename || 'screenshot.jpg', url: a.url || a.content }))
      .concat(state.artifacts.filter((a) => a && a.type === 'video' && /^\/(api\/wenjian\/file\?id=[a-f0-9]{24}|media-files\/[a-f0-9]{24}\.mp4|api\/video\/play\/[a-f0-9]{12})$/.test(String(a.url || '')))   // 文件库 / 生成的视频：聊天里直接播放
        .map((a) => ({ kind: 'video', name: a.filename || 'video.mp4', url: a.url })))
      .concat(state.artifacts.filter((a) => a && a.type === 'file' && /^\/api\/wenjian\/file\?id=[a-f0-9]{24}(&dl=1)?$/.test(String(a.url || '')))   // 文件库里的任意文件：作为文件卡片（带下载按钮）
        .map((a) => ({ kind: 'file', name: a.filename || 'file', url: a.url, size: Number(a.size) || 0 })))
      .concat(state.artifacts.filter((a) => a && a.type === 'remote_file' && /^https?:\/\/[^\s]+$/i.test(String(a.url || '')))   // 直链下载卡片：点一下从原网址直接下，不经过服务器
        .map((a) => ({ kind: 'rfile', name: a.filename || 'file', url: a.url, size: Number(a.size) || 0, mode: a.mode === 'frame' ? 'frame' : 'tab', host: String(a.host || '') })))
      .concat(state.artifacts.filter((a) => a && a.type === 'page' && /^\/api\/wenjian\/file\?id=[a-f0-9]{24}&dl=1$/.test(String(a.url || '')) && /^\/api\/wenjian\/file\?id=[a-f0-9]{24}$/.test(String(a.previewUrl || '')))   // 文件库里的网页：原样发，带预览（不走自检重写）
        .map((a) => ({ kind: 'page', name: a.filename || 'page.html', url: a.url, size: Number(a.size) || 0, previewUrl: a.previewUrl })))
      .concat(state.artifacts.filter((a) => a && a.type === 'app' && /^\/api\/wenjian\/file\?id=[a-f0-9]{24}&dl=1$/.test(String(a.url || '')))   // 编译好的安卓应用：应用卡片（预览 + APK + 源码 zip）
        .map((a) => ({ kind: 'app', name: a.filename || 'app.apk', url: a.url, size: Number(a.size) || 0, zipUrl: a.zipUrl || '', zipSize: Number(a.zipSize) || 0, previewUrl: a.previewUrl || '' })))
      .concat(apiCard ? apiCard.attsOf(state.artifacts) : [])   // 「我的 API」卡片：不带任何密钥，按钮由前端调 /api/quota/*
      .concat(vpn ? vpn.attsOf(state.artifacts) : [])   // VPN 订阅卡片：只带摘要，完整链接点按钮时才向 /api/vpn/link 现取
      .concat(state.artifacts.filter((a) => a && a.type === 'perm_card' && a.card).map((a) => ({ kind: 'perm', name: a.card.title, card: a.card })))   // 权限控制台卡片
      .concat(cards ? cards.attsOf(state.artifacts) : []);   // AI 自己做的卡片：按钮里的 VPN 链接是占位符，点击时才替换
    // 收尾：模型在不能 / 不该调工具时还吐了工具调用文字 → 剥掉；剥完没剩多少有用内容，就不带工具再问一次要结论
    const wrapUp = async (partial) => {
      let text = chatGuard.stripToolMarkup(partial);
      if (text.replace(/\s+/g, '').length >= 20) return text;
      msgs.push({ role: 'user', content: CHAT_NO_MORE_TOOLS });
      try {
        const r2 = await aegntAgentCore.chatOnce(deps, key, msgs, undefined, effort, maxTokens);
        text = chatGuard.stripToolMarkup((r2.message || {}).content || '');
      } catch (e) { console.warn('⚠️ 聊天工具收尾重问失败：', errMsg(e).slice(0, 120)); }
      return text.trim() ? text : '这次工具没有跑完整，我没法给出可靠的结果。你可以让我再试一次，或者把范围缩小一点。';
    };
    const STEPS_CAP = goal ? Infinity : CHAT_TOOL_STEPS;   // 有终点的任务不设步数上限
    const foldHead = msgs.length;   // 折叠历史时保护 system + 对话上文 + 用户这条请求
    let upRetries = 0;   // 上游断连时，同一步原地重试的次数（最多 2 次）
    try {   // 断点续跑：同一句话在同一对话里重试，且上次是停在模型调用失败上 → 接上存档（消息 / 工具结果 / 网页 / 步骤都还在）
      const rs = await loadResume(ctx);
      if (rs) {
        msgs.length = 1;   // 保留新的系统提示
        rs.msgs.forEach((m) => msgs.push(m));
        (rs.artifacts || []).forEach((a) => state.artifacts.push(a));
        (rs.steps || []).forEach((s) => state.steps.push(s));
        used = state.steps.length > 0;
        msgs.push({ role: 'user', content: '（系统提示：上一次因为上游连接中断停在了这里。上面已经完成的步骤、已生成的网页和工具结果都还在，请从断点接着往下做：不要从头重做，也不要重新生成已有的网页，用 edit_html_page / browser 在现有成果上继续。）' });
        try { ctx.emit('note', { text: '↻ 已从上次中断的地方接着做（已完成 ' + state.steps.length + ' 步，之前的成果都还在）' }); } catch (_) { /* 推送失败不影响任务 */ }
        console.log('[resume] 已接上断点：' + state.steps.length + ' 步');
      }
    } catch (e) { console.warn('[resume] 读断点失败，按新任务处理：' + errMsg(e).slice(0, 100)); }
    const failGuard = createFailGuard();   // [P8] 本轮的失败计数
    let phoneVisionChecked = false;   // 手机任务里只检测一次看图能力（检测不确定时别每一步都重测）
    let seenKey = key;   // 真正回答这一轮的模型（额度用完会自动换，换了以后要按新模型判断能不能看图）
    // 正文边写边推给前端（合并成约 60ms 一批，免得一个字一个事件）；前端只当「预览」，最终内容仍以 done 为准。
    // 目标任务（没达成会被拦回去重写）不推，免得用户看到一段马上作废的草稿。
    let _dBuf = '', _dTimer = null;
    const flushDelta = () => { if (_dTimer) { clearTimeout(_dTimer); _dTimer = null; } if (_dBuf) { const t = _dBuf; _dBuf = ''; try { ctx.emit('delta', { t }); } catch (_) { /* 推送失败不影响任务 */ } } };
    const onDelta = (t) => {
      if (t == null) { _dBuf = ''; if (_dTimer) { clearTimeout(_dTimer); _dTimer = null; } try { ctx.emit('delta_reset', {}); } catch (_) { /* 推送失败不影响任务 */ } return; }
      _dBuf += t; if (!_dTimer) _dTimer = setTimeout(flushDelta, 60);
    };
    let lastMetacogStep = 0;
    const chatSid = ctx._chatSid || ('chat_' + String(ctx.owner || 'anon') + '_' + Date.now().toString(36));
    for (let step = 1; step <= STEPS_CAP; step++) {
      const lastStep = step === STEPS_CAP;   // 最后一步不再给工具，逼模型直接给结论
      if (ctx.aborted && ctx.aborted()) return { content: '', finish: 'stop', usedTools: used, atts: imageAtts(), aborted: true };   // 用户点了停止 / 断开了连接：不再继续烧钱
      try {
        if (step === 1) metacog.setGoal(chatSid, ctx.userText);
        if (step - lastMetacogStep >= 2 && used) {
          const mcInt = metacog.checkIntervention(chatSid, ctx.userText);
          if (mcInt) {
            lastMetacogStep = step;
            const mcHint = metacog.formatInterventionHint(mcInt);
            if (mcHint) msgs.push({ role: 'user', content: mcHint });
            if (mcInt.severity === 'high' && effortNow !== 'high') effortNow = 'high';
            try { ctx.emit('note', { text: '[metacog] ' + mcInt.reason }); } catch (_) { /* 推送失败不影响任务 */ }
          }
        }
      } catch (_) { /* [P0] 故意忽略：元认知检查失败不阻塞对话 */ }
      if (Number.isFinite(STEPS_CAP) === false) {
        aegntAgentCore.compactHistory(msgs, chatSid, {
          keep: AGENT_POLICY.ABUNDANT_BUDGETS.compactKeepRich,
          toolMax: AGENT_POLICY.ABUNDANT_BUDGETS.compactToolThresholdRich,
          toolKeep: AGENT_POLICY.ABUNDANT_BUDGETS.compactToolKeepRich,
          argMax: AGENT_POLICY.ABUNDANT_BUDGETS.compactArgThresholdRich,
          readKeepFull: AGENT_POLICY.ABUNDANT_BUDGETS.readKeepFull,
        });
      }
      if (goal && !goal.achieved) {
        if (msgs.length > 60 + foldHead && GC.foldHistory(msgs, goal, state.steps, { head: foldHead })) console.log('[goal] 对话太长，已折叠旧历史');
        if (step > 1 && step % 12 === 0) msgs.push({ role: 'user', content: GC.reminder(goal, step) });
        if (goal.forever && typeof ctx.foreverSave === 'function' && (goal.memo || '') !== (goal._savedMemo || '')) {   // [P9] 备忘变了就落盘
          goal._savedMemo = goal.memo || '';
          try { ctx.foreverSave({ memo: goal._savedMemo }); } catch (_) { /* [P0] 故意忽略：落盘失败不影响任务本身 */ }
        }
      }
      ctx.emit('thinking', { step, max: Number.isFinite(STEPS_CAP) ? STEPS_CAP : 0 });   // 每一轮开始都报（以前第一轮不报，卡片会空着好几分钟）
      let r;
      const _tm = Date.now();
      if (step > 1) onDelta(null);   // 上一步的草稿作废
      // 推理字数 + 心跳：模型调用期间每 6 秒告诉前端「已等多久、已推理多少字」，避免整段时间看起来像卡死
      let _reason = 0;
      let _rtail = '', _rLast = 0, _activeModelCallId = '';
        const _onReason = (n, t) => { _reason = n; if (t) { _rtail = (_rtail + String(t)).slice(-3000); const now = Date.now(); if (now - _rLast >= 800) { _rLast = now; try { ctx.emit('reason', { tail: _rtail.slice(-1500), chars: n }); } catch (_) { /* 推送失败不影响任务 */ } } } };
      const _copts = { onDelta: (goal && !goal.achieved) ? undefined : onDelta, onReason: _onReason, signal: ctx.signal || undefined, onLifecycle: (type, data) => { if (data && data.callId) _activeModelCallId = String(data.callId); try { ctx.emit(type, Object.assign({ step }, data || {})); } catch (_) { /* 生命周期记录失败不影响模型调用 */ } } };
      const _fmtWait = (ms) => { const s = Math.round(ms / 1000); return s >= 60 ? (Math.floor(s / 60) + '分' + (s % 60) + '秒') : (s + '秒'); };
      const _hb = setInterval(() => {
        try {
          const rs = _reason >= 1000 ? (_reason / 1000).toFixed(1) + 'k' : String(_reason);
          ctx.emit('working', { callId: _activeModelCallId, text: '第 ' + step + ' 轮 · 模型处理中，已等 ' + _fmtWait(Date.now() - _tm) + (_reason ? ' · 已推理约 ' + rs + ' 字' : '') });
        } catch (_) { /* 推送失败不影响任务 */ }
      }, 6000);
      BSLIM.foldOld(msgs);   // 只有最近一次浏览器返回保留全文，更早的折叠成摘要
      {   // 发给模型之前：超过预算就先压缩最旧的内容（工具返回 / 旧正文 / 旧图片）；重试时预算减半
        const _lim = overflowRetries ? Math.floor(CHAT_CONTEXT_CHARS / 2) : CHAT_CONTEXT_CHARS;
        const _before = aegntAgentCore.contextChars(msgs);
        const _after = aegntAgentCore.fitContextBudget(msgs, _lim, { keep: AGENT_POLICY.ABUNDANT_BUDGETS.compactKeepRich, readKeepFull: AGENT_POLICY.ABUNDANT_BUDGETS.readKeepFull });
        if (_after < _before) console.log('[budget] 上下文 ' + _before + ' → ' + _after + ' 字，已压缩较早的内容（预算 ' + _lim + '）');
      }
      const _ctxS = CTXSTATS.enabled() ? CTXSTATS.measure(msgs, lastStep ? undefined : tools, { toolDefBaselineChars: lastStep ? 0 : toolDefBaselineChars }) : null;
      try { r = await callToolModel(deps, key, msgs, tools, effortNow, maxTokens, lastStep, _copts); clearInterval(_hb); flushDelta(); if (goal) goal.modelFails = 0; upRetries = 0; if (r && Array.isArray(r.switches)) r.switches.forEach((sw) => { try { ctx.emit('note', { text: '模型切换：' + sw.text }); } catch (_) { /* 推送失败不影响任务 */ } }); }
      catch (e) {
        clearInterval(_hb);
        flushDelta();
        if (overflowRetries < 2 && !(ctx.aborted && ctx.aborted()) && isContextOverflow(e)) {
          overflowRetries++;
          console.warn('⚠️ 上下文超出模型上限，压缩后重试（' + overflowRetries + '/2）：' + errMsg(e).slice(0, 120));
          step--; continue;
        }
        if (goal && !goal.achieved && !(ctx.aborted && ctx.aborted()) && (goal.modelFails = (goal.modelFails || 0) + 1) <= 30) {   // 有终点的任务：模型暂时全挂了也不收工，等一会儿重试
          console.warn('⚠️ [goal] 模型暂时不可用，30 秒后重试（' + goal.modelFails + '/30）：' + errMsg(e).slice(0, 100));
          await GC.wait({ seconds: 30 }, goal, () => !!(ctx.aborted && ctx.aborted()), null);
          step--; continue;
        }
        // 上游断连（连接中途关闭 / 响应不完整 / 网络抖动）：同一步原地再试最多 2 次，msgs 和已完成步骤原样保留
        if (aegntModels.classifyError(e) === 'transient' && !(ctx.aborted && ctx.aborted()) && (upRetries += 1) <= 2) {
          const _w = 5000 * upRetries;
          console.warn('⚠️ 上游断连，' + (_w / 1000) + ' 秒后原地重试第 ' + upRetries + '/2 次：' + errMsg(e).slice(0, 100));
          try { ctx.emit('note', { text: '⚠ 上游连接中断（' + errMsg(e).slice(0, 80) + '），' + (_w / 1000) + ' 秒后自动重试第 ' + upRetries + '/2 次，已完成的步骤和进度都保留' }); } catch (_) { /* 推送失败不影响任务 */ }
          await new Promise((r) => setTimeout(r, _w));
          step--; continue;
        }
        throw e;   // 进度由外层统一存断点（见 runModelWithChatTools）
      }
      tlog('模型第 ' + step + ' 步 ' + (Date.now() - _tm) + 'ms');
      if (_ctxS) { const _l = CTXSTATS.line(step, _ctxS, r && r.usage); console.log(_l); try { ctx.emit('note', { text: _l }); } catch (_) { /* 推送失败不影响任务 */ } }
      TRACE.record('turn', 'model_step_' + step, 'ok', Date.now() - _tm);
      try { ctx.emit('model_done', { step, ms: Date.now() - _tm }); } catch (_) { /* 推送失败不影响任务 */ }   // 这一轮模型用了多久：执行日志里能看出慢在哪一步
      if (r && r.usedKey) seenKey = r.usedKey;
      let msg = r.message || {};
      let tcs = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).filter((c) => c.type === 'function');
      // 模型把工具调用写成了文字（<｜DSML｜…>）：完整的还原成正式调用照常执行；被截断的不执行，让它重新正规调用；绝不原样给用户看
      if (!tcs.length && chatGuard.hasToolMarkup(msg.content)) {
        const pm = chatGuard.parseToolMarkup(msg.content);
        if (pm.calls.length && !lastStep) {
          console.warn('⚠️ 模型把工具调用写成了文字，已还原并执行：' + pm.calls.map((c) => c.function.name).join(','));
          tcs = pm.calls;
          msg = Object.assign({}, msg, { content: pm.clean, tool_calls: pm.calls });
        } else if (!lastStep && markupRetries < 2) {
          markupRetries++;
          console.warn('⚠️ 模型的工具调用文字不完整（多半被截断），不执行，要求重新调用（第 ' + markupRetries + ' 次）');
          msgs.push({ role: 'assistant', content: pm.clean || '（上一条工具调用没有发完整）' });
          msgs.push({ role: 'user', content: '【系统】你上一条的工具调用格式不对或被截断，没有执行。请重新正式调用工具，参数里的代码写短一点；不需要工具就直接回答。' });
          continue;
        }
      }
      { const ids = new Set(); for (const c of tcs) { let id = String(c.id || ''); if (!id || ids.has(id)) id = 'call_' + crypto.randomUUID(); c.id = id; ids.add(id); } }
      if (!tcs.length && !lastStep && !String(msg.content || '').trim() && emptyRetries < 3 && !(ctx.aborted && ctx.aborted())) {
        // 空回复（多半是上下文太长 / 思考太久被截断）：以前直接当作「本轮完成」，前端就报「白莉没有回话」，前面十几步的成果全丢。现在让它接着往下做。
        emptyRetries++; effortNow = 'low';
        // 空回复常见于服务商限流 / 抖动：立刻重发只会再被拒，先退避一会儿（3s、8s、15s，带抖动），期间用户点了停止就不等
        { const waitMs = [3000, 8000, 15000][emptyRetries - 1] * (0.8 + Math.random() * 0.4); const until = Date.now() + waitMs;
          while (Date.now() < until && !(ctx.aborted && ctx.aborted())) await new Promise((res) => setTimeout(res, 500)); }
        console.warn('⚠️ 模型这一步是空回复（finish=' + (r.finish || '?') + '，思考内容 ' + String(msg.reasoning_content || '').length + ' 字，耗时 ' + (Date.now() - _tm) + 'ms），关掉深度思考让它接着做（第 ' + emptyRetries + ' 次）');
        msgs.push({ role: 'assistant', content: '（这一步没有输出）' });
        msgs.push({ role: 'user', content: '【系统】你上一步没有输出任何内容（可能是思考太久被截断）。请接着刚才的进度往下做：还需要工具就直接调用工具（参数写短一点），已经做完就给用户一条完整的最终回复。' });
        continue;
      }
      if ((!tcs.length || lastStep) && goal && !goal.achieved && !(ctx.aborted && ctx.aborted())) {   // 目标没达成：只回文字不算做事，推回去继续
        goal.idleTurns++;
        msgs.push({ role: 'assistant', content: chatGuard.stripToolMarkup(String(msg.content || '')).slice(0, 2000) || '（无）' });
        msgs.push({ role: 'user', content: GC.rejectNote(goal, 'text') });
        console.warn('[goal] 目标未达成，已拦下收尾（第 ' + goal.rejects + ' 次）：' + String(msg.content || '').replace(/\s+/g, ' ').slice(0, 60));
        if (goal.idleTurns >= 3) await GC.wait({ seconds: Math.min(120, 10 * goal.idleTurns) }, goal, () => !!(ctx.aborted && ctx.aborted()), null);   // 连续没动作：退避，防止空转烧 token
        continue;
      }
      if (!tcs.length && !lastStep && !used && !String(msg.content || '').trim() && !(ctx.aborted && ctx.aborted())) {
        // 重试用完仍是空：一步都没做成，没有成果可丢——明确报错（前端会把内容放回输入框、可再发一次），不要悄悄返回空字符串变成「白莉没有回话」
        throw new Error('模型连续几次没有返回内容（多半是服务商限流或网络抖动），请过一会儿再发一次');
      }
      if (!tcs.length || lastStep) {
        let content = msg.content || '';
        if (chatGuard.hasToolMarkup(content)) content = await wrapUp(content);
        // 这一轮没有调用 browser，回复却说「已点击 / 已关闭 / 已退出 / 已切换」：不放行，强制它先真正调用工具（只强制一次，之后仍然声称就在回复后面如实标注）
        // 回复说「画好了 / 已生成」，这一轮却没调用 generate_image、也没有任何图片产物：不放行，要求它先真正调用（只强制一次）
        if (draftBudget.canRewrite(lastStep) && !imageUsed && !onlyBrowserImg && offered.has('generate_image') && IMAGE_CLAIM_RE.test(content) && !state.artifacts.some((a) => a && a.type === 'image' && !/^(screenshot-|douyin-login-)/.test(String(a.filename || '')))) {
          draftBudget.spendRewrite();
          console.warn('⚠️ 没调用 generate_image 却声称图已画好，强制先调用工具：' + content.replace(/\s+/g, ' ').slice(0, 60));
          msgs.push({ role: 'assistant', content: content || '（无）' });
          msgs.push({ role: 'user', content: '【系统】你这一轮没有调用 generate_image，却说图已经画好了，这不成立：文字描述不会产生图片，用户什么都没看到。如果用户要的是图，现在就调用 generate_image（要 N 张不同的图就调用 N 次，每次一个独立、完整的 prompt）；如果其实不需要画图，就如实更正刚才的说法。' });
          continue;
        }
        // 只说不做：回复结尾承诺「我下一张就按这个方向出 / 这就去做」，这一步却没有调用任何工具 → 不放行，要求它现在就调用工具去做（最多 2 次）
        if (draftBudget.canRewrite(lastStep) && tools.length && promisesWithoutAction(content)) {
          draftBudget.spendRewrite();
          console.warn('⚠️ 说了要做却没调用工具，强制现在就做（预算 ' + draftBudget.stats().rewrites + '/' + draftBudget.stats().maxRewrites + '）：' + content.replace(/\s+/g, ' ').slice(-60));
          msgs.push({ role: 'assistant', content: content || '（无）' });
          msgs.push({ role: 'user', content: '【系统】你上一条说了「接下来要做」，但这一步没有调用任何工具，所以什么都没发生，用户只看到你在说。不要再预告、不要再征求意见：现在就调用工具去做' + (onlyBrowserImg ? '（生图 = 用 browser 打开 https://copilot.microsoft.com/ 写提示词，wait_done 等出图，download_image 取回）' : '') + '，做完把真实结果直接给用户。如果其实做不了，就如实说做不了和原因，不要承诺。' });
          continue;
        }
        if (draftBudget.canRewrite(lastStep) && !browserUsed && offered.has('browser') && BROWSER_CLAIM_RE.test(content) && BROWSER_TALK_RE.test(String(ctx.userText || ''))) {
          draftBudget.spendRewrite();
          console.warn('⚠️ 没调用 browser 却声称已完成浏览器操作，强制先调用工具：' + content.replace(/\s+/g, ' ').slice(0, 60));
          msgs.push({ role: 'assistant', content: content || '（无）' });
          msgs.push({ role: 'user', content: '【系统】你这一轮没有调用 browser 工具，却声称已经完成了浏览器操作（已点击 / 已关闭 / 已退出 / 已切换…），这不成立。现在必须先真正调用 browser 去做：关闭 = actions [{"type":"close"}]；换手机 / 电脑画面 = actions [{"type":"viewport","mode":"mobile"或"desktop"}]；其它操作按需。做完只根据工具返回的真实结果回答。如果其实不需要操作，就直接说明刚才没有执行。' });
          continue;
        }
        // 通用核对：回复里声称做完的事（或承诺能做的事）在本轮执行记录里找不到依据 → 让模型按真实记录重写一次；重写后仍不成立（或已是最后一步）就在回复后如实标注。
        // 核对员自己出错 / 超时一律放行，不拦用户。日志前缀 [claim-verify]，可在 pm2 日志里统计拦截次数。
        let verifyNote = '';
        // 文件已经成功作为附件发出、回复只是一两句话：没有可核对的「声称」，跳过核对员（它自己要多等一次模型调用，最长 25 秒）
        const _lastStep = state.steps[state.steps.length - 1];
        const deliveredAlready = !!(_lastStep && _lastStep.ok && /^(file_library_send|send_download_link|send_images)$/.test(String(_lastStep.tool || '')) && String(content).replace(/\s+/g, '').length <= 200);
        if (CHAT_CLAIM_VERIFY !== 'off' && !deliveredAlready && draftBudget.canJudge() && (used || CHAT_CLAIM_VERIFY === 'all') && String(content).replace(/\s+/g, '').length >= 6) {
          draftBudget.spendJudge();   // 核对员一轮任务只请一次：它的结论只有「放行 / 让模型重写 / 回复后面标注」，再请一次也改变不了什么，只会多等 5～9 秒
          const _tv = Date.now();
          // 默认纯代码判定（不多调一次模型）；CHAT_CLAIM_JUDGE=model 恢复模型核对员
          const byModel = String(process.env.CHAT_CLAIM_JUDGE || '').toLowerCase() === 'model';
          const cv = !byModel ? aegntAgentCore.checkClaimsByCode(state.steps, content) : await aegntAgentCore.verifyClaims(deps, key, { userText: ctx.userText, steps: state.steps.concat(Array.isArray(state.observeSteps) ? state.observeSteps : []), draft: content, tools, intentText: aegntIntent.verifyText(intent) }, { role: CHAT_VERIFY_ROLE });
          tlog('核对员 ' + (Date.now() - _tv) + 'ms');
          const unchecked = cv.skipped === 'error' || cv.skipped === 'unparsed';
          TRACE.record('verify', 'claim', unchecked ? 'unverified' : (cv.ok ? 'ok' : 'soft_fail'), Date.now() - _tv, { reason: cv.error || (cv.unsupported || []).join('；') || cv.skipped || '' });
          if (unchecked) {   // 依然放行，但如实告诉用户这次没核对成
            try { ctx.emit('verification', { status: 'unverified', label: '结论未经复核', reason: cv.skipped === 'error' ? '核对员调用失败或超时' : '核对员没有给出可读结论' }); } catch (_) { /* 推送失败不影响任务 */ }
          }
          if (cv.skipped === 'error') console.warn('[claim-verify] 核对员出错，已放行：' + cv.error);
          if (byModel && !cv.ok && Array.isArray(cv.unsupported)) {   // 弱模型常写自己的判断而不是摘录回复里的说法：在草稿里找不到对应文字的条目当误报丢掉
            const keep = cv.unsupported.filter((x) => claimItemInDraft(x, content));
            if (keep.length !== cv.unsupported.length) console.warn('[claim-verify] 丢弃在回复里找不到对应文字的条目：' + cv.unsupported.filter((x) => !keep.includes(x)).join('；').slice(0, 120));
            if (keep.length) cv.unsupported = keep; else { cv.ok = true; cv.skipped = 'no-match'; }
          }
          if (!cv.ok) {
            console.warn('[claim-verify] 回复里有没有依据的说法：' + cv.unsupported.join('；').slice(0, 120) + ' ｜ 用户：' + String(ctx.userText || '').replace(/\s+/g, ' ').slice(0, 40) + (!draftBudget.canRewrite(lastStep) ? ' ｜ 重写预算已用完，改为标注' : ' ｜ 让模型重写'));
            if (draftBudget.canRewrite(lastStep)) {
              draftBudget.spendRewrite();
              msgs.push({ role: 'assistant', content: content || '（无）' });
              const undeliveredHint = cv.unsupported.some((x) => /^\s*未交付/.test(x)) ? '【用户要的是东西本身（文件 / 结果），不是步骤汇报】要文件：文件在文件库里就用 file_library_send 发出（文件在 zip / apk 里，就再加 entry 参数指定里面的路径，会把它单独取出来当文件发给用户）；要内容：把内容完整写在回复里。' : '';
              msgs.push({ role: 'user', content: '【系统】核对发现你上一条回复里这些说法在本轮执行记录里找不到依据：' + cv.unsupported.join('；') + (cv.reason ? '（' + cv.reason + '）' : '') + '。' + undeliveredHint + '请只根据真实的执行记录重写回复：没做成、没法做的事如实说没做（并说明原因、告诉用户可以怎么办）；如果确实该做、而且你有对应工具，就先调用工具再回答。不要为了迎合用户而说已经完成或答应做不到的事。本轮已经弹出的卡片不会消失，重写时不要再调用 chat_card 重发同一张。【重要】用户从头到尾没有看到你的上一条草稿，也看不到这条系统消息：重写时不要出现「重新说一遍 / 更正 / 上一条我说 / 核对」这类字眼，直接写一条完整、独立的最终回复，像第一次回答那样；用户要的结果（比如他让你看的内容）必须直接写出来，不能只汇报「做了哪些步骤」。' });
              continue;
            }
            const undelivered = cv.unsupported.filter((x) => /^\s*未交付/.test(x)).map((x) => x.replace(/^\s*未交付\s*[:：]?\s*/, ''));
            const unsup = cv.unsupported.filter((x) => !/^\s*未交付/.test(x));
            if (unsup.length) verifyNote += '\n\n⚠️ 系统提示：回复里「' + unsup.slice(0, 3).join('」「') + '」在这次的执行记录里没有依据，可能并没有发生，请以实际结果为准。';
            if (undelivered.length) verifyNote += '\n\n⚠️ 系统提示：你要的东西可能还没有真正交到你手上（' + undelivered.slice(0, 2).join('；') + '）。';
          }
        }
        let outText = aegntAgentCore.guardSuccessClaim(state, withArtifacts(content));
        if (verifyNote) outText += verifyNote;
        // 这一轮根本没调用任何工具，回复却说"截图已经给你了/我用浏览器打开了…"：弱模型会谎称做过，代码层如实提示
        if ((!used && /(截图已经给你|并截了图|已经?(帮你|给你)?截(了|好)图|我.{0,6}(用|通过).{0,8}(浏览器|Chrome).{0,8}(打开|点击|登录|搜索)了)/.test(outText)) || (!browserUsed && offered.has('browser') && BROWSER_CLAIM_RE.test(outText) && BROWSER_TALK_RE.test(String(ctx.userText || '')))) {
          outText += '\n\n⚠️ 系统提示：这一轮没有实际调用浏览器，上面说的操作（截图 / 打开 / 点击）并没有发生。需要的话请让我重新执行。';
        }
        tlog('本轮完成');
        return { content: outText, finish: r.finish, usedTools: used, atts: imageAtts() };
      }
      used = true;
      if (goal) goal.idleTurns = 0;
      msgs.push(msg);
      let lastToolMsg = null;
      // 同一步里的多个「只读」工具（搜索 / 读网页 / 读文件…）互不影响：最多 8 个同时开跑，总耗时 = 最慢的那个；写操作 / 浏览器 / 手机照旧按序来
      const maxExec = AGENT_POLICY.ABUNDANT_BUDGETS.parallelToolsMax;
      const pre = new Map();
      if (tcs.length > 1) {
        const readIndices = AGENT_POLICY.pickParallelReadIndices(tcs, maxExec, aegntAgentCore.toolEffect);
        readIndices.forEach((idx) => {
          const c = tcs[idx];
          const nm = c.function.name, p = aegntAgentCore.parseToolArgs(c.function.arguments);
          if (!p.ok || !offered.has(nm) || nm === 'recall_conversation' || nm === 'load_tools' || nm === 'memory_search' || nm === 'memory_save' || (vpnOn && vpn.owns(nm)) || (apiCard && apiCard.owns(nm)) || (cards && cards.owns(nm))) return;
          if (intent && aegntIntent.guardCall(intent, nm, p.args, 0)) return;
          const pp = aegntAgentCore.executeTool(deps, key, nm, p.args, ctx.userText, ctx.emit, state).then((v) => ({ v }), (e) => ({ e }));
          pre.set(idx, pp);
        });
        if (pre.size > 1) console.log('[parallel] 同时执行 ' + pre.size + ' 个只读工具：' + [...pre.keys()].map((idx) => tcs[idx].function.name).join(','));
      }
      for (const [i, tc] of tcs.entries()) {
        const name = tc.function.name;
        // 一轮最多执行 8 个；多出来的也必须回一条 tool 消息（接口要求每个 tool_call_id 都有回应，否则下一轮直接 400）
        if (i >= maxExec) { lastToolMsg = { role: 'tool', tool_call_id: tc.id, name, content: '本轮最多同时执行 ' + maxExec + ' 个工具，这个没有执行；需要的话下一轮再调用。' }; msgs.push(lastToolMsg); continue; }
        const pr = aegntAgentCore.parseToolArgs(tc.function.arguments);
        const isPageGen = (name === 'generate_html_page' || name === 'generate_view' || name === 'build_3d_model') && offered.has(name);
        const gate = offered.has(name) ? PAGE_GATE.pageGate(state, { name, isPageGen }) : { action: 'allow' };   // 网页门控：验收通过禁止整份重写；验收失败允许有限次重写；坏页面调试过久则拦截浏览器
        const gateBlock = gate.action === 'block' ? (gate.reason === 'browser' ? BROWSER_CAP_BLOCK : HTML_REWRITE_BLOCK + PAGE_GATE.existingNote(gate)) : '';
        const blockedByRule = (name === 'generate_image' && onlyBrowserImg && offered.has(name)) ? ONLY_BROWSER_IMG_BLOCK : (isPageGen && pageBlockedForQuestion(ctx.userText)) ? PAGE_QUESTION_BLOCK : gateBlock;   // 用户规定的硬规则（生图只能走浏览器 / 微软 AI）
        if (name === 'generate_image' && offered.has(name) && pr.ok && !blockedByRule) imageUsed = true;
        const blockedByIntent = blockedByRule || ((pr.ok && offered.has(name) && intent) ? aegntIntent.guardCall(intent, name, pr.args, state.steps.filter((s) => s.tool === 'browser' && s.ok)) : '');   // 违反意图合同 / 用户硬规则的调用：不执行，原因回给模型
        const htmlBefore = PAGE_GATE.snapshotHtmlArtifacts(state);
        let toolExecuted = false;
        if (name === 'browser' && offered.has(name) && pr.ok && !blockedByIntent) browserUsed = true;
        if (name === 'browser' && offered.has(name) && pr.ok && !blockedByIntent) {   // 记下这一轮结束后浏览器窗口是否还开着（后面据此补「关掉浏览器」按钮）
          const _a = pr.args || {};
          const _closing = _a.close === true || (Array.isArray(_a.actions) && _a.actions.some((x) => x && /^(close|quit|exit)$/i.test(String(x.type || x.action || ''))));
          ctx.browserOpen = !_closing;
        }
        ctx.emit('tool_call', { step, callId: tc.id, tool: name, args: pr.ok ? pr.args : {} });
        let obs, ok = true;
        if (!offered.has(name)) { ok = false; obs = '工具 ' + name + ' 在聊天里不可用，没有执行。请换别的方法，或直接回答。'; }
        else if (!pr.ok) {
          ok = false;
          console.warn('[工具参数] ' + name + ' 参数解析失败：' + (pr.err || '') + ' ｜ 长度 ' + (pr.len || 0) + ' ｜ 开头：' + String(pr.head || '').replace(/\s+/g, ' ').slice(0, 200));   // 留在服务器日志里，方便看模型到底吐了什么
          obs = '工具参数不是合法 JSON（' + (pr.err || '解析失败') + (pr.len ? '，参数长度 ' + pr.len : '') + '），本次调用没有执行。重新调用时注意：代码字符串里的双引号要写成 \\\"（或改用单引号）、正则的反斜杠要写成 \\\\、换行写成 \\n，参数不要写得太长被截断。';
        }
        else if (blockedByIntent) { ok = false; obs = blockedByIntent; console.warn('[intent] 已拦截违背意图的调用：' + name + ' ｜ ' + JSON.stringify(pr.args).slice(0, 120)); }
        else {
          toolExecuted = true;
          try {
            const _tt = Date.now();
            if (name === 'phone_control' && !phoneVisionChecked && typeof deps.ensureVision === 'function') { phoneVisionChecked = true; try { await deps.ensureVision([seenKey]); } catch (_) { /* 检测失败按默认判断 */ } }   // 手机任务：先真实检测一次看图能力（没有用户发图时原来不会触发检测，没测过就被当成不能看图）
            let raw;
            if (pre.has(i)) { const o = await pre.get(i); if (o.e) throw o.e; raw = o.v; }
            else if (name === 'delegate' && team.enabled) {
              raw = await team.delegate(pr.args, { deps, key, owner: ctx.owner, tools: teamTools, state, emit: ctx.emit, userText: ctx.userText, maxTokens,
                shouldStop: () => !!(ctx.aborted && ctx.aborted()),
                guard: (nm, a) => (intent ? aegntIntent.guardCall(intent, nm, a, state.steps.filter((s) => s.tool === 'browser' && s.ok)) : '') });
              const bs = state.steps.filter((x) => x.worker && x.tool === 'browser');   // 员工用过浏览器：守卫和「关掉浏览器」按钮照常工作
              if (bs.length) { browserUsed = true; const la = (bs[bs.length - 1].args) || {}; ctx.browserOpen = !(la.close === true || (Array.isArray(la.actions) && la.actions.some((x) => x && /^(close|quit|exit)$/i.test(String(x.type || x.action || ''))))); }
            }
            else raw = (name === 'load_tools' && deferred) ? deferred.load(pr.args, offered) : (name === 'recall_conversation' && mem) ? await mem.recall(pr.args) : (name === 'memory_search' || name === 'memory_save') ? await longmem.exec(String(ctx.owner || ''), name, pr.args, { developer: !!ctx.developer, historySearch: typeof ctx.memoryHistorySearch === 'function' ? ctx.memoryHistorySearch : null }) : (vpnOn && vpn.owns(name)) ? await vpn.exec(name, ctx, pr.args, state) : (apiCard && apiCard.owns(name)) ? await apiCard.exec(ctx, pr.args, state) : (cards && cards.owns(name)) ? await cards.exec(ctx, pr.args, state) : await hbTool(ctx.emit, name, aegntAgentCore.executeTool(deps, key, name, pr.args, ctx.userText, ctx.emit, state), pr.args);
            tlog('工具 ' + name + ' ' + (Date.now() - _tt) + 'ms');
            if (goal && raw && typeof raw === 'object' && raw.__final !== undefined) {   // goal_done 通过核对：目标达成，把汇报交给用户
              ctx.emit('observation', { step, callId: tc.id, tool: name, ok: true, preview: '目标达成，已通过核对' });
              tlog('目标达成');
              return { content: withArtifacts(String(raw.__final)), finish: 'stop', usedTools: true, atts: imageAtts() };
            }
            obs = typeof raw === 'string' ? raw : JSON.stringify(raw);
            if (TOOL_RESULT.isExplicitFailure(raw)) ok = false;   // 所有工具统一识别结构化 ok:false / success:false，不只浏览器和网页工具
          } catch (e) { ok = false; obs = '工具执行失败：' + String((e && e.message) || e).slice(0, 400); }
        }
        // 门控额度只对真正执行的工具记账。失败但确实生成了 HTML 的调用仍算一次生成尝试。
        if (toolExecuted) {
          if (name === 'browser') PAGE_GATE.commitGate(state, { name, isPageGen: false }, { action: 'allow' });
          else if (isPageGen) {
            const changedHtml = PAGE_GATE.htmlArtifactsChanged(state, htmlBefore);
            if (changedHtml) PAGE_GATE.commitGate(state, { name, isPageGen }, gate);
          }
        }
        // 聊天里没有 final_answer：网页文件会由 withArtifacts 自动附在回复里
        if ((name === 'generate_image' || name === 'generate_video' || name === 'media_special') && typeof obs === 'string') obs = obs.replace(/请?(?:立即)?(?:直接)?调用\s*final_answer[^"。]*/g, '图片会自动附在回复里，不要再贴链接或数据');
        if ((name === 'generate_html_page' || name === 'generate_view') && typeof obs === 'string') obs = obs.replace(/请?(?:立即)?(?:直接)?调用\s*final_answer[^"。]*/g, '请用一两句话告诉用户已完成，网页文件会自动附在回复里，不要再贴代码');
        ctx.emit('observation', { step, callId: tc.id, tool: name, ok, preview: String(obs).slice(0, 20000) });   // 20000：执行日志导出要完整内容；界面卡片只显示前 600 字
        // 记进已执行步骤：generate_html_page / generate_view 的「必须先拿到真实数据」守卫靠 state.steps 判断；聊天循环以前没记，run_code 抓到数据后仍被判成「没有真实数据」而失败
        try {
          const parsedArgs = (pr.ok && pr.args && typeof pr.args === 'object') ? pr.args : {};
          state.steps.push({ tool: name, args: parsedArgs, ok, preview: String(obs == null ? '' : obs).slice(0, 4000) });
          metacog.recordStep(chatSid, { tool: name, args: parsedArgs, ok, result: String(obs == null ? '' : obs).slice(0, 1000), step });
        } catch (_) { /* [P0] 故意忽略：步骤记录失败不影响工具执行结果 */ }
        if (mem && turnNo && name !== 'recall_conversation') { try { await mem.addStep(turnNo, { tool: name, args: (pr.ok && pr.args && typeof pr.args === 'object') ? pr.args : {}, ok, obs: String(obs == null ? '' : obs) }); await mem.syncArtifacts(turnNo, state.artifacts); } catch (e) { console.warn('[convmem] 档案落盘失败（不影响工具循环）：' + errMsg(e).slice(0, 100)); } }   // 每一步立刻落盘：被打断的这一轮，已经做完的部分也留得住
        const failNudge = ok ? '' : failGuard.record(name, obs);   // [P8] 只追加在给模型的工具消息后面，界面里的执行日志不变
        lastToolMsg = { role: 'tool', tool_call_id: tc.id, name, content: aegntAgentCore.summarizeObservation(obs, undefined, { tool: name, args: (pr.ok && pr.args && typeof pr.args === 'object') ? pr.args : {} }) + failNudge };
        msgs.push(lastToolMsg);
      }
      // 识图：浏览器返回了截图，且当前模型能看图 → 把最新一张截图作为图片消息交给它（只留最新一张；接口拒收会自动退回纯文字，见 aegnt-agent.js）
      if (state.pendingShot) { for (let j = msgs.length - 1; j >= 0; j--) if (msgs[j] && msgs[j]._img) msgs.splice(j, 1); }
      if (state.pendingShot && !aegntAgentCore.canSeeImages(deps.MODELS[seenKey], seenKey)) {
        msgs.push({ role: 'user', _img: true, content: await aegntAgentCore.noSightNote(deps, seenKey, state) });
      }
      if (state.pendingShot && aegntAgentCore.canSeeImages(deps.MODELS[seenKey], seenKey)) {
        const isPhoneShot = state.pendingShotKind === 'phone', sm = state.pendingShotMeta || {};
        const shotText = isPhoneShot
          ? '（手机当前画面截图，尺寸 ' + (sm.w || '?') + 'x' + (sm.h || '?') + '，是整个手机屏幕；不是用户新消息。需要描述画面时请直接根据这张图回答，不要再说看不到。）点截图里看到的位置：tap / long_press / swipe 的 x/y 按截图 0~1000 比例给并加 "rel":true（左上 (0,0)，右下 (1000,1000)）；能按文字点就优先按文字。' + (sm.blank ? '注意：这张图整屏全黑，多半是安全页面 / 息屏，别凭它操作。' : '')
          : '（浏览器当前画面截图，用来判断页面真实状态；不是用户新消息。需要描述画面时请直接根据这张图回答。）' + (aegntAgentCore.usesRelCoords(deps.MODELS[seenKey]) ? aegntAgentCore.REL_COORD_HINT : '');
        msgs.push({ role: 'user', _img: true, content: [{ type: 'text', text: shotText }, { type: 'image_url', image_url: { url: state.pendingShot } }] });
        console.log('[vision] 已把' + (isPhoneShot ? '手机' : '浏览器') + '截图发给模型 ' + ((deps.MODELS[seenKey] || {}).label || seenKey) + '（' + Math.round(String(state.pendingShot).length / 1024) + 'KB）');
      }
      state.pendingShot = null; state.pendingShotKind = null; state.pendingShotMeta = null;
      const left = STEPS_CAP - step;
      if (lastToolMsg && left === 1) lastToolMsg.content += CHAT_LAST_HINT;
      else if (lastToolMsg && left === 2) lastToolMsg.content += CHAT_PRE_LAST_HINT;
    }
    return { content: '', finish: 'length', usedTools: used };
  }

  return runModelWithChatTools;
}

module.exports = createChatToolLoop;

// 工具执行期间每 2 秒推一次「正在执行 X · 已用 N 秒」（聊天模式也一样）
function hbTool(emit, label, p, args) {
  const t0 = Date.now();
  let hb = null;
  if (typeof emit === 'function') {
    const text = (typeof humanToolText === 'function') ? humanToolText(label, args) : '';
    hb = setInterval(() => { try { emit('working', { tool: label, text, sec: Math.round((Date.now() - t0) / 1000) }); } catch (_) { /* 推送失败不影响工具 */ } }, 2000);
    if (hb.unref) hb.unref();
  }
  return Promise.resolve(p).finally(() => { if (hb) clearInterval(hb); });
}
