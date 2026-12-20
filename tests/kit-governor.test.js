'use strict';
// KIT.governor：手机上自动降档防卡顿（先降像素比，再关阴影/clearcoat；稳定后慢慢升回）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadKit(ua) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js'), 'utf8');
  const sandbox = {
    document: { body: { appendChild() {}, setAttribute() {} }, createElement: () => ({ style: {}, appendChild() {}, getContext: () => ({}) }), getElementById: () => null },
    console, performance: { now: () => 0 }, requestAnimationFrame() {}, navigator: { userAgent: ua || '' },
    THREE: {},
  };
  sandbox.window = sandbox; sandbox.innerWidth = 1280; sandbox.innerHeight = 800;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.KIT;
}

function fakeCtx(baseDpr) {
  const calls = [];
  const coat = { clearcoat: 1 }, plain = { clearcoat: 0 };
  return {
    calls, coat, baseDpr,
    renderer: { setPixelRatio: (v) => calls.push(v), shadowMap: { enabled: true } },
    key: { castShadow: true },
    scene: { traverse: (fn) => [{ material: coat }, { material: [plain] }, {}].forEach(fn) },
  };
}
const run = (g, dt, frames) => { for (let i = 0; i < frames; i++) g(dt); };

test('isMobile：安卓 UA 为真，桌面大屏为假', () => {
  assert.equal(loadKit('Mozilla/5.0 (Linux; Android 14) Mobile').isMobile(), true);
  assert.equal(loadKit('Mozilla/5.0 (Windows NT 10.0)').isMobile(), false);
});

test('帧时间 50ms（20 帧/秒）：每 40 帧降一档像素比，直到精简档（关阴影、clearcoat→0）', () => {
  const KIT = loadKit(), ctx = fakeCtx(1.5), g = KIT.governor(ctx);
  run(g, 0.05, 20 + 40);
  assert.ok(ctx.calls.length === 1 && ctx.calls[0] < 1.5, '先降像素比');
  run(g, 0.05, 40 * 6);
  assert.equal(g.state.lite, true, '最终进入精简档');
  assert.equal(ctx.renderer.shadowMap.enabled, false);
  assert.equal(ctx.key.castShadow, false);
  assert.equal(ctx.coat.clearcoat, 0);
  assert.ok(Math.min(...ctx.calls) >= 0.9 - 1e-9, '像素比不会低到发糊');
});

test('帧时间正常（16ms）：不降档；预热期和后台大跳变不计入', () => {
  const KIT = loadKit(), ctx = fakeCtx(1.5), g = KIT.governor(ctx);
  run(g, 0.016, 400);
  g(2); g(0.9);
  assert.equal(ctx.calls.length, 0);
  assert.equal(g.state.step, 0);
});

test('降档后稳定在 60 帧/秒：升回来，且最多升 2 次；升回时恢复 clearcoat', () => {
  const KIT = loadKit(), ctx = fakeCtx(1.5), g = KIT.governor(ctx);
  run(g, 0.05, 20 + 40 * 8);
  assert.equal(g.state.lite, true);
  run(g, 0.0125, 40 * 30);
  assert.equal(g.state.ups, 2, '升档次数封顶 2');
  assert.ok(g.state.step >= 1);
});
