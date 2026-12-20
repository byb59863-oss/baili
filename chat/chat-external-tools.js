/* 文件包（zip）对话里，GPT / Claude / 中转平台模型的「带工具调用」。
 * 以前这三类模型一律被拒绝（报「带文件包（zip）的对话暂时还不支持 GPT / Claude / 中转平台的模型」）。
 * 这里直连选定的模型，不走自动换模型链；统一返回 OpenAI 形状的 { message: { content, tool_calls }, finish }，
 * 这样 server.js 里 runModelWithFileTools 的循环不用区分模型。
 *   - openai / 中转平台：OpenAI 兼容 /chat/completions，直接带 tools
 *   - anthropic：/messages，把 OpenAI 形状的消息和工具互转（tool_use / tool_result）
 */
'use strict';

module.exports = function createExternalTools(deps) {
  const { axios, wrapErr, uk, OPENAI_BASE, ANTHROPIC_BASE, getOpenAIKey, getAnthropicKey } = deps;

  const filtered = () => Object.assign(new Error('内容审核拦截'), { filtered: true });

  // 只保留各家都认的字段，避免把上一轮响应里的 refusal / annotations / reasoning 等额外字段原样回传
  function cleanWire(msgs) {
    return msgs.map((x) => {
      const o = { role: x.role, content: x.content == null ? '' : x.content };
      if (Array.isArray(x.tool_calls) && x.tool_calls.length) o.tool_calls = x.tool_calls;
      if (x.tool_call_id) o.tool_call_id = x.tool_call_id;
      return o;
    });
  }

  async function callOpenAICompat(m, msgs, tools, maxTokens, noTools, opts) {
    let base, key, label, tokenParam, cap;
    if (m.provider === 'openai') {
      base = OPENAI_BASE; key = getOpenAIKey(); label = 'GPT'; tokenParam = 'max_completion_tokens'; cap = 16384;
    } else {
      key = uk.keyFor(m.provider); base = uk.BASES[m.provider]; label = uk.PROVIDERS[m.provider].label; tokenParam = 'max_tokens'; cap = 8192;
    }
    if (!key) throw new Error('你还没填' + label + '的 API Key：点「模型」里的「API」添加');
    const payload = { model: m.id, messages: cleanWire(msgs), [tokenParam]: Math.min(maxTokens || cap, cap) };
    if (!noTools && Array.isArray(tools) && tools.length) { payload.tools = tools; payload.tool_choice = 'auto'; }
    let r;
    try {
      r = await axios.post(base + '/chat/completions', payload, { headers: { Authorization: 'Bearer ' + key }, timeout: 180000, ...(opts && opts.signal ? { signal: opts.signal } : {}) });
    } catch (e) { throw wrapErr(label + '：', e); }
    const c = r.data && r.data.choices && r.data.choices[0];
    if (!c) throw new Error(label + '：没有返回 choices');
    if (c.finish_reason === 'content_filter') throw filtered();
    return { message: c.message || { role: 'assistant', content: '' }, finish: c.finish_reason };
  }

  // OpenAI 形状消息 → Anthropic messages
  function toAnthropic(msgs) {
    let system = '';
    const out = [];
    const push = (role, blocks) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(...blocks); else out.push({ role, content: blocks });
    };
    const contentBlocks = (content) => {
      if (!Array.isArray(content)) return [{ type: 'text', text: String(content || '') }];
      const blocks = [];
      for (const part of content) {
        if (!part) continue;
        if (part.type === 'text') { if (String(part.text || '')) blocks.push({ type: 'text', text: String(part.text) }); continue; }
        if (part.type === 'image_url') {
          const url = String((part.image_url && part.image_url.url) || part.url || '');
          const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(url);
          if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: data[1].toLowerCase(), data: data[2] } });
          else if (/^https:\/\//i.test(url)) blocks.push({ type: 'image', source: { type: 'url', url } });
          else blocks.push({ type: 'text', text: '[图片无法转交给 Claude：不支持的图片地址]' });
        }
      }
      return blocks.length ? blocks : [{ type: 'text', text: '（空）' }];
    };
    for (const x of msgs) {
      if (x.role === 'system') { system += (system ? '\n\n' : '') + String(x.content || ''); continue; }
      if (x.role === 'tool') {
        push('user', [{ type: 'tool_result', tool_use_id: x.tool_call_id, content: String(x.content || '') || '（空）' }]);
        continue;
      }
      if (x.role === 'assistant') {
        const blocks = [];
        if (x.content && String(x.content).trim()) blocks.push({ type: 'text', text: String(x.content) });
        for (const tc of x.tool_calls || []) {
          let input = {};
          try { input = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch (_) { input = {}; }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input });
        }
        if (blocks.length) push('assistant', blocks);
        continue;
      }
      const blocks = contentBlocks(x.content);
      if (blocks.length) push('user', blocks);
    }
    while (out.length && out[0].role !== 'user') out.shift();   // 必须以用户消息开头
    if (!out.length) out.push({ role: 'user', content: [{ type: 'text', text: '你好' }] });
    return { system, messages: out };
  }

  async function callAnthropic(m, msgs, tools, maxTokens, noTools, opts) {
    const key = getAnthropicKey();
    if (!key) throw new Error('你还没填 Claude 的 API Key：点「模型」里的「API」添加');
    const { system, messages } = toAnthropic(msgs);
    const payload = { model: m.id, system, messages };
    const hasTools = Array.isArray(tools) && tools.length;
    if (hasTools) {
      payload.tools = tools.map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        input_schema: t.function.parameters || { type: 'object', properties: {} },
      }));
      // 历史里已有 tool_use / tool_result 时 Anthropic 要求必须带 tools；最后一步不想再调工具就用 none
      payload.tool_choice = noTools ? { type: 'none' } : { type: 'auto' };
    }
    const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    let r;
    for (const mt of [Math.min(maxTokens || 8192, 8192), 4096]) {   // 老模型输出上限只有 4096：超了会 400，降一档重试
      try {
        r = await axios.post(ANTHROPIC_BASE + '/messages', Object.assign({ max_tokens: mt }, payload), { headers, timeout: 180000, ...(opts && opts.signal ? { signal: opts.signal } : {}) });
        break;
      } catch (e) {
        if (opts && opts.signal && opts.signal.aborted) throw Object.assign(e || new Error('请求已取消'), { cancelled: true, code: 'ERR_CANCELED' });
        const bad = e && e.response && e.response.status === 400 && /max_tokens/i.test(JSON.stringify(e.response.data || ''));
        if (!(bad && mt > 4096)) throw wrapErr('Claude：', e);
      }
    }
    const d = (r && r.data) || {};
    if (d.stop_reason === 'refusal') throw filtered();
    const blocks = Array.isArray(d.content) ? d.content : [];
    const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
    const tool_calls = blocks.filter((b) => b && b.type === 'tool_use').map((b) => ({
      id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
    }));
    const message = { role: 'assistant', content: text };
    if (tool_calls.length) message.tool_calls = tool_calls;
    const finish = d.stop_reason === 'max_tokens' ? 'length' : (tool_calls.length ? 'tool_calls' : 'stop');
    return { message, finish };
  }

  function isExternal(m) {
    return !!m && (m.provider === 'openai' || m.provider === 'anthropic' || (uk.COMPAT && uk.COMPAT.has(m.provider)));
  }

  async function callToolsExternal(m, msgs, tools, maxTokens, noTools, opts) {
    if (opts && opts.signal && opts.signal.aborted) throw Object.assign(new Error('请求已取消'), { cancelled: true, code: 'ERR_CANCELED' });
    return m.provider === 'anthropic'
      ? callAnthropic(m, msgs, tools, maxTokens, noTools, opts)
      : callOpenAICompat(m, msgs, tools, maxTokens, noTools, opts);
  }

  return { isExternal, callToolsExternal, toAnthropic };
};
