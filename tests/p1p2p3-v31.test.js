'use strict';
// v31：P1 / P2 / P3 接入主流程后的行为测试。
// 不调用任何模型、不发网络请求；部件页面用仓库里的真实 three.r128 在 vm 里跑（只用几何，不需要 DOM）。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');

const A = path.join(__dirname, '..', 'aegnt');
const THREE_PATH = require('../aegnt/three-kit').THREE_VENDOR_PATH();
const HAS_THREE = fs.existsSync(THREE_PATH);
const SHELL_FIXTURE = require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'shell-hard-surface.html'), 'utf8');
const SH = { getShellTemplate: () => SHELL_FIXTURE };   // 外壳骨架只作测试夹具（tests/fixtures），生产代码由模型现写外壳
const PB = require(path.join(A, 'parallel-build'));
const PP = require(path.join(A, 'part-patch'));
const PR = require(path.join(A, 'part-repair'));
const GEO = require(path.join(A, 'deterministic-geo'));
const RV = require(path.join(A, 'review-judge'));
const CE = require(path.join(A, 'contract-enhance'));
const { StageTracker } = require(path.join(A, 'stage-tracker'));
const THREE_SRC = HAS_THREE ? fs.readFileSync(THREE_PATH, 'utf8') : '';

// ---------- 工具：在 vm 里跑拼装后的页面 ----------
function runPage(html) {
  const script = html.match(/<script>\n([\s\S]*?)<\/script>\n<\/body>/)[1];
  const attrs = {}, errs = [];
  const ctx = { console: { error: (...a) => errs.push(a.join(' ')), log() {}, warn() {} }, document: { body: { setAttribute: (k, v) => { attrs[k] = v; } }, addEventListener() {} } };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(THREE_SRC, ctx);
  ctx.KIT = { boot: (fn) => { fn(); return Promise.resolve(); }, setup: () => ({ scene: new ctx.THREE.Scene(), camera: new ctx.THREE.PerspectiveCamera(32, 1, 0.1, 100), controls: { frame() {} } }), ui() {}, run() {} };
  vm.runInContext(script, ctx);
  return { ctx, attrs, errs };
}
const part = (id, name, body) => ({ id, name, code: 'function(THREE, scene, K, D, C, M) {\n' + body + '\n}' });
const box = (x, y, z, w, h, d) => 'var m = new THREE.Mesh(new THREE.BoxGeometry(' + [w, h, d] + '), new THREE.MeshBasicMaterial()); m.position.set(' + [x, y, z] + '); scene.add(m);';

// ================= P1：拼装、探针、确定性几何检查 =================
test('端到端（真 three.js）：模板 + 部件 + 探针 → 部件包围盒 → 几何检查抓出空部件 / 报错部件 / 悬空部件', { skip: HAS_THREE ? false : 'requires the separately installed three.js vendor bundle' }, () => {
  const parts = [
    part('body', '车身', box(0, 0.9, 0, 4, 1, 2)),
    part('wheel', '车轮', box(1, 0.4, 1, 0.8, 0.8, 0.3)),
    part('ghost', '幽灵', '/* 什么也不加 */'),
    part('crash', '坏部件', 'throw new Error("boom");'),
    part('float', '飘着的', box(9, 5, 9, 0.4, 0.4, 0.4)),
  ];
  const html = PB.assemble(SH.getShellTemplate('vehicle'), parts, { L: 4 }, { palette: { paint: '#ff0000' }, mounts: {} });
  const { ctx, attrs } = runPage(html);
  assert.deepEqual(Array.from(ctx.__partErrors, (e) => e.id), ['crash']);
  const boxes = JSON.parse(JSON.stringify(ctx.__PART_BOXES__));   // 跨 vm 上下文，先转成本地对象
  assert.deepEqual(Array.from(Object.keys(boxes)), ['body', 'wheel', 'ghost', 'crash', 'float']);
  assert.equal(boxes.body.box[3] - boxes.body.box[0], 4);
  assert.equal(JSON.parse(attrs['data-part-boxes']).body.meshes, 1);
  const stats = JSON.parse(attrs['data-model-stats']);
  assert.equal(stats.minY, 0, '外壳统一贴地');
  assert.equal(stats.parts.length, 5, '每个部件是 group 的一个子组，stats.parts 与部件一一对应');
  const geo = GEO.checkPartBoxes(boxes, null);
  const codes = geo.map((g) => g.code + ':' + g.partId);
  assert.ok(codes.includes('E_EMPTY:ghost') && codes.includes('E_EMPTY:crash') && codes.includes('W_FLOAT:float'), codes.join(','));
  assert.ok(!geo.some((g) => g.partId === 'body' || g.partId === 'wheel'), '正常部件不应被误报');
});

