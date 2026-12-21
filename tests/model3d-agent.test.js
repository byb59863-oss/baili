'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../aegnt/aegnt-agent');

const potato = {
  title: '生土豆',
  body: { axes: [1.3, 1, 1.05], noise: { low: 0.08, mid: 0.02 }, pits: { count: 12, radius: 0.04, depth: 0.012 }, color: { base: '#c9a66b', spot: '#6b4b2c', pit: '#4a3520' }, roughness: 0.85 },
};

test('build_3d_model：规格不合格 → 不保存页面，返回具体数值让模型修正', async () => {
  const state = { artifacts: [] };
  const bad = { title: 'x', body: { axes: [1.3, 1, 1.05], pits: { count: 12, radius: 0.04, depth: 0.04 } } };
  const r = JSON.parse(await agent.build3dModelTool({}, 'm', bad, '3d土豆', state));
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((x) => /depth 0\.04 超过上限 0\.015/.test(x)));
  assert.equal(state.artifacts.length, 0, '不合格的规格绝不能保存');
  assert.equal(state.build3dFails, 1);
});

test('build_3d_model：合法规格（浏览器不可用时按未验收处理）→ 保存为 html 产物', async () => {
  const state = { artifacts: [] };
  const r = JSON.parse(await agent.build3dModelTool({}, 'm', potato, '3d土豆', state));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(state.artifacts.length, 1);
  assert.equal(state.artifacts[0].type, 'html');
  assert.match(state.artifacts[0].filename, /^model-3d\.html$/);
  assert.ok(state.artifacts[0].content.includes('KIT.boot('));
  assert.equal(state.build3dFails, 0);
});

test('build_3d_model：连续 2 次不通过后停止，要求模型如实告诉用户', async () => {
  const state = { artifacts: [] };
  const bad = { title: 'x' };
  for (let i = 0; i < 2; i++) await agent.build3dModelTool({}, 'm', bad, '3d', state);
  const r = JSON.parse(await agent.build3dModelTool({}, 'm', potato, '3d', state));
  assert.equal(r.ok, false);
  assert.match(r.note, /不要再调用 build_3d_model/);
  assert.equal(state.artifacts.length, 0);
});

test('build_3d_model：连续 2 次不通过 → 标记放弃，之后不再强制、不再提供本工具，手写网页工具回来', async () => {
  const state = { artifacts: [] };
  for (let i = 0; i < 3; i++) await agent.build3dModelTool({}, 'm', { title: 'x' }, '做一个3D香蕉网页，导出glb', state);
  assert.equal(state.spec3dGiveUp, true);
  const names = (list) => list.map((t) => t.function && t.function.name);
  const deps = { aegntToolSnapshot: () => [{ name: 'generate_html_page', status: 'ready', title: '', description: '', inputs: [] }], MODELS: {} };
  const before = agent.buildTools(deps, '做一个3D香蕉网页，导出glb', [], new Set(), { spec3dGiveUp: false });
  const after = agent.buildTools(deps, '做一个3D香蕉网页，导出glb', [], new Set(), { spec3dGiveUp: true });
  assert.ok(names(before).includes('build_3d_model'), '放弃前提供规格工具');
  assert.ok(!names(after).includes('build_3d_model'), '放弃后不再提供规格工具');
  assert.ok(!names(before).includes('generate_html_page'), '放弃前强制走规格：手写网页工具被隐藏');
  assert.ok(names(after).includes('generate_html_page'), '放弃后手写网页工具回来');
});

test('默认 3D 请求直接写 three.js（提供网页工具、不提供规格工具）；明确要 glb 才提供规格工具', () => {
  const deps = { aegntToolSnapshot: () => [{ name: 'generate_html_page', status: 'ready', title: '', description: '', inputs: [] }], MODELS: {} };
  const names = (list) => list.map((t) => t.function && t.function.name);
  const plain = agent.buildTools(deps, '做一个3D高级汽车轮毂展示网页，细节拉满', [], new Set(), { spec3dGiveUp: false });
  const glb = agent.buildTools(deps, '做一个3D高级汽车轮毂展示网页，导出 glb 文件', [], new Set(), { spec3dGiveUp: false });
  assert.ok(names(plain).includes('generate_html_page'), '默认：网页工具可用');
  assert.ok(!names(plain).includes('build_3d_model'), '默认：不提供规格工具');
  assert.ok(names(glb).includes('build_3d_model'), '要 glb：提供规格工具');
  assert.ok(!names(glb).includes('generate_html_page'), '要 glb：规格路线隐藏手写网页工具');
});
