#!/usr/bin/env node
/* check-await.js —— 扫描「对 async 函数的调用没有 await」。
 *
 * 为什么要有它：Phase 0 把 db-helpers / convmem 改成 async 之后，调用方没跟着改，
 * 拿到的是 Promise 而不是数据（"[object Promise]" 混进提示词、profile 永远是 undefined……）。
 * 这类 bug 语法检查和单元测试都不容易发现，所以单独写个扫描器。
 *
 * 用法：
 *   node scripts/check-await.js            # 扫描 src 全部 .js（不含 public/、node_modules/）
 *   node scripts/check-await.js --strict   # 同上，但把「疑似漂浮 Promise」的警告也当成错误
 *   node scripts/check-await.js --json     # 机器可读输出
 *
 * 两类检查：
 *   1) 强制名单（MUST_AWAIT）：已确认是 async 的存储 / 对话档案函数。无 await、无 .then/.catch、
 *      也不是 return / Promise.all 里的参数 → 报错（退出码 1）。
 *   2) 自动发现：项目里声明为 async 的函数名（且同名没有同步声明）。若以「语句」形式被调用，
 *      既没有 await 也没有 .catch/.then → 警告（漂浮 Promise 会吞掉异常）。--strict 时升级为错误。
 *
 * 这是基于正则的轻量扫描（没有引入 AST 依赖），会先剔除注释和字符串里的内容。
 * 个别确实不需要 await 的地方，在该行末尾加注释  // check-await-ignore  即可放行。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'public', '.git', 'data']);
const IGNORE_MARK = 'check-await-ignore';

// 强制名单：调用必须 await（或 .then/.catch，或 return 给上层 await）
const MUST_AWAIT = new Set([
  // core/db-helpers.js
  'loadUserData', 'loadAccessData', 'storageGetOwnerNotes', 'storageGetLessons', 'importUsersFromDir', 'readJsonFile',
  'legacyLoadUserData', 'legacyLoadAccessData', 'legacyLoadOwnerNotes', 'legacyLoadLessons',
  // chat/convmem.js
  'resolveKey', 'beginTurn', 'stepCount', 'addStep', 'saveFile', 'syncArtifacts', 'endTurn', 'digestSection', 'recall',
]);
// 这些名字在别处有同名的同步函数 / 方法，只在特定文件范围内才算强制
const SCOPED = {
  recall: /(^|\/)(chat\/|tests\/convmem|server\.js)/,
  saveFile: /(^|\/)(chat\/|tests\/convmem|server\.js)/,
  stepCount: /(^|\/)(chat\/|tests\/convmem|server\.js)/,
};

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (e.isFile() && e.name.endsWith('.js')) out.push(path.join(dir, e.name));
  }
  return out;
}

/** 剔除注释和字符串/模板字面量里的文字（保留长度和换行，行号不变；模板里 ${...} 里的表达式保留，因为里面可能有调用） */
function stripNoise(src) {
  const n = src.length;
  const out = [];
  const stack = [{ t: 'code', depth: 0 }];   // 'code'：普通代码；'tpl'：模板字符串文本
  let i = 0;
  const blank = (ch) => (ch === '\n' ? '\n' : ' ');
  const lastSig = () => { for (let j = out.length - 1; j >= 0; j--) if (!/\s/.test(out[j])) return { ch: out[j], at: j }; return { ch: '', at: -1 }; };
  while (i < n) {
    const top = stack[stack.length - 1];
    const c = src[i], d = src[i + 1];
    if (top.t === 'tpl') {
      if (c === '\\') { out.push(' ', blank(d || ' ')); i += 2; continue; }
      if (c === '`') { out.push('`'); stack.pop(); i++; continue; }
      if (c === '$' && d === '{') { out.push(' ', ' '); stack.push({ t: 'code', depth: 0 }); i += 2; continue; }
      out.push(blank(c)); i++; continue;
    }
    // code
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') { out.push(' '); i++; } continue; }
    if (c === '/' && d === '*') {
      out.push(' ', ' '); i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out.push(blank(src[i])); i++; }
      out.push(' ', ' '); i += 2; continue;
    }
    if (c === '\'' || c === '"') {
      out.push(c); i++;
      while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') { out.push(' ', blank(src[i + 1] || ' ')); i += 2; continue; } out.push(' '); i++; }
      out.push(c); i++; continue;
    }
    if (c === '`') { out.push('`'); stack.push({ t: 'tpl' }); i++; continue; }
    if (c === '{') { top.depth++; out.push(c); i++; continue; }
    if (c === '}') {
      if (top.depth === 0 && stack.length > 1) { stack.pop(); out.push(' '); i++; continue; }   // ${ ... } 结束，回到模板文本
      top.depth--; out.push(c); i++; continue;
    }
    if (c === '/') {   // 可能是正则字面量
      const { ch: prev, at } = lastSig();
      const word = out.slice(Math.max(0, at - 6), at + 1).join('');
      if (!prev || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || /\b(return|typeof|case|in|of)$/.test(word)) {
        let k = i + 1, cls = false;
        while (k < n && src[k] !== '\n') { if (src[k] === '\\') { k += 2; continue; } if (src[k] === '[') cls = true; else if (src[k] === ']') cls = false; else if (src[k] === '/' && !cls) break; k++; }
        if (k < n && src[k] === '/') {
          out.push('/'); for (let m = i + 1; m < k; m++) out.push(' '); out.push('/'); i = k + 1;
          while (i < n && /[a-z]/i.test(src[i])) { out.push(' '); i++; }
          continue;
        }
      }
    }
    out.push(c); i++;
  }
  return out.join('');
}

