'use strict';
const test = require('node:test');
const assert = require('node:assert');
const PB = require('../aegnt/parallel-build.js');
const CE = require('../aegnt/contract-enhance.js');
const GEO = require('../aegnt/deterministic-geo.js');
const REPAIR = require('../aegnt/part-repair.js');

test('referenceCheck：把 D 写成 d（未声明变量）能在写部件时当场抓到', () => {
  const bad = PB.referenceCheck('function(THREE, scene, K, D, C, M) { const r = d.dialR; scene.add(new THREE.Mesh()); }');
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /d is not defined/);
});

test('referenceCheck：正常部件、用到 document 的部件、死循环都不误杀', () => {
  assert.strictEqual(PB.referenceCheck('function(THREE, scene, K, D, C, M) { const g = new THREE.Group(); for (let i = 0; i < 12; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(D.a, D.b, D.c), new THREE.MeshStandardMaterial({ color: C.brass })); m.position.set(Math.cos(i), 0, 0); g.add(m); } scene.add(g); }').ok, true);
  assert.strictEqual(PB.referenceCheck('function(THREE, scene, K, D, C, M) { const c = document.createElement("canvas"); }').ok, true);
  const t0 = Date.now();
  assert.strictEqual(PB.referenceCheck('function(THREE, scene, K, D, C, M) { while (true) {} }').ok, true);
  assert.ok(Date.now() - t0 < 3000, '死循环要被超时打断');
});

test('契约：中文挂接点 / 色板键不再被丢弃，改名后保留原名给部件模型看', () => {
  const r = CE.extractContract({ palette: { '黄铜': '#b08d57' }, mounts: { '表盘中心': { part: 'dial', position: [0, 0, 0.3] }, '表冠顶部': { part: 'crown', position: [0, 2.05, 0] } } });
  assert.strictEqual(Object.keys(r.contract.mounts).length, 2);
  assert.strictEqual(Object.keys(r.contract.palette).length, 1);
  const txt = CE.describeContract(r.contract);
  assert.match(txt, /表盘中心/);
  assert.match(txt, /表冠顶部/);
});

test('normId：与 parsePlan 同一套规则（Case-Main → case_main）', () => {
  assert.strictEqual(PB.normId('Case-Main'), 'case_main');
  const plan = PB.parsePlan(JSON.stringify({ parts: [{ id: 'Case-Main', name: 'a' }, { id: 'dial', name: 'b' }, { id: 'hands', name: 'c' }] }));
  assert.strictEqual(plan.parts[0].id, PB.normId('Case-Main'));
});

test('几何：尺寸大到不可能（表盘 917 单位）判 E_SCALE 错误，半开的表盖只给提示', () => {
  const contract = { bounds: { dial: { size: [1.78, 1.78, 0.06] }, case: { size: [2, 2, 0.5] }, lid: { size: [1.86, 1.86, 0.2] } } };
  const boxes = {
    dial: { meshes: 3, box: [-458, -481, 0, 458, 481, 0.09] },
    case: { meshes: 2, box: [-1, -1, -0.2, 1, 1, 0.3] },
    lid: { meshes: 1, box: [-1.6, -0.2, -1.6, 1.6, 0.2, 1.6] },
  };
  const out = GEO.checkPartBoxes(boxes, contract);
  assert.ok(out.some((x) => x.code === 'E_SCALE' && x.partId === 'dial' && x.severity === 'error'));
  assert.ok(!out.some((x) => x.partId === 'lid' && x.severity === 'error'));
  // E_SCALE 带部件 id、不是 [W_...]：不会被修复步骤当「提示」忽略
  assert.strictEqual(REPAIR.isHint('[几何] [E_SCALE] 部件 dial 最大尺寸 962'), false);
});

test('探针：只有 NaN 顶点、包围盒仍有限的部件也要标 bad，并被几何检查判成 E_NAN', () => {
  const PBm = require('../aegnt/parallel-build.js');
  const saved = { window: global.window, document: global.document, THREE: global.THREE };
  try {
    global.window = { __partRoots: { wings: { traverse(f) { f({ isMesh: true, geometry: { attributes: { position: { array: new Float32Array([0, 1, NaN]), count: 1 } } } }); }, updateMatrixWorld() {} } } };
    global.document = { body: { setAttribute() {} } };
    global.THREE = { Box3: class { setFromObject() { this.min = { x: 0, y: 0, z: 0 }; this.max = { x: 1, y: 1, z: 1 }; return this; } } };
    // eslint-disable-next-line no-eval
    (0, eval)(PBm.PROBE_CODE);
    const boxes = global.window.__PART_BOXES__;
    assert.strictEqual(boxes.wings.bad, true);
    const out = GEO.checkPartBoxes(boxes, { bounds: {} });
    assert.ok(out.some((x) => x.code === 'E_NAN' && x.partId === 'wings' && x.severity === 'error'));
  } finally {
    global.window = saved.window; global.document = saved.document; global.THREE = saved.THREE;
  }
});
