'use strict';
// P1-6：规格 → glb（纯模块，不依赖 axios / 浏览器）
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../aegnt/glb-export');
const M = require('../aegnt/model3d');
const cases = require('../evals/3d/cases.json').cases;

test('glb 结构正确：魔数、版本、总长、JSON 与 BIN 分块、accessor 不越界', () => {
  const out = G.specToGlb({ title: '箱', parts: [{ kind: 'roundedBox', size: [1, 1, 1] }] });
  const r = G.readGlb(out.buffer);
  assert.equal(r.json.asset.version, '2.0');
  assert.equal(out.buffer.length, out.stats.bytes);
  assert.equal(r.json.meshes.length, 1);
});

test('glb：篡改魔数 / 长度 / 版本都会被读回检查拦住', () => {
  const good = G.specToGlb({ title: 'x', parts: [{ kind: 'sphere', radius: 0.5 }] }).buffer;
  const bad1 = Buffer.from(good); bad1.write('GLTF', 0);
  assert.throws(() => G.readGlb(bad1), /不是 glb/);
  const bad2 = Buffer.from(good); bad2.writeUInt32LE(good.length + 4, 8);
  assert.throws(() => G.readGlb(bad2), /文件长度/);
  const bad3 = Buffer.from(good); bad3.writeUInt32LE(1, 4);
  assert.throws(() => G.readGlb(bad3), /版本/);
});

test('所有有效评测用例都能导出，回读通过，并且模型贴地（最低点 y=0）', () => {
  for (const c of cases) {
    if (!M.validateSpec(c.spec).ok) continue;   // 路由用例没有规格
    const out = G.specToGlb(c.spec);
    const r = G.readGlb(out.buffer);
    let miny = Infinity;
    for (const a of r.json.accessors) if (a.type === 'VEC3' && a.min) miny = Math.min(miny, a.min[1]);
    assert.ok(Math.abs(miny) < 1e-4, `${c.id} 最低点 ${miny}`);
    assert.ok(out.stats.triangles > 0, c.id);
  }
});

test('几何：盒子 24 个顶点 12 个三角形；棋盘 64 个网格', () => {
  const box = G.readGlb(G.specToGlb({ title: 'b', parts: [{ kind: 'roundedBox', size: [1, 1, 1] }] }).buffer);
  const prim = box.json.meshes[0].primitives[0];
  assert.equal(box.json.accessors[prim.attributes.POSITION].count, 24);
  assert.equal(box.json.accessors[prim.indices].count, 36);
  const chess = cases.find((c) => c.id === 'chessboard').spec;
  assert.equal(G.readGlb(G.specToGlb(chess).buffer).json.meshes.length, 64);
});

test('几何：圆环、圆柱、球、旋转体、主体的三角形绕序与外法线一致（导出软件做背面剔除时不会出错）', () => {
  const agree = (g) => {
    let ok = 0, n = 0;
    for (let i = 0; i < g.idx.length; i += 3) {
      const a = g.idx[i] * 3, b = g.idx[i + 1] * 3, c = g.idx[i + 2] * 3, P = g.pos, N = g.nor;
      const u = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], v = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
      const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (Math.hypot(...f) < 1e-12) continue;
      n++;
      const vn = [N[a] + N[b] + N[c], N[a + 1] + N[b + 1] + N[c + 1], N[a + 2] + N[b + 2] + N[c + 2]];
      if (f[0] * vn[0] + f[1] * vn[1] + f[2] * vn[2] > 0) ok++;
    }
    return ok / n;
  };
  const Gm = G._geo;
  assert.equal(agree(Gm.torusGeo(0.4, 0.05, 24, 96)), 1, '圆环');
  assert.equal(agree(Gm.cylinderGeo(0.5, 0.5, 1, 48)), 1, '圆柱');
  assert.equal(agree(Gm.sphereGeo(1, 48, 32)), 1, '球');
  assert.equal(agree(Gm.latheGeo([[0.4, 0], [0.4, 1], [0.15, 1.4]], 64)), 1, '旋转体');
  assert.equal(agree(Gm.bodyGeo({ axes: [1.3, 1, 1.05], noise: { low: 0.08, mid: 0.02 } }).geo), 1, '有机主体');
});

