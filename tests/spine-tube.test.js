'use strict';
// 曲线管（香蕉、法棍）：几何、切口、校验、编译、glb 的一致性
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const S = require('../aegnt/spine');
const M = require('../aegnt/model3d');
const G = require('../aegnt/glb-export');
const { expectedMeshes, ownerLabels } = require('../aegnt/model-parts');

const banana = { kind: 'tube', path: [[-2.4, 0, 0], [-1.6, 0.55, 0], [0, 0.8, 0], [1.6, 0.55, 0], [2.4, 0, 0]], radius: [0.1, 0.42, 0.5, 0.42, 0.1], color: '#f2d43c' };
const baguette = { kind: 'tube', path: [[-2.5, 0, 0], [-1, 0.05, 0], [1, 0.05, 0], [2.5, 0, 0]], radius: [0.25, 0.5, 0.5, 0.25], color: '#c98b4b', scores: { count: 4, width: 0.22, color: '#7a4a22' } };

const bbox = (pos) => {
  const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], pos[i + k]); mx[k] = Math.max(mx[k], pos[i + k]); }
  return { mn, mx, size: mx.map((v, k) => v - mn[k]) };
};

test('几何：香蕉的长度与直径比与真实 20×4 cm 接近；弯曲高度来自中心线', () => {
  const [tube] = S.tubeMeshes(banana);
  const b = bbox(tube.pos);
  const m = S.tubeMetrics(banana);
  assert.ok(Math.abs(m.length / m.diameter - 5) / 5 < 0.1, `L/D=${m.length / m.diameter}`);
  assert.ok(b.size[1] > 1.2, '弯曲的高度应明显（中心线弓起 0.8）');
});

test('标架：每个环的切向、法向、副法向两两正交且单位长度（管身不会扭转）', () => {
  const { rings } = S.buildRings(baguette);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (const r of rings) {
    assert.ok(Math.abs(dot(r.t, r.n)) < 1e-6 && Math.abs(dot(r.t, r.b)) < 1e-6 && Math.abs(dot(r.n, r.b)) < 1e-6);
    assert.ok(Math.abs(dot(r.n, r.n) - 1) < 1e-6 && Math.abs(dot(r.b, r.b) - 1) < 1e-6);
  }
});

test('几何：管身法线指向外侧（离开中心线），两端是平面端盖', () => {
  const [tube] = S.tubeMeshes(baguette);
  const { rings } = S.buildRings(baguette);
  // 取每个顶点到最近环中心的方向，与法线比较
  let ok = 0, n = 0;
  for (let v = 0; v < tube.pos.length / 3; v += 7) {
    const p = tube.pos.slice(v * 3, v * 3 + 3), nn = tube.nor.slice(v * 3, v * 3 + 3);
    let best = null;
    for (const r of rings) { const d = Math.hypot(p[0] - r.c[0], p[1] - r.c[1], p[2] - r.c[2]); if (!best || d < best.d) best = { d, r }; }
    const out = [p[0] - best.r.c[0], p[1] - best.r.c[1], p[2] - best.r.c[2]];
    const dd = out[0] * nn[0] + out[1] * nn[1] + out[2] * nn[2];
    if (best.d > 1e-3) { n++; if (dd > 0) ok++; }
  }
  assert.ok(n > 0 && ok / n > 0.95, `外向比例 ${ok}/${n}`);
});

test('切口：每道切口是一个补丁，数量与 scores.count 相同，且只在管身表面附近（不悬空）', () => {
  const meshes = S.tubeMeshes(baguette);
  assert.equal(meshes.length, 1 + 4);
  const body = bbox(meshes[0].pos);
  for (const g of meshes.slice(1)) {
    const gb = bbox(g.pos);
    for (let k = 0; k < 3; k++) {
      assert.ok(gb.mn[k] >= body.mn[k] - 0.05 && gb.mx[k] <= body.mx[k] + 0.05, `切口第 ${k} 轴越出管身`);
    }
  }
});

