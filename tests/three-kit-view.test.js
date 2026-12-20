'use strict';
// KIT 的截图视角与自动取景（只测纯计算部分，用同样的极简 THREE 桩）
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const K = require('../aegnt/three-kit');

class V3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  clone() { return new V3(this.x, this.y, this.z); }
  sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { return this.set(v.x, v.y, v.z); }
  distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
}

function loadOrbit() {
  const win = { innerWidth: 800, innerHeight: 600, __BAILI_SHOT: 1 };
  class Color { constructor(r) { this.r = r; } convertSRGBToLinear() { return this; } }
  class BufferAttribute { constructor(a, n) { this.array = a; this.itemSize = n; this.count = a.length / n; } }
  const ctx = vm.createContext({ window: win, THREE: { Color, BufferAttribute, Vector3: V3 }, Math, Object, Uint8Array, Float32Array, Array, document: {}, performance: { now: () => 0 }, requestAnimationFrame() {} });
  vm.runInContext(K.KIT_SRC, ctx);
  return { KIT: win.KIT, win };
}

test('截图视角：front 视角在注视点的正前方（+z），side 在 +x，oblique 在斜上方', () => {
  const { KIT, win } = loadOrbit();
  const cam = { position: new V3(0, 0, 5), lookAt() {} };
  const dom = { addEventListener() {}, clientHeight: 600 };
  const C = KIT.orbit(cam, dom, new V3(0, 0, 0), {});
  win.__BAILI_VIEW = 'front'; C.update(0.016);
  assert.ok(Math.abs(cam.position.x) < 1e-6 && Math.abs(cam.position.y) < 1e-6 && cam.position.z > 4, JSON.stringify(cam.position));
  win.__BAILI_VIEW = 'side'; C.update(0.016);
  assert.ok(cam.position.x > 4 && Math.abs(cam.position.z) < 1e-6, JSON.stringify(cam.position));
  win.__BAILI_VIEW = 'oblique'; C.update(0.016);
  assert.ok(cam.position.y > 0 && cam.position.x > 0 && cam.position.z > 0, JSON.stringify(cam.position));
});

test('自动取景：C.frame 把注视点移到模型中心，并按给定距离拉开镜头', () => {
  const { KIT, win } = loadOrbit();
  const cam = { position: new V3(3, 2, 4), lookAt() {} };
  const dom = { addEventListener() {}, clientHeight: 600 };
  const C = KIT.orbit(cam, dom, new V3(0, 0.55, 0), {});
  C.frame([1, 2, 3], 6);
  assert.equal(C.target.x, 1); assert.equal(C.target.y, 2); assert.equal(C.target.z, 3);
  const d = Math.hypot(cam.position.x - 1, cam.position.y - 2, cam.position.z - 3);
  assert.ok(Math.abs(d - 6) < 1e-6, `镜头距离 ${d}`);
  win.__BAILI_VIEW = undefined;
});
