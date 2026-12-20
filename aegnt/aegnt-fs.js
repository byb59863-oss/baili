/* Aegnt 只读项目工具：list_files / read_file / grep_code / project_map / check_syntax
 *
 * 铁律：这里没有任何写入、删除、重命名、执行任意命令的能力。
 *  - 只能读 AEGNT 允许的根目录（默认 = 本项目目录，可用 AEGNT_READ_ROOTS 追加，格式 名字=绝对路径,名字2=路径2）
 *  - config.json / .env / 密钥证书 / 数据库 / node_modules / .git 一律拒绝
 *  - 返回内容里的 API Key、密码、token 会自动打码（因为内容会发给第三方模型、还会存进任务记录）
 *  - check_syntax 只解析不执行（见 lint.js：js/ts/jsx/py/sh/json/html）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const LINT = require('./lint');
const RM = require('./repo-map');

let ROOTS = null;
function configure(deps) {
  const roots = { site: path.resolve((deps && deps.AEGNT_PROJECT_ROOT) || require('../core/paths').SRC_DIR) };
  String((deps && deps.AEGNT_READ_ROOTS) || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((e) => {
    const i = e.indexOf('=');
    if (i > 0) { const n = e.slice(0, i).trim().replace(/[^\w-]/g, ''); const p = e.slice(i + 1).trim(); if (n && p) roots[n] = path.resolve(p); }
  });
  ROOTS = roots;
}
function roots() { if (!ROOTS) configure({}); return ROOTS; }
function available() { try { return Object.values(roots()).some((r) => fs.existsSync(r)); } catch (_) { return false; } }

const BLOCK_DIRS = new Set(['node_modules', '.git', '.svn', '.ssh', '.npm', '.cache', '.pm2', 'logs', 'log', 'data', 'uploads', 'baili-data']);
const BLOCK_FILE_RE = [/^config\.json$/i, /^config\.(?!example)[^/]*\.json$/i, /^\.env/i, /\.(pem|key|crt|cer|p12|pfx|jks|keystore)$/i, /id_rsa|id_ed25519/i, /\.(sqlite3?|db|sql|bak|dump)$/i, /^ecosystem\.config\./i, /^\.htpasswd$/i];
const TEXT_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|json|html?|css|scss|md|txt|sh|bash|py|yml|yaml|ini|conf|toml|vue|svg|xml|csv|log|htaccess|user\.ini)$/i;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const OUT_MAX = 20000;
const LINE_MAX = 2000;   // 单行最多显示多少字符，超出的行会标注「已截断」并在返回里给出 clipped_lines 数量

// ---------- 打码 ----------
const SECRET_RES = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  [/\b(AKID|LTAI)[A-Za-z0-9]{12,}/g, '$1***'],
  [/(Bearer\s+)[A-Za-z0-9._\-]{16,}/g, '$1***'],
  [/((?:api[_-]?key|secret|token|passwd|password|authorization|private[_-]?key|access[_-]?key)["']?\s*[:=]\s*["'`])([^"'`\n]{8,})(["'`])/gi, '$1***已隐藏***$3'],
  [/((?:mysql|postgres|mongodb|redis):\/\/[^:\s\/]+:)([^@\s]+)(@)/gi, '$1***$3'],
];
function redact(s) {
  let n = 0;
  let out = String(s);
  for (const [re, rep] of SECRET_RES) out = out.replace(re, (...m) => { n++; return rep.replace(/\$(\d)/g, (_, i) => m[Number(i)] || ''); });
  return { text: out, n };
}

// ---------- 路径解析（只读、限定根目录、拒绝敏感文件）----------
function resolveSafe(input) {
  const R = roots();
  let p = String(input == null ? '' : input).trim().replace(/\\/g, '/');
  p = p.replace(/^\.\//, '');
  let rootName = 'site';
  const first = p.split('/')[0];
  if (first && R[first] && (first !== 'site' || p.startsWith('site/') || p === 'site')) { rootName = first; p = p.slice(first.length).replace(/^\//, ''); }
  const rootDir = R[rootName];
  if (!rootDir) throw new Error('未知目录根：' + rootName + '。可用：' + Object.keys(R).join('、'));
  const abs = path.resolve(rootDir, p || '.');
  const rel = path.relative(rootDir, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('路径越界，只允许访问项目目录内部');
  let real = abs;
  try { real = fs.realpathSync(abs); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-fs 辅助操作失败不影响主流程 */ }
  let realRoot = rootDir; try { realRoot = fs.realpathSync(rootDir); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-fs 辅助操作失败不影响主流程 */ }
  const rel2 = path.relative(realRoot, real);
  if (rel2.startsWith('..') || path.isAbsolute(rel2)) throw new Error('路径越界（符号链接指向项目外）');
  const segs = rel2.split(path.sep).filter(Boolean);
  for (const s of segs.slice(0, -1)) if (BLOCK_DIRS.has(s.toLowerCase())) throw new Error('该目录不允许读取：' + s);
  const base = segs[segs.length - 1] || '';
  if (BLOCK_DIRS.has(base.toLowerCase())) throw new Error('该目录不允许读取：' + base);
  if (BLOCK_FILE_RE.some((re) => re.test(base))) throw new Error('该文件含密钥/敏感数据，不允许读取：' + base);
  return { abs: real, rel: (rootName === 'site' ? '' : rootName + '/') + segs.join('/'), rootName, rootDir: realRoot };
}
function isBlockedName(name, isDir) {
  if (isDir) return BLOCK_DIRS.has(name.toLowerCase());
  return BLOCK_FILE_RE.some((re) => re.test(name));
}

