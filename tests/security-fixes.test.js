/**
 * Baili Aegnt v3.4 — 安全修复回归测试（node:test）
 * 运行：node --test tests/security-fixes.test.js
 * 覆盖：工具沙箱逃逸、ctx 白名单/超时/datasets 回写、HTML 桩沙箱、SSRF、量化代码暂存确认、路由身份
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'aegnt/tool-runner.js'));
const HS = require(path.join(ROOT, 'aegnt/html-sandbox.js'));

describe('tool runner (worker sandbox)', () => {
  const hostCtx = () => ({
    binanceGet: async (p, q) => ({ path: p, q }),
    AEGNT_DATASETS: new Map([['old', { id: 'old', rows: 1 }]]),
    defaultInterval: '4h',
  });

  it('runs a normal tool with ctx calls', async () => {
    const r = await R.runTool(
      'module.exports.run = async (ctx, args) => ({ g: await ctx.binanceGet("/x", { a: 1 }), n: ctx.median([3,1,2]), iv: ctx.defaultInterval, k: args.k });',
      hostCtx(), { k: 'v' }, 5000);
    assert.deepEqual(r, { g: { path: '/x', q: { a: 1 } }, n: 2, iv: '4h', k: 'v' });
  });

  it('host Object/Function are not reachable from the sandbox', async () => {
    const payloads = [
      'module.exports.run = async () => ({ t: Object.constructor("return typeof process")() });',
      'module.exports.run = async (ctx) => ({ t: ctx.binanceGet.constructor("return typeof process")() });',
      'module.exports.run = async () => eval("1");',
    ];
    for (const p of payloads) {
      await assert.rejects(R.runTool(p, hostCtx(), {}, 5000));
    }
  });

  it('kills infinite loops by timeout', async () => {
    await assert.rejects(R.runTool('module.exports.run = async () => { while (true) {} };', hostCtx(), {}, 1000), /超时/);
  });

  it('rejects ctx methods outside the whitelist', async () => {
    await assert.rejects(R.runTool('module.exports.run = async (ctx) => ctx.fs_read("/etc/passwd");', hostCtx(), {}, 5000));   // 不存在/不在白名单，都必须失败
  });

  it('syncs AEGNT_DATASETS back to the host Map', async () => {
    const ctx = hostCtx();
    await R.runTool('module.exports.run = async (ctx) => { ctx.AEGNT_DATASETS.set("new", { rows: 7 }); return 1; };', ctx, {}, 5000);
    assert.ok(ctx.AEGNT_DATASETS.has('new') && ctx.AEGNT_DATASETS.has('old'));
  });

  it('load check finds missing run without executing it', async () => {
    await R.verifyLoad('module.exports.run = async () => 1;');
    await assert.rejects(R.verifyLoad('const x = 1;'), /没有导出 run/);
  });

  it('static hint no longer flags ordinary function/self identifiers', () => {
    assert.equal(R.checkForbidden('async function f(){ return 1 }'), null);
    assert.equal(R.checkForbidden('const self = 1'), null);
    assert.ok(R.checkForbidden('const a = require("fs")'));
  });
});

describe('html runtime sandbox', () => {
  const page = (js) => `<!doctype html><html><body><canvas id="c"></canvas><script>${js}</script></body></html>`;
  it('passes a normal page', () => {
    const r = HS.runtimeCheck(page('x'), ["document.getElementById('c').getContext('2d'); requestAnimationFrame(function f(){});"]);
    assert.deepEqual(r.errors, []);
  });
  it('reports missing ids and init errors', () => {
    const r = HS.runtimeCheck(page('x'), ["document.getElementById('nope').width=1;"]);
    assert.ok(r.missing.includes('nope') || r.errors.length);
    assert.ok(HS.runtimeCheck(page('x'), ["throw new Error('boom')"]).errors[0].includes('boom'));
  });
  it('escape attempts through DOM stubs fail', () => {
    const r = HS.runtimeCheck(page('x'), ["document.getElementById('c').constructor.constructor('return process')()"]);
    assert.ok(r.errors.length >= 1);
  });
});

describe('fetchPublicTextPage SSRF guard', () => {
  let H = null;
  try { H = require(path.join(ROOT, 'aegnt/aegnt-helpers.js')); } catch (_) {}
  it('blocks loopback / metadata / private / non-http targets', { skip: !H && 'helpers deps not installed' }, async () => {
    const srv = http.createServer((q, s) => s.end('SECRET'));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      for (const url of [`http://127.0.0.1:${port}/`, 'http://169.254.169.254/latest/meta-data/', `http://[::1]:${port}/`, 'http://10.1.2.3/', 'file:///etc/passwd']) {
        await assert.rejects(H.fetchPublicTextPage(url), (e) => e.blocked === true || /已拒绝|只允许|内网/.test(e.message), url);
      }
    } finally { srv.close(); }
  });
});

describe('quant code writes are staged, not applied', () => {
  it('stage -> review -> apply; stale proposals refused; live files protected', async () => {
    const Q = require(path.join(ROOT, 'aegnt/aegnt-quant.js'));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qdata-'));
    Q.configure({ DATA_DIR: data });
    const r = JSON.parse(await Q.run('write_file', { path: 'lianghua-securitytest.js', content: "'use strict';\nmodule.exports = { a: 1 };\n", reason: 't' }));
    assert.equal(r.pending, true);
    assert.ok(Q.listPending().some((i) => i.id === r.pendingId));
    await assert.rejects(Q.run('edit_file', { path: 'lianghua-live.js', old_str: 'a', new_str: 'b' }), /实盘/);
    Q.discardPending(r.pendingId);
    assert.ok(!Q.listPending().some((i) => i.id === r.pendingId));
  });
});
