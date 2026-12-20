'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const K = require('../aegnt/three-kit');

// 带 Box3 / 渲染目标等桩的加载：只验证新 API 的结构与数值逻辑，真渲染在浏览器里看
function loadKit() {
  class Color { constructor() { this.r = 0; this.g = 0; this.b = 0; } setHex() { return this; } set() { return this; } convertSRGBToLinear() { return this; } }
  class Vector3 {
    constructor(x, y, z) { this.x = x || 0; this.y = y || 0; this.z = z || 0; }
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  }
  class Box3 {
    constructor() { this.min = new Vector3(); this.max = new Vector3(); }
    setFromObject(o) { const b = o.__box; this.min.set(b[0], b[1], b[2]); this.max.set(b[3], b[4], b[5]); return this; }
    getSize(t) { return t.set(this.max.x - this.min.x, this.max.y - this.min.y, this.max.z - this.min.z); }
    getCenter(t) { return t.set((this.min.x + this.max.x) / 2, (this.min.y + this.max.y) / 2, (this.min.z + this.max.z) / 2); }
  }
  class WebGLRenderTarget {
    constructor(w, h, opts) { this.width = w; this.height = h; this.options = opts; this.texture = { isTexture: true }; }
    setSize(w, h) { this.width = w; this.height = h; }
    dispose() { this.disposed = true; }
  }
  class ShaderMaterial { constructor(p) { Object.assign(this, p); } dispose() {} }
  class Scene { constructor() { this.children = []; } add(o) { this.children.push(o); } }
  class Mesh { constructor(g, m) { this.geometry = g; this.material = m; } }
  class PlaneGeometry { constructor(w, h) { this.width = w; this.height = h; } dispose() {} }
  class OrthographicCamera { constructor() {} }
  const THREE = { Color, Vector3, Box3, WebGLRenderTarget, ShaderMaterial, Scene, Mesh, PlaneGeometry, OrthographicCamera, HalfFloatType: 1010, SRGBColorSpace: 'srgb' };
  const win = { innerWidth: 800, innerHeight: 600, addEventListener() {} };
  const ctx = vm.createContext({ window: win, THREE, Math, Object, Uint8Array, Float32Array, Array, document: {}, performance: { now: () => 1234 }, requestAnimationFrame() {} });
  vm.runInContext(K.KIT_SRC, ctx);
  return { KIT: win.KIT, THREE };
}

test('KIT.measure / KIT.ground：量测正确、落地把最低点贴到 y', () => {
  const { KIT } = loadKit();
  assert.equal(typeof KIT.measure, 'function');
  assert.equal(typeof KIT.ground, 'function');
  const obj = { __box: [-1, 0.35, -2, 3, 2.35, 2], position: { x: 5, y: 1.2, z: 5 }, updateWorldMatrix() {} };
  const m = KIT.measure(obj);
  assert.equal(m.size.join(','), '4,2,4');
  assert.equal(m.center.join(','), '1,1.35,0');
  assert.equal(m.min[1], 0.35);
  KIT.ground(obj, 0);
  // position.y 应减少 (世界最低点 0.35 + position 偏移) —— 桩里 __box 是世界盒，ground 按 min[1]-0 平移 position.y
  assert.ok(Math.abs(obj.position.y - (1.2 - 0.35)) < 1e-9, 'y 落地平移量 = min.y');
  const obj2 = { __box: [2, 0, 2, 4, 1, 4], position: { x: 0, y: 0.5, z: 0 }, updateWorldMatrix() {} };
  KIT.ground(obj2, 0, true);
  assert.equal(obj2.position.x, -3, 'centerXZ 把中心拉回原点');
  assert.equal(obj2.position.z, -3);
  assert.equal(KIT.measure(null), null);
  assert.equal(KIT.ground(null), null);
});

test('KIT.cinema：建 MSAA HalfFloat 目标、render 走两遍、参数可调', () => {
  const { KIT } = loadKit();
  assert.equal(typeof KIT.cinema, 'function');
  let renders = 0; const targets = [];
  const renderer = {
    getPixelRatio: () => 2,
    setRenderTarget(t) { targets.push(t); },
    render() { renders++; },
  };
  const fx = KIT.cinema({ renderer, scene: {}, camera: {} }, { vignette: 0.4, grain: 0.02 });
  assert.equal(fx.target.width, 1600, '目标宽度 = 内宽 × dpr');
  assert.equal(fx.target.height, 1200);
  assert.equal(fx.target.options.samples, 4, 'MSAA 4x');
  assert.equal(fx.target.options.type, 1010, 'HalfFloat');
  assert.equal(fx.material.uniforms.uVig.value, 0.4);
  assert.equal(fx.material.uniforms.uGrain.value, 0.02);
  assert.ok(fx.material.fragmentShader.includes('aces'), '片里有 ACES 近似');
  assert.ok(fx.material.fragmentShader.includes('toSRGB'), '片里有 sRGB 编码');
  fx.render();
  assert.equal(renders, 2, '一遍进目标、一遍全屏输出');
  assert.equal(targets.length, 2, 'setRenderTarget(目标) 后复位 null');
  assert.equal(targets[1], null);
  fx.enabled = false;
  fx.render();
  assert.equal(renders, 3, 'enabled=false 时直渲一遍');
});