// ---------- 行数缓存 ----------
// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 替代手动 clear
const LRUMap = require('../core/lru-map');
const lineCache = new LRUMap({ maxSize: 800, ttlMs: 30 * 60 * 1000 }); // 最多800条，30分钟TTL
function fileInfo(abs) {
  const st = fs.statSync(abs);
  let lines = null;
  if (st.isFile() && st.size <= MAX_READ_BYTES && TEXT_EXT.test(abs)) {
    const key = abs + ':' + st.mtimeMs + ':' + st.size;
    if (lineCache.has(key)) lines = lineCache.get(key);
    else { try { lines = fs.readFileSync(abs, 'utf8').split('\n').length; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-fs 辅助操作失败不影响主流程 */ } lineCache.set(key, lines); } // [P1] 内存管理：LRUMap自动处理容量上限
  }
  return { size: st.size, lines, isDir: st.isDirectory() };
}
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : n >= 1024 ? Math.round(n / 1024) + 'KB' : n + 'B');

function listFiles(args) {
  const target = resolveSafe(args.path || '');
  const depth = Math.max(1, Math.min(3, parseInt(args.depth, 10) || 1));
  const out = [];
  let truncated = false;
  const walk = (dir, d, prefix) => {
    let names; try { names = fs.readdirSync(dir).sort(); } catch (_) { return; }
    for (const name of names) {
      if (out.length >= 220) { truncated = true; return; }
      const abs = path.join(dir, name);
      let st; try { st = fs.statSync(abs); } catch (_) { continue; }
      const isDir = st.isDirectory();
      if (isBlockedName(name, isDir)) continue;
      if (isDir) { out.push(prefix + name + '/'); if (d < depth) walk(abs, d + 1, prefix + name + '/'); continue; }
      const info = fileInfo(abs);
      out.push(prefix + name + '  ' + kb(info.size) + (info.lines ? ' · ' + info.lines + '行' : ''));
    }
  };
  walk(target.abs, 1, '');
  return { path: target.rel || '.', roots: Object.keys(roots()), entries: out, truncated, note: '只读访问；config.json 等含密钥的文件已隐藏' };
}

function readFile(args) {
  const t = resolveSafe(args.path);
  const st = fs.statSync(t.abs);
  if (st.isDirectory()) throw new Error('这是目录，请用 list_files');
  if (!TEXT_EXT.test(t.abs) && path.extname(t.abs)) throw new Error('不是文本文件，已跳过：' + t.rel);
  if (st.size > MAX_READ_BYTES) throw new Error('文件太大（' + kb(st.size) + '），请用 grep_code 定位后按行读取小段');
  const lines = fs.readFileSync(t.abs, 'utf8').split('\n');
  const start = Math.max(1, parseInt(args.start_line, 10) || 1);
  let end = parseInt(args.end_line, 10) || (start + 199);
  end = Math.min(end, start + 399, lines.length);
  const rows = [];
  let chars = 0, last = start - 1, clipped = 0;
  for (let i = start; i <= end; i++) {
    let ln = lines[i - 1];
    if (ln.length > LINE_MAX) { clipped++; ln = ln.slice(0, LINE_MAX) + '…(本行共' + ln.length + '字符，已截断)'; }   // 以前 400：aegnt-agent.js / server.js 里的长行（工具描述、正则、模板）被悄悄砍掉
    const row = i + ': ' + ln;
    if (chars + row.length > OUT_MAX) break;
    rows.push(row); chars += row.length + 1; last = i;
  }
  const red = redact(rows.join('\n'));
  return { path: t.rel, total_lines: lines.length, start_line: start, end_line: last, next_start_line: last < lines.length ? last + 1 : null, redacted: red.n || undefined, clipped_lines: clipped || undefined, content: red.text };
}

