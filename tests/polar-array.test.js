'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const MP = require('../aegnt/model-parts');
const M3 = require('../aegnt/model3d');
const G = require('../chat/page-regen-gate');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('环形阵列：count 份均分一圈，位置绕轴转，带朝向', () => {
  const p = { kind: 'cylinder', radius: 0.1, height: 0.5, position: [2, 0, 0], array: { count: 4, polar: { axis: 'z' } } };
  const inst = MP.partInstances(p);
  assert.equal(inst.length, 4);
  const want = [[2, 0, 0], [0, 2, 0], [-2, 0, 0], [0, -2, 0]];
  inst.forEach((it, k) => { want[k].forEach((v, j) => near(it.position[j], v)); assert.equal(it.polar.axis, 'z'); });
  near(inst[1].polar.angle, Math.PI / 2);
});

test('环形阵列：spanDeg<360 时首尾都放；startDeg 生效', () => {
  const p = { kind: 'cylinder', radius: 0.1, height: 0.5, position: [1, 0, 0], array: { count: 3, polar: { axis: 'y', startDeg: 90, spanDeg: 180 } } };
  const inst = MP.partInstances(p);
  near(inst[0].polar.angle, Math.PI / 2); near(inst[1].polar.angle, Math.PI); near(inst[2].polar.angle, 1.5 * Math.PI);
});

test('环形阵列：编译出的页面对每个实例整体绕轴转（位置+朝向），与整体刚体旋转等价（用真 three 核对）', {
  skip: require('node:fs').existsSync(require('../aegnt/three-kit').THREE_VENDOR_PATH()) ? false : 'requires the separately installed three.js vendor bundle',
}, () => {
  // r187 是 IIFE 全局包（var THREE=...），不能 require；放进 vm 里取出 THREE
  const sb = { console }; sb.window = sb; sb.self = sb; sb.globalThis = sb;
  require('vm').runInNewContext(require('fs').readFileSync(require('../aegnt/three-kit').THREE_VENDOR_PATH(), 'utf8'), sb);
  const THREE = sb.THREE;
  const p = { kind: 'roundedBox', size: [0.2, 1, 0.1], position: [1.5, 0.3, 0.2], rotation: [0.3, -0.2, 0.5], array: { count: 5, polar: { axis: 'z', startDeg: 20 } } };
  MP.partInstances(p).forEach((it) => {
    const o = new THREE.Object3D();
    o.position.set(...it.position); o.rotation.set(...p.rotation);
    o.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), it.polar.angle);
    o.updateMatrixWorld(true);
    // 期望：先放在 base、再整体绕 z 转 angle
    const base = new THREE.Object3D(); base.position.set(...p.position); base.rotation.set(...p.rotation); base.updateMatrixWorld(true);
    const R = new THREE.Matrix4().makeRotationZ(it.polar.angle);
    const want = new THREE.Matrix4().multiplyMatrices(R, base.matrixWorld);
    want.elements.forEach((v, i) => near(o.matrixWorld.elements[i], v, 1e-9));
    // glb 导出用的矩阵与之一致
    const M = MP.polarMatrix('z', it.polar.angle);
    near(M[0][1], -Math.sin(it.polar.angle)); near(M[1][0], Math.sin(it.polar.angle));
  });
});

test('环形阵列：校验（轴、范围、不能和 step / mirror 同用）', () => {
  const mk = (arr, extra) => ({ title: 't', parts: [Object.assign({ kind: 'cylinder', radius: 0.1, height: 0.5, array: arr }, extra || {})] });
  assert.equal(M3.validateSpec(mk({ count: 6, polar: { axis: 'z' } })).ok, true);
  assert.equal(M3.validateSpec(mk({ count: 6, polar: { axis: 'w' } })).ok, false);
  assert.equal(M3.validateSpec(mk({ count: 6, polar: { spanDeg: 0 } })).ok, false);
  assert.equal(M3.validateSpec(mk({ count: 6, polar: {}, step: [1, 0, 0] })).ok, false);
  assert.equal(M3.validateSpec(mk({ count: 6, polar: {} }, { mirror: 'x' })).ok, false);
});

test('轮毂规格（lathe 轮胎 + extrude 辐条 + polar 阵列）：通过校验、能编译、网格数 = 展开数', () => {
  const spec = {
    title: '轮毂', realSizeCm: [55, 55, 26],
    parts: [
      { kind: 'lathe', profile: [[2.6, -0.5], [3.1, -0.4], [3.3, -0.2], [3.3, 0.2], [3.1, 0.4], [2.6, 0.5]], rotation: [1.5708, 0, 0], material: 'rubber', color: '#101114' },
      { kind: 'extrude', outline: [[0, 0.5], [0.12, 0.5], [0.1, 2.2], [-0.1, 2.2], [-0.12, 0.5]], depth: 0.2, bevel: 0.03, position: [0, 1.4, 0.3], material: 'metal', array: { count: 10, polar: { axis: 'z' } } },
      { kind: 'cylinder', radius: 0.08, height: 0.2, rotation: [1.5708, 0, 0], position: [0.6, 0, 0.5], material: 'metal', array: { count: 5, polar: { axis: 'z' } } },
    ],
  };
  const v = M3.validateSpec(M3.normalizeRealCm(spec).spec);
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const html = M3.compileSpec(spec);
  assert.equal((html.match(/rotateOnWorldAxis/g) || []).length, 15, '10 根辐条 + 5 颗螺栓');
  assert.equal(MP.expectedMeshes(spec), 1 + 10 + 5);
  assert.match(html, /envMapIntensity: 0\.25/, '橡胶压低环境反射');
});

test('规格重建门控：build_3d_model 成功后最多再放行 2 次；整页重写仍然拦截', () => {
  const st = { artifacts: [{ type: 'html', filename: 'm.html', quality: { passed: true } }] };
  for (let i = 0; i < G.MAX_SPEC_REBUILDS; i++) {
    const g = G.pageGate(st, { name: 'build_3d_model', isPageGen: true });
    assert.equal(g.action, 'regen');
    G.commitGate(st, { name: 'build_3d_model', isPageGen: true }, g);
  }
  assert.equal(G.pageGate(st, { name: 'build_3d_model', isPageGen: true }).action, 'block');
  assert.equal(G.pageGate(st, { name: 'generate_html_page', isPageGen: true }).action, 'block');
  assert.equal(st.pageRegens || 0, 0, '规格重建不占整页重写的名额');
});
