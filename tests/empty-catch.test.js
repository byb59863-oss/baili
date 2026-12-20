'use strict';
// 防回归：写盘/落库/会话/交易代码里不许再出现空 catch。扫描器见 scripts/check-empty-catch.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCANNER = path.join(__dirname, '..', 'scripts', 'check-empty-catch.js');

test('check-empty-catch：src 内高风险操作没有空 catch', () => {
  const r = spawnSync(process.execPath, [SCANNER], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, '发现空 catch：\n' + r.stderr + r.stdout);
});

test('check-empty-catch：扫描器自检（空 catch 报错，swallow / 低风险放行）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-'));
  try {
    fs.writeFileSync(path.join(tmp, 'bad.js'), 'function f(){ try { fs.writeFileSync("a","b"); } catch (_) { /* x */ } }\n');
    fs.writeFileSync(path.join(tmp, 'bad2.js'), 'async function f(){ try { await p.query("INSERT"); } catch {} }\n');
    fs.writeFileSync(path.join(tmp, 'good.js'), 'function f(){ try { fs.writeFileSync("a","b"); } catch (e) { swallow("t", e); } }\n');
    fs.writeFileSync(path.join(tmp, 'lowrisk.js'), 'function f(){ try { JSON.parse(x); } catch (_) { /* x */ } }\n');
    // 带注释的非空 catch 不能被误判成空 catch（回归：注释匹配曾跨越多个 */）
    fs.writeFileSync(path.join(tmp, 'tricky.js'), 'function f(){ try { fs.unlinkSync(a); } catch (e) { /* c1 */ log(e); }\n /* c2 */ }\n');
    const r = spawnSync(process.execPath, [SCANNER, tmp, '--json'], { encoding: 'utf8' });
    const out = JSON.parse(r.stdout);
    const locs = out.errors.map((e) => e.loc.split(':')[0]).sort();
    assert.strictEqual(r.status, 1);
    assert.deepStrictEqual(locs, ['bad.js', 'bad2.js']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