test('部件能拿到 C（色板）和 M（挂接点）', { skip: HAS_THREE ? false : 'requires the separately installed three.js vendor bundle' }, () => {
  const html = PB.assemble(SH.getShellTemplate('default'), [
    part('a', 'A', 'var m = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshBasicMaterial({ color: C.paint })); m.position.set(M.hook.position[0], M.hook.position[1], M.hook.position[2]); scene.add(m);'),
  ], {}, { palette: { paint: '#ff0000' }, mounts: { hook: { part: 'a', position: [2, 3, 4] } } });
  const { ctx } = runPage(html);
  assert.deepEqual(ctx.__partErrors, undefined);
  assert.deepEqual(Array.from(ctx.__PART_BOXES__.a.box), [1.5, 2.5, 3.5, 2.5, 3.5, 4.5]);
});

test('checkPartBoxes：契约包围盒只是估计，超限一律 warn（实测 6 轮部件被写成单轮尺寸差 16 倍）；整体出界也只是提示', () => {
  const boxes = { a: { meshes: 1, box: [0, 0, 0, 5.75, 1, 1] }, b: { meshes: 1, box: [0, 0, 0, 1.2, 1, 1] }, c: { meshes: 1, box: [0, 0, 0, 1.1, 1, 1] } };
  const geo = GEO.checkPartBoxes(boxes, { bounds: { a: { size: [0.36, 1, 1] }, b: { size: [1, 1, 1] }, __global__: { size: [1, 1, 1] } } });
  assert.ok(geo.some((g) => g.code === 'W_BOUNDS' && g.partId === 'a'));
  assert.ok(geo.some((g) => g.code === 'W_GLOBAL_BOUNDS'));
  assert.ok(geo.some((g) => g.code === 'W_OVERLAP'));
  assert.ok(geo.every((g) => g.severity === 'warn'), '没有任何 error：不会触发部件修复');
  assert.equal(RV.decideRewrite(RV.scoreRender({ geoIssues: geo })).needRewrite, false);
  assert.deepEqual(GEO.checkPartBoxes(null, null), []);
  assert.deepEqual(GEO.checkPartBoxes({}, null), []);
});

test('checkPartGeometry：以原点为中心的部件不再被误报「低于地面」', () => {
  const out = GEO.checkPartGeometry({ id: 'apple', kind: 'sphere', radius: 0.5, position: [0, 0, 0] }, 0, null);
  assert.deepEqual(out, []);
  assert.ok(GEO.checkPartGeometry({ id: 'x', kind: 'sphere', radius: NaN, position: [0, 0, 0] }, 0, null).some((m) => /E_NAN/.test(m)));
});

// ================= P1：只改部件 =================
test('part-patch：部件函数自己的收尾花括号在行首也不会截断；只改一个部件，其余原样', () => {
  const code = 'function(THREE, scene, K, D) {\n  if (D) {\n    scene.add(1);\n  }\n}';   // 里面有行首的 }
  const shell = '<script>var scene={add(){}};\n' + PB.PART_MARK + '\n</script>';
  const html = PB.assemble(shell, [{ id: 'a', name: '甲', code }, { id: 'b', name: '乙', code }], {});
  assert.deepEqual(PP.listPartIds(html), ['a', 'b']);
  assert.equal(PP.extractPartCode(html, 'a').code, code);
  const r = PP.patchPart(html, 'a', 'function(THREE, scene) { /*NEW*/ }');
  assert.ok(r.ok && r.html.includes('/*NEW*/'));
  assert.equal(PP.extractPartBlock(r.html, 'b').block, PP.extractPartBlock(html, 'b').block, '部件 b 一个字符都不能变');
  assert.equal(r.html.split(PB.PART_END('a')).length, 2, '尾标记只有一个');
  assert.doesNotThrow(() => new Function(r.html.replace(/^<script>|<\/script>$/g, '')));
  assert.equal(PP.patchPart(html, 'a', 'function(THREE, scene) {').ok, false, '语法错误的新代码不应用');
  assert.equal(PP.patchPart(html, 'zzz', 'function(){}').ok, false);
});

