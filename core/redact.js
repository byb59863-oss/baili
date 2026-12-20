/* core/redact.js — 日志/落库脱敏：密钥与支付信息绝不明文落盘、进日志。
 * 形态脱敏（token/sk-/AIza 等）+ 支付信息邻近脱敏：
 *  - PAN：卡号类关键词邻近（80 字内）的 12–19 位数字（可带空格/连字符分组），不管 Luhn；
 *         无标签的分组卡号（4-4-4-…）与 15–19 位连续数字也打码。
 *  - CVV：安全码/cvv/cvc/security code 邻近的 3–4 位数字。
 *  - 有效期：有效期/expiry/exp 邻近的 MM/YY、MM-YY、MMYY。
 * 只做形态脱敏，不读 .env。redactDeep 供结构化对象（tool args/actions）落库前用。 */
'use strict';

const PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/g, 'Bearer [redacted]'],
  [/\b(token|secret|api[_-]?key|apikey|password|passwd|pwd|authorization|cookie|session[_-]?secret|access[_-]?token|refresh[_-]?token)\b("?\s*[:=]\s*"?)([^\s&"',;}\]]+)/gi, '$1$2[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, 'AIza[redacted]'],
  [/\bghp_[A-Za-z0-9]{20,}/g, 'ghp_[redacted]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox[redacted]'],
];

const PAN_KEY = /(卡号|银行卡|信用卡|借记卡|这张卡|card[\s_-]?(?:number|no\.?|num)|cc[\s_-]?number|\bpan\b|primary account)/gi;
const CVV_KEY = /(安全码|校验码\s*cvv|\bcvv2?\b|\bcvc2?\b|security code|card verification)/gi;
const EXP_KEY = /(有效期|到期日?|expir(?:y|ation|es)?(?:\s*date)?|\bexp(?:\s*date)?\b)/gi;
// 数字串：连续数字，或空格/连字符分组；前后不能再挨着数字（避免把更长串截一半）
const DIGITS_RE = /(?<![0-9])[0-9](?:[ -]?[0-9]){2,28}(?![0-9])/g;
const digitCount = (s) => (String(s).match(/[0-9]/g) || []).length;

/* 关键词邻近打码：找关键词，在其后 window 字内找第一个符合位数的数字串并替换。
 * 覆盖「卡号：6222…」「{"label":"卡号","value":"6222…"}」「cvv=123」等形态。 */
function maskNear(s, keyRe, ok, replacement, window) {
  keyRe.lastIndex = 0;
  let out = '', last = 0, m;
  while ((m = keyRe.exec(s))) {
    const from = m.index + m[0].length;
    const seg = s.slice(from, from + window);
    DIGITS_RE.lastIndex = 0;
    let d, hit = null;
    while ((d = DIGITS_RE.exec(seg))) {
      if (!ok(d[0])) continue;
      // 关键词和数字之间隔着另一个敏感关键词（如「expiry…, security code 1234」）：这串数字属于后面那个，不抢
      if (/(安全码|卡号|有效期|\bcvv\b|\bcvc\b|security code|card number|expir)/i.test(seg.slice(0, d.index))) break;
      hit = d; break;
    }
    if (!hit) continue;
    const start = from + hit.index, end = start + hit[0].length;
    if (start < last) continue;   // 已被前一次替换覆盖
    out += s.slice(last, start) + replacement;
    last = end;
    keyRe.lastIndex = end;
  }
  return out + s.slice(last);
}

function redactPayments(s) {
  // 有效期先打（MMYY 是 4 位，别被别的规则先吃掉）；带分隔符的 MM/YY、MM-YY 与纯 MMYY 都认
  s = maskNear(s, EXP_KEY, (d) => {
    const t = d.replace(/[ -]/g, '');
    return /^(0[1-9]|1[0-2])[0-9]{2}$/.test(t) || /^(0[1-9]|1[0-2])\/(?:[0-9]{2}|[0-9]{4})$/.test(d.trim());
  }, '[expiry redacted]', 60);
  // MM/YY 形态 DIGITS_RE 不含 /，单独处理关键词后的 MM/YY、MM/YYYY
  s = s.replace(/((?:有效期|到期日?|expir(?:y|ation|es)?(?:\s*date)?|\bexp(?:\s*date)?\b)[^0-9]{0,40}?)(?:0[1-9]|1[0-2])\s*[/-]\s*(?:[0-9]{2}|[0-9]{4})(?![0-9])/gi, '$1[expiry redacted]');
  s = maskNear(s, PAN_KEY, (d) => { const n = digitCount(d); return n >= 12 && n <= 19; }, '[card redacted]', 80);
  s = maskNear(s, CVV_KEY, (d) => { const n = digitCount(d); return n >= 3 && n <= 4 && !/[ -]/.test(d.trim()); }, '[cvv redacted]', 60);
  // 无标签：分组卡号（至少 3 组 4 位）与 15–19 位连续数字
  s = s.replace(/(?<![0-9])[0-9]{4}(?:[ -][0-9]{4}){2,4}(?:[ -][0-9]{1,4})?(?![0-9])/g, (d) => {
    const n = digitCount(d); return n >= 12 && n <= 19 ? '[card redacted]' : d;
  });
  s = s.replace(/(?<![0-9])[0-9]{15,19}(?![0-9])/g, '[card redacted]');
  return s;
}

function redact(value) {
  let s = String(value == null ? '' : value);
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
  return redactPayments(s);
}

const SENSITIVE_KEY = /(cvv2?|cvc2?|security[_-]?code|card[_-]?(?:number|no|num)|cc[_-]?number|\bpan\b|expir|exp[_-]?date|卡号|安全码|有效期)/i;
/** 结构化脱敏：敏感键名的值整段打码，其余字符串走 redact。返回新对象，不改原对象。 */
function redactDeep(value, depth) {
  const level = Number(depth) || 0;
  if (level > 8) return '[nested omitted]';
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, level + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) && (typeof v === 'string' || typeof v === 'number') ? '[redacted]' : redactDeep(v, level + 1);
    }
    return out;
  }
  return value;
}

/** console 全局脱敏：所有 console.log/warn/error/info/debug 的字符串参数先过 redact。
 *  server.js 启动最早期调用一次；重复调用无副作用。 */
let consoleWrapped = false;
function wrapConsole() {
  if (consoleWrapped) return;
  consoleWrapped = true;
  for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
    const orig = console[name].bind(console);
    console[name] = (...args) => orig(...args.map((a) => (typeof a === 'string' ? redact(a) : a)));
  }
}

module.exports = { redact, redactDeep, wrapConsole };
