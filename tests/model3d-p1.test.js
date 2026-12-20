'use strict';
// P1-4 空间检查 + P1-5 规格泛化（品类表、真实尺寸、新形体、阵列 / 镜像 / 材质）
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const M = require('../aegnt/model3d');
const SP = require('../aegnt/spatial-check');
const { ownerLabels } = require('../aegnt/model-parts');

// ---------- P1-5：品类表 ----------
test('真实尺寸：axes 比例与 realSizeCm 相差超过 25% 时拒绝，并说明以真实尺寸为准', () => {
  const r = M.validateSpec({ title: '香蕉', category: 'elongated', realSizeCm: [20, 3.5, 3.5], body: { axes: [1.5, 1, 1] } });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((x) => /与 realSizeCm 的比 5\.71 相差 \d+%.*以真实尺寸为准/.test(x)), r.issues.join(' | '));
});

test('真实尺寸：格式错误（不是三个数）给出具体提示', () => {
  const r = M.validateSpec({ title: 'x', realSizeCm: [20, 3], parts: [{ kind: 'sphere', radius: 1 }] });
  assert.ok(r.issues.some((x) => /realSizeCm 必须是/.test(x)));
});

// ---------- P1-5：新形体 ----------
test('新形体：cone / capsule / torus / lathe / extrude 合法规格通过', () => {
  const ok = M.validateSpec({
    title: '综合',
    parts: [
      { kind: 'cone', radius: 0.5, height: 0.4, position: [0, 0, 0] },
      { kind: 'capsule', radius: 0.2, length: 0.8, position: [1, 0, 0] },
      { kind: 'torus', radius: 0.4, tube: 0.05, position: [2, 0, 0] },
      { kind: 'lathe', profile: [[0.4, 0], [0.4, 1], [0.15, 1.4], [0.15, 1.8]], position: [3, 0, 0] },
      { kind: 'extrude', outline: [[0, 0], [1, 0], [1, 0.5], [0, 0.5]], depth: 0.3, bevel: 0.02, position: [4, 0, 0] },
    ],
  });
  assert.deepEqual(ok, { ok: true, issues: [] });
});

test('新形体：torus 的管半径大于环半径、lathe 高度倒退、extrude 点数不够，都给出具体原因', () => {
  const r = M.validateSpec({
    title: 'x',
    parts: [
      { kind: 'torus', radius: 0.1, tube: 0.5 },
      { kind: 'lathe', profile: [[0.4, 1], [0.4, 0.5]] },
      { kind: 'extrude', outline: [[0, 0], [1, 0]], depth: 0.3 },
    ],
  });
  assert.ok(r.issues.some((x) => /parts\[0\]\.tube.*穿过自己/.test(x)), r.issues.join(' | '));
  assert.ok(r.issues.some((x) => /parts\[1\]\.profile 的高度必须从下往上不减/.test(x)), r.issues.join(' | '));
  assert.ok(r.issues.some((x) => /parts\[2\]\.outline 必须是 3～64 个/.test(x)), r.issues.join(' | '));
});

test('新形体：bevel 不能超过 depth 的一半；材质预设名未知时给出可选项', () => {
  const r = M.validateSpec({ title: 'x', parts: [{ kind: 'extrude', outline: [[0, 0], [1, 0], [0, 1]], depth: 0.2, bevel: 0.2 }, { kind: 'sphere', radius: 1, material: 'gold' }] });
  assert.ok(r.issues.some((x) => /bevel 必须在 0～0\.5 之间，且不超过 depth 的一半/.test(x)));
  assert.ok(r.issues.some((x) => /material 必须是 metal \/ plastic/.test(x)));
});

// ---------- P1-5：阵列、镜像、材质 ----------
test('阵列：count 展开为多个网格，alt 给奇数个上色', () => {
  const inst = M.partInstances({ kind: 'sphere', radius: 1, position: [0, 0, 0], color: '#eeeeee', array: { count: 4, step: [1, 0, 0], alt: '#333333' } });
  assert.deepEqual(inst.map((i) => i.position[0]), [0, 1, 2, 3]);
  assert.deepEqual(inst.map((i) => i.color), ['#eeeeee', '#333333', '#eeeeee', '#333333']);
});

test('镜像：不在对称面上的零件另放一份；在对称面上的不重复放', () => {
  const side = M.partInstances({ kind: 'sphere', radius: 0.1, position: [0.5, 0, 0], mirror: 'x' });
  assert.deepEqual(side.map((i) => i.position[0]), [0.5, -0.5]);
  const onAxis = M.partInstances({ kind: 'sphere', radius: 0.1, position: [0, 1, 0], mirror: 'x' });
  assert.equal(onAxis.length, 1, '对称面上的零件不应被复制成两个重合的网格');
});