test('partsFromIssues：控制台报错 / 几何问题 / 「部件id：」/ 中文名 都能定位', () => {
  const parts = [{ id: 'cab', name: '驾驶室' }, { id: 'wheel', name: '车轮' }, { id: 'body', name: '车身' }];
  const m = PR.partsFromIssues([
    '控制台报错：[part cab] TypeError: x is not a function',
    '[几何] [E_EMPTY] 部件 wheel 没有产出任何网格',
    '[视觉] body：车顶比参考低',
    '[视觉] 车轮数量不对',
    { partId: 'cab', msg: '另一条' },
    '整体比例偏长',
  ], parts);
  assert.deepEqual([...m.keys()].sort(), ['body', 'cab', 'wheel']);
  assert.equal(m.get('cab').length, 2);
  assert.equal(PR.partsFromIssues(['整体比例偏长'], parts).size, 0);
});

test('repairParts：只改被点名的部件；写坏的新代码不覆盖；没有可定位的问题返回 null', async () => {
  const shell = '<script>var scene={add(){}};\n' + PB.PART_MARK + '\n</script>';
  const good = 'function(THREE, scene, K, D) { scene.add(1); }';
  const html = PB.assemble(shell, [{ id: 'cab', name: '驾驶室', code: good }, { id: 'wheel', name: '车轮', code: good }, { id: 'body', name: '车身', code: good }], {});
  const parts = [{ id: 'cab', name: '驾驶室', brief: 'b1' }, { id: 'wheel', name: '车轮', brief: 'b2' }, { id: 'body', name: '车身', brief: 'b3' }];
  const asked = [];
  const ask = async (msgs) => {
    const u = msgs[1].content; asked.push(u);
    if (u.includes('[cab]')) return '```js\nfunction(THREE, scene, K, D, C, M) { /*FIXED_CAB*/ scene.add(2); }\n```';
    return 'function(THREE, scene) {';   // wheel：语法错误
  };
  const r = await PR.repairParts({ html, parts, issues: ['控制台报错：[part cab] boom', '[几何] [E_EMPTY] 部件 wheel 没有产出任何网格'], ask, planText: 'PLAN', partSys: 'SYS', taskPrompt: '卡车' });
  assert.deepEqual(r.patched, ['cab']);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].id, 'wheel');
  assert.ok(r.html.includes('FIXED_CAB'));
  assert.equal(PP.extractPartBlock(r.html, 'wheel').block, PP.extractPartBlock(html, 'wheel').block, '写坏的 wheel 不能覆盖原部件');
  assert.equal(PP.extractPartBlock(r.html, 'body').block, PP.extractPartBlock(html, 'body').block);
  assert.ok(asked.every((u) => u.includes('这是它当前的代码')), '提示里必须带原代码（在原代码上改，而不是重写）');
  assert.equal(await PR.repairParts({ html, parts, issues: ['整体比例偏长'], ask, planText: '', partSys: '' }), null);
});

// ================= P1：契约 / 分流 =================
test('契约：色板 / 挂接点 / 包围盒校验；describeContract 说明用法与部件参数一致', () => {
  const { contract, issues } = CE.extractContract({ palette: { paint: '#c00', bad: 'red' }, mounts: { hook: { part: 'a', position: [1, 2, 3] }, bad: { part: '', position: [1, 2, 3] } }, bounds: { a: { size: [1, 1, 1] }, b: { size: [0, 1, 1] } } });
  assert.deepEqual(Object.keys(contract.palette), ['paint']);
  assert.deepEqual(Object.keys(contract.mounts), ['hook']);
  assert.deepEqual(Object.keys(contract.bounds), ['a']);
  assert.equal(issues.length, 3);
  const t = CE.describeContract(contract);
  assert.match(t, /C\.名字/);
  assert.match(t, /M\.名字\.position/);
});

// ================= P2：配方 / 评审 =================
test('评审：定位到部件的硬缺陷不看总分；只有软问题且及格不重写；verifyFix 判断修复是否生效', () => {
  const hard = RV.scoreRender({ geoIssues: [{ partId: 'cab', severity: 'error', msg: '[E_EMPTY] 部件 cab' }] });
  assert.ok(hard.score >= RV.PASS_SCORE, '一个空部件总分仍及格');
  const d1 = RV.decideRewrite(hard);
  assert.equal(d1.needRewrite, true);
  assert.deepEqual(d1.partsToRewrite, ['cab']);
  const soft = RV.scoreRender({ geoIssues: [{ partId: 'x', severity: 'warn', msg: 'w' }] });
  assert.equal(RV.decideRewrite(soft).needRewrite, false);
  const after = RV.scoreRender({ geoIssues: [] });
  assert.equal(RV.verifyFix(hard, after, ['cab']).verified, true);
  assert.equal(RV.verifyFix(hard, hard, ['cab']).verified, false);
  const vis = RV.scoreRender({ visualIssues: [{ partId: 'cab', msg: '挡风玻璃竖直' }, { msg: '整体偏长' }] });
  assert.equal(vis.issues.filter((i) => i.partId === 'cab').length, 1);
  assert.equal(RV.decideRewrite(vis).partsToRewrite[0], 'cab');
});

