'use strict';
/* 对话员的联网搜索（Muse 式前台）：只带 web_search 一个工具，由正在聊天的这个模型自己决定查不查。
 *
 * 为什么有这个文件：对话员以前是「一次不带工具的快速回复」，模型手上根本没有搜索工具，
 * 提示词又说「简单问答自己直接答」，于是「某某死了 / 某某破产了」这类消息只能凭训练记忆回答，记忆过期就答错（还会说成谣言）。
 *
 * 做法（和 Tavily / LangGraph 这类开源聊天智能体一样：给工具 + 让模型判断，不靠关键词、也不另起一个小模型做路由）：
 *   - 没搜：就是一次普通回复，和以前一样快，只多了一个工具说明（几百 token，不是 30 个工具的说明书）；
 *   - 搜了：搜索（通常 1~3 秒，见 search-race.js）→ 结果交回模型 → 再回复一次；一次最多 3 轮，最后一轮不给工具，逼它给结论。
 * 聊天口吻的采样参数（temperature 等）原来由 callDeepSeek 设置，这里原样带过去，不然回复会变得不像人。
 * 纯函数 + 依赖注入（模型调用、搜索都从外面传进来），不碰网络，方便单测。 */

const MAX_PARALLEL = 3;          // 一轮里最多同时搜几个词
const DEFAULT_RESULT_CHARS = 3500;   // 交回模型的搜索结果上限：越短第二次调用越快；9000 字的原始结果对一句回答用不上

/** 流式预览的过滤器：把模型边写边出的文字推给前端，但不让【派活：…】这类内部指令标记露出来（最终内容以 done 为准，这里只管预览）。
 *  - push(t)：喂入一段新文字；遇到内部标记整段吞掉，标记开头还没写够 3 个字时先扣住，等能判断了再放
 *  - softReset()：下一轮开始了——先不清屏（搜索那几秒屏幕上还留着上一轮的话，不会变空白），等新一轮真的出字时才先清再写
 *  - reset()：这次尝试作废（重试 / 换模型）：立刻清屏
 *  - end()：这一轮结束，把扣住的尾巴放出去 */
const HIDE_MARK_RE = /^【(?:派活|定时|修改|停止|继续|同意|情绪)/;
function createDeltaFilter(emit) {
  let pending = '', hiding = false, needReset = false;
  const out = (t) => { if (!t) return; if (needReset) { needReset = false; emit(null); } emit(t); };
  return {
    push(t) {
      const s = pending + String(t == null ? '' : t); pending = '';
      let o = '', i = 0;
      while (i < s.length) {
        if (hiding) {
          const j = s.indexOf('】', i);
          if (j < 0) { i = s.length; break; }   // 标记还没写完：继续吞
          hiding = false; i = j + 1;
          continue;
        }
        const j = s.indexOf('【', i);
        if (j < 0) { o += s.slice(i); i = s.length; break; }
        o += s.slice(i, j);
        const rest = s.slice(j);
        if (rest.length < 3) { pending = rest; i = s.length; break; }   // 还看不出是不是内部标记：先扣住
        if (HIDE_MARK_RE.test(rest)) { hiding = true; i = j + 1; continue; }
        o += '【'; i = j + 1;
      }
      out(o);
    },
    softReset() { needReset = true; pending = ''; hiding = false; },
    reset() { pending = ''; hiding = false; needReset = false; emit(null); },
    end() { const p = pending; pending = ''; if (p && !hiding) out(p); },
  };
}

/** 把搜索结果截到 max 字以内，尽量在「一条结果」的边界上截（fmtSearch 的每条以 [n] 开头），不留半条。 */
function clipResults(text, max) {
  const s = String(text || '');
  if (!(max > 0) || s.length <= max) return s;
  const items = s.split(/\n\n(?=\[\d+\] )/);
  let out = '';
  for (const it of items) {
    if (out && out.length + it.length + 2 > max) break;
    out += (out ? '\n\n' : '') + it;
  }
  return out.length > max ? out.slice(0, max) : out;
}

/** 第一次带工具的调用就被服务商拒绝（不支持工具调用）：返回 true，调用方退回无工具的老路径，聊天不能因此坏掉。 */
function isToolUnsupported(e) {
  if (!e) return false;
  if (e.kind === 'bad_request') return true;
  const m = String(e.message || '');
  return /\btools?\b.{0,40}(not|unsupported|invalid)|(not|n't|unsupported).{0,30}\btools?\b|function.?call/i.test(m) || /不支持.{0,8}工具/.test(m);
}

/** 给对话员用的搜索工具说明：在通用 web_search 的基础上，把「什么时候该搜」写进工具自己的描述里（模型选工具时最看这一段）。 */
function frontTool(base) {
  const b = base && base.function ? base : { type: 'function', function: { name: 'web_search', parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: '搜索词：写具体，带上专有名词' } } } } };
  return {
    type: 'function',
    function: Object.assign({}, b.function, {
      name: 'web_search',
      description: '联网搜索，几秒出结果。你的记忆有截止日期、世界一直在变：凡是现实世界里可能变化的事实（某人某事的最新状态、价格、新闻、版本、「是不是真的」），或你自己拿不准的，先搜再答；搜到的和你的记忆冲突时，以搜到的为准，不要凭记忆否定用户说的事。闲聊、创作、解释概念、改写润色不用搜。',
    }),
  };
}