function collectAsyncNames(files, texts) {
  const asyncNames = new Map();   // name -> Set(files)
  const syncNames = new Set();
  const declAsync = [
    /\basync\s+function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
    /(?:^|[\s;,{(])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*async\b/g,
    /^\s*(?:static\s+)?async\s+([A-Za-z_$][\w$]*)\s*\(/gm,                       // class / 对象方法
    /(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*:\s*async\b/g,                            // { name: async () => {} }
  ];
  const declSync = [
    /(?<!async\s)\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g,
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?!async\b)(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*function\b/g,
  ];
  files.forEach((f, idx) => {
    const t = texts[idx];
    for (const re of declAsync) { re.lastIndex = 0; let m; while ((m = re.exec(t))) { if (!asyncNames.has(m[1])) asyncNames.set(m[1], new Set()); asyncNames.get(m[1]).add(f); } }
    for (const re of declSync) { re.lastIndex = 0; let m; while ((m = re.exec(t))) syncNames.add(m[1]); }
  });
  return { asyncNames, syncNames };
}

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'new', 'super', 'import', 'require']);

/** 判断 [idx, 调用结束) 这一处调用是不是「已处理」：有 await / return / yield / .then / .catch / 在 Promise.xxx([...]) 或箭头函数表达式体里 */
function analyzeCall(code, nameStart, nameEnd, lineText) {
  // 调用参数的右括号位置
  let p = nameEnd; while (/\s/.test(code[p] || '')) p++;
  if (code[p] !== '(') return null;
  let depth = 0, q = p;
  for (; q < code.length; q++) { const ch = code[q]; if (ch === '(') depth++; else if (ch === ')') { depth--; if (depth === 0) break; } }
  const after = code.slice(q + 1, q + 80);
  const chained = /^\s*\.\s*(then|catch|finally)\b/.test(after);
  // 向前找：整条调用链 a.b(x).c[y].name 的起点（括号 / 方括号成对回溯）
  let s = nameStart;
  for (;;) {
    let k = s;
    while (k > 0 && /\s/.test(code[k - 1])) k--;
    if (code[k - 1] === '.') {
      k--; while (k > 0 && /\s/.test(code[k - 1])) k--;
      if (code[k - 1] === ')' || code[k - 1] === ']') {
        const close = code[k - 1], open = close === ')' ? '(' : '[';
        let depth = 0, j = k - 1;
        for (; j >= 0; j--) { if (code[j] === close) depth++; else if (code[j] === open) { depth--; if (depth === 0) break; } }
        k = j;
      }
      while (k > 0 && /[\w$]/.test(code[k - 1])) k--;
      s = k; continue;
    }
    break;
  }
  const before = code.slice(Math.max(0, s - 40), s);
  const isMember = nameStart > 0 && /\.\s*$/.test(code.slice(Math.max(0, nameStart - 3), nameStart));
  const pushedToList = /\.\s*(push|unshift)\s*\(\s*$/.test(before);   // promises.push(asyncCall()) 之后统一 Promise.all
  const awaited = /\bawait\s*\(?\s*$/.test(before);
  const returned = /\b(return|yield)\s*\(?\s*$/.test(before);
  const arrowBody = /=>\s*\(?\s*$/.test(before);
  const inPromiseAll = /Promise\s*\.\s*(all|allSettled|race|any)\s*\(\s*\[?[^;]*$/.test(code.slice(Math.max(0, s - 200), s)) && !/;/.test(code.slice(Math.max(0, s - 200), s).split(/Promise\s*\.\s*(?:all|allSettled|race|any)/).pop());
  const isDecl = /\b(async\s+function|function)\s*\*?\s*$/.test(before) || /^\s*(static\s+)?async\s*$/.test(before);
  const statementStart = /(^|[;{}\n])\s*$/.test(before) || /\)\s*$/.test(before) && /\b(if|for|while)\s*\([^)]*\)\s*$/.test(before);
  const assigned = /(=|\(|,|\[|\?|:|&&|\|\||\+)\s*$/.test(before.replace(/\s+$/, ' '));
  return { chained, awaited, returned, arrowBody, inPromiseAll, isDecl, statementStart, assigned, pushedToList, isMember, thisCall: /\bthis\s*\.\s*$/.test(code.slice(Math.max(0, nameStart - 8), nameStart)), endIndex: q };
}

function scanFile(file, code, rel, asyncAuto, syncNames, asyncDeclFiles) {
  const errors = [], warns = [];
  const lines = code.split('\n');
  const offsets = []; let o = 0; for (const l of lines) { offsets.push(o); o += l.length + 1; }
  const lineOf = (idx) => { let lo = 0, hi = offsets.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (offsets[mid] <= idx) lo = mid; else hi = mid - 1; } return lo; };
  const raw = fs.readFileSync(file, 'utf8').split('\n');

  const re = /(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const name = m[1];
    if (KEYWORDS.has(name)) continue;
    const isMust = MUST_AWAIT.has(name) && (!SCOPED[name] || SCOPED[name].test(rel));
    const isAuto = !isMust && asyncAuto.has(name);
    if (!isMust && !isAuto) continue;
    const nameStart = m.index, nameEnd = m.index + name.length;
    const ln = lineOf(nameStart);
    if (raw[ln] && raw[ln].includes(IGNORE_MARK)) continue;
    const a = analyzeCall(code, nameStart, nameEnd, lines[ln]);
    if (!a || a.isDecl) continue;
    // 方法简写声明  name(args) {  /  async name(args) {
    const afterParen = code.slice(a.endIndex + 1, a.endIndex + 40);
    if (/^\s*\{/.test(afterParen) && /(^|\n)\s*(static\s+|async\s+)*$/.test(code.slice(Math.max(0, code.lastIndexOf('\n', nameStart)), nameStart))) continue;
    if (a.awaited || a.chained || a.returned || a.arrowBody || a.inPromiseAll || a.pushedToList) continue;
    const loc = rel + ':' + (ln + 1);
    const snippet = (raw[ln] || '').trim().slice(0, 140);
    if (isMust) {
      // 强制名单：作为参数传给别的函数（回调 / 依赖注入，如 loadLessons: storageGetLessons）不是调用，上面的正则不会匹配；
      // 这里匹配到的都是真正的调用
      errors.push({ loc, name, kind: 'must-await', snippet });
    } else if (a.statementStart && !syncNames.has(name) && (!a.isMember || a.thisCall) && asyncDeclFiles.get(name) && asyncDeclFiles.get(name).has(file)) {
      warns.push({ loc, name, kind: 'floating-promise', snippet });
    }
  }
  return { errors, warns };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const files = walk(ROOT, []).filter((f) => !f.endsWith(path.join('scripts', 'check-await.js')));
  const rawTexts = files.map((f) => fs.readFileSync(f, 'utf8'));
  const texts = rawTexts.map(stripNoise);
  const { asyncNames, syncNames } = collectAsyncNames(files, texts);
  // 自动发现：async 声明且没有同名同步声明，并排除过于通用的名字
  const GENERIC = new Set(['init', 'open', 'close', 'get', 'set', 'run', 'start', 'stop', 'send', 'handle', 'then', 'catch', 'finally', 'on', 'emit', 'call', 'apply', 'bind', 'main', 'test', 'it', 'describe']);
  const asyncAuto = new Set([...asyncNames.keys()].filter((n) => !syncNames.has(n) && !GENERIC.has(n) && !MUST_AWAIT.has(n)));

  let errors = [], warns = [];
  files.forEach((f, i) => {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    const r = scanFile(f, texts[i], rel, asyncAuto, syncNames, asyncNames);
    errors = errors.concat(r.errors); warns = warns.concat(r.warns);
  });

  if (args.has('--strict')) { errors = errors.concat(warns); warns = []; }
  if (args.has('--json')) {
    console.log(JSON.stringify({ files: files.length, errors, warnings: warns }, null, 2));
  } else {
    console.log(`[check-await] 扫描 ${files.length} 个文件，强制名单 ${MUST_AWAIT.size} 个，自动发现 async 函数 ${asyncAuto.size} 个`);
    for (const e of errors) console.error(`  ✗ ${e.loc}  ${e.name}()  ${e.kind === 'must-await' ? '调用了 async 函数但没有 await' : '漂浮 Promise（没有 await / .catch）'}\n      ${e.snippet}`);
    for (const w of warns) console.warn(`  ⚠ ${w.loc}  ${w.name}()  漂浮 Promise（没有 await / .catch，异常会被吞）\n      ${w.snippet}`);
    if (!errors.length) console.log(warns.length ? `[check-await] 通过（${warns.length} 条警告）` : '[check-await] 通过');
    else console.error(`[check-await] 失败：${errors.length} 处`);
  }
  process.exit(errors.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { stripNoise, MUST_AWAIT };
