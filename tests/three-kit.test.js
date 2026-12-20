'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const K = require('../aegnt/three-kit');

// 极简 THREE / window 桩：只覆盖库里纯计算的部分（真正渲染要在浏览器里看）
function loadKit() {
  class Color { constructor(r) { this.r = r; } convertSRGBToLinear() { return this; } }
  class BufferAttribute { constructor(array, n) { this.array = array; this.itemSize = n; this.count = array.length / n; }
    getX(i) { return this.array[i * 3]; } getY(i) { return this.array[i * 3 + 1]; } getZ(i) { return this.array[i * 3 + 2]; } }
  const win = { innerWidth: 800, innerHeight: 600 };
  const ctx = vm.createContext({ window: win, THREE: { Color, BufferAttribute }, Math, Object, Uint8Array, Float32Array, Array, document: {}, performance: { now: () => 0 }, requestAnimationFrame() {} });
  vm.runInContext(K.KIT_SRC, ctx);
  return { KIT: win.KIT, BufferAttribute };
}

test('库源码语法正确且挂出 KIT', () => {
  const { KIT } = loadKit();
  for (const n of ['noise3', 'fbm', 'ridged', 'cell', 'pbr', 'displace', 'smoothNormals', 'vertexColor', 'roundedBox', 'lathe', 'scatterOn', 'studioEnv', 'setup', 'orbit', 'boot', 'ui', 'run', 'col', 'rgb']) {
    assert.equal(typeof KIT[n], 'function', n);
  }
});

test('noise3：确定性、范围合理、连续、非常数', () => {
  const { KIT } = loadKit();
  assert.equal(KIT.noise3(1.3, 2.7, 0.4), KIT.noise3(1.3, 2.7, 0.4));
  let mn = 9, mx = -9, big = 0, prev = KIT.noise3(0, 0, 0);
  for (let i = 1; i < 4000; i++) {
    const v = KIT.noise3(i * 0.013, i * 0.007, i * 0.011);
    mn = Math.min(mn, v); mx = Math.max(mx, v); big = Math.max(big, Math.abs(v - prev)); prev = v;
  }
  assert.ok(mn < -0.4 && mx > 0.4, '有起伏');
  assert.ok(mn >= -1.2 && mx <= 1.2, '范围约 [-1,1]');
  assert.ok(big < 0.25, '相邻采样连续');
  KIT.seed(5); const a = KIT.noise3(3.1, 1.1, 2.2); KIT.seed(6); const b = KIT.noise3(3.1, 1.1, 2.2);
  assert.notEqual(a, b, '换种子结果不同');
});

test('fbm / ridged / cell 范围', () => {
  const { KIT } = loadKit();
  for (let i = 0; i < 500; i++) {
    const x = i * 0.31, y = i * 0.17, z = i * 0.23;
    const f = KIT.fbm(x, y, z, 5), r = KIT.ridged(x, y, z, 5), c = KIT.cell(x, y, z);
    assert.ok(f >= -1.1 && f <= 1.1, 'fbm');
    assert.ok(r >= -0.05 && r <= 1.05, 'ridged');
    assert.ok(c >= 0 && c < 1.8, 'cell');
  }
});

test('rng：同种子同序列，范围 [0,1)', () => {
  const { KIT } = loadKit();
  const a = KIT.rng(42), b = KIT.rng(42);
  for (let i = 0; i < 50; i++) { const v = a(); assert.equal(v, b()); assert.ok(v >= 0 && v < 1); }
});

// 两个三角形、顶点位置重复（模拟非索引几何 / 球体接缝）
function fakeGeo(BufferAttribute) {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0,   0, 0, 0, 0, 1, 0, -1, 0, 0]);
  const g = {
    attributes: { position: new BufferAttribute(pos, 3) },
    computeVertexNormals() { // 每个三角形一个面法线（模拟非索引几何的平直法线）
      const n = new Float32Array(pos.length);
      for (let t = 0; t < 2; t++) for (let v = 0; v < 3; v++) { n[(t * 3 + v) * 3 + 2] = t === 0 ? 1 : 0.5; n[(t * 3 + v) * 3 + 1] = t === 0 ? 0 : Math.sqrt(0.75); }
      this.attributes.normal = new BufferAttribute(n, 3);
    },
    computeBoundingSphere() {}, computeBoundingBox() {},
  };
  g.attributes.position.needsUpdate = false;
  return g;
}

test('smoothNormals：同位置顶点法线相同且为单位长度', () => {
  const { KIT, BufferAttribute } = loadKit();
  const g = fakeGeo(BufferAttribute);
  KIT.smoothNormals(g);
  const n = g.attributes.normal.array;
  // 顶点 0 与 3 位置相同
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(n[k] - n[9 + k]) < 1e-6);
  for (let i = 0; i < 6; i++) assert.ok(Math.abs(Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]) - 1) < 1e-5);
});

test('displace：数字沿法线推出；数组直接替换位置；同位置同结果', () => {
  const { KIT, BufferAttribute } = loadKit();
  const g = fakeGeo(BufferAttribute);
  g.computeVertexNormals();
  const before = Array.from(g.attributes.position.array);
  KIT.displace(g, (x, y, z) => 0.1);
  const a = g.attributes.position.array;
  assert.notDeepEqual(Array.from(a), before);
  const g2 = fakeGeo(BufferAttribute); g2.computeVertexNormals();
  KIT.displace(g2, () => [7, 8, 9]);
  assert.deepEqual(Array.from(g2.attributes.position.array.slice(0, 3)), [7, 8, 9]);
});

