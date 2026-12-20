'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const M = require('../aegnt/model3d');
const K3 = require('../aegnt/three-kit');

const potato = {
  title: '生土豆',
  body: { axes: [1.3, 1, 1.05], noise: { low: 0.08, mid: 0.02 }, pits: { count: 12, radius: 0.04, depth: 0.012 }, color: { base: '#c9a66b', spot: '#6b4b2c', pit: '#4a3520' }, roughness: 0.85 },
  soil: { coverage: 0.3, color: '#4a3520' },
};
const camera = {
  title: '相机',
  parts: [
    { kind: 'roundedBox', size: [1.4, 0.8, 0.6], radius: 0.05, position: [0, 0, 0], color: '#2a2a2a', metalness: 0.2, roughness: 0.4 },
    { kind: 'cylinder', radius: 0.25, height: 0.3, position: [0, 0.1, 0.45], rotation: [1.5708, 0, 0], color: '#111111' },
  ],
};

test('校验：合法的土豆和相机规格通过', () => {
  assert.deepEqual(M.validateSpec(potato), { ok: true, issues: [] });
  assert.deepEqual(M.validateSpec(camera), { ok: true, issues: [] });
});

test('校验：芽眼太深 → 给出具体数值（陨石坑问题）', () => {
  const bad = { title: 'x', body: { axes: [1.3, 1, 1.05], pits: { count: 12, radius: 0.04, depth: 0.04 } } };
  const r = M.validateSpec(bad);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((x) => /depth 0\.04 超过上限 0\.015/.test(x)), r.issues.join(' | '));
});

test('校验：长短轴比超限、颜色格式错误、圆角超出最短边一半 都会报具体数字', () => {
  const r = M.validateSpec({ title: 'x', body: { axes: [3, 0.9, 1], color: { base: 'red' } }, parts: [{ kind: 'roundedBox', size: [1, 0.2, 1], radius: 0.5 }] });
  assert.ok(r.issues.some((x) => /长短轴比 3\.33 超过 3/.test(x)));
  assert.ok(r.issues.some((x) => /#rrggbb/.test(x)));
  assert.ok(r.issues.some((x) => /超过最短边一半 0\.100/.test(x)));
});

test('校验：没有任何形体、零件超过上限、未知 kind 都会拦住', () => {
  assert.equal(M.validateSpec({ title: 'x' }).ok, false);
  assert.ok(M.validateSpec({ title: 'x', parts: Array.from({ length: 41 }, () => ({ kind: 'sphere', radius: 0.5 })) }).issues.some((x) => /超过上限 40/.test(x)));
  assert.ok(M.validateSpec({ title: 'x', parts: [{ kind: 'helix' }] }).issues.some((x) => /kind 必须是/.test(x)));
});

test('编译：生成的页面脚本语法正确、通过 KIT 注入、不声明 const KIT', () => {
  for (const spec of [potato, camera]) {
    const html = K3.injectKit(M.compileSpec(spec));
    assert.ok(K3.hasKit(html), '必须能注入 KIT 库');
    assert.equal(/(?:const|let|var)\s+KIT\s*=/.test(K3.stripKit(html)), false, '不能声明 KIT');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const inline = scripts[scripts.length - 1];
    assert.doesNotThrow(() => new vm.Script(inline), '内联脚本必须能解析');
    assert.ok(html.includes('KIT.boot(') && html.includes('KIT.run('));
    assert.ok(html.includes('window.__MODEL_STATS__'), '必须把渲染统计写出来供验收读取');
  }
});

test('编译：标题里的 HTML 特殊字符被转义', () => {
  const html = M.compileSpec({ title: '<b>x</b>', body: potato.body });
  assert.ok(html.includes('<title>&lt;b&gt;x&lt;/b&gt;</title>'));
});

test('几何统计对照：没渲染出来、维度为 0、网格数不够、长短轴比偏差 都给出数字', () => {
  assert.ok(M.checkStats(potato, { triangles: 0, bbox: [1, 1, 1], meshes: 1 }).some((x) => /三角面数为 0/.test(x)));
  assert.ok(M.checkStats(potato, { triangles: 9, bbox: [0, 1, 1], meshes: 1 }).some((x) => /维度为 0/.test(x)));
  assert.ok(M.checkStats(camera, { triangles: 9, bbox: [1, 1, 1], meshes: 1 }).some((x) => /网格 1 个，规格里有 2 个/.test(x)));
  assert.ok(M.checkStats(potato, { triangles: 9, bbox: [2.6, 1, 1.05], meshes: 1 }).some((x) => /长短轴比 2\.60/.test(x)));
});

test('几何统计对照：读不到统计（null）时不误判；正常统计没有问题', () => {
  assert.deepEqual(M.checkStats(potato, null), []);
  assert.deepEqual(M.checkStats(potato, { triangles: 20000, bbox: [2.6, 2, 2.1], meshes: 1 }), []);
});

test('工具定义：名字正确，并把 JSON 规格写清楚', () => {
  const t = M.toolDef();
  assert.equal(t.function.name, 'build_3d_model');
  assert.match(t.function.description, /depth≤0\.015/);
  assert.deepEqual(t.function.parameters.required, ['title']);
});

test('isModelTask：做模型/物体才隐藏手写网页工具；游戏和网页保留', () => {
  assert.equal(M.isModelTask('使用three.js做一个3d土豆模型'), true);
  assert.equal(M.isModelTask('3D 相机，拆解展示'), true);
  assert.equal(M.isModelTask('做一个3D射击游戏网页'), false);
  assert.equal(M.isModelTask('做一个 three.js 的 3D 场景动画页面'), false);
});