test('校验：路径点太少、重合、半径数组长度不对、切口条数超限、tube 不能用 array，都给出具体原因', () => {
  const bad = (part) => M.validateSpec({ title: 'x', parts: [part] }).issues.join(' | ');
  assert.match(bad({ kind: 'tube', path: [[0, 0, 0]], radius: 0.2 }), /path 必须是 2～32 个/);
  assert.match(bad({ kind: 'tube', path: [[0, 0, 0], [0, 0, 0]], radius: 0.2 }), /重合/);
  assert.match(bad({ kind: 'tube', path: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], radius: [0.2, 0.3] }), /与 path 等长/);
  assert.match(bad({ kind: 'tube', path: [[0, 0, 0], [1, 0, 0]], radius: 0.2, scores: { count: 20 } }), /scores\.count/);
  assert.match(bad({ kind: 'tube', path: [[0, 0, 0], [1, 0, 0]], radius: 0.2, array: { count: 2, step: [0, 1, 0] } }), /不支持 array/);
});

test('校验：曲线管的长度/直径与真实尺寸不符时拒绝（以真实尺寸为准）', () => {
  const r = M.validateSpec({ title: '香蕉', category: 'elongated', realSizeCm: [20, 4, 4], parts: [Object.assign({}, banana, { radius: 0.2 })] });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((x) => /曲线管的长度.*realSizeCm/.test(x)), r.issues.join(' | '));
});

test('校验：有了曲线管，细长物体不再需要椭球；椭球仍然被拒', () => {
  assert.equal(M.validateSpec({ title: '香蕉', category: 'elongated', realSizeCm: [20, 4, 4], parts: [banana] }).ok, true);
  assert.equal(M.validateSpec({ title: '香蕉', category: 'elongated', realSizeCm: [20, 4, 4], body: { axes: [3, 0.5, 0.5] } }).ok, false);
});

test('数量：曲线管展开后的网格数 = 管身 + 切口；标签与之一一对应（同一零件内部不算穿模）', () => {
  const spec = { title: '法棍', parts: [baguette, { kind: 'sphere', radius: 0.2, position: [0, 2, 0] }] };
  assert.equal(expectedMeshes(spec), 1 + 4 + 1);
  assert.equal(ownerLabels(spec).length, expectedMeshes(spec));
  assert.equal(ownerLabels(spec).filter((x) => x === '零件 #1').length, 5);
});

test('编译：网页里的曲线管直接写入顶点数据，网格数与规格一致，脚本语法正确', () => {
  const html = M.compileSpec({ title: '法棍', category: 'elongated', realSizeCm: [30, 6, 6], parts: [baguette] });
  const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();
  assert.doesNotThrow(() => new vm.Script(js));
  assert.equal((js.match(/add\(tg0_\d+,/g) || []).length, 5, '管身 1 + 切口 4');
  assert.match(js, /THREE\.Float32BufferAttribute/);
  assert.match(js, /setIndex\(/);
});

test('取景：页面按模型大小自动对准中心（S.controls.frame），统计里的相机距离随之更新', () => {
  const html = M.compileSpec({ title: '台灯', parts: [{ kind: 'cylinder', radius: 0.5, height: 0.1 }, { kind: 'torus', radius: 0.4, tube: 0.05, position: [0, 1.8, 0] }] });
  const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();
  assert.match(js, /S\.controls\.frame\(cen, dist\)/);
  assert.match(js, /var dist = Math\.max\(1\.8, rad/);
  assert.match(js, /stats\.dist = r3\(S\.camera\.position\.distanceTo\(new THREE\.Vector3\(cen\[0\], cen\[1\], cen\[2\]\)\)\)/);
});

test('透明材质：玻璃关闭深度写入并双面渲染，瓶子内侧才看得见', () => {
  const html = M.compileSpec({ title: '瓶', parts: [{ kind: 'lathe', profile: [[0.4, 0], [0.4, 1], [0.15, 1.4], [0.15, 1.8]], material: 'glass' }] });
  const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();
  assert.match(js, /transparent: true, opacity: 0\.35, depthWrite: false, side: THREE\.DoubleSide/);
});

test('glb：曲线管与切口都导出，回读通过；网格数与网页一致', () => {
  const spec = { title: '法棍', parts: [baguette] };
  const r = G.readGlb(G.specToGlb(spec).buffer);
  assert.equal(r.json.meshes.length, 5);
  assert.ok(r.json.materials.length >= 2, '管身和切口是两种材质');
});
