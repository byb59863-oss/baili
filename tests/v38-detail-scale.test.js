'use strict';
// v38：细节预算 + 近景体检 + 不限部件数（分层拆分 / 成批写 / 自动合批）
// 不调用模型、不联网；浏览器内的探针和合批用仓库里真实的 three.r128 在 vm 里跑（只用几何，不需要 WebGL）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const PB = require('../aegnt/parallel-build.js');
const DB = require('../aegnt/detail-budget.js');
const K = require('../aegnt/three-kit');

const HAS_THREE = K.threeAvailable();
const THREE_SRC = HAS_THREE ? fs.readFileSync(K.THREE_VENDOR_PATH(), 'utf8') : '';

function sandbox(extra) {
  const attrs = {}, errs = [];
  const ctx = Object.assign({ console: { error: (...a) => errs.push(a.join(' ')), log() {}, warn() {} }, performance: { now: () => Date.now() }, document: { body: { setAttribute: (k, v) => { attrs[k] = v; } }, addEventListener() {}, createElement: () => ({ getContext: () => null }) } }, extra || {});
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(THREE_SRC, ctx);
  vm.runInContext(K.KIT_SRC, ctx);
  return { ctx, attrs, errs };
}
const run = (ctx, code) => vm.runInContext(code, ctx);

// ---------- 细节预算 ----------
test('detail-budget：档位越小预算越松；规划员只能把预算调严，不能调松', () => {
  assert.ok(DB.BUDGET.hero.radialSegs > DB.BUDGET.major.radialSegs && DB.BUDGET.major.radialSegs > DB.BUDGET.minor.radialSegs && DB.BUDGET.minor.radialSegs > DB.BUDGET.micro.radialSegs);
  assert.strictEqual(DB.budgetFor({ tier: 'hero' }).radialSegs, 64);
  assert.strictEqual(DB.budgetFor({ tier: 'minor', detail: { radialSegs: 8 } }).radialSegs, 32, '调松无效');
  assert.strictEqual(DB.budgetFor({ tier: 'minor', detail: { radialSegs: 80 } }).radialSegs, 80, '调严有效');
  assert.strictEqual(DB.normalizeTier('主体'), 'hero');
  assert.strictEqual(DB.normalizeTier('???'), 'major');
  assert.match(DB.describeBudget({ tier: 'micro' }), /≥ 24/);
});

test('checkDetailReport：棱面 / 段数 / 逐面着色 / 贴图小 / 噪点 / 闪面 / 高光颗粒各出一类问题，带部件 id 和修法', () => {
  const rep = { parts: {
    hub: { meshes: 3, tris: 500, facetP90: 22.5, minRadial: 16 },
    bolt: { meshes: 1, tris: 200, facetP90: 11 },
    body: { meshes: 2, tris: 9000, flat: 0.9, tex: [{ kind: 'map', w: 128, h: 128, noise: 0.2 }, { kind: 'roughnessMap', w: 512, h: 512, noise: 0.9 }] },
    decal: { meshes: 2, tris: 8, zf: 2 },
    chrome: { meshes: 1, tris: 2000, glitter: 1 },
    ok: { meshes: 1, tris: 4000, facetP90: 3 },
  } };
  const meta = [{ id: 'hub', tier: 'major' }, { id: 'bolt', tier: 'micro' }, { id: 'body', tier: 'hero' }, { id: 'decal', tier: 'micro' }, { id: 'chrome', tier: 'minor' }, { id: 'ok', tier: 'hero' }];
  const out = DB.checkDetailReport(rep, meta);
  const codes = (id) => out.filter((x) => x.partId === id).map((x) => x.code);
  assert.deepStrictEqual(codes('hub').sort(), ['D_FACET', 'D_SEGS']);
  assert.deepStrictEqual(codes('bolt'), [], 'micro 件 11° 在预算（16°）内，不误报');
  assert.deepStrictEqual(codes('body').sort(), ['D_FLAT', 'D_NOISE', 'D_TEXRES']);
  assert.deepStrictEqual(codes('decal'), ['D_ZFIGHT']);
  assert.deepStrictEqual(codes('chrome'), ['D_GLITTER']);
  assert.deepStrictEqual(codes('ok'), []);
  assert.ok(out.every((x) => x.severity === 'error' && x.fix && /部件 /.test(x.msg)), '每条都要能被「只修这个部件」定位');
  assert.deepStrictEqual(DB.checkDetailReport(null, meta), []);
});