// ================= P3 =================
test('耗时面板：思考 token 是输出的一部分，占比不超过 100%，不重复计算', () => {
  const t = new StageTracker();
  t.begin('规划'); t.end({ in: 100, out: 400 }, 300);
  t.begin('部件'); t.end({ in: 1000, out: 2000 }, 500);
  const s = t.snapshot();
  assert.equal(s.stageCount, 2);
  assert.equal(s.thinkingRatio, +(800 / 2400).toFixed(4));
  assert.match(t.formatLine(), /思考占输出 33%/);
  const all = new StageTracker(); all.begin('x'); all.end({ in: 0, out: 10 }, 999);
  assert.equal(all.snapshot().thinkingRatio, 1);
});

// ---------- 首字超时：直接用 bailianStream 的源码 + 假的 SSE 流 ----------
function loadStream(axiosStub) {
  const src = fs.readFileSync(path.join(A, 'aegnt-agent.js'), 'utf8');
  const a = src.indexOf('async function drainErrorBody('), b = src.indexOf('// ---- 识图', a);
  assert.ok(a > 0 && b > a);
  const f = new Function('axios', 'StringDecoder', 'Buffer', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'console', 'UC', src.slice(a, b) + '\nreturn { bailianStream };');
  return f(axiosStub, StringDecoder, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, console, require('../core/usage-cost'));
}
function fakeAxios(script) {
  return { post: async (url, payload, cfg) => {
    const stream = new EventEmitter(); const timers = []; let closed = false;
    cfg.signal.addEventListener('abort', () => { closed = true; timers.forEach(clearTimeout); const e = new Error('canceled'); e.code = 'ERR_CANCELED'; setImmediate(() => stream.emit('error', e)); });
    for (const st of script) {
      if (st.line != null) timers.push(setTimeout(() => { if (!closed) stream.emit('data', Buffer.from(st.line + '\n')); }, st.at));
      if (st.end) timers.push(setTimeout(() => { if (!closed) stream.emit('end'); }, st.at));
    }
    return { data: stream };
  } };
}
const sse = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] });
const runStream = (script, opts) => loadStream(fakeAxios(script)).bailianStream({ BAILIAN_BASE: 'http://x', BAILIAN_API_KEY: 'k' }, { model: 'm' }, Object.assign({ url: 'http://x/chat' }, opts));

test('首字超时：限定时间内一个字都没来 → 本地超时（why=first），不用等 3 分钟', async () => {
  const t0 = Date.now();
  await assert.rejects(runStream([{ at: 5000, line: sse({ content: 'late' }) }, { at: 5001, end: true }], { firstTokenMs: 150, stallMs: 180000 }),
    (e) => e.selfTimeout === true && e.why === 'first' && /首字/.test(e.message));
  assert.ok(Date.now() - t0 < 2000, '应在约 150ms 内中断');
});

test('首字超时：只要先收到思考增量就算收到首字，不误杀长思考', async () => {
  const r = await runStream([{ at: 40, line: sse({ reasoning_content: '想' }) }, { at: 300, line: sse({ content: 'ok' }) }, { at: 320, end: true }], { firstTokenMs: 150 });
  assert.equal(r.message.content, 'ok');
});

test('首字超时：不设 firstTokenMs 时行为不变', async () => {
  const r = await runStream([{ at: 250, line: sse({ content: 'hi' }) }, { at: 260, end: true }], {});
  assert.equal(r.message.content, 'hi');
});

