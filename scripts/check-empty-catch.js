#!/usr/bin/env node
/* check-empty-catch.js —— 禁止在「写盘 / 落库 / 会话 / 交易下单」代码里出现空 catch。
 *
 * 用法：node scripts/check-empty-catch.js [根目录]   （默认 src 全部 .js，不含 public/、tests/、node_modules/）
 * 命中规则：try 块里出现下列高风险操作，而 catch 块是空的（只有注释）→ 报错，退出码 1。
 * 正确写法：catch (e) { swallow('模块.操作', e [, { level: 'error' }]); }   见 core/swallow.js
 * 其它位置（纯展示、探测、best-effort）的空 catch 不在这里管。 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SKIP_DIRS = new Set(['public', 'tests', 'node_modules', '.git']);
const HIGH_RISK = /\b(writeFile(Sync)?|appendFile(Sync)?|renameSync|rename\(|rmSync|unlinkSync|copyFileSync|saveUserData|saveAccessData|storagePush\w*|storageSet\w*|saveFile|persist\w*|writeJson\w*|dbStore\.\w+|\.query\(|\.execute\(|startSession|getSession|sessionReason)/;
const EMPTY_CATCH = /catch\s*(\([^)]*\))?\s*\{\s*(\/\*(?:(?!\*\/)[\s\S])*\*\/)?\s*(\/\/[^\n]*)?\s*\}/g;

function walk(dir, out) {
  for (const n of fs.readdirSync(dir, { withFileTypes: true })) {
    if (n.isDirectory()) { if (!SKIP_DIRS.has(n.name)) walk(path.join(dir, n.name), out); }
    else if (n.name.endsWith('.js')) out.push(path.join(dir, n.name));
  }
  return out;
}

// 从 catch 往回找配对的 try { ... } 块；找不到（不是 try/catch）返回 null
function tryBodyBefore(t, catchIdx) {
  const close = t.lastIndexOf('}', catchIdx);
  if (close < 0) return null;
  let depth = 0, k = close;
  for (; k >= 0; k--) {
    const c = t[k];
    if (c === '}') depth++;
    else if (c === '{') { depth--; if (depth === 0) break; }
  }
  if (k < 0 || !/try\s*$/.test(t.slice(Math.max(0, k - 12), k))) return null;
  return t.slice(k, close + 1);
}

const bad = [];
for (const f of walk(ROOT, [])) {
  const t = fs.readFileSync(f, 'utf8');
  let m;
  EMPTY_CATCH.lastIndex = 0;
  while ((m = EMPTY_CATCH.exec(t))) {
    const body = tryBodyBefore(t, m.index);
    if (body && HIGH_RISK.test(body)) {
      const hit = HIGH_RISK.exec(body)[0];
      bad.push({ loc: path.relative(ROOT, f) + ':' + (t.slice(0, m.index).split('\n').length), op: hit });
    }
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ errors: bad }));
else if (bad.length) {
  console.error('✗ 高风险操作上的空 catch（请改成 swallow(...) 或向上抛）：');
  for (const b of bad) console.error('  ' + b.loc + '  （' + b.op + '）');
} else console.log('✓ 写盘/落库/会话/交易代码里没有空 catch');
process.exit(bad.length ? 1 : 0);