// ---------- 不限部件数 ----------
test('parsePlan：不再有 12 个的上限；kind / tier / dynamic 被保留', () => {
  const parts = Array.from({ length: 60 }, (_, i) => ({ id: 'p' + i, name: 'n' + i, brief: 'b', tier: i % 2 ? 'micro' : 'hero', dynamic: i === 3 }));
  const plan = PB.parsePlan(JSON.stringify({ parts }));
  assert.strictEqual(plan.parts.length, 60);
  assert.strictEqual(plan.parts[1].tier, 'micro');
  assert.strictEqual(plan.parts[3].dynamic, true);
  const asm = PB.parsePlan(JSON.stringify({ parts: [{ id: 'a', name: 'A', kind: 'assembly', estParts: 800, brief: 'x' }, { id: 'b', name: 'B', brief: 'y' }, { id: 'c', name: 'C', brief: 'z' }] }));
  assert.strictEqual(asm.parts[0].kind, 'assembly');
  assert.strictEqual(asm.parts[0].estParts, 800);
  assert.strictEqual(asm.parts[1].kind, 'part');
});

test('expandPlan：总成逐层展开成几千个叶子；id 全局唯一、带总成归属；展开失败的总成退化成单个部件', async () => {
  const plan = PB.parsePlan(JSON.stringify({ dims: { L: 4 }, parts: [
    { id: 'chassis', name: '底盘', kind: 'assembly', estParts: 3000, brief: 'c' },
    { id: 'body', name: '车身', kind: 'assembly', estParts: 2000, brief: 'b' },
    { id: 'wheels', name: '轮组', kind: 'assembly', estParts: 100, brief: 'w' },
    { id: 'glass', name: '玻璃', brief: 'g' },
  ] }));
  let calls = 0;
  const planAssembly = async (node) => {
    calls++;
    if (node.id === 'wheels') return 'not json';   // 失败：两次都失败 → 退化成单个部件
    if (node.depth === undefined && /^(chassis|body)$/.test(node.id)) {
      // 顶层总成：展开成 10 个子总成
      return JSON.stringify({ dims: { chassisW: 1.5 }, parts: Array.from({ length: 10 }, (_, i) => ({ id: 'sub' + i, name: '子' + i, kind: 'assembly', brief: 's' })) });
    }
    // 子总成：展开成 150 个叶子（含 micro）
    return JSON.stringify({ parts: Array.from({ length: 150 }, (_, i) => ({ id: 'x' + i, name: 'x' + i, brief: 'q', tier: 'micro' })) });
  };
  const r = await PB.expandPlan(plan, planAssembly, { concurrency: 8 });
  assert.strictEqual(r.parts.length, 2 * 10 * 150 + 1 + 1, '3000 + 玻璃 + 退化的轮组');
  assert.strictEqual(new Set(r.parts.map((p) => p.id)).size, r.parts.length, 'id 全局唯一');
  assert.ok(r.parts.every((p) => p.kind === 'part'), '叶子都是 part');
  const leaf = r.parts.find((p) => p.id === 'chassis_sub3_x7');
  assert.ok(leaf && leaf.asm === 'chassis' && leaf.parent === 'chassis_sub3' && /底盘 \/ 子3/.test(leaf.path));
  assert.ok(r.parts.some((p) => p.id === 'wheels'), '展开失败的总成保留为一个部件');
  assert.strictEqual(r.stats.failed >= 1, true);
  assert.ok(plan.dims.chassisW === 1.5, '总成新增的尺寸并入 dims');
  assert.ok(r.dimsBy.chassis.includes('chassisW'));
});

test('describePlanFor：大计划只给作者自己需要的部分（不随部件总数线性膨胀）；小计划保持原样', async () => {
  const mk = (n) => ({ units: '场景单位', axes: 'Y 向上', shared: '', dims: { L: 4 }, parts: Array.from({ length: n }, (_, i) => ({ id: 'a_p' + i, name: '件' + i, brief: 'brief ' + i, parent: 'a_s' + (i % 20), tier: 'micro', kind: 'part' })) });
  const small = mk(5);
  assert.strictEqual(PB.describePlanFor(small, small.parts[0], null), PB.describePlan(small));
  const big = mk(5000);
  const meta = { assemblies: { a: { id: 'a', name: '总成A', parent: '' }, a_s0: { id: 'a_s0', name: '子0', parent: 'a' } }, dimsBy: {} };
  const t = PB.describePlanFor(big, big.parts[0], meta);
  assert.ok(t.length < 12000, '5000 个部件时作者提示仍很短：' + t.length);
  assert.match(t, /\[a_p0\]/);
  assert.match(t, /总成A/);
});

