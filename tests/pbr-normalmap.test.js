'use strict';
// KIT.pbr：高度图模糊 + 烘成法线图；KIT.fixBump 把 bumpMap 换成法线图（r128 屏幕导数 bump 在手机上会闪成噪点）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadKit() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js'), 'utf8');
  const canvases = [];
  const doc = {
    body: { appendChild() {}, setAttribute() {} },
    createElement() {
      const cv = {
        style: {}, width: 0, height: 0, appendChild() {},
        getContext() { return { createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData(img) { cv.img = img; } }; },
      };
      canvases.push(cv);
      return cv;
    },
    getElementById() { return null; },
  };
  class Tex { constructor(c) { this.image = c; this.repeat = { set() {} }; this.userData = {}; } }
  class Vec2 { constructor(x, y) { this.x = x; this.y = y; } }
  const sandbox = {
    document: doc, console, performance: { now: () => 0 }, requestAnimationFrame() {},
    THREE: { CanvasTexture: Tex, Vector2: Vec2, RepeatWrapping: 1, sRGBEncoding: 2, LinearMipmapLinearFilter: 3, LinearFilter: 4 },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { KIT: sandbox.KIT, canvases };
}

// 相邻像素最大亮度跳变：白噪声会很大，模糊后应明显变小
function maxStep(data, w, h) {
  let m = 0;
  for (let j = 0; j < h; j++) for (let i = 1; i < w; i++) m = Math.max(m, Math.abs(data[(j * w + i) * 4] - data[(j * w + i - 1) * 4]));
  return m;
}

test('KIT.pbr 返回 normalMap，bumpMap 带 kitNormal 指向它', () => {
  const { KIT } = loadKit();
  const T = KIT.pbr(32, 32, () => ({ h: 0.5 }));
  assert.ok(T.normalMap && T.bumpMap && T.map && T.roughnessMap);
  assert.equal(T.bumpMap.userData.kitNormal, T.normalMap);
});

test('平坦高度图 → 法线垂直（128,128,255）', () => {
  const { KIT, canvases } = loadKit();
  KIT.pbr(16, 16, () => ({ h: 0.4 }));
  const nImg = canvases[3].img.data;   // 创建顺序：颜色/凹凸/粗糙度/法线
  assert.ok(Math.abs(nImg[0] - 127.5) < 1.5 && Math.abs(nImg[1] - 127.5) < 1.5 && nImg[2] > 250);
});

test('像素级白噪声被模糊：凹凸图相邻像素跳变明显小于原始噪声', () => {
  const { KIT, canvases } = loadKit();
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  KIT.pbr(64, 64, () => { const v = rnd(); return { h: v, c: [v, v, v] }; });
  const raw = maxStep(canvases[0].img.data, 64, 64);   // 颜色图不模糊 = 原始噪声
  const blurred = maxStep(canvases[1].img.data, 64, 64);
  assert.ok(blurred < raw * 0.6, `模糊后 ${blurred} 应远小于原始 ${raw}`);
});

test('斜坡高度图 → 法线 x 分量偏离 0.5，且方向相反于坡向', () => {
  const { KIT, canvases } = loadKit();
  KIT.pbr(32, 32, (u) => ({ h: u < 0.5 ? u : 1 - u }), { blur: 0 });
  const d = canvases[3].img.data, row = 10;
  assert.ok(d[(row * 32 + 8) * 4] < 120, '上坡处 nx<0.5');
  assert.ok(d[(row * 32 + 24) * 4] > 135, '下坡处 nx>0.5');
});

test('KIT.fixBump：bumpMap → normalMap，normalScale 按 bumpScale 换算并封顶', () => {
  const { KIT } = loadKit();
  const T = KIT.pbr(16, 16, () => ({ h: 0.5 }));
  const m1 = { bumpMap: T.bumpMap, bumpScale: 0.05 }, m2 = { bumpMap: T.bumpMap, bumpScale: 0.5 }, m3 = { color: 1 };
  const scene = { traverse(fn) { [{ material: m1 }, { material: [m2] }, { material: m3 }, {}].forEach(fn); } };
  assert.equal(KIT.fixBump(scene), 2);
  assert.equal(m1.bumpMap, null); assert.equal(m1.normalMap, T.normalMap);
  assert.ok(Math.abs(m1.normalScale.x - 0.4) < 1e-9);
  assert.equal(m2.normalScale.x, 1);
  assert.equal(KIT.fixBump(scene), 0, '重复调用不再改');
});
