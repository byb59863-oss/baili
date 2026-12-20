#!/usr/bin/env node
/* 一键验证：改完代码、部署之前跑一遍，通过才部署。
 *
 *   node src/scripts/verify.js                        静态检查 + 加载检查 + 测试（不启动服务，不碰数据库）
 *   node src/scripts/verify.js --boot                 再加：启动 server.js，请求首页和所有前端脚本
 *   node src/scripts/verify.js --boot --baseline DIR  再加：同时启动旧版（DIR 是旧版的 src 目录），逐字节对比响应
 *   node src/scripts/verify.js --tsc                  再加：用 tsc 查「用了但没定义」的变量（需要 tsc，没有就跳过）
 *   node src/scripts/verify.js --static-only          跳过测试，只运行语法、require 路径和模块加载检查
 *
 * 检查项：
 *   1 语法          每个 .js 都能被 node 解析
 *   2 require 路径   每个相对 require 都能找到文件（文件搬家后最容易错）
 *   3 模块加载      每个后端模块都能单独 require（缺第三方依赖只警告，不算失败）
 *   4 测试          src/tests/*.test.js 全部通过
 *   5 tsc（可选）   未定义变量；*_API_KEY 是 server.js 用 globalThis 动态定义的，已忽略
 *   6 启动（可选）  --boot：服务能起来，首页和所有 <script src> 返回 200，且与 baseline 一致
 *
 * 注意：--boot 会用 config.json 启动真实的 server.js，会连配置里的数据库。想完全隔离就在测试机上跑。
 * 退出码：全部通过 0，有失败 1。 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync, spawn } = require('child_process');

const SRC = path.join(__dirname, '..');
const args = process.argv.slice(2);
const BOOT = args.includes('--boot');
const TSC = args.includes('--tsc');
const STATIC_ONLY = args.includes('--static-only');
const bi = args.indexOf('--baseline');
const BASELINE = bi >= 0 ? path.resolve(args[bi + 1] || '') : '';

let failed = 0, warned = 0;
const ok = (m) => console.log('  ✅ ' + m);
const bad = (m) => { failed++; console.log('  ❌ ' + m); };
const warn = (m) => { warned++; console.log('  ⚠️  ' + m); };
const head = (m) => console.log('\n' + m);

function walk(dir, skip, out = []) {
  for (const n of fs.readdirSync(dir)) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = path.join(dir, n);
    const rel = path.relative(SRC, p).split(path.sep).join('/');
    if (skip.some((s) => rel === s || rel.startsWith(s + '/'))) continue;
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, skip, out); else out.push(p);
  }
  return out;
}
const SKIP = ['aegnt-tools', '_archive', 'archive', 'evals'];   // 运行时目录 / 旧版快照 / 评测夹具，不作为线上模块加载
const allJs = walk(SRC, SKIP).filter((f) => f.endsWith('.js'));
const rel = (f) => path.relative(SRC, f).split(path.sep).join('/');

// ---------- 1 语法 ----------
head('1/6 语法检查（' + allJs.length + ' 个 .js）');
{
  let n = 0;
  for (const f of allJs) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) { bad(rel(f) + '\n      ' + String(r.stderr).split('\n').slice(0, 4).join('\n      ')); n++; }
  }
  if (!n) ok('全部能解析');
}

// 仅识别真实的 require('literal') 语法，忽略注释、普通字符串和模板字面量中的示例文本。
function requireLiterals(source) {
  const tokens = [];
  let i = 0;
  const isIdStart = (c) => /[A-Za-z_$]/.test(c || '');
  const isId = (c) => /[A-Za-z0-9_$]/.test(c || '');
  while (i < source.length) {
    const c = source[i], n = source[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && n === '/') { i += 2; while (i < source.length && source[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++; i = Math.min(source.length, i + 2); continue; }
    if (c === '"' || c === "'") {
      const quote = c; i++; let value = '', closed = false;
      while (i < source.length) {
        const x = source[i++];
        if (x === quote) { closed = true; break; }
        if (x === '\\' && i < source.length) { const e = source[i++]; value += ({ n: '\n', r: '\r', t: '\t' })[e] ?? e; }
        else value += x;
      }
      tokens.push({ type: closed ? 'string' : 'other', value }); continue;
    }
    if (c === '`') { // 模板文本可能包含插值代码；为避免文本示例误报，整体跳过。
      i++;
      while (i < source.length) { if (source[i] === '\\') { i += 2; continue; } if (source[i++] === '`') break; }
      tokens.push({ type: 'template' }); continue;
    }
    if (isIdStart(c)) { const start = i++; while (isId(source[i])) i++; tokens.push({ type: 'id', value: source.slice(start, i) }); continue; }
    tokens.push({ type: 'punct', value: c }); i++;
  }
  const found = [];
  for (let j = 0; j + 3 < tokens.length; j++) {
    if (tokens[j].type === 'id' && tokens[j].value === 'require' && tokens[j + 1].value === '(' && tokens[j + 2].type === 'string' && tokens[j + 3].value === ')') {
      const value = tokens[j + 2].value;
      if (/^\.{1,2}\//.test(value)) found.push(value);
    }
  }
  return found;
}

// ---------- 2 require 路径 ----------
head('2/6 相对 require 路径');
{
  let n = 0;
  for (const f of allJs) {
    const source = fs.readFileSync(f, 'utf8');
    for (const request of requireLiterals(source)) {
      const t = path.resolve(path.dirname(f), request);
      const hit = ['', '.js', '.json', '.node'].some((e) => { try { return fs.statSync(t + e).isFile(); } catch (_) { return false; } })
        || (() => { try { return fs.statSync(path.join(t, 'index.js')).isFile(); } catch (_) { return false; } })();
      if (!hit) { bad(rel(f) + ' → require(\'' + request + '\') 找不到文件'); n++; }
    }
  }
  if (!n) ok('全部能找到（已忽略注释和字符串内示例）');
}

// ---------- 3 模块加载 ----------
head('3/6 模块能否单独加载');
{
  const skipLoad = (f) => /^(server\.js|tests\/|scripts\/|public\/)/.test(rel(f)) || /(worker|child)\.js$/.test(f) || /\.browser\.js$/.test(f);
  let n = 0, tried = 0;
  for (const f of allJs.filter((x) => !skipLoad(x))) {
    tried++;
    const r = spawnSync(process.execPath, ['-e', 'require(' + JSON.stringify(f) + ')'], { encoding: 'utf8', timeout: 30000 });
    if (r.status === 0) continue;
    const err = String(r.stderr);
    const dep = /Cannot find module '([^./'][^']*)'/.exec(err);
    if (dep) { warn(rel(f) + '：缺第三方依赖 ' + dep[1] + '（本机没装，跳过）'); continue; }
    bad(rel(f) + '\n      ' + err.split('\n').filter((l) => l.trim()).slice(0, 3).join('\n      ')); n++;
  }
  if (!n) ok(tried + ' 个模块加载正常');
}

// ---------- 4 测试 ----------
head('4/6 测试');
if (STATIC_ONLY) {
  console.log('  （按 --static-only 跳过；这不代表测试通过）');
} else {
{
  const dir = path.join(SRC, 'tests');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => path.join(dir, f)) : [];
  if (!files.length) bad('没有找到测试文件（期望 src/tests/*.test.js），不能当作测试通过');
  // 与 package.json 的 npm test 保持一致：一次启动 Node 测试运行器，避免 148 次重复冷启动。
  const r = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...files], { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
  const out = String(r.stdout || '') + '\n' + String(r.stderr || '');
  const pass = (/# pass (\d+)/.exec(out) || [])[1] || '0';
  const fail = (/# fail (\d+)/.exec(out) || [])[1] || '0';
  const miss = /Cannot find module '([^./'][^']*)'/.exec(out);
  if (r.status === 0) ok(files.length + ' 个测试文件：' + pass + ' 项通过');
  else if (miss && /Cannot find module/.test(out)) warn('测试未完整运行：缺少第三方依赖 ' + miss[1] + '（先 npm ci）');
  else if (r.error && r.error.code === 'ETIMEDOUT') bad('测试运行超时（240 秒）；可直接 npm test 查看具体卡住的测试');
  else bad(files.length + ' 个测试文件：' + pass + ' 通过 / ' + fail + ' 失败（运行 npm test 查看详细 TAP 输出）');
}
}

// ---------- 4b 漏 await 扫描 ----------
head('4b 漏 await 扫描（check-await）');
{
  const r = spawnSync(process.execPath, [path.join(__dirname, 'check-await.js')], { encoding: 'utf8', timeout: 60000 });
  if (r.status === 0) ok('没有调用 async 函数却漏掉 await 的地方');
  else bad('check-await 发现问题（单独运行 node src/scripts/check-await.js 看详情）\n      ' + String(r.stderr).split('\n').filter((l) => /✗/.test(l)).slice(0, 5).join('\n      '));
}

// ---------- 5 tsc ----------
head('5/6 未定义变量（tsc）');
if (!TSC) console.log('  （跳过；加 --tsc 开启）');
else {
  const probe = spawnSync('tsc', ['-v'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (probe.status !== 0) warn('没有找到 tsc（npm i -g typescript），跳过');
  else {
    const files = allJs.filter((f) => !rel(f).startsWith('public/'));   // public/ 是浏览器代码，不适用 node 类型
    const r = spawnSync('tsc', ['--noEmit', '--allowJs', '--checkJs', '--skipLibCheck', '--target', 'es2022', '--module', 'commonjs'].concat(files), { encoding: 'utf8', maxBuffer: 1 << 28, shell: process.platform === 'win32' });
    // 忽略：*_API_KEY（server.js 用 globalThis 动态定义）；Node 内置全局（本机没装 @types/node 时 tsc 不认识它们）
    const NODE_GLOBALS = /'(__dirname|__filename|require|module|exports|process|Buffer|console|setImmediate|clearImmediate|setTimeout|setInterval|clearTimeout|clearInterval|URL|URLSearchParams|TextEncoder|TextDecoder|AbortController|fetch|structuredClone|queueMicrotask|performance|global|globalThis)'/;
    const lines = String(r.stdout).split('\n').filter((l) => /error TS(2304|2552):/.test(l) && !/_API_KEY'/.test(l) && !NODE_GLOBALS.test(l));
    if (lines.length) lines.slice(0, 30).forEach((l) => bad(l.slice(0, 200))); else ok('没有「用了但没定义」的变量');
  }
}

// ---------- 6 启动 ----------
head('6/6 启动服务并请求页面');
function get(port, p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 8000 }, (res) => {
      const bufs = []; res.on('data', (d) => bufs.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bufs) }));
    });
    req.on('error', (e) => resolve({ status: 0, body: Buffer.from(String(e.message)) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: Buffer.from('timeout') }); });
  });
}
async function start(srcDir, port) {
  const child = spawn(process.execPath, ['server.js'], { cwd: srcDir, env: Object.assign({}, process.env, { PORT: String(port) }), stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (child.exitCode !== null) return { child, up: false };
    if ((await get(port, '/')).status === 200) return { child, up: true };
  }
  return { child, up: false };
}
async function boot() {
  if (!BOOT) { console.log('  （跳过；加 --boot 开启）'); return; }
  console.log('  ℹ️  会用 config.json 启动真实 server.js（连配置里的数据库）');
  const html = fs.readFileSync(path.join(SRC, 'public', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*\ssrc="(\/[^"?]+)/g)].map((m) => m[1]);
  const routes = ['/', '/privacy', '/terms'].concat(scripts);
  const procs = [];
  try {
    const a = await start(SRC, 18391); procs.push(a.child);
    if (!a.up) { bad('新版 server.js 没能启动（单独 cd src && node server.js 看报错）'); return; }
    ok('新版已启动');
    let b = null;
    if (BASELINE) {
      b = await start(BASELINE, 18392); procs.push(b.child);
      if (!b.up) { warn('baseline 没能启动，只做新版检查'); b = null; } else ok('baseline 已启动');
    }
    let n = 0;
    for (const r of routes) {
      const x = await get(18391, r);
      if (x.status !== 200) { bad(r + ' → ' + x.status); n++; continue; }
      if (b) { const y = await get(18392, r); if (y.status !== x.status || !x.body.equals(y.body)) { bad(r + ' 与 baseline 不一致（' + x.body.length + ' vs ' + y.body.length + ' 字节）'); n++; } }
    }
    if (!n) ok(routes.length + ' 个路由全部 200' + (b ? '，且与 baseline 逐字节一致' : ''));
  } finally { procs.forEach((p) => { try { p.kill(); } catch (_) {} }); }
}

boot().then(() => {
  console.log('\n' + (failed ? '❌ 有 ' + failed + ' 项失败，先别部署' : '✅ 全部通过' + (warned ? '（' + warned + ' 个警告）' : '')));
  process.exit(failed ? 1 : 0);
});