test('batchParts：小件成批、大件 / 会动的部件单独一次；extractMultiPartCode 能按标记拆回每个部件', () => {
  const mkp = (id, tier, parent, extra) => Object.assign({ id, name: id, brief: 'x'.repeat(100), tier, parent, kind: 'part' }, extra);
  const parts = [mkp('h1', 'hero', 'a'), ...Array.from({ length: 14 }, (_, i) => mkp('m' + i, 'micro', 'a')), mkp('w1', 'minor', 'a', { dynamic: true }), mkp('z1', 'micro', 'b'), mkp('z2', 'micro', 'b')];
  const batches = PB.batchParts(parts, { maxPerBatch: 6 });
  assert.deepStrictEqual(batches[0].map((p) => p.id), ['h1']);
  assert.deepStrictEqual(batches.map((b) => b.length), [1, 6, 6, 2, 1, 2]);
  assert.ok(batches.every((b) => new Set(b.map((p) => p.parent)).size === 1), '一批只含同一总成的部件');
  const text = '好的\n//=== part: m0 ===\nfunction(THREE, scene) { scene.add(new THREE.Group()); }\n//=== part: m1 ===\n```js\nfunction(THREE, scene) { }\n```\n';
  const got = PB.extractMultiPartCode(text, ['m0', 'm1', 'm2']);
  assert.strictEqual(got.get('m0').ok, true);
  assert.strictEqual(got.get('m1').ok, true);
  assert.strictEqual(got.get('m2').ok, false);
  assert.match(got.get('m2').error, /m2/);
});

// ---------- 浏览器内：自动合批 ----------
test('KIT.mergeStatic：几百个小件合批后绘制调用大降、顶点与三角形数不变；会动的部件、镜像、InstancedMesh 不被破坏', { skip: !HAS_THREE }, () => {
  const { ctx } = sandbox();
  const code = `
    var scene = new THREE.Scene(), roots = {}, mats = { a: new THREE.MeshStandardMaterial(), b: new THREE.MeshStandardMaterial() }, dyn = {}, asm = {};
    for (var i = 0; i < 500; i++) {
      var g = new THREE.Group(); g.name = 'p' + i; scene.add(g); roots['p' + i] = g; asm['p' + i] = i < 250 ? 'A' : 'B';
      var m = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), mats[i % 2 ? 'a' : 'b']); m.position.set(i * 0.2, 0, 0); g.add(m);
    }
    var mir = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mats.a); mir.scale.x = -1; roots.p0.add(mir);
    var wheel = new THREE.Group(); wheel.name = 'wheel'; scene.add(wheel); roots.wheel = wheel; dyn.wheel = 1;
    wheel.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mats.a)); wheel.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mats.a));
    var inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mats.a, 10); roots.p1.add(inst);
    var cnt = function () { var n = 0; scene.traverse(function (o) { if (o.isMesh) n++; }); return n; };
    var tri = function () { var t = 0; scene.traverse(function (o) { if (o.isMesh && !o.isInstancedMesh) t += o.geometry.index.count / 3; }); return t; };
    var before = cnt(), triBefore = tri(), r = KIT.mergeStatic(roots, { dynamic: dyn, asm: asm, minMeshes: 400 });
    var cap = null; scene.traverse(function (o) { if (o.name === 'merged:A' && !cap) cap = o; });
    ({ before: before, after: cnt(), triBefore: triBefore, triAfter: tri(), r: r, wheelKids: wheel.children.length, instAlive: !!inst.parent, capVerts: cap ? cap.geometry.attributes.position.count : 0,
       mirOk: (function () { var bad = 0; scene.traverse(function (o) { if (o.isMesh && o.name.indexOf('merged') === 0) { o.geometry.computeBoundingBox(); } }); return bad; })() });
  `;
  const out = run(ctx, code);
  assert.ok(out.before >= 500, '合批前网格数 ' + out.before);
  assert.ok(out.after <= 12, '合批后网格数 ' + out.after);
  assert.strictEqual(out.triAfter, out.triBefore, '合批只是把三角形搬进大网格，一个都不能少');
  assert.strictEqual(out.wheelKids, 2, '会动的部件原样保留');
  assert.strictEqual(out.instAlive, true, 'InstancedMesh 不动');
  assert.ok(out.capVerts > 0);
});