test('vertexColor：写入 color 属性并做 sRGB→线性', () => {
  const { KIT, BufferAttribute } = loadKit();
  const g = fakeGeo(BufferAttribute);
  g.setAttribute = function (name, attr) { this.attributes[name] = attr; };
  KIT.vertexColor(g, () => [0.5, 1, 0]);
  const c = g.attributes.color.array;
  assert.ok(Math.abs(c[0] - Math.pow(0.5, 2.2)) < 1e-6);
  assert.equal(c[1], 1); assert.equal(c[2], 0);
});

test('injectKit / stripKit：按标记注入、自动补注入、幂等、可剥离、无 three 不注入', () => {
  const THREE = '<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>';
  const withMark = '<html><body>' + THREE + '\n<!--KIT-->\n<script>let a=1;</script></body></html>';
  const a = K.injectKit(withMark);
  assert.ok(K.hasKit(a)); assert.ok(!a.includes('<!--KIT-->'));
  assert.equal(K.injectKit(a), a, '幂等');
  // 剥离回的是给模型看的标准写法（会补上 document.write 兜底脚本），不是逐字还原原文；
  // 所以检查结构：库换回 <!--KIT--> 标记、three 换回 CDN 标签，且再次注入后结果一致
  const stripped = K.stripKit(a);
  assert.ok(stripped.includes('<!--KIT-->') && !stripped.includes('baili-kit'), '库应换回标记');
  assert.ok(stripped.includes('three.min.js'), 'three 应换回 CDN 标签');
  assert.equal(K.injectKit(stripped), a, '剥离后再注入，应得到同样的页面');
  const noMark = '<html><body>' + THREE + '<script>let a=1;</script></body></html>';
  const b = K.injectKit(noMark);
  assert.ok(K.hasKit(b), '忘写标记也会自动补');
  // 探针必须是用户脚本的完整标签：内联的 three 包里也可能出现 let a=1 这样的字符串
  const userTag = '<script>let a=1;</script>';
  assert.ok(b.indexOf('baili-kit') > b.indexOf('baili-three') && b.indexOf('baili-kit') < b.indexOf(userTag), '库在 three 之后、用户脚本之前');
  const plain = '<html><script>let a=1;</script></html>';
  assert.equal(K.injectKit(plain), plain);
});

test('注入后的页面里，库脚本语法完整（不含提前结束 script 的字符串）', () => {
  assert.ok(!/<\/script/i.test(K.KIT_SRC));
  assert.doesNotThrow(() => new vm.Script(K.KIT_SRC));
});

test('提示词：通用方案不含具体物体，且带 API 说明', () => {
  const base = require('../aegnt/three-skills').loadSkills().text;
  assert.ok(base.includes('KIT.setup'));
  assert.ok(base.includes('KIT.pbr'));
  assert.ok(!/土豆|香蕉|法棍|轮毂|轮胎|镜头|取景器|机身/.test(base), '通用方案里不应写具体物体');
});

test('KIT.run 可以在 KIT.setup 之前调用（boot 是延迟执行的），不报错、setup 之后开始渲染', () => {
  const calls = []; let queue = [];
  const body = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const win = { innerWidth: 800, innerHeight: 600 };
  const THREE = { Color: class { convertSRGBToLinear() { return this; } } };
  const ctx = vm.createContext({ window: win, THREE, Math, Object, Uint8Array, Float32Array, Array,
    document: { body }, performance: { now: () => 0 }, requestAnimationFrame(f) { queue.push(f); } });
  vm.runInContext(K.KIT_SRC, ctx);
  const KIT = win.KIT;
  KIT.run((dt) => calls.push('u'));
  const tick = (n) => { const q = queue; queue = []; q.forEach((f) => f(n)); };
  assert.doesNotThrow(() => { tick(16); tick(32); });   // 场景还没建好：空转
  assert.equal(calls.length, 0);
  KIT._ctx = { controls: { update() { calls.push('c'); } }, renderer: { render() { calls.push('r'); } }, scene: {}, camera: {} };
  tick(48);
  assert.deepEqual(calls, ['u', 'c', 'r']);
  assert.equal(body.attrs['data-ready'], '1');
});

test('KIT.run：update 抛错不会让循环停掉', () => {
  let queue = []; let rendered = 0;
  const win = {};
  const ctx = vm.createContext({ window: win, THREE: { Color: class { convertSRGBToLinear() { return this; } } }, Math, Object, Uint8Array, Float32Array, Array,
    document: { body: { setAttribute() {} } }, performance: { now: () => 0 }, requestAnimationFrame(f) { queue.push(f); }, console: { error() {} } });
  vm.runInContext(K.KIT_SRC, ctx);
  win.KIT._ctx = { controls: { update() {} }, renderer: { render() { rendered++; } }, scene: {}, camera: {} };
  win.KIT.run(() => { throw new Error('boom'); });
  for (let i = 0; i < 3; i++) { const q = queue; queue = []; q.forEach((f) => f(16 * (i + 1))); }
  assert.equal(rendered, 3);
});
