'use strict';
const UC = require('../core/usage-cost');
// 字符数与启发式 token 估算分开统计；接口 usage 才是实测 token 数。
// 关掉：AEGNT_CTX_LOG=0

function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const ascii = (s.match(/[\x00-\x7f]/g) || []).length;
  const other = Array.from(s).length - cjk - ascii;
  return Math.ceil(cjk + ascii / 4 + other * 0.75);
}

function measure(messages, tools, opts) {
  const s = { system: 0, toolDefs: 0, toolCount: (tools || []).length, user: 0, assistant: 0, toolResults: 0, browserResults: 0, images: 0, toolDefSavedChars: 0 };
  const tokenText = { system: [], user: [], assistant: [], toolResults: [] };
  if (tools && tools.length) s.toolDefs = JSON.stringify(tools).length;
  s.toolDefSavedChars = Math.max(0, (Number(opts && opts.toolDefBaselineChars) || s.toolDefs) - s.toolDefs);
  for (const m of messages || []) {
    if (!m) continue;
    let n = 0;
    let text = '';
    if (typeof m.content === 'string') { n = m.content.length; text = m.content; }
    else if (Array.isArray(m.content)) for (const p of m.content) {
      if (p && p.type === 'image_url') s.images++;
      else { const part = String((p && p.text) || ''); n += part.length; text += part; }
    }
    if (m.tool_calls) { const calls = JSON.stringify(m.tool_calls); n += calls.length; text += calls; }
    if (m.reasoning_content) { const reasoning = String(m.reasoning_content); n += reasoning.length; text += reasoning; }
    if (m.role === 'system') { s.system += n; tokenText.system.push(text); }
    else if (m.role === 'tool') { s.toolResults += n; tokenText.toolResults.push(text); if (m.name === 'browser') s.browserResults += n; }
    else if (m.role === 'assistant') { s.assistant += n; tokenText.assistant.push(text); }
    else { s.user += n; tokenText.user.push(text); }
  }
  s.totalChars = s.system + s.toolDefs + s.user + s.assistant + s.toolResults;
  s.estimatedTokens = {
    system: estimateTokens(tokenText.system.join('\n')),
    toolDefs: estimateTokens(tools && tools.length ? JSON.stringify(tools) : ''),
    user: estimateTokens(tokenText.user.join('\n')),
    assistant: estimateTokens(tokenText.assistant.join('\n')),
    toolResults: estimateTokens(tokenText.toolResults.join('\n')),
  };
  s.estimatedTokens.total = Object.values(s.estimatedTokens).reduce((a, n) => a + n, 0);
  return s;
}

function line(step, s, usage) {
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
  const u = usage || {};
  const tok = u.prompt_tokens || u.input_tokens;
  const cache = UC.cacheUsage(u);
  const cacheText = cache.reported ? ('｜缓存命中 ' + k(cache.hit) + '/' + k(cache.input) + ' token') : (usage ? '｜供应商未报告缓存字段' : '');
  return '[ctx] 第' + step + '轮输入：文本字符 系统 ' + k(s.system) + '｜工具定义 ' + k(s.toolDefs) + '（' + s.toolCount + ' 个' + (s.toolDefSavedChars ? '，按需加载前少 ' + k(s.toolDefSavedChars) + ' 字' : '') + '）｜用户 ' + k(s.user) + '｜模型历史 ' + k(s.assistant)
    + '｜工具返回 ' + k(s.toolResults) + '（浏览器 ' + k(s.browserResults) + '）｜图片 ' + s.images + ' 张｜合计 ' + k(s.totalChars)
    + '；文本 token 估算（不含图像） ' + k(s.estimatedTokens.total) + '（系统 ' + k(s.estimatedTokens.system) + '｜工具 ' + k(s.estimatedTokens.toolDefs) + '｜用户 ' + k(s.estimatedTokens.user) + '｜历史 ' + k(s.estimatedTokens.assistant) + '｜工具返回 ' + k(s.estimatedTokens.toolResults) + '）'
    + (tok ? '｜接口实测输入 ' + k(tok) + ' token' : '') + cacheText;
}

const enabled = () => process.env.AEGNT_CTX_LOG !== '0';

module.exports = { measure, line, enabled, estimateTokens };
