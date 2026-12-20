'use strict';
// 3D 看图验收的截图：一次加载切视角、熔断、计时从拿到名额开始、截图期间暂停实时窗口；KIT 渲染循环的暂停 / 截图降频
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');

let A = null, BR = null;
try { A = require('../aegnt/aegnt-agent'); BR = require('../aegnt/aegnt-browser'); } catch (_) { /* 缺少 axios 等依赖时跳过（和其他 agent 测试一样） */ }
const maybe = A ? test : test.skip;

// 把浏览器换成假的：记录调用，按脚本返回结果；每个用例结束还原
function fakeBrowser(script) {
  const saved = { status: BR.status, shootViews: BR.shootViews, pauseLiveRender: BR.pauseLiveRender, run: BR.run };
  const calls = { shoot: [], paused: 0, resumed: 0 };
  BR.status = () => ({ installed: true });
  BR.shootViews = async (args, opts) => { calls.shoot.push({ args, opts }); return script(calls.shoot.length); };
  BR.pauseLiveRender = async () => { calls.paused++; return async () => { calls.resumed++; }; };
  return { calls, restore: () => Object.assign(BR, saved) };
}
const deps = { previewPut: (html) => 'http://x/preview-page/t?h=' + html.length };
const ok3 = { ok: true, switched: true, shots: { front: 'data:F', side: 'data:S', oblique: 'data:O' }, errors: [] };
const fail = { ok: false, shots: {}, switched: true, errors: ['页面加载超过时限'] };

maybe('captureViews：只调用一次 shootViews（一次加载切三个视角），截图期间暂停 / 恢复实时窗口', async () => {
  const f = fakeBrowser(() => ok3);
  try {
    const st = { owner: 'u1' };
    const v = await A.captureViews(deps, st, '<html><head></head></html>', 'a-3d.html', ['front', 'side', 'oblique']);
    assert.deepEqual(v, ok3.shots);
    assert.equal(f.calls.shoot.length, 1);
    assert.deepEqual(f.calls.shoot[0].args.views, ['front', 'side', 'oblique']);
    assert.equal(f.calls.paused, 1); assert.equal(f.calls.resumed, 1);
    assert.equal(f.calls.shoot[0].opts.runMs >= 15000, true);
  } finally { f.restore(); }
});

maybe('captureViews：失败不重试；连续 2 次失败后熔断，之后不再调用浏览器；中间成功会清零', async () => {
  let n = 0; const seq = [fail, ok3, fail, fail];
  const f = fakeBrowser(() => seq[n++]);
  try {
    const st = { owner: 'u1' };
    const h = '<html><head></head></html>';
    assert.equal(await A.captureViews(deps, st, h, 'a.html', ['front']), null); assert.equal(st.visualFails, 1); assert.ok(!st.visualOff);
    assert.ok(await A.captureViews(deps, st, h, 'a.html', ['front'])); assert.equal(st.visualFails, 0, '成功后失败计数清零');
    assert.equal(await A.captureViews(deps, st, h, 'a.html', ['front']), null);
    assert.equal(await A.captureViews(deps, st, h, 'a.html', ['front']), null);
    assert.equal(st.visualOff, true, '连续 2 次失败熔断');
    const before = f.calls.shoot.length;
    assert.equal(await A.captureViews(deps, st, h, 'a.html', ['front']), null);
    assert.equal(f.calls.shoot.length, before, '熔断后不再碰浏览器');
    assert.equal(f.calls.paused, f.calls.resumed, '每次暂停都有恢复');
  } finally { f.restore(); }
});

maybe('captureViews：浏览器抛错也算失败并恢复实时窗口；部分视角成功则返回已拍到的', async () => {
  let n = 0;
  const f = fakeBrowser(() => { if (n++ === 0) throw new Error('boom'); return { ok: true, switched: true, shots: { front: 'data:F' }, errors: ['side：超时'] }; });
  try {
    const st = { owner: 'u1' };
    assert.equal(await A.captureViews(deps, st, '<head></head>', 'a.html', ['front', 'side']), null);
    assert.equal(st.visualFails, 1); assert.match(st.visualLastError, /boom/);
    assert.deepEqual(await A.captureViews(deps, st, '<head></head>', 'a.html', ['front', 'side']), { front: 'data:F' }, '不再全有或全无');
    assert.equal(f.calls.paused, f.calls.resumed);
  } finally { f.restore(); }
});

maybe('captureViews：几张图完全相同（页面不响应切视角）→ 只留一张，不假装有多个角度', async () => {
  const f = fakeBrowser(() => Object.assign({}, ok3, { switched: false }));
  try {
    const v = await A.captureViews(deps, { owner: 'u1' }, '<head></head>', 'a.html', ['front', 'side', 'oblique']);
    assert.deepEqual(v, { front: 'data:F' });
  } finally { f.restore(); }
});

