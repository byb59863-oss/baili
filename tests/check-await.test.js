'use strict';
// 防回归：对 async 函数（db-helpers / convmem 等）的调用必须带 await。扫描器见 scripts/check-await.js
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');

test('check-await：src 内没有「调用 async 函数却没 await」的地方', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-await.js')], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, '发现漏掉的 await：\n' + r.stderr + r.stdout);
});

test('check-await：扫描器本身能抓到漏 await（自检）', () => {
  const fs = require('fs'), os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'));
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'check-await.js'), path.join(tmp, 'scripts', 'check-await.js'));
    fs.writeFileSync(path.join(tmp, 'bad.js'), 'async function f(){ const d = loadUserData("x"); return d.profile; }\n');
    fs.writeFileSync(path.join(tmp, 'good.js'), 'async function g(){ const d = await loadUserData("x"); const p = loadUserData("y").then((v) => v); return d; }\n');
    const r = spawnSync(process.execPath, [path.join(tmp, 'scripts', 'check-await.js'), '--json'], { encoding: 'utf8' });
    const out = JSON.parse(r.stdout);
    assert.strictEqual(r.status, 1);
    assert.ok(out.errors.some((e) => e.loc === 'bad.js:1'), '应该报 bad.js:1');
    assert.ok(!out.errors.some((e) => e.loc.startsWith('good.js')), 'good.js 不应报错');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