test('耳切法：凹多边形（L 形）切出 n-2 个三角形，面积之和等于多边形面积', () => {
  const L = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]];
  const tris = G.earClip(L);
  assert.equal(tris.length, 4);
  const area = (t) => Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[2][0] - t[0][0]) * (t[1][1] - t[0][1])) / 2;
  const sum = tris.reduce((s, t) => s + area(t.map((i) => L[i])), 0);
  assert.ok(Math.abs(sum - 3) < 1e-9, String(sum));
});

test('颜色：有机体用顶点色 COLOR_0；硬质零件用材质 baseColorFactor；sRGB 已转线性', () => {
  const potato = G.readGlb(G.specToGlb(cases.find((c) => c.id === 'potato').spec).buffer);
  assert.ok(potato.json.meshes[0].primitives[0].attributes.COLOR_0 !== undefined, '主体必须有顶点色');
  const cam = G.readGlb(G.specToGlb({ title: 'c', parts: [{ kind: 'roundedBox', size: [1, 1, 1], color: '#ffffff' }] }).buffer);
  assert.deepEqual(cam.json.materials[0].pbrMetallicRoughness.baseColorFactor.slice(0, 3), [1, 1, 1]);
  const mid = G.readGlb(G.specToGlb({ title: 'c', parts: [{ kind: 'roundedBox', size: [1, 1, 1], color: '#808080' }] }).buffer);
  const v = mid.json.materials[0].pbrMetallicRoughness.baseColorFactor[0];
  assert.ok(Math.abs(v - 0.2158) < 0.001, `#808080 的线性值应约 0.2158，实际 ${v}`);
});

test('材质：玻璃预设写入 alpha BLEND；金属预设 metallicFactor=1', () => {
  const r = G.readGlb(G.specToGlb({ title: 'g', parts: [{ kind: 'roundedBox', size: [1, 1, 1], material: 'glass' }, { kind: 'roundedBox', size: [1, 1, 1], material: 'metal', position: [2, 0, 0] }] }).buffer);
  const glass = r.json.materials.find((m) => m.alphaMode === 'BLEND');
  assert.ok(glass, '玻璃必须是 BLEND');
  assert.equal(glass.pbrMetallicRoughness.baseColorFactor[3], 0.35);
  assert.ok(r.json.materials.some((m) => m.pbrMetallicRoughness.metallicFactor === 1));
});

test('镜像与阵列：展开后的每个网格都会导出', () => {
  const r = G.readGlb(G.specToGlb({ title: 'm', parts: [{ kind: 'roundedBox', size: [0.2, 0.2, 0.2], position: [0.5, 0, 0], mirror: 'x', array: { count: 3, step: [0, 0.5, 0] } }] }).buffer);
  assert.equal(r.json.meshes.length, 6, '3 个阵列 × 镜像 2 份');
});

test('旋转：长条绕 z 轴转 90° 后，长度从 x 方向变到 y 方向（旋转确实烘焙进了顶点）', () => {
  const size = (rot) => {
    const r = G.readGlb(G.specToGlb({ title: 'r', parts: [{ kind: 'roundedBox', size: [1, 0.2, 0.2], position: [1, 0, 0], rotation: rot }] }).buffer);
    const a = r.json.accessors[r.json.meshes[0].primitives[0].attributes.POSITION];
    return [a.max[0] - a.min[0], a.max[1] - a.min[1]].map((v) => +v.toFixed(3));
  };
  assert.deepEqual(size([0, 0, 0]), [1, 0.2], '不旋转：长在 x');
  assert.deepEqual(size([0, 0, 1.5708]), [0.2, 1], '转 90°：长在 y');
});

test('工具定义包含 export_glb 参数', () => {
  const t = M.toolDef();
  assert.equal(t.function.parameters.properties.export_glb.type, 'boolean');
});