function walkTextFiles(dirAbs, cb, state) {
  let names; try { names = fs.readdirSync(dirAbs); } catch (_) { return; }
  for (const name of names) {
    if (state.stop) return;
    const abs = path.join(dirAbs, name);
    let st; try { st = fs.lstatSync(abs); } catch (_) { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { if (!isBlockedName(name, true)) walkTextFiles(abs, cb, state); continue; }
    if (isBlockedName(name, false) || !TEXT_EXT.test(name) || st.size > MAX_READ_BYTES || /package-lock\.json$/.test(name)) continue;
    cb(abs, name);
  }
}
function grepCode(args) {
  const pat = String(args.pattern || '');
  if (!pat) throw new Error('缺少 pattern');
  const t = resolveSafe(args.path || '');
  let re;
  try { re = args.regex ? new RegExp(pat, args.ignore_case === false ? '' : 'i') : new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), args.ignore_case === false ? '' : 'i'); }
  catch (e) { throw new Error('正则写错了：' + e.message); }
  const ctx = Math.max(0, Math.min(3, parseInt(args.context, 10) || 0));
  const max = Math.max(1, Math.min(80, parseInt(args.max, 10) || 40));
  const results = [];
  const state = { stop: false };
  const deadline = Date.now() + 6000;
  const scan = (abs) => {
    if (Date.now() > deadline) { state.stop = true; return; }
    let text; try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { return; }
    const lines = text.split('\n');
    const rel = (t.rootName === 'site' ? '' : t.rootName + '/') + path.relative(t.rootDir, abs).split(path.sep).join('/');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const a = Math.max(0, i - ctx), b = Math.min(lines.length - 1, i + ctx);
        const block = [];
        for (let j = a; j <= b; j++) block.push((j === i ? '>' : ' ') + (j + 1) + ': ' + lines[j].slice(0, 220));
        results.push({ file: rel, line: i + 1, text: block.join('\n') });
        if (results.length >= max) { state.stop = true; return; }
      }
    }
  };
  const st = fs.statSync(t.abs);
  if (st.isDirectory()) walkTextFiles(t.abs, scan, state); else scan(t.abs);
  const red = redact(JSON.stringify(results));
  return { pattern: pat, count: results.length, capped: results.length >= max, timed_out: Date.now() > deadline || undefined, redacted: red.n || undefined, results: JSON.parse(red.text) };
}

