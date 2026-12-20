/* 编辑时语法校验（SWE-agent / Aider 的做法）：只解析、不执行，不读取任何项目配置
 * （项目里的 eslint.config.js 是可执行代码，不能在宿主机上加载；项目级 lint / 类型检查放到沙箱里跑）。
 *  js/mjs/cjs: node --check + ESLint 内存校验（少量必错规则）  jsx/ts/tsx: TypeScript 解析器
 *  py: compile()   sh: bash -n   json: JSON.parse   html: 内联脚本编译
 * 缺少对应解析器时返回 skipped（如实说明没查，不假装通过）。 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const cp = require('child_process');
const { createRequire } = require('module');

// 先按项目依赖找，找不到再找全局安装（which tsc / eslint 的真实路径往上找）
const modCache = new Map();
function optionalModule(name, bin) {
  if (modCache.has(name)) return modCache.get(name);
  let mod = null;
  try { mod = require(name); } catch (_) {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      try {
        const real = fs.realpathSync(path.join(dir, bin || name));
        mod = createRequire(real)(name);
        break;
      } catch (_e) { /* 这个目录没有，继续找 */ }
    }
  }
  modCache.set(name, mod);
  return mod;
}

function run(cmd, args, input) {
  return new Promise((resolve) => {
    const child = cp.execFile(cmd, args, { timeout: 15000, maxBuffer: 256 * 1024, env: { PATH: process.env.PATH }, cwd: os.tmpdir() }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    if (child.stdin) { child.stdin.on('error', () => { /* 子进程提前退出：结果以回调为准 */ }); child.stdin.end(input == null ? '' : input); }
  });
}

const ok = (checker) => ({ ok: true, checker, errors: [] });
const bad = (checker, errors) => ({ ok: false, checker, errors });
const skipped = (why) => ({ ok: true, skipped: why, errors: [] });

async function nodeCheck(content, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  try {
    const attempt = async (e) => {
      const f = path.join(dir, 'x' + e);
      fs.writeFileSync(f, content);
      return run(process.execPath, ['--check', f]);
    };
    const esm = ext === '.mjs' || (ext !== '.cjs' && /^\s*(import\s[\s\S]*?from\s|import\s*['"]|export\s)/m.test(content));
    const r = await attempt(esm ? '.mjs' : '.cjs');
    if (!r.err) return ok('node --check');
    const line = (r.stderr.match(/x\.[cm]js:(\d+)/) || [])[1];
    return bad('node --check', [{ line: line ? Number(line) : null, message: (r.stderr.split('\n').find((x) => /Error/.test(x)) || r.stderr).slice(0, 300) }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const ESLINT_RULES = { 'no-const-assign': 'error', 'no-dupe-args': 'error', 'no-dupe-keys': 'error', 'no-dupe-class-members': 'error', 'no-import-assign': 'error' };
function eslintCheck(content, ext) {
  const es = optionalModule('eslint', 'eslint');
  if (!es || !es.Linter) return null;
  const esm = ext === '.mjs' || /^\s*(import|export)\s/m.test(content);
  const msgs = new es.Linter({ configType: 'flat' }).verify(content, [{ languageOptions: { ecmaVersion: 'latest', sourceType: esm ? 'module' : 'commonjs' }, rules: ESLINT_RULES, linterOptions: { noInlineConfig: true } }]);
  const errs = msgs.filter((m) => m.ruleId && m.severity === 2).map((m) => ({ line: m.line, message: m.ruleId + ': ' + m.message }));
  return errs.length ? bad('eslint', errs) : ok('eslint');
}

function tsParse(content, name) {
  const ts = optionalModule('typescript', 'tsc');
  if (!ts) return skipped('没装 typescript，无法解析 ' + path.extname(name));
  const sf = ts.createSourceFile(path.basename(name), content, ts.ScriptTarget.Latest, true);
  const errs = (sf.parseDiagnostics || []).map((d) => ({ line: sf.getLineAndCharacterOfPosition(d.start || 0).line + 1, message: ts.flattenDiagnosticMessageText(d.messageText, ' ') }));
  return errs.length ? bad('typescript 解析', errs) : ok('typescript 解析');
}

async function checkSource(name, content) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const src = String(content == null ? '' : content);
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const a = await nodeCheck(src, ext);
    if (!a.ok) {
      // .js 里写 JSX 的项目：交给 TypeScript 解析器再判一次
      if (ext === '.js' && /<[A-Za-z][\w.]*[\s/>]/.test(src) && /^\s*(import|export)\s/m.test(src)) { const t = tsParse(src, name.replace(/\.js$/i, '.jsx')); if (!t.skipped) return t; }
      return a;
    }
    const e = eslintCheck(src, ext);
    return e && !e.ok ? e : ok(e ? 'node --check + eslint' : 'node --check');
  }
  if (ext === '.jsx' || ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return tsParse(src, name);
  if (ext === '.py') {
    const r = await run('python3', ['-I', '-c', 'import sys\ntry:\n compile(sys.stdin.buffer.read(),"x.py","exec")\nexcept (SyntaxError,ValueError) as e:\n print(getattr(e,"lineno",0) or 0);print(type(e).__name__+": "+str(getattr(e,"msg",e)))\n sys.exit(1)'], src);
    if (!r.err) return ok('py_compile');
    if (r.err.code !== 1) return skipped('本机没有可用的 python3');
    const [line, message] = r.stdout.split('\n');
    return bad('py_compile', [{ line: Number(line) || null, message }]);
  }
  if (ext === '.sh' || ext === '.bash') {
    const r = await run('bash', ['-n'], src);
    if (!r.err) return ok('bash -n');
    if (typeof r.err.code !== 'number') return skipped('本机没有可用的 bash');
    return bad('bash -n', [{ line: Number((r.stderr.match(/line (\d+)/) || [])[1]) || null, message: r.stderr.split('\n')[0].slice(0, 300) }]);
  }
  if (ext === '.json') {
    if (/(^|\/)(tsconfig[^/]*|jsconfig[^/]*|devcontainer|\.eslintrc)\.json$/i.test(name) || /(^|\/)\.vscode\//.test(name)) return skipped('这类 JSON 允许注释');
    try { JSON.parse(src); return ok('JSON.parse'); } catch (e) { return bad('JSON.parse', [{ line: null, message: e.message }]); }
  }
  if (ext === '.html' || ext === '.htm') {
    const errors = []; let n = 0, m;
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    while ((m = re.exec(src))) {
      const attrs = m[1] || '';
      if (/\bsrc\s*=/.test(attrs) || /type\s*=\s*["'](?!text\/javascript|application\/javascript)/i.test(attrs)) continue;
      n++;
      const startLine = src.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length;
      try { new vm.Script(m[2], { filename: 'inline-' + n + '.js' }); }
      catch (e) { const ln = (String(e.stack || '').match(/inline-\d+\.js:(\d+)/) || [])[1]; errors.push({ script: n, line: ln ? startLine + Number(ln) - 1 : startLine, message: e.message }); }
    }
    return Object.assign(errors.length ? bad('HTML 内联脚本编译', errors) : ok('HTML 内联脚本编译'), { scripts: n });
  }
  return skipped('没有 ' + (ext || '无扩展名') + ' 文件的语法检查器');
}

/* 编辑闸门：改动【引入】语法错误才拒绝；原文件本来就坏、这次没变得更坏则放行（否则没法分步修）。before=null 表示新建文件。 */
async function guardEdit(name, before, after) {
  const a = await checkSource(name, after);
  if (a.ok) return { allow: true, result: a };
  if (before != null) {
    const b = await checkSource(name, before);
    if (!b.ok && a.errors.length <= b.errors.length) return { allow: true, result: a, preexisting: true };
  }
  return { allow: false, result: a };
}

const formatErrors = (name, r) => r.errors.slice(0, 5).map((e) => name + (e.line ? ':' + e.line : '') + ' ' + e.message).join('\n');

module.exports = { checkSource, guardEdit, formatErrors, optionalModule };