test('KIT.mergeStatic：网格总数低于阈值时原样不动（小模型保持每个部件独立）', { skip: !HAS_THREE }, () => {
  const { ctx } = sandbox();
  const out = run(ctx, `
    var scene = new THREE.Scene(), roots = {}, mat = new THREE.MeshStandardMaterial();
    for (var i = 0; i < 20; i++) { var g = new THREE.Group(); scene.add(g); roots['p' + i] = g; g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat)); }
    var r = KIT.mergeStatic(roots, { minMeshes: 400 }); var n = 0; scene.traverse(function (o) { if (o.isMesh) n++; }); ({ r: r, n: n });`);
  assert.strictEqual(out.r.skipped, true);
  assert.strictEqual(out.n, 20);
});

test('KIT.mergeStatic：镜像（负缩放）网格合批后三角形绕序翻转，法线朝外', { skip: !HAS_THREE }, () => {
  const { ctx } = sandbox();
  const out = run(ctx, `
    var scene = new THREE.Scene(), roots = {}, mat = new THREE.MeshStandardMaterial();
    var g1 = new THREE.Group(), g2 = new THREE.Group(); scene.add(g1, g2); roots.a = g1; roots.b = g2;
    var m1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); m1.position.x = 5; g1.add(m1);
    var m2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); m2.scale.x = -1; m2.position.x = -5; g2.add(m2);
    KIT.mergeStatic(roots, { minMeshes: 1, asm: { a: 'X', b: 'X' } });
    var mm = null; scene.traverse(function (o) { if (o.name === 'merged:X') mm = o; });
    var g = mm.geometry, P = g.attributes.position, I = g.index, bad = 0, c = new THREE.Vector3();
    var box = new THREE.Box3().setFromObject(mm);
    // 每个三角形的几何法线应与该面所在盒子的「外向」一致：取三角形重心 - 盒子中心 与 面法线点积 > 0
    for (var t = 0; t < I.count / 3; t++) {
      var a = new THREE.Vector3().fromBufferAttribute(P, I.getX(t * 3)), b = new THREE.Vector3().fromBufferAttribute(P, I.getX(t * 3 + 1)), cc = new THREE.Vector3().fromBufferAttribute(P, I.getX(t * 3 + 2));
      var n = new THREE.Vector3().subVectors(cc, b).cross(new THREE.Vector3().subVectors(a, b)).normalize();
      var cen = new THREE.Vector3().add(a).add(b).add(cc).multiplyScalar(1 / 3), center = new THREE.Vector3(cen.x > 0 ? 5 : -5, 0, 0);
      if (n.dot(cen.sub(center)) <= 0) bad++;
    }
    ({ bad: bad, tris: I.count / 3 });`);
  assert.strictEqual(out.tris, 24);
  assert.strictEqual(out.bad, 0, '有 ' + out.bad + ' 个三角形朝内');
});

