'use strict';
// 颜色类属性写成数字、字符串、数组会把数字塞进 uniform3fv，整页报错；KIT 的垫片要把它们自动转成 THREE.Color。
// [P5] three r187 的语义：sheen 是数字（颜色是 sheenColor），默认开色彩管理；KIT 提供旧写法兼容层。
// 这里用真正的 three r187 本体（vendor 里的 IIFE 包）验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const THREE_PATH = require('../aegnt/three-kit').THREE_VENDOR_PATH();
const KIT_PATH = path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js');

function loadBox() {
  const sandbox = {
    console, performance: { now: () => 0 }, requestAnimationFrame: () => 0,
    document: { body: { appendChild() {}, setAttribute() {} }, createElement() { return { style: {}, appendChild() {} }; }, getElementById() { return null; } },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(THREE_PATH, 'utf8'), sandbox);
  assert.ok(sandbox.THREE && sandbox.THREE.MeshPhysicalMaterial, '需要 three r187 本体');
  vm.runInContext(fs.readFileSync(KIT_PATH, 'utf8'), sandbox);
  return sandbox;
}
function load() { return loadBox().THREE; }

test('r187：sheen 是数字（颜色另有 sheenColor），KIT 不再把它改成 Color', { skip: !fs.existsSync(THREE_PATH) }, () => {
  const T = load();
  assert.equal(T.REVISION, '187');
  const a = new T.MeshPhysicalMaterial({ sheen: 0.3, sheenColor: 0xff0000 });
  assert.equal(typeof a.sheen, 'number');
  assert.ok(Math.abs(a.sheen - 0.3) < 1e-9);
  assert.ok(a.sheenColor.isColor && a.sheenColor.r > 0.9 && a.sheenColor.g < 0.01);
  assert.equal(new T.MeshPhysicalMaterial({ sheen: 0 }).sheen, 0);
});

test('color / emissive 写数字、字符串、数组、直接赋值都会变成 Color', { skip: !fs.existsSync(THREE_PATH) }, () => {
  const T = load();
  const m = new T.MeshStandardMaterial({ color: '#ff0000', emissive: 0x331100 });
  assert.ok(m.color.isColor && m.color.r === 1 && m.color.g === 0);
  assert.ok(m.emissive.isColor && m.emissive.r > 0);
  m.color = 0x00ff00; assert.ok(m.color.isColor && m.color.g === 1);
  m.emissive = [0.1, 0.2, 0.3]; assert.ok(m.emissive.isColor && Math.abs(m.emissive.g - 0.2) < 1e-9);
  m.color = 'not-a-color-at-all'; assert.ok(m.color.isColor);   // 转不了也不会变成垃圾
  m.color = {}; assert.ok(m.color.isColor);                      // 保留原值
  const p = new T.MeshStandardMaterial(); p.color.setHex(0x123456);
  assert.equal(p.color.getHex(), 0x123456);
  assert.ok(p.clone().color.isColor);
});

test('正常写法不受影响：Color 对象、clone、setHex、普通材质', { skip: !fs.existsSync(THREE_PATH) }, () => {
  const T = load();
  const m = new T.MeshPhysicalMaterial({ color: new T.Color(0xaa5500), roughness: 0.4, clearcoat: 0.2 });
  assert.equal(m.color.getHex(), 0xaa5500);
  assert.equal(m.clone().color.getHex(), 0xaa5500);
  assert.equal(m.roughness, 0.4);
  assert.equal(new T.MeshBasicMaterial({ color: 0xffffff }).color.getHex(), 0xffffff);
  assert.equal(new T.LineBasicMaterial({ color: 0x00ff00 }).color.getHex(), 0x00ff00);
  assert.equal(new T.PointsMaterial({ color: 0x0000ff }).color.getHex(), 0x0000ff);
});

// ---- [P5] 色彩管理与旧写法兼容 ----
const skipNo = { skip: !fs.existsSync(THREE_PATH) };
const near = (a, b, e) => assert.ok(Math.abs(a - b) < (e || 1e-4), a + ' ≉ ' + b);