test('展开后的总网格数有上限，超出时给出具体数字', () => {
  const r = M.validateSpec({ title: 'x', parts: [{ kind: 'sphere', radius: 0.1, array: { count: 64, step: [0.2, 0, 0] }, mirror: 'x', position: [0.1, 0, 0] }, { kind: 'sphere', radius: 0.1, array: { count: 64, step: [0, 0.2, 0] }, position: [0, 0, 0] }, { kind: 'sphere', radius: 0.1, array: { count: 64, step: [0, 0, 0.2] }, position: [0, 0, 0] }, { kind: 'sphere', radius: 0.1, array: { count: 64, step: [0.1, 0.1, 0] }, position: [0, 0, 0] }, { kind: 'sphere', radius: 0.1, array: { count: 64, step: [0.1, 0, 0.1] }, position: [0, 0, 0] }] });
  assert.ok(r.issues.some((x) => /展开后共 \d+ 个网格，超过上限 256/.test(x)), r.issues.join(' | '));
});

test('阵列 count 超出范围时拒绝（不会因为非法值展开出大量网格）', () => {
  const r = M.validateSpec({ title: 'x', parts: [{ kind: 'sphere', radius: 1, array: { count: 100000, step: [1, 0, 0] } }] });
  assert.ok(r.issues.some((x) => /array\.count 必须是 1～64/.test(x)));
  assert.equal(M.partInstances({ kind: 'sphere', radius: 1, array: { count: 100000 } }).length, 1);
});

test('expectedMeshes 与 partInstances 一致：棋盘 8 行 × 8 格 = 64', () => {
  const rows = Array.from({ length: 8 }, (_, k) => ({ kind: 'roundedBox', size: [0.5, 0.05, 0.5], position: [-1.75, 0.025, -1.75 + k * 0.5], array: { count: 8, step: [0.5, 0, 0], alt: '#333333' } }));
  assert.equal(M.expectedMeshes({ title: '棋盘', parts: rows }), 64);
});

// ---------- P1-4：编译与空间检查 ----------
test('编译：页面把模型放到地面上（底边 y=0），并读回零件包围盒、相机位置', () => {
  const html = M.compileSpec({ title: '土豆', body: { axes: [1.3, 1, 1.05] } });
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();
  assert.doesNotThrow(() => new vm.Script(inline));
  assert.match(inline, /group\.position\.y -= lb\.min\.y/, '必须把模型整体抬到地面');
  assert.match(inline, /stats\.parts = group\.children/, '必须读回每个网格的包围盒');
  assert.match(inline, /stats\.cam = /);
  assert.match(inline, /stats\.minY = /);
});

test('编译：新形体生成的脚本语法正确（cone/capsule/torus/lathe/extrude/阵列/镜像/材质）', () => {
  const spec = {
    title: '综合',
    parts: [
      { kind: 'cone', radius: 0.5, height: 0.4 },
      { kind: 'capsule', radius: 0.2, length: 0.8, position: [1, 0, 0], material: 'metal' },
      { kind: 'torus', radius: 0.4, tube: 0.05, position: [2, 0, 0], rotation: [1.5708, 0, 0] },
      { kind: 'lathe', profile: [[0.4, 0], [0.4, 1], [0.15, 1.4]], position: [3, 0, 0], material: 'glass' },
      { kind: 'extrude', outline: [[0, 0], [1, 0], [1, 0.5], [0, 0.5]], depth: 0.3, bevel: 0.02, position: [4, 0, 0] },
      { kind: 'roundedBox', size: [0.3, 0.3, 0.3], radius: 0.02, position: [0, 0, 1], array: { count: 3, step: [0.5, 0, 0], alt: '#222222' }, mirror: 'z' },
    ],
  };
  assert.equal(M.validateSpec(spec).ok, true, M.validateSpec(spec).issues.join(' | '));
  const html = M.compileSpec(spec);
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();
  assert.doesNotThrow(() => new vm.Script(inline));
  assert.match(inline, /THREE\.LatheGeometry/);
  assert.match(inline, /THREE\.TorusGeometry/);
  assert.match(inline, /THREE\.ExtrudeGeometry/);
  assert.match(inline, /transparent: true, opacity: 0\.35/, '玻璃预设要透明');
});

test('胶囊母线：从下往上不减，两端是极点', () => {
  const pts = M.capsuleProfile(0.2, 0.8);
  assert.ok(Math.abs(pts[0][0]) < 1e-9 && Math.abs(pts[0][1] - (-0.6)) < 1e-9, '下端极点');
  assert.ok(Math.abs(pts[pts.length - 1][0]) < 1e-9 && Math.abs(pts[pts.length - 1][1] - 0.6) < 1e-9, '上端极点');
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i][1] >= pts[i - 1][1] - 1e-12, `第 ${i} 点高度回落`);
});