// ---------- 浏览器内：近景探针 ----------
test('近景探针：低段数圆柱（16 段）被测出棱面感，高段数（96 段）不误报；六角（6 段）视为有意；共面重叠测出闪面', { skip: !HAS_THREE }, () => {
  const { ctx, attrs } = sandbox({ __BAILI_SHOT: 1 });
  run(ctx, `
    window.__BAILI_SHOT = 1;
    var scene = new THREE.Scene(); window.__partRoots = {};
    function add(id, geo, mat) { var g = new THREE.Group(); scene.add(g); window.__partRoots[id] = g; g.add(new THREE.Mesh(geo, mat || new THREE.MeshStandardMaterial())); return g; }
    add('lowcyl', new THREE.CylinderGeometry(1, 1, 2, 16, 1));
    add('highcyl', new THREE.CylinderGeometry(1, 1, 2, 96, 1));
    add('hexbolt', new THREE.CylinderGeometry(1, 1, 1, 6, 1));
    var d = add('decal', new THREE.PlaneGeometry(1, 1)); var p2 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial()); d.add(p2);
    var s = add('sphere', new THREE.SphereGeometry(1, 24, 16));
    window.__TIERS = { lowcyl: 'major', highcyl: 'major', hexbolt: 'micro', decal: 'micro', sphere: 'hero' };
  `);
  run(ctx, PB.PROBE_CODE);
  const rep = JSON.parse(attrs['data-detail-report']);
  assert.ok(rep.parts.lowcyl && rep.parts.lowcyl.facetP90 >= 20, 'lowcyl facetP90=' + (rep.parts.lowcyl && rep.parts.lowcyl.facetP90));
  assert.ok(!rep.parts.highcyl, '96 段圆柱不该被怀疑：' + JSON.stringify(rep.parts.highcyl));
  assert.ok(!rep.parts.hexbolt, '六角（6 段）是有意的硬边：' + JSON.stringify(rep.parts.hexbolt));
  assert.ok(rep.parts.decal && rep.parts.decal.zf >= 1, '共面重叠要被测出');
  assert.ok(rep.parts.sphere && rep.parts.sphere.facetP90 > 9, '24×16 的球对 hero 件太粗：' + (rep.parts.sphere && rep.parts.sphere.facetP90));
  // 近景体检翻译后：major 的 16 段圆柱、hero 的低面数球都出问题；96 段不出
  const issues = DB.checkDetailReport(rep, [{ id: 'lowcyl', tier: 'major' }, { id: 'highcyl', tier: 'major' }, { id: 'sphere', tier: 'hero' }]);
  assert.ok(issues.some((x) => x.partId === 'lowcyl' && x.code === 'D_FACET'));
  assert.ok(issues.some((x) => x.partId === 'sphere' && x.code === 'D_FACET'));
  assert.ok(!issues.some((x) => x.partId === 'highcyl'));
});

test('近景探针：不在验收截图页（没有 __BAILI_SHOT）时不跑，用户自己打开的页面不受拖累', { skip: !HAS_THREE }, () => {
  const { ctx, attrs } = sandbox();
  run(ctx, `var scene = new THREE.Scene(); window.__partRoots = { a: (function () { var g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 8, 1), new THREE.MeshStandardMaterial())); scene.add(g); return g; })() };`);
  run(ctx, PB.PROBE_CODE);
  assert.strictEqual(attrs['data-detail-report'], undefined);
  assert.ok(attrs['data-part-boxes'], '包围盒探针照常');
});

test('包围盒探针：部件超过 1500 个时只带有问题的 + 最大的 300 个，读回的 JSON 不会撑爆', { skip: !HAS_THREE }, () => {
  const { ctx, attrs } = sandbox();
  run(ctx, `var scene = new THREE.Scene(); window.__partRoots = {};
    for (var i = 0; i < 2000; i++) { var g = new THREE.Group(); var m = new THREE.Mesh(new THREE.BoxGeometry(0.01 + i * 1e-5, 0.01, 0.01), new THREE.MeshStandardMaterial()); m.position.set(i * 0.02, 0, 0); g.add(m); scene.add(g); window.__partRoots['p' + i] = g; }
    var e = new THREE.Group(); scene.add(e); window.__partRoots.empty_one = e;`);
  run(ctx, PB.PROBE_CODE);
  const boxes = JSON.parse(attrs['data-part-boxes']);
  assert.strictEqual(Object.keys(boxes).length, 301);
  assert.ok(boxes.empty_one, '空部件必须保留（它是最该被报告的）');
});

