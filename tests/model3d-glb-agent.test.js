'use strict';
// P1-6：build_3d_model 的 export_glb → 文件库 → 文件附件（需要 axios：和其他 agent 测试一样依赖完整依赖）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const agent = require('../aegnt/aegnt-agent');
const G = require('../aegnt/glb-export');

const potato = {
  title: '生土豆',
  body: { axes: [1.3, 1, 1.05], noise: { low: 0.08, mid: 0.02 }, pits: { count: 12, radius: 0.04, depth: 0.012 }, color: { base: '#c9a66b', spot: '#6b4b2c', pit: '#4a3520' }, roughness: 0.85 },
};

test('export_glb：存进文件库（带真实 glb 内容），挂成 file 产物，网页照常交付', async () => {
  let saved = null;
  const deps = { fileLibSave: async (owner, name, p) => { saved = { owner, name, bytes: fs.readFileSync(p) }; return { id: 'f123', tier: 'page' }; } };
  const state = { artifacts: [], owner: 'u1' };
  const r = JSON.parse(await agent.build3dModelTool(deps, 'm', Object.assign({ export_glb: true }, potato), '3d土豆', state));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.glb.ok, true);
  assert.equal(saved.owner, 'u1');
  assert.match(saved.name, /-3d\.glb$/);
  assert.doesNotThrow(() => G.readGlb(saved.bytes));
  const file = state.artifacts.find((a) => a.type === 'file');
  assert.ok(file && file.url === '/api/wenjian/file?id=f123&dl=1', JSON.stringify(file));
  assert.ok(state.artifacts.some((a) => a.type === 'html'), '网页仍然保存');
});

test('export_glb：匿名用户导出失败只在结果里说明，网页照常交付', async () => {
  const deps = { fileLibSave: async () => { throw new Error('不应被调用'); } };
  const state = { artifacts: [], owner: 'anon' };
  const r = JSON.parse(await agent.build3dModelTool(deps, 'm', Object.assign({ export_glb: true }, potato), '3d土豆', state));
  assert.equal(r.ok, true);
  assert.equal(r.glb.ok, false);
  assert.match(r.note, /glb 导出没有成功/);
  assert.equal(state.artifacts.filter((a) => a.type === 'file').length, 0);
});

test('不传 export_glb：不导出、不调用文件库', async () => {
  const deps = { fileLibSave: async () => { throw new Error('不应被调用'); } };
  const state = { artifacts: [], owner: 'u1' };
  const r = JSON.parse(await agent.build3dModelTool(deps, 'm', potato, '3d土豆', state));
  assert.equal(r.ok, true);
  assert.equal(r.glb, undefined);
});
