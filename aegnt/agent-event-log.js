'use strict';

// Structured, safe-to-display execution events for the coding workspace Agent.
// This is an observer layer only: it never changes tool execution or workspace state.
const crypto = require('crypto');

const SECRET_KEY = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|private[_-]?key|cvv2?|cvc2?|security[_-]?code|card[_-]?(?:number|no|num)|cc[_-]?number|expir|卡号|安全码|有效期)/i;
const CORE_REDACT = require('../core/redact');
const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|id_rsa|id_ed25519|.*\.pem|.*\.p12|.*\.pfx|.*\.key|credentials?(?:\.[^/]*)?)$/i;

function callId() { return 'code_tool_' + crypto.randomBytes(8).toString('hex'); }

function redactText(value) {
  let text = String(value == null ? '' : value);
  text = text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]');
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]');
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[TOKEN REDACTED]');
  text = text.replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[AWS KEY REDACTED]');
  text = text.replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]');
  return CORE_REDACT.redact(text);   // 卡号/安全码/有效期邻近脱敏
}

function safeArgs(value, depth) {
  const level = Number(depth) || 0;
  if (level > 5) return '[nested omitted]';
  if (Array.isArray(value)) return value.slice(0, 30).map((v) => safeArgs(v, level + 1));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') return redactText(value).slice(0, 4000);
    return value;
  }
  const out = {};
  for (const [key, raw] of Object.entries(value).slice(0, 40)) {
    if (SECRET_KEY.test(key)) { out[key] = '[REDACTED]'; continue; }
    if (/^(?:content|file_text|old_str|new_str|patch|source|body)$/i.test(key) && typeof raw === 'string') {
      out[key] = { omitted: true, chars: raw.length };
      continue;
    }
    out[key] = safeArgs(raw, level + 1);
  }
  return out;
}

function safeDiffText(text) {
  return redactText(text).slice(0, 8000);
}

// Produce a bounded, review-friendly single-hunk diff. The diff is for audit display;
// exact patch application remains governed by Workspace.applyPatch / Workspace.edit.
function oneHunkDiff(path, before, after, status) {
  if (SECRET_PATH.test(String(path || ''))) return '（敏感文件内容已隐藏）';
  const oldLines = status === 'added' ? [] : String(before == null ? '' : before).replace(/\r\n/g, '\n').split('\n');
  const newLines = status === 'deleted' ? [] : String(after == null ? '' : after).replace(/\r\n/g, '\n').split('\n');
  if (oldLines.length === 1 && oldLines[0] === '') oldLines.length = 0;
  if (newLines.length === 1 && newLines[0] === '') newLines.length = 0;
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  const contextBefore = oldLines.slice(Math.max(0, prefix - 2), prefix);
  const contextAfter = suffix ? oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + 2) : [];
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const hunk = [
    '--- ' + (status === 'added' ? '/dev/null' : 'a/' + path),
    '+++ ' + (status === 'deleted' ? '/dev/null' : 'b/' + path),
    '@@ -' + (prefix + 1) + ',' + removed.length + ' +' + (prefix + 1) + ',' + added.length + ' @@',
    ...contextBefore.map((x) => '  ' + x),
    ...removed.map((x) => '- ' + x),
    ...added.map((x) => '+ ' + x),
    ...contextAfter.map((x) => '  ' + x),
  ].join('\n');
  return safeDiffText(hunk);
}

function workspaceDiff(before, after, Workspace, opts) {
  const o = opts || {};
  const changes = Workspace.diffSnapshots(before, after).slice(0, Math.max(1, Math.min(30, Number(o.maxFiles) || 20)));
  const files = [];
  let totalChars = 0;
  for (const change of changes) {
    const oldEntry = before.get(change.path), newEntry = after.get(change.path);
    const hidden = SECRET_PATH.test(change.path);
    const oldText = oldEntry && oldEntry.content ? oldEntry.content.toString('utf8') : '';
    const newText = newEntry && newEntry.content ? newEntry.content.toString('utf8') : '';
    const contentUnavailable = !hidden && ((oldEntry && oldEntry.content === null) || (newEntry && newEntry.content === null));
    let diff = hidden ? '（敏感文件内容已隐藏）' : (contentUnavailable ? '（文件超出日志快照大小限制，仅记录文件状态；可在工作区查看完整内容）' : oneHunkDiff(change.path, oldText, newText, change.status));
    if (diff.length > 7000) diff = diff.slice(0, 7000) + '\n…（单文件 Diff 已截断）';
    if (totalChars + diff.length > 30000) { files.push({ path: change.path, status: change.status, diff: '（后续 Diff 超出本次日志容量，文件变更仍已记录）' }); break; }
    totalChars += diff.length;
    files.push({ path: change.path, status: change.status, diff, addedLines: hidden ? null : (diff.match(/^\+ (?!\+\+)/gm) || []).length, deletedLines: hidden ? null : (diff.match(/^- (?!- -)/gm) || []).length, hidden });
  }
  return { files, totalFiles: changes.length, truncated: changes.length > files.length };
}

function toolMeta(result) {
  if (!result || typeof result !== 'object') return undefined;
  const meta = {};
  for (const key of ['exitCode', 'timedOut', 'outputChars', 'matches', 'changedFiles', 'durationMs']) {
    const value = result[key];
    if (typeof value === 'number' || typeof value === 'boolean' || (Array.isArray(value) && value.length <= 30)) meta[key] = value;
  }
  return Object.keys(meta).length ? meta : undefined;
}

module.exports = { callId, redactText, safeArgs, safeDiffText, workspaceDiff, toolMeta };