maybe('visualEditCheck：截图失败只试一次，不再重试；熔断后如实说明原因', async () => {
  const f = fakeBrowser(() => fail);
  try {
    const st = { owner: 'u1' };
    const r1 = await A.visualEditCheck(deps, st, '<head></head>', 'a.html', '做个表');
    assert.equal(f.calls.shoot.length, 1, '原来这里会截两次（固定多等一倍）');
    assert.equal(r1.views, null); assert.match(r1.skip, /没有成功/);
    const r2 = await A.visualEditCheck(deps, st, '<head></head>', 'a.html', '做个表');
    assert.equal(f.calls.shoot.length, 2);
    assert.match(r2.skip, /已关闭看图验收/);
    const r3 = await A.visualEditCheck(deps, st, '<head></head>', 'a.html', '做个表');
    assert.equal(f.calls.shoot.length, 2, '熔断后不再截图');
    assert.match(r3.skip, /如实说明/);
  } finally { f.restore(); }
});

maybe('judge3d：只部分视角 / 只有一张时，按实际张数验收，不数缺的', async () => {
  let seen = null;
  const r = await A.judge3d({}, { title: '表', category: '' }, '做个表', { front: 'data:image/jpeg;base64,F' }, async (msgs) => { seen = msgs; return { text: '{"pass":true,"problems":[]}', key: 'm' }; });
  assert.equal(r.checked, true);
  assert.match(seen[0].content, /1张截图/);
  assert.equal(seen[1].content.filter((c) => c.type === 'image_url').length, 1);
});

maybe('brRunTimed：90 秒时限从拿到浏览器名额才开始算，排队时间不算', async () => {
  const saved = BR.run;
  try {
    BR.run = (args, opts) => new Promise((res) => { setTimeout(() => { opts.onAcquired(); setTimeout(() => res({ ok: true }), 60); }, 200); });   // 排队 200ms，拿到后跑 60ms
    const out = await A.brRunTimed({}, {}, 150, 5000, '截图');   // 总共 260ms > 150ms，但运行只有 60ms
    assert.equal(out.ok, true);
    BR.run = (args, opts) => new Promise(() => { opts.onAcquired(); });   // 拿到名额后卡死
    await assert.rejects(A.brRunTimed({}, {}, 100, 5000, '截图'), /截图超时/);
    let aborted = false;
    BR.run = (args, opts) => new Promise(() => { opts.onAcquired(); opts.signal.addEventListener('abort', () => { aborted = true; }); });
    await assert.rejects(A.brRunTimed({}, {}, 50, 5000, '截图'));
    assert.equal(aborted, true, '超时要通知浏览器侧取消');
  } finally { BR.run = saved; }
});

maybe('withLivePaused：出错也会恢复', async () => {
  const f = fakeBrowser(() => ok3);
  try {
    await assert.rejects(A.withLivePaused({ owner: 'u' }, async () => { throw new Error('x'); }), /x/);
    assert.equal(f.calls.paused, 1); assert.equal(f.calls.resumed, 1);
  } finally { f.restore(); }
});

// ---------- KIT 渲染循环 ----------
function loadKitLoop(winExtra) {
  const K = require('../aegnt/three-kit');
  const queue = [];
  const win = Object.assign({ innerWidth: 800, innerHeight: 600 }, winExtra || {});
  const ctx = vm.createContext({ window: win, THREE: {}, Math, Object, Uint8Array, Float32Array, Array, document: { body: { setAttribute() {}, appendChild() {} }, createElement() { return { style: {}, appendChild() {} }; } }, performance: { now: () => 0 }, requestAnimationFrame: (f) => { queue.push(f); return queue.length; }, console });
  vm.runInContext(K.KIT_SRC, ctx);
  let renders = 0, updates = 0;
  win.KIT._ctx = { renderer: { render() { renders++; } }, scene: { traverse() {} }, camera: {}, controls: { update() { updates++; } } };
  win.KIT.run();
  let t = 0;
  const step = (n) => { for (let i = 0; i < n; i++) { const f = queue.shift(); t += 16; f(t); } };
  return { win, step, stats: () => ({ renders, updates }) };
}
test('KIT 循环：普通浏览每帧都渲染', () => {
  const k = loadKitLoop();
  k.step(60);
  assert.equal(k.stats().renders, 60);
});
test('KIT 循环：__BAILI_PAUSE 时整帧跳过（实时窗口在截图期间让出 CPU），恢复后继续', () => {
  const k = loadKitLoop();
  k.step(5); k.win.__BAILI_PAUSE = true; k.step(30);
  assert.equal(k.stats().renders, 5); assert.equal(k.stats().updates, 5);
  k.win.__BAILI_PAUSE = false; k.step(5);
  assert.equal(k.stats().renders, 10);
});
test('KIT 循环：截图模式前 8 帧后降频（约 1/10），切视角（__BAILI_REPAINT）时每帧都画', () => {
  const k = loadKitLoop({ __BAILI_SHOT: 1 });
  k.step(100);
  const r = k.stats().renders;
  assert.ok(r >= 8 && r <= 8 + 10, '100 帧只画了 ' + r + ' 次');
  k.win.__BAILI_REPAINT = 8;
  const before = k.stats().renders; k.step(8);
  assert.equal(k.stats().renders - before >= 8, true, '切视角后连续 8 帧都画');
});
