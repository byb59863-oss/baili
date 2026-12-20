/* json-repair.js — 大模型输出的「不太合法的 JSON」修复器（通用，不针对某个任务）
 *
 * 模型写 JSON 常见的坏法，这里逐层修：
 *   - // 和 /* *​/ 注释（行首、行尾、行中都行）、尾逗号、缺逗号、重复逗号
 *   - 字符串里夹了没转义的英文双引号（brief 写「格栅用"银色"横条」）、真实换行 / 制表符、非法转义
 *   - 中文引号 “ ” ‘ ’ 或单引号当定界符、没加引号的 key
 *   - 数字带单位（255cm）、简单算式（255*0.5）、NaN / Infinity / undefined
 *   - 输出被截断（补全未闭合的字符串和括号，丢掉半截的键）、括号错配
 *   - 前后夹了说明文字 / ``` 围栏、顶层是数组、parts 换了别的键名
 * 修不动时返回 null，不抛异常。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const isWs = (c) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\u00a0' || c === '\ufeff';
const OPEN_QUOTES = { '"': '"', "'": "'", '“': '”', '”': '”', '‘': '’', '’': '’', '„': '“' };

// 把文本切成 token；字符串的收尾靠「后面紧跟的符号」判断，所以字符串内部的英文双引号不会提前结束它
function tokenize(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  const skipBlank = (j) => {   // 跳过空白和注释，返回下一个有效字符的位置
    for (;;) {
      while (j < n && isWs(src[j])) j++;
      if (src[j] === '/' && src[j + 1] === '/') { while (j < n && src[j] !== '\n') j++; continue; }
      if (src[j] === '/' && src[j + 1] === '*') { const e = src.indexOf('*/', j + 2); j = e < 0 ? n : e + 2; continue; }
      return j;
    }
  };
  const endsHere = (j) => { j = skipBlank(j); return j >= n || ',}]:'.includes(src[j]); };
  while (i < n) {
    const c = src[i];
    if (isWs(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '{' || c === '}' || c === '[' || c === ']' || c === ',' || c === ':') { toks.push({ t: c }); i++; continue; }
    if (OPEN_QUOTES[c]) {
      const closeCh = OPEN_QUOTES[c];
      let j = i + 1, out = '';
      for (; j < n; j++) {
        const d = src[j];
        if (d === '\\') {
          const e = src[j + 1];
          if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(j + 2, j + 6))) { out += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)); j += 5; }
          else if (e === 'n') { out += '\n'; j++; }
          else if (e === 't') { out += '\t'; j++; }
          else if (e === 'r') { j++; }
          else if (e === 'b' || e === 'f') { j++; }
          else if (e === undefined) { /* 末尾孤零零一个反斜杠 */ }
          else { out += e; j++; }   // \" \\ \/ 以及非法转义：保留被转义的字符本身
          continue;
        }
        if (d === closeCh || (c === '"' && d === '”') || (c === '“' && d === '"')) {
          if (endsHere(j + 1)) break;   // 后面紧跟 , } ] : 或文件结束 → 这才是收尾的引号
          out += d; continue;           // 否则是字符串里的引号，原样保留
        }
        if (d === '\n') {
          // 真实换行：多数是字符串里的换行；但如果下一行看起来是新的键（"xxx":）说明引号漏了收尾，在此结束
          const k = skipBlank(j + 1);
          if (OPEN_QUOTES[src[k]] && /^[^"“”]{1,60}["”]\s*:/.test(src.slice(k + 1, k + 80))) break;
          out += '\n'; continue;
        }
        if (d === '\r') continue;
        out += d;
      }
      toks.push({ t: 's', v: out });
      i = j + 1;
      continue;
    }
    if (c === '-' || c === '+' || c === '.' || (c >= '0' && c <= '9')) {
      let j = i;
      while (j < n && /[-+*\/().\deE\s×x]/.test(src[j]) && src[j] !== '\n' && !(src[j] === ' ' && /^\s*[A-Za-z\u4e00-\u9fa5"“]/.test(src.slice(j, j + 3)) && !/^\s*[-+*\/×x]/.test(src.slice(j, j + 3)))) j++;
      let raw = src.slice(i, j).trim().replace(/×/g, '*');
      let val = null;
      if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(raw)) val = Number(raw);
      else if (/^[-+*\/().\d\seE]+$/.test(raw)) { try { const r = Function('"use strict";return (' + raw.replace(/[-+*\/]+\s*$/, '') + ')')(); if (typeof r === 'number' && isFinite(r)) val = r; } catch (_) { /* 算式不合法，往下取第一个数 */ } }
      if (val === null) { const m = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(raw); val = m ? Number(m[0]) : null; }
      while (j < n && /[A-Za-z°%\u4e00-\u9fa5²³]/.test(src[j]) && !/^(true|false|null)\b/.test(src.slice(j, j + 5))) { if (/[\u4e00-\u9fa5]/.test(src[j])) break; j++; }   // 单位后缀（cm、mm、°、%）丢掉
      toks.push({ t: 'n', v: val });
      i = Math.max(j, i + 1);
      continue;
    }
    // 裸词：true / false / null / NaN / undefined / 没加引号的 key / 乱写的值
    let j = i;
    while (j < n && !isWs(src[j]) && !',:{}[]"\'“”‘’'.includes(src[j])) j++;
    if (j === i) { i++; continue; }
    const w = src.slice(i, j);
    i = j;
    if (w === 'true' || w === 'false') toks.push({ t: 'l', v: w === 'true' });
    else if (w === 'null' || w === 'undefined' || w === 'NaN' || w === 'Infinity' || w === '-Infinity') toks.push({ t: 'l', v: null });
    else toks.push({ t: 's', v: w });
  }
  return toks;
}

