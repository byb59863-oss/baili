/* 代码地图：解析出每个文件的定义和引用，按「谁引用谁」做 PageRank，重要的文件和符号排前面（思路同 Aider 的 repo map）。
 * 解析器：JS/TS 用 TypeScript 编译器的语法树（装了 typescript 时）；Python 用 ast；其他语言 / 缺解析器时用正则。不执行任何代码。 */
'use strict';
const cp = require('child_process');
const path = require('path');
const { optionalModule } = require('./lint');

const JS_RE = /\.(m|c)?(j|t)sx?$/i;
const SRC_RE = /\.((m|c)?(j|t)sx?|py|kt|java|go|rs|rb|php|swift|c|h|cc|cpp|hpp|cs)$/i;
const supports = (name) => SRC_RE.test(name) && !/\.min\.js$/i.test(name);

const IDENT_RE = /[A-Za-z_$][\w$]{2,}/g;
const lineSig = (lines, n) => String(lines[n - 1] || '').trim().replace(/\s*\{\s*$/, '').slice(0, 140);

function regexDefs(text) {
  const out = [];
  const res = [
    /^\s{0,4}(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /^\s{0,4}(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
    /^\s{0,4}(?:export\s+)?(?:(?:public|private|internal|open|abstract|data|final)\s+)*(?:class|interface|object|struct|enum|trait)\s+([A-Za-z_]\w*)/,
    /^\s{0,8}(?:(?:public|private|protected|internal|override|suspend|static|final)\s+)*(?:def|fun|func|fn)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  ];
  text.split('\n').forEach((ln, i) => { for (const re of res) { const m = re.exec(ln); if (m) { out.push({ name: m[1], line: i + 1 }); break; } } });
  return out;
}

function tsDefs(ts, name, text) {
  const sf = ts.createSourceFile(path.basename(name), text, ts.ScriptTarget.Latest, true);
  const out = [];
  const add = (node, id) => { if (id && ts.isIdentifier(id)) out.push({ name: id.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 }); };
  const visit = (node, depth) => {
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isMethodDeclaration(node)) add(node, node.name);
    else if (ts.isVariableDeclaration(node) && depth <= 3) add(node, node.name);
    if (ts.isFunctionLike(node) && depth > 0) return;   // 函数内部的局部变量不进地图
    ts.forEachChild(node, (c) => visit(c, depth + 1));
  };
  visit(sf, 0);
  return out;
}

const PY_SCRIPT = [
  'import ast,json,sys',
  'out={}',
  'for name,src in json.load(sys.stdin).items():',
  '  try: tree=ast.parse(src)',
  '  except (SyntaxError,ValueError): continue',
  '  d=[]',
  '  for n in tree.body:',
  '    if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)): d.append({"name":n.name,"line":n.lineno})',
  '    if isinstance(n,ast.ClassDef): d+=[{"name":m.name,"line":m.lineno} for m in n.body if isinstance(m,(ast.FunctionDef,ast.AsyncFunctionDef))]',
  '  out[name]=d',
  'print(json.dumps(out))',
].join('\n');
function pyDefs(files) {
  const input = {};
  for (const [n, t] of files) if (/\.py$/i.test(n)) input[n] = t;
  if (!Object.keys(input).length) return {};
  try { return JSON.parse(cp.execFileSync('python3', ['-I', '-c', PY_SCRIPT], { input: JSON.stringify(input), timeout: 15000, maxBuffer: 8e6, env: { PATH: process.env.PATH } }).toString()); }
  catch (_) { return {}; }   // 没有 python3：走正则
}

function parse(files) {
  const ts = optionalModule('typescript', 'tsc');
  const py = pyDefs(files);
  const out = new Map();
  for (const [name, text] of files) {
    if (!supports(name)) continue;
    let defs = null;
    if (py[name]) defs = py[name];
    else if (ts && JS_RE.test(name)) { try { defs = tsDefs(ts, name, text); } catch (_) { defs = null; } }
    if (!defs) defs = regexDefs(text);
    const refs = new Map();
    for (const w of text.match(IDENT_RE) || []) refs.set(w, (refs.get(w) || 0) + 1);
    out.set(name, { defs, refs, lines: text.split('\n') });
  }
  return out;
}

function rank(parsed, focus) {
  const names = [...parsed.keys()];
  const definers = new Map();
  for (const f of names) for (const d of parsed.get(f).defs) { if (!definers.has(d.name)) definers.set(d.name, new Set()); definers.get(d.name).add(f); }
  const edges = new Map(names.map((f) => [f, new Map()]));
  const symScore = new Map();
  for (const f of names) {
    for (const [word, count] of parsed.get(f).refs) {
      const owners = definers.get(word);
      if (!owners || owners.size > 5 || owners.has(f)) continue;   // 到处重名的符号（get / run）说明不了关系
      const w = Math.sqrt(count) / owners.size;
      for (const o of owners) { edges.get(f).set(o, (edges.get(f).get(o) || 0) + w); symScore.set(o + '\0' + word, (symScore.get(o + '\0' + word) || 0) + w); }
    }
  }
  const terms = String(focus || '').toLowerCase().match(/[a-z_$][\w$]{2,}/g) || [];
  const hit = (f) => terms.some((t) => f.toLowerCase().includes(t) || parsed.get(f).defs.some((d) => d.name.toLowerCase().includes(t)));
  const base = new Map(names.map((f) => [f, hit(f) ? 20 : 1]));
  const total = [...base.values()].reduce((a, b) => a + b, 0) || 1;
  for (const f of names) base.set(f, base.get(f) / total);
  let score = new Map(base);
  const D = 0.85;
  for (let it = 0; it < 30; it++) {
    const next = new Map(names.map((f) => [f, (1 - D) * base.get(f)]));
    let dangling = 0;
    for (const f of names) {
      const sum = [...edges.get(f).values()].reduce((a, b) => a + b, 0);
      if (!sum) { dangling += score.get(f); continue; }
      for (const [to, w] of edges.get(f)) next.set(to, next.get(to) + D * score.get(f) * w / sum);
    }
    for (const f of names) next.set(f, next.get(f) + D * dangling * base.get(f));
    score = next;
  }
  return { order: names.sort((a, b) => score.get(b) - score.get(a) || (a < b ? -1 : 1)), score, symScore };
}

function buildMap(files, opts) {
  const o = opts || {};
  const max = o.maxChars || 6000;
  const parsed = parse(files);
  const { order, symScore } = rank(parsed, o.focus);
  const out = [];
  let used = 0, shown = 0;
  for (const f of order) {
    const p = parsed.get(f);
    const top = p.defs.slice().sort((a, b) => (symScore.get(f + '\0' + b.name) || 0) - (symScore.get(f + '\0' + a.name) || 0)).slice(0, 8).sort((a, b) => a.line - b.line);
    const block = f + '（' + p.lines.length + ' 行）\n' + top.map((d) => '  ' + d.line + ': ' + lineSig(p.lines, d.line)).join('\n');
    if (used + block.length > max) break;
    out.push(block.trimEnd()); used += block.length + 1; shown++;
  }
  if (shown < order.length) out.push('…另有 ' + (order.length - shown) + ' 个源码文件未展开：' + order.slice(shown, shown + 40).join('、'));
  return { text: out.join('\n'), shown, total: order.length, order };
}

module.exports = { buildMap, parse, rank, supports };
