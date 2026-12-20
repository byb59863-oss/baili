/* core/redact.js — 日志脱敏：密钥绝不进日志（模块F）。
 * 背景：手机 App 把 PHONE_TOKEN 放在 URL query 里，nginx access/error 日志已明文记了 32 万+ 次；
 * 应用日志这边同样防一手：凡经 core/logger、core/swallow 输出的字符串，先把
 * token=/secret=/api_key=/password=、Bearer xxx、sk-xxx、AIza... 等形态抹掉。
 * 只做形态脱敏，不读 .env（避免把真值载入又比对的二次风险）。 */
'use strict';

const PATTERNS = [
  // Bearer 必须最先：否则 Authorization: Bearer xxx 会被下面 key:value 规则把 Bearer 当值吃掉、真 token 漏出
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/g, 'Bearer [redacted]'],
  // key=value / key: value 形态（URL query、JSON、表单都覆盖）
  [/\b(token|secret|api[_-]?key|apikey|password|passwd|pwd|authorization|cookie|session[_-]?secret|access[_-]?token|refresh[_-]?token)\b("?\s*[:=]\s*"?)([^\s&"',;}\]]+)/gi, '$1$2[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, 'AIza[redacted]'],
  [/\bghp_[A-Za-z0-9]{20,}/g, 'ghp_[redacted]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox[redacted]'],
];

function redact(value) {
  let s = String(value == null ? '' : value);
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
  return s;
}

module.exports = { redact };
