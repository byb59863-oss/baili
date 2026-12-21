'use strict';
const UC = require('../core/usage-cost');
// 每轮发给模型的输入由什么组成（字数；token 以接口返回为准）。关掉：AEGNT_CTX_LOG=0

function measure(messages, tools, opts) {
  const s = { system: 0, toolDefs: 0, toolCount: (tools || []).length, user: 0, assistant: 0, toolResults: 0, browserResults: 0, images: 0, toolDefSavedChars: 0 };
  if (tools && tools.length) s.toolDefs = JSON.stringify(tools).length;
  s.toolDefSavedChars = Math.max(0, (Number(opts && opts.toolDefBaselineChars) || s.toolDefs) - s.toolDefs);
  for (const m of messages || []) {
    if (!m) continue;
    let n = 0;
    if (typeof m.content === 'string') n = m.content.length;
    else if (Array.isArray(m.content)) for (const p of m.content) { if (p && p.type === 'image_url') s.images++; else n += String((p && p.text) || '').length; }
    if (m.tool_calls) n += JSON.stringify(m.tool_calls).length;
    if (m.reasoning_content) n += String(m.reasoning_content).length;
    if (m.role === 'system') s.system += n;
    else if (m.role === 'tool') { s.toolResults += n; if (m.name === 'browser') s.browserResults += n; }
    else if (m.role === 'assistant') s.assistant += n;
    else s.user += n;
  }
  return s;
}

function line(step, s, usage) {
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
  const u = usage || {};
  const tok = u.prompt_tokens || u.input_tokens;
  const cache = UC.cacheUsage(u);
  const cacheText = cache.reported ? ('｜缓存命中 ' + k(cache.hit) + '/' + k(cache.input) + ' token') : (usage ? '｜供应商未报告缓存字段' : '');
  return '[ctx] 第' + step + '轮输入（字）：系统 ' + k(s.system) + '｜工具定义 ' + k(s.toolDefs) + '（' + s.toolCount + ' 个' + (s.toolDefSavedChars ? '，按需加载前少 ' + k(s.toolDefSavedChars) + ' 字' : '') + '）｜用户 ' + k(s.user) + '｜模型历史 ' + k(s.assistant)
    + '｜工具返回 ' + k(s.toolResults) + '（浏览器 ' + k(s.browserResults) + '）｜图片 ' + s.images + ' 张' + (tok ? '｜接口输入 ' + k(tok) + ' token' : '') + cacheText;
}

const enabled = () => process.env.AEGNT_CTX_LOG !== '0';

module.exports = { measure, line, enabled };