/**
 * deps:
 *   chatOnce(chatDeps, key, msgs, tools, effort, maxTokens, skip, copts) → { message, finish }   （aegntAgentCore.chatOnce）
 *   callToolsExternal(model, msgs, tools, maxTokens, noTools) / isExternal(model)                  （GPT / Claude / 中转平台的直连调用）
 *   runWebSearch(query, provider) → 搜索结果文本
 *   wrapResults({query, text}) → 交给模型的文字（带「今天是几号、以资料为准、旧消息要说明」这套使用规则；不传就直接给原文）
 *   getModel(key) / makeDeps(key) / maxTokens() / errMsg(e) / log(text)
 *   sampling: { chat, grounded }  聊天口吻 / 有搜索资料时的采样参数（deepseek 关思考时才生效，见 aegnt-agent.js callOneModelOnce）
 *   searchTool: 通用 web_search 工具定义；resultChars: 交回模型的结果字数上限
 */
function create(deps) {
  const D = deps || {};
  const tool = frontTool(D.searchTool);
  const log = (t) => { if (typeof D.log === 'function') { try { D.log(t); } catch (_) { /* 日志出错不影响聊天 */ } } };

  /** @returns {Promise<{content:string, finish:string, searched:number}|null>} null = 这个模型不支持工具调用，调用方请走无工具的老路径 */
  async function run(key, sys, messages, opts) {
    const o = opts || {};
    const effort = o.effort || 'low';
    const maxSteps = o.maxSteps || 3;
    const model = typeof D.getModel === 'function' ? D.getModel(key) : null;
    const ext = model && typeof D.isExternal === 'function' && D.isExternal(model) ? model : null;
    const provider = (model && model.provider) || '';
    const mt = typeof D.maxTokens === 'function' ? D.maxTokens() : D.maxTokens;
    const chatDeps = D.makeDeps(key);
    const msgs = [{ role: 'system', content: sys }].concat((messages || []).map((m) => ({ role: m.role, content: m.content })));
    const resultChars = D.resultChars || DEFAULT_RESULT_CHARS;
    // 额外工具（长期记忆 memory_search / memory_save）：调用方按账号传入，执行也走调用方的 runTool
    const extraTools = Array.isArray(o.extraTools) ? o.extraTools : [];
    const allTools = [tool].concat(extraTools);
    let searched = 0;
    let sampling = D.sampling && D.sampling.chat;
    // 流式：正文边写边推给前端（对话员以前整段写完才一次性出现，用户只能干等转圈）
    const stream = typeof o.onDelta === 'function' ? createDeltaFilter(o.onDelta) : null;
    for (let step = 0; step < maxSteps; step++) {
      const last = step === maxSteps - 1;   // 最后一轮不再给工具，逼模型直接给结论
      if (stream && step > 0) stream.softReset();
      const copts = {};
      if (sampling) copts.sampling = sampling;
      let firstAt = 0;
      const tStep = Date.now();
      if (stream) copts.onDelta = (t) => { if (t == null) stream.reset(); else { if (!firstAt) firstAt = Date.now(); stream.push(t); } };
      let r;
      try {
        r = ext
          ? await D.callToolsExternal(ext, msgs, allTools, mt, last)
          : await D.chatOnce(chatDeps, key, msgs, last ? undefined : allTools, effort, mt, undefined, Object.keys(copts).length ? copts : undefined);
      } catch (e) {
        if (step === 0 && isToolUnsupported(e)) { log('⚠️ 对话员联网搜索：' + ((model && model.label) || key) + ' 不支持工具调用，退回无工具回复'); return null; }
        throw e;
      }
      const msg = (r && r.message) || {};
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      log('🧵 对话员第 ' + (step + 1) + ' 轮：模型 ' + (Date.now() - tStep) + 'ms' + (firstAt ? '（首字 ' + (firstAt - tStep) + 'ms）' : stream ? '（没有文字输出）' : '') + (calls.length && !last ? ' → 要搜索 ' + calls.length + ' 个' : ''));
      if (!calls.length || last) { if (stream) stream.end(); return { content: String(msg.content || ''), finish: r && r.finish, searched }; }
      msgs.push(msg);
      const batch = calls.slice(0, MAX_PARALLEL);
      const outs = await Promise.all(batch.map(async (tc) => {   // 同一轮的几个工具一起跑，不排队
        const tname = (tc.function && tc.function.name) || '';
        if (tname !== 'web_search') {   // 额外工具（记忆）：交给调用方执行
          if (typeof o.runTool !== 'function') return '这个工具现在不可用：' + tname;
          let args = {};
          try { args = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch (_) { /* 参数不是合法 JSON */ }
          try {
            const out = await o.runTool(tname, args);
            log('🧵 对话员工具 ' + tname + ' 完成');
            return String(out == null ? '' : out).slice(0, 4000);
          } catch (e) {
            return '工具 ' + tname + ' 执行失败：' + String((e && e.message) || e).slice(0, 200);
          }
        }
        let q = '';
        try { q = String(JSON.parse((tc.function && tc.function.arguments) || '{}').query || '').trim(); } catch (_) { /* 参数不是合法 JSON：当没给搜索词 */ }
        if (!q) return '搜索词是空的，请带上具体的搜索词再调用一次。';
        const t0 = Date.now();
        try {
          const raw = await D.runWebSearch(q, provider);
          searched++;
          log('🧵 对话员联网搜索：「' + q.slice(0, 40) + '」 ' + (Date.now() - t0) + 'ms');
          const text = clipResults(raw, resultChars);
          return typeof D.wrapResults === 'function' ? D.wrapResults({ query: q, text }) : text;
        } catch (e) {
          log('⚠️ 对话员联网搜索失败：「' + q.slice(0, 40) + '」 ' + (typeof D.errMsg === 'function' ? D.errMsg(e) : String((e && e.message) || e)).slice(0, 120));
          return '搜索失败：' + (typeof D.errMsg === 'function' ? D.errMsg(e) : String((e && e.message) || e)).slice(0, 200) + '。如实告诉用户没搜到，不要凭记忆编。';
        }
      }));
      batch.forEach((tc, i) => msgs.push({ role: 'tool', tool_call_id: tc.id, content: outs[i] }));
      calls.slice(MAX_PARALLEL).forEach((tc) => msgs.push({ role: 'tool', tool_call_id: tc.id, content: '一轮最多同时搜 ' + MAX_PARALLEL + ' 个，这个没有执行；需要的话下一轮再调用。' }));
      sampling = (D.sampling && D.sampling.grounded) || sampling;   // 手里有了搜索资料：降低随机性，照资料说，别编日期和细节
    }
    return { content: '', finish: 'length', searched };
  }

  /**
   * 稳定知识问答 / 闲聊：复用 Agent 核心的流式单次模型调用，但完全不注册工具。
   * 只允许非外部工具模型走这里；GPT / Claude 等外部模型继续用原来的直连工具链，
   * 避免悄悄丢掉它们原本支持的联网能力。
   * @returns {Promise<{content:string,finish:string,searched:number}|null>}
   */
  async function runFast(key, sys, messages, opts) {
    const o = opts || {};
    const model = typeof D.getModel === 'function' ? D.getModel(key) : null;
    if (model && typeof D.isExternal === 'function' && D.isExternal(model)) return null;
    if (typeof D.chatOnce !== 'function' || typeof D.makeDeps !== 'function') return null;

    const chatDeps = D.makeDeps(key);
    const msgs = [{ role: 'system', content: sys }].concat((messages || []).map((m) => ({ role: m.role, content: m.content })));
    const mt0 = typeof D.maxTokens === 'function' ? D.maxTokens() : D.maxTokens;
    const mt = Number(o.maxTokens) > 0 ? Math.min(Number(mt0) || Number(o.maxTokens), Number(o.maxTokens)) : mt0;
    const sampling = D.sampling && D.sampling.chat;
    const stream = typeof o.onDelta === 'function' ? createDeltaFilter(o.onDelta) : null;
    const copts = {};
    if (sampling) copts.sampling = sampling;
    let firstAt = 0;
    const started = Date.now();
    if (stream) copts.onDelta = (t) => {
      if (t == null) stream.reset();
      else { if (!firstAt) firstAt = Date.now(); stream.push(t); }
    };
    try {
      const r = await D.chatOnce(chatDeps, key, msgs, undefined, o.effort || 'low', mt,
        undefined, Object.keys(copts).length ? copts : undefined);
      if (stream) stream.end();
      const message = (r && r.message) || {};
      log('⚡ 对话员快速通道：模型 ' + (Date.now() - started) + 'ms' + (firstAt ? '（首字 ' + (firstAt - started) + 'ms）' : '（没有文字输出）'));
      return { content: String(message.content || ''), finish: r && r.finish, searched: 0 };
    } catch (e) {
      if (stream) stream.reset();
      throw e;
    }
  }

  return { run, runFast, tool };
}

module.exports = { create, clipResults, isToolUnsupported, frontTool, createDeltaFilter, MAX_PARALLEL };