// 把 token 拼成结构合法的 JSON 文本：补逗号、去多余逗号、补括号、丢半截键
function rebuild(toks) {
  const out = [];
  const stack = [];
  const isVal = (t) => t && (t.t === 's' || t.t === 'n' || t.t === 'l' || t.t === '}' || t.t === ']');
  let prev = null, done = false, pendingKey = false;   // pendingKey：刚写出一个「键」，还没等到冒号和值
  for (let k = 0; k < toks.length && !done; k++) {
    const tk = toks[k];
    const top = stack[stack.length - 1];
    if (tk.t === ',') {
      const nx = toks[k + 1];
      if (!isVal(prev) || !nx || nx.t === '}' || nx.t === ']' || nx.t === ',') continue;   // 重复 / 尾 / 开头的逗号
      out.push(','); prev = tk; continue;
    }
    if (tk.t === ':') {
      if (!(prev && prev.t === 's' && top === '{')) continue;
      out.push(':'); pendingKey = false; prev = tk; continue;
    }
    if (tk.t === '}' || tk.t === ']') {
      const want = tk.t === '}' ? '{' : '[';
      if (!stack.includes(want)) continue;   // 多余的收尾括号
      while (stack[stack.length - 1] !== want) { dropDangling(out, prev, pendingKey); pendingKey = false; out.push(stack.pop() === '{' ? '}' : ']'); prev = { t: '}' }; }
      dropDangling(out, prev, pendingKey); pendingKey = false;
      stack.pop(); out.push(tk.t); prev = tk;
      if (!stack.length) done = true;   // 顶层值结束，后面的废话不要
      continue;
    }
    // 值 / 键 / 开括号
    if (isVal(prev)) out.push(',');   // 两个值挨着：补逗号
    if (tk.t === '{' || tk.t === '[') { stack.push(tk.t); out.push(tk.t); prev = tk; continue; }
    if (tk.t === 's') { out.push(JSON.stringify(tk.v)); if (top === '{' && (!prev || prev.t === '{' || prev.t === ',')) pendingKey = true; }
    else if (tk.t === 'n') out.push(String(tk.v === null ? 0 : tk.v));
    else out.push(String(tk.v));
    prev = tk;
  }
  // 被截断：去掉半截的 "键": 或 悬空逗号，再把没闭合的括号补上
  while (stack.length) {
    dropDangling(out, prev, pendingKey); pendingKey = false; prev = { t: '}' };
    out.push(stack.pop() === '{' ? '}' : ']');
  }
  return out.join('');
}
function dropDangling(out, prev, pendingKey) {
  if (!prev) return;
  if (pendingKey) { out.pop(); }   // 半截的键（"brief 后面没有冒号和值）：整个丢掉
  for (;;) {
    const last = out[out.length - 1];
    if (last === ',') { out.pop(); continue; }
    if (last === ':') { out.pop(); out.pop(); const l2 = out[out.length - 1]; if (l2 === ',') out.pop(); continue; }   // "键": 后面没值 → 连键一起丢
    break;
  }
}

function stripWrapper(text) {
  let s = String(text == null ? '' : text).replace(/^\ufeff/, '').trim();
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)(?:```|$)/.exec(s);
  if (fence && /[{[]/.test(fence[1])) s = fence[1].trim();
  const a = s.search(/[{[]/);
  return a < 0 ? '' : s.slice(a);
}

/** 修复并解析；成功返回对象，失败返回 null */
function repairJson(text) {
  const s = stripWrapper(text);
  if (!s) return null;
  try { return JSON.parse(s); } catch (_) { /* 往下修 */ }
  try { return JSON.parse(rebuild(tokenize(s))); } catch (_) { return null; }
}

// 规划员有时不用 parts 这个键：顶层是数组，或叫 assemblies / components / items / 部件 / 总成……
function findPartsArray(o) {
  if (Array.isArray(o)) return o;
  if (!o || typeof o !== 'object') return null;
  if (Array.isArray(o.parts)) return o.parts;
  const names = ['assemblies', 'components', 'items', 'part_list', 'partsList', 'parts_list', 'children', 'groups', '部件', '部件清单', '总成', '零件'];
  for (const k of names) if (Array.isArray(o[k])) return o[k];
  let best = null;
  for (const v of Object.values(o)) {
    if (Array.isArray(v) && v.length >= 2 && v.every((x) => x && typeof x === 'object' && (x.id || x.name)) && (!best || v.length > best.length)) best = v;
  }
  return best;
}

// 失败现场落盘，方便事后看模型到底写了什么（日志里只有字数，看不出哪里坏）
function dumpDir() {
  let d = '';
  try { const P = require('../core/paths'); d = path.join(process.env.DATA_DIR || P.DEFAULT_DATA_DIR, 'plan-failures'); } catch (_) { d = path.join(require('os').tmpdir(), 'baili-plan-failures'); }
  try { fs.mkdirSync(d, { recursive: true }); } catch (_) { d = path.join(require('os').tmpdir(), 'baili-plan-failures'); try { fs.mkdirSync(d, { recursive: true }); } catch (__) { return ''; } }
  return d;
}
function saveFailure(tag, text, note) {
  try {
    const d = dumpDir(); if (!d) return '';
    const f = path.join(d, new Date().toISOString().replace(/[:.]/g, '-') + '-' + String(tag || 'plan').replace(/[^\w-]/g, '') + '.txt');
    fs.writeFileSync(f, '# ' + (note || '') + '\n# 长度 ' + String(text || '').length + '\n\n' + String(text || ''));
    return f;
  } catch (_) { return ''; }
}

module.exports = { repairJson, findPartsArray, saveFailure, stripWrapper, _tokenize: tokenize, _rebuild: rebuild };
