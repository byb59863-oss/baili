'use strict';
const crypto = require('crypto');

/** Provider-aware tool call dispatcher shared by normal chat and task chat. */
async function callToolModel({ externalTools, aegntAgentCore, deps, key, messages, tools, effort, maxTokens, noTools, copts }) {
  const model = deps && deps.MODELS && deps.MODELS[key];
  if (externalTools && model && externalTools.isExternal(model)) {
    const opts = copts || {}, callId = 'model_' + crypto.randomUUID(), startedAt = Date.now();
    const lifecycle = (type, detail) => { try { if (typeof opts.onLifecycle === 'function') opts.onLifecycle(type, Object.assign({ callId, model: model.label || model.name || model.id, modelKey: key, effort: String(effort || ''), maxTokens: Number(maxTokens) || 0 }, detail || {})); } catch (_) { /* 日志失败不影响请求 */ } };
    if (opts.signal && opts.signal.aborted) throw Object.assign(new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' });
    lifecycle('model_start');
    try {
      const result = await externalTools.callToolsExternal(model, messages, tools, maxTokens, !!noTools, opts);
      lifecycle('model_done', { durationMs: Date.now() - startedAt, usage: result && result.usage || null });
      return result;
    } catch (e) {
      lifecycle('model_error', { durationMs: Date.now() - startedAt, error: String(e && e.message || e).slice(0, 240), cancelled: !!(e && e.cancelled) || !!(opts.signal && opts.signal.aborted) });
      if (opts.signal && opts.signal.aborted) throw Object.assign(e || new Error('上游任务已取消'), { cancelled: true, code: 'ERR_CANCELED' });
      throw e;
    }
  }
  return aegntAgentCore.chatOnce(deps, key, messages, noTools ? undefined : tools, effort, maxTokens, undefined, copts);
}

function canUseChatTools(model, externalTools) {
  const provider = String((model && model.provider) || '');
  if (!provider || provider === 'wanx') return false;
  // Explicitly recognize models using the dedicated OpenAI / Anthropic / compatible adapter.
  if (externalTools && model && externalTools.isExternal(model)) return true;
  // All remaining text/chat providers are routed through aegntAgentCore.chatOnce.
  return true;
}

module.exports = { callToolModel, canUseChatTools };