test('空间检查：贴地误差、相机在模型里面 → 错误码；读不到数据时不误判', () => {
  const spec = { title: 'x', body: { axes: [1, 1, 1] } };
  assert.deepEqual(M.checkStats(spec, { triangles: 1000, bbox: [2, 2, 2], meshes: 1 }), []);
  const floating = M.checkStats(spec, { triangles: 1000, bbox: [2, 2, 2], meshes: 1, minY: -1 });
  assert.ok(floating.some((x) => /\[E_GROUND\]/.test(x)), floating.join(' | '));
  const inside = M.checkStats(spec, { triangles: 1000, bbox: [2, 2, 2], meshes: 1, minY: 0, cam: [0, 0.5, 0], bboxMin: [-1, 0, -1], bboxMax: [1, 2, 1] });
  assert.ok(inside.some((x) => /\[E_CAMERA_INSIDE\]/.test(x)), inside.join(' | '));
  assert.deepEqual(M.checkStats(spec, { triangles: 1000, bbox: [2, 2, 2], meshes: 1, minY: 0, cam: [3.4, 2, 3.8], bboxMin: [-1, 0, -1], bboxMax: [1, 2, 1] }), []);
});

test('空间检查：网格数按展开后计算（阵列 8 个零件要求 8 个网格，少了就报错）', () => {
  const spec = { title: 'x', parts: [{ kind: 'sphere', radius: 0.1, array: { count: 8, step: [0.3, 0, 0] } }] };
  const r = M.checkStats(spec, { triangles: 100, bbox: [1, 1, 1], meshes: 1 });
  assert.ok(r.some((x) => /网格 1 个，规格里有 8 个形体（阵列、镜像已展开计数）/.test(x)), r.join(' | '));
});

test('警告：零件穿模给出 W_OVERLAP（标明是哪两个零件）；贴合不算；超出画面给出 W_FRAME', () => {
  const spec = { title: 'x', parts: [{ kind: 'roundedBox', size: [1, 1, 1], radius: 0.01 }, { kind: 'sphere', radius: 0.2 }, { kind: 'sphere', radius: 0.2, position: [0.5, 0, 0] }] };
  const labels = ownerLabels(spec);
  assert.deepEqual(labels, ['零件 #1', '零件 #2', '零件 #3']);
  const boxes = [
    [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
    [-0.2, -0.2, -0.2, 0.2, 0.2, 0.2],   // 完全包在大方块里：穿模
    [0.5, -0.2, -0.2, 0.9, 0.2, 0.2],    // 只贴着大方块的面：不算
  ];
  const w = SP.warnings(spec, { parts: boxes, dist: 5, fov: 34, bboxMin: [-0.5, -0.5, -0.5], bboxMax: [0.9, 0.5, 0.5] }, labels);
  assert.ok(w.some((x) => /\[W_OVERLAP\] 零件 #1 与 零件 #2/.test(x)), w.join(' | '));
  assert.ok(!w.some((x) => /零件 #3/.test(x)), '贴合不应警告');
  const big = SP.warnings(spec, { dist: 4, fov: 34, bboxMin: [0, 0, 0], bboxMax: [3, 3, 3] }, labels);
  assert.ok(big.some((x) => /\[W_FRAME\]/.test(x)), big.join(' | '));
});

test('警告不挡交付：checkWarnings 返回数组，checkStats 不把它当错误', () => {
  const spec = { title: 'x', parts: [{ kind: 'sphere', radius: 0.5 }, { kind: 'sphere', radius: 0.5 }] };
  const stats = { triangles: 100, bbox: [1, 1, 1], meshes: 2, minY: 0, parts: [[-0.5, -0.5, -0.5, 0.5, 0.5, 0.5], [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]], dist: 5, fov: 34, bboxMin: [-0.5, -0.5, -0.5], bboxMax: [0.5, 0.5, 0.5] };
  assert.deepEqual(M.checkStats(spec, stats), []);
  assert.ok(M.checkWarnings(spec, stats).some((x) => /W_OVERLAP/.test(x)));
});

test('SPATIAL.overlapRatio：完全重合 = 1，相离 = 0', () => {
  assert.equal(SP.overlapRatio([0, 0, 0, 1, 1, 1], [0, 0, 0, 1, 1, 1]), 1);
  assert.equal(SP.overlapRatio([0, 0, 0, 1, 1, 1], [2, 2, 2, 3, 3, 3]), 0);
});