test('KIT.col / KIT.rgb：r187 已开色彩管理，只转一次（0x808080 → 线性约 0.2159，不是二次转换的 0.0367）', skipNo, () => {
  const sb = loadBox(), KIT = sb.KIT;
  assert.equal(KIT.colorManaged, true);
  near(KIT.col(0x808080).r, 0.21586);
  near(KIT.rgb(128, 128, 128).g, 0.21586, 2e-3);                 // 128/255 ≈ 0.50196，略高于 0x80=0.50196 同值
  near(KIT.col(0xffffff).r, 1); near(KIT.col(0x000000).b, 0);
  near(KIT.rgb(255, 0, 0).r, 1); near(KIT.rgb(255, 0, 0).g, 0);
});

test('旧写法兼容：convertSRGBToLinear 变空操作（避免模型照旧写法时二次转换）', skipNo, () => {
  const T = load();
  const c = new T.Color(0x808080); const before = c.r;
  c.convertSRGBToLinear(); near(c.r, before, 1e-12);
  c.convertLinearToSRGB(); near(c.r, before, 1e-12);
});

test('旧写法兼容：encoding / sRGBEncoding / outputEncoding / *BufferGeometry 别名', skipNo, () => {
  const T = load();
  assert.equal(T.sRGBEncoding, 3001); assert.equal(T.LinearEncoding, 3000);
  const t = new T.Texture(); t.encoding = T.sRGBEncoding;
  assert.equal(t.colorSpace, T.SRGBColorSpace); assert.equal(t.encoding, 3001);
  t.encoding = T.LinearEncoding; assert.notEqual(t.colorSpace, T.SRGBColorSpace);
  const od = Object.getOwnPropertyDescriptor(T.WebGLRenderer.prototype, 'outputEncoding');   // 没有 WebGL 上下文，用假 this 调访问器
  const fake = { outputColorSpace: T.LinearSRGBColorSpace };
  od.set.call(fake, T.sRGBEncoding); assert.equal(fake.outputColorSpace, T.SRGBColorSpace); assert.equal(od.get.call(fake), 3001);
  od.set.call(fake, T.LinearEncoding); assert.equal(fake.outputColorSpace, T.LinearSRGBColorSpace);
  for (const n of ['Box', 'Sphere', 'Cylinder', 'Plane', 'Torus', 'Lathe', 'Extrude', 'Cone', 'Circle', 'Ring', 'Icosahedron']) {
    assert.equal(typeof T[n + 'BufferGeometry'], 'function', n + 'BufferGeometry');
  }
  const g = new T.BoxBufferGeometry(1, 2, 3); assert.ok(g.isBufferGeometry);
});

test('灯光：旧语义的 intensity 在渲染前临时 ×π、渲染后还原；点光默认 decay 2 渲染时按不衰减', skipNo, () => {
  const T = load();
  const scene = new T.Scene(), group = new T.Group();
  const d = new T.DirectionalLight(0xffffff, 2), a = new T.AmbientLight(0xffffff, 0.5), p = new T.PointLight(0xffffff, 1), s = new T.SpotLight(0xffffff, 1);
  const q = new T.PointLight(0xffffff, 1, 10, 1);          // 显式 decay=1：不动
  group.add(d, p); scene.add(a, s, q, group);
  scene.onBeforeRender();
  near(d.intensity, 2 * Math.PI); near(a.intensity, 0.5 * Math.PI); near(p.intensity, Math.PI); near(s.intensity, Math.PI);
  assert.equal(p.decay, 0); assert.equal(s.decay, 0); assert.equal(q.decay, 1);
  scene.onBeforeRender();                                   // 重复调用（上一次渲染中途出错没还原）不会叠乘
  near(d.intensity, 2 * Math.PI);
  scene.onAfterRender();
  near(d.intensity, 2); near(a.intensity, 0.5); near(p.intensity, 1); near(s.intensity, 1);
  assert.equal(p.decay, 2); assert.equal(s.decay, 2); assert.equal(q.decay, 1);
});
