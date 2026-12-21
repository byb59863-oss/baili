'use strict';
// [P3] buildTools 缓存测试：附件 / deps 能力 / 工具增删 / 成功率档位 / 浅拷贝
const test = require('node:test');
const assert = require('node:assert');
const agent = require('../aegnt/aegnt-agent');

function mkDeps(extra, snapRef) {
  const snap = snapRef || { list: [] };
  return Object.assign({ aegntToolSnapshot: () => snap.list }, extra || {});
}
const names = (tools) => tools.map((t) => t.function.name);
const meta = (name, over) => Object.assign({ name, title: name, description: 'd-' + name, status: 'ready', inputs: [], successCount: 0, failCount: 0 }, over || {});

test.beforeEach(() => agent.invalidateToolCache());

test('有/无附件：read_attachment 只在有附件时出现，且互不污染', () => {
  const deps = mkDeps();
  const a = agent.buildTools(deps, 'x', [], new Set());
  const b = agent.buildTools(deps, 'x', [{ name: 'a.js' }], new Set());
  const c = agent.buildTools(deps, 'x', [], new Set());
  assert.ok(!names(a).includes('read_attachment'));
  assert.ok(names(b).includes('read_attachment'));
  assert.ok(!names(c).includes('read_attachment'));
});

test('不同 deps 能力：聊天与 Agent 的 deps 不共用缓存', () => {
  const chat = mkDeps();
  const agentDeps = mkDeps({ webImageData: () => null });
  const t1 = agent.buildTools(chat, 'x', [], new Set());
  const t2 = agent.buildTools(agentDeps, 'x', [], new Set());
  assert.ok(!names(t1).includes('send_images'));
  assert.ok(names(t2).includes('send_images'));
  const t3 = agent.buildTools(chat, 'x', [], new Set());
  assert.ok(!names(t3).includes('send_images'));
});

test('工具新增后（即使没手动失效）列表也立刻包含新工具', () => {
  const snap = { list: [meta('t_one')] };
  const deps = mkDeps({}, snap);
  assert.ok(names(agent.buildTools(deps, 'x', [], new Set())).includes('t_one'));
  snap.list = [meta('t_one'), meta('t_two')];
  assert.ok(names(agent.buildTools(deps, 'x', [], new Set())).includes('t_two'));
});

test('工具描述变化 / 成功率档位变化：缓存失效，描述同步更新', () => {
  const snap = { list: [meta('t_one', { description: 'old' })] };
  const deps = mkDeps({}, snap);
  const d1 = agent.buildTools(deps, 'x', [], new Set()).find((t) => t.function.name === 't_one').function.description;
  assert.match(d1, /old/);
  snap.list = [meta('t_one', { description: 'new' })];
  const d2 = agent.buildTools(deps, 'x', [], new Set()).find((t) => t.function.name === 't_one').function.description;
  assert.match(d2, /new/);
  snap.list = [meta('t_one', { description: 'new', successCount: 1, failCount: 5 })];
  const d3 = agent.buildTools(deps, 'x', [], new Set()).find((t) => t.function.name === 't_one').function.description;
  assert.match(d3, /很低|偏低/);
});

test('成功率仅在档位变化时才换键：同档位内计数变化命中缓存', () => {
  const snap = { list: [meta('t_one', { successCount: 20, failCount: 0 })] };
  const deps = mkDeps({}, snap);
  const a = agent.buildTools(deps, 'x', [], new Set());
  snap.list = [meta('t_one', { successCount: 21, failCount: 0 })];
  const b = agent.buildTools(deps, 'x', [], new Set());
  assert.deepStrictEqual(a, b);
});

test('返回值是浅拷贝：外部 push 不污染缓存', () => {
  const deps = mkDeps();
  const a = agent.buildTools(deps, 'x', [], new Set());
  const n = a.length;
  a.push({ type: 'function', function: { name: 'polluter' } });
  const b = agent.buildTools(deps, 'x', [], new Set());
  assert.strictEqual(b.length, n);
  assert.ok(!names(b).includes('polluter'));
});

test('banned：被禁工具不出现，final_answer 永远保留', () => {
  const deps = mkDeps();
  const all = agent.buildTools(deps, 'x', [], new Set());
  const some = agent.buildTools(deps, 'x', [], new Set(['web_search', 'final_answer']));
  assert.ok(names(all).includes('web_search'));
  assert.ok(!names(some).includes('web_search'));
  assert.ok(names(some).includes('final_answer'));
});

test('invalidateToolCache 可重复调用且不抛错', () => {
  agent.invalidateToolCache(); agent.invalidateToolCache();
  assert.ok(agent.buildTools(mkDeps(), 'x', [], new Set()).length > 0);
});


test('开发者与普通用户的工具缓存隔离，普通用户拿不到 root / 手机工具', () => {
  const deps = mkDeps();
  const dev = agent.buildTools(deps, '查看手机短信', [], new Set(), { developer: true });
  const user = agent.buildTools(deps, '查看手机短信', [], new Set(), { developer: false });
  assert.ok(names(dev).includes('server_ops'));
  assert.ok(names(dev).includes('phone_control'));
  assert.ok(!names(user).includes('server_ops'));
  assert.ok(!names(user).includes('phone_control'));
});