test('静默超时：任何数据块（含保活包 / 思考增量）都清零计时；真静默才中断；总时长默认不再 5 分钟', async () => {
  process.env.AEGNT_IDLE_MS = '250';
  try {
    // 每 100ms 一个保活包，持续 700ms（远超 250ms 静默窗口），之后正常结束：不能被误杀
    const keep = Array.from({ length: 7 }, (_, i) => ({ at: 100 * (i + 1), line: ': keepalive' }));
    const ok = await runStream(keep.concat([{ at: 800, line: sse({ content: 'done' }) }, { at: 810, end: true }]), {});
    assert.equal(ok.message.content, 'done');
    // 真静默：先来一个字，之后 3 秒没有任何数据 → 约 250ms 后中断，why=idle
    await assert.rejects(runStream([{ at: 20, line: sse({ content: 'x' }) }, { at: 3000, end: true }], {}), (e) => e.selfTimeout === true && e.why === 'idle');
  } finally { delete process.env.AEGNT_IDLE_MS; }
  const src = fs.readFileSync(path.join(A, 'aegnt-agent.js'), 'utf8');
  assert.match(src, /process\.env\.AEGNT_IDLE_MS\) \|\| 5 \* 60 \* 1000/, '静默超时默认 5 分钟');
  assert.match(src, /AEGNT_HARD_MS === undefined \? 60 \* 60 \* 1000/, '总时长兜底默认 60 分钟');
  assert.doesNotMatch(src, /X\.hardMs \|\| 300000/, '不能再有默认 5 分钟的总时长上限');
  assert.match(src, /IDLE_MS \+ 15000/, 'axios 的 socket 超时不能比静默看门狗更短');
  assert.match(src, /e\.why === 'first' \|\| e\.why === 'idle'/, '静默超时也先同一模型重发一次');
});

test('总时长上限传 0 = 不设：长时间持续输出不会被掐', async () => {
  const steps = Array.from({ length: 12 }, (_, i) => ({ at: 60 * (i + 1), line: sse({ content: 'a' }) }));
  const r = await runStream(steps.concat([{ at: 800, end: true }]), { hardMs: 0 });
  assert.equal(r.message.content, 'a'.repeat(12));
});

test('首字超时的重发 / 换模型逻辑在 chatOnce 里：同一模型先重发一次再换', () => {
  const src = fs.readFileSync(path.join(A, 'aegnt-agent.js'), 'utf8');
  assert.match(src, /e\.why === 'first' \|\| e\.why === 'idle'\) && !firstResent/);
  assert.match(src, /firstTokenMs: x\.firstTokenMs/, 'streamOpts 要把 firstTokenMs 传给 bailianStream');
  assert.match(src, /FIRST_TOKEN_MS \? \{ firstTokenMs: FIRST_TOKEN_MS \}/, '并行建模的规划 / 外壳 / 部件调用要带首字超时');
});

// ---------- 主流程接线 ----------
test('接线：generateHtml 并行建模带契约、耗时面板；验收后只修部件', () => {
  const src = fs.readFileSync(path.join(A, 'aegnt-agent.js'), 'utf8');
  for (const re of [
    /P_CONTRACT\.extractContract\(plan\.raw/,
    /PB\.assemble\(shell, ok, plan\.dims, contract\)/,
    /tracker\.formatLine\(\)/,
    /partGeoReview\(await verifyHtmlFull/,
    /P_REPAIR\.repairParts\(/,
    /P_REVIEW\.verifyFix\(/,
    /data-part-boxes/,
    /VIEW_ORDER4/,
    /sigNow === lastSig/,
    /AEGNT_IDLE_MS/,
  ]) assert.match(src, re, String(re));
});

let AGENT = null; try { AGENT = require(path.join(A, 'aegnt-agent.js')); } catch (_) { /* 本机没装 axios 等依赖：依赖主流程模块的用例跳过 */ }
test('partGeoReview：有硬缺陷判失败并带部件 id；只有提示不挡交付；读不到包围盒原样返回', { skip: !AGENT && '缺少依赖（npm install 后可运行）' }, () => {
  const { partGeoReview } = AGENT;
  const pb = { contract: { bounds: {} } };
  const bad = partGeoReview({ ok: true, issues: [], stats: { partBoxes: { a: { meshes: 1, box: [0, 0, 0, 1, 1, 1] }, b: { meshes: 0, box: null }, c: { meshes: 1, box: [0, 0, 1, 1, 1, 2] } } } }, pb);
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((x) => /部件 b/.test(x)));
  assert.ok(bad.review && bad.review.issues.some((i) => i.partId === 'b'));
  const warnOnly = partGeoReview({ ok: true, issues: [], stats: { partBoxes: { a: { meshes: 1, box: [0, 0, 0, 1, 1, 1] }, b: { meshes: 1, box: [0, 0, 1, 1, 1, 2] }, c: { meshes: 1, box: [20, 0, 20, 21, 1, 21] } } } }, pb);
  assert.equal(warnOnly.ok, true);
  assert.ok(warnOnly.issues.some((x) => /几何提示/.test(x)));
  const none = { ok: true, issues: [], stats: null };
  assert.equal(partGeoReview(none, pb), none);
  assert.equal(partGeoReview(none, null), none);
});