function projectMap(args) {
  const t = resolveSafe(args.path || '');
  if (fs.statSync(t.abs).isDirectory()) {   // 目录：按引用关系排序的代码地图
    const files = new Map();
    let total = 0;
    walkTextFiles(t.abs, (abs) => {
      if (!RM.supports(abs) || files.size >= 400 || total > 6e6) return;
      try { const text = fs.readFileSync(abs, 'utf8'); total += text.length; files.set(path.relative(t.rootDir, abs).split(path.sep).join('/'), text); } catch (_) { /* 读不了的文件不进地图 */ }
    }, { stop: false });
    const m = RM.buildMap(files, { focus: args.focus, maxChars: 12000 });
    return { path: t.rel || '.', files: files.size, shown: m.shown, map: redact(m.text).text, note: '按被引用程度排序；用 read_file 的 start_line 跳到对应行' };
  }
  const text = fs.readFileSync(t.abs, 'utf8');
  const lines = text.split('\n');
  const isHtml = /\.html?$/i.test(t.abs);
  const items = [];
  const fnRe = /^\s{0,6}(?:export\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/;
  const arrowRe = /^\s{0,6}(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
  const classRe = /^\s{0,6}class\s+([A-Za-z_$][\w$]*)/;
  const routeRe = /req\.url\s*(?:===|\.startsWith\(|\.split)\s*\(?\s*['"`](\/[^'"`]*)['"`]/;
  const methodRe = /req\.method\s*===\s*['"`](\w+)['"`]/;
  const constRe = /^(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=/;
  const scriptOpen = /<script\b[^>]*>/i, scriptClose = /<\/script>/i;
  let inScript = false, scriptStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (isHtml) {
      if (!inScript && scriptOpen.test(ln) && !/\bsrc\s*=/.test(ln)) { inScript = true; scriptStart = i + 1; items.push({ line: i + 1, kind: 'script', name: '<script> 开始' }); }
      if (inScript && scriptClose.test(ln)) { inScript = false; items.push({ line: i + 1, kind: 'script', name: '<script> 结束（起于 ' + scriptStart + '）' }); }
      if (!inScript) continue;
    }
    let m;
    if ((m = fnRe.exec(ln))) items.push({ line: i + 1, kind: m[1] ? 'async function' : 'function', name: m[2] });
    else if ((m = arrowRe.exec(ln))) items.push({ line: i + 1, kind: 'fn', name: m[1] });
    else if ((m = classRe.exec(ln))) items.push({ line: i + 1, kind: 'class', name: m[1] });
    else if ((m = routeRe.exec(ln))) { const mm = methodRe.exec(ln); items.push({ line: i + 1, kind: 'route', name: (mm ? mm[1] + ' ' : '') + m[1] }); }
    else if ((m = constRe.exec(ln))) items.push({ line: i + 1, kind: 'const', name: m[1] });
    if (items.length >= 420) break;
  }
  return { path: t.rel, total_lines: lines.length, count: items.length, capped: items.length >= 420 || undefined, items: items.map((x) => x.line + '  ' + x.kind + '  ' + x.name), note: '用 read_file 的 start_line 跳到对应行读取' };
}

async function checkSyntax(args) {
  const t = resolveSafe(args.path);
  const r = await LINT.checkSource(t.rel, fs.readFileSync(t.abs, 'utf8'));
  if (r.skipped) throw new Error('无法做语法检查：' + r.skipped);
  return { path: t.rel, kind: r.checker, ok: r.ok, scripts: r.scripts, errors: r.errors.length ? r.errors : undefined };
}

const NAMES = new Set(['list_files', 'read_file', 'grep_code', 'project_map', 'check_syntax']);
async function run(name, args) {
  args = args || {};
  let out;
  if (name === 'list_files') out = listFiles(args);
  else if (name === 'read_file') out = readFile(args);
  else if (name === 'grep_code') out = grepCode(args);
  else if (name === 'project_map') out = projectMap(args);
  else if (name === 'check_syntax') out = await checkSyntax(args);
  else throw new Error('未知文件工具：' + name);
  return JSON.stringify(out);
}

// 给系统提示用的项目概览（顶层文件 + 大小/行数），60 秒缓存
let idxCache = { t: 0, s: '' };
function indexSummary() {
  if (Date.now() - idxCache.t < 60000 && idxCache.s) return idxCache.s;
  const parts = [];
  const R = roots();
  for (const name of Object.keys(R)) {
    let names = []; try { names = fs.readdirSync(R[name]).sort(); } catch (_) { continue; }
    const rows = [];
    for (const f of names) {
      if (rows.length >= 55) break;
      const abs = path.join(R[name], f);
      let st; try { st = fs.statSync(abs); } catch (_) { continue; }
      if (st.isDirectory()) { if (!isBlockedName(f, true) && !f.startsWith('.')) rows.push(f + '/'); continue; }
      if (isBlockedName(f, false) || !TEXT_EXT.test(f) || /package-lock/.test(f)) continue;
      const info = fileInfo(abs);
      rows.push(f + ' (' + kb(info.size) + (info.lines ? '，' + info.lines + '行' : '') + ')');
    }
    parts.push('【' + name + '】' + rows.join('；'));
  }
  idxCache = { t: Date.now(), s: parts.join('\n') };
  return idxCache.s;
}

module.exports = { configure, available, run, NAMES, indexSummary, redact, roots };