// ---------- 规模：整条流水线（规划展开 → 成批写 → 拼装 → 真 three 里跑 → 探针 → 合批） ----------
test('规模：一辆「车」 3 个总成 × 子总成 → 1500+ 个零件，成批写、拼装、真 three 里跑通，探针结果不被截断，合批后绘制调用降到几十', { skip: !HAS_THREE }, async () => {
  const SH = { getShellTemplate: () => require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'shell-hard-surface.html'), 'utf8') };
  const GEO = require('../aegnt/deterministic-geo');
  // 1) 顶层 3 个总成，每个 5 个子总成，每个子总成 100 个零件（假模型：确定性生成）
  const plan = PB.parsePlan(JSON.stringify({ dims: { L: 4 }, parts: ['chassis', 'body', 'interior'].map((id) => ({ id, name: id, kind: 'assembly', brief: id, estParts: 500 })) }));
  const planAssembly = async (node) => JSON.stringify(node.parent
    ? { parts: Array.from({ length: 100 }, (_, i) => ({ id: 'z' + i, name: 'z' + i, brief: 'zz', tier: i % 10 === 0 ? 'minor' : 'micro' })) }
    : { parts: Array.from({ length: 5 }, (_, i) => ({ id: 's' + i, name: 's' + i, kind: 'assembly', brief: 'ss' })) });
  const ex = await PB.expandPlan(plan, planAssembly, { concurrency: 8 });
  assert.strictEqual(ex.parts.length, 1500);
  // 2) 批：每批 ≤ 6，一批同一总成；用假作者按批返回带标记的代码
  const batches = PB.batchParts(ex.parts, { maxPerBatch: 6 });
  assert.ok(batches.length >= 250 && batches.length < 400, '批数 ' + batches.length);
  const idx = new Map(ex.parts.map((p, i) => [p.id, i]));
  const codeFor = (p) => { const i = idx.get(p.id); return 'function(THREE, scene, K, D, C, M) { var g = new THREE.Group(); var m = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.02, 48, 1), new THREE.MeshStandardMaterial({ color: C.paint || "#888888" })); m.position.set(' + ((i % 50) * 0.05 - 1.2) + ', ' + (Math.floor(i / 50) * 0.04 + 0.05) + ', ' + ((i % 7) * 0.05) + '); g.add(m); scene.add(g); }'; };
  const entries = [];
  for (const b of batches) {
    const text = b.map((p) => '//=== part: ' + p.id + ' ===\n' + codeFor(p)).join('\n');
    const got = PB.extractMultiPartCode(text, b.map((p) => p.id));
    for (const p of b) { const e = got.get(p.id); assert.ok(e && e.ok, p.id); assert.ok(PB.compileCheck(e.code).ok); entries.push({ id: p.id, name: p.name, code: e.code, tier: p.tier, dynamic: p.dynamic, asm: p.asm }); }
  }
  assert.strictEqual(entries.length, 1500);
  // 3) 拼装 + 在真 three 里跑（验收截图页：开近景探针）
  const html = PB.assemble(SH.getShellTemplate('hard-surface'), entries, { L: 4 }, { palette: { paint: '#cc2222' }, mounts: {} });
  assert.ok(html);
  const script = html.match(/<script>\n([\s\S]*?)<\/script>\n<\/body>/)[1];
  const { ctx, attrs } = sandbox({ __BAILI_SHOT: 1 });
  let bootP = null;   // 外壳的 boot 现在是 async（部件之间让出主线程）：测试要等它跑完
  ctx.KIT.boot = (fn) => { bootP = Promise.resolve(fn()); return bootP; };
  ctx.KIT.setup = () => ({ scene: new ctx.THREE.Scene(), camera: new ctx.THREE.PerspectiveCamera(32, 1, 0.1, 100), controls: { frame() {} } });
  ctx.KIT.ui = () => {}; ctx.KIT.run = () => {}; ctx.KIT.progress = () => undefined;   // 没有真 DOM：进度提示桩
  const t0 = Date.now();
  vm.runInContext(script, ctx);
  await bootP;
  const ms = Date.now() - t0;
  assert.ok(ms < 20000, '1500 个零件整页运行 ' + ms + ' ms');
  // 探针读回：部件 1500 个 ≤ 阈值（1500），整份 JSON 在新的 800000 字符上限内
  const boxes = JSON.parse(attrs['data-part-boxes']);
  assert.ok(Object.keys(boxes).length >= 300, '包围盒读回 ' + Object.keys(boxes).length);
  assert.ok(attrs['data-part-boxes'].length < 800000);
  assert.ok(!GEO.checkPartBoxes(boxes, null).some((g) => g.code === 'E_NAN'));
  // 合批后：1500 个独立网格 → 总成数 × 材质数（≤ 20）
  let meshes = 0; ctx.scene && 0;
  const count = vm.runInContext('(function(){ var n = 0; var seen = {}; function walk(o) { if (o.isMesh) n++; (o.children || []).forEach(walk); } var roots = window.__partRoots || {}; Object.keys(roots).forEach(function (k) { var g = roots[k]; var p = g.parent; if (p && !seen[p.uuid]) { seen[p.uuid] = 1; walk(p); } }); return n; })()', ctx);
  assert.ok(count > 0 && count <= 20, '合批后网格数 ' + count);
});
