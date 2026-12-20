'use strict';
const assert = require('assert');
const bridge = require('../admin/bridge');
const ops = require('../aegnt/aegnt-console-ops');
(async () => {
  const state = { developer: true, artifacts: [] };
  assert.equal(JSON.parse(await ops.run({ action: 'rules' }, { developer: false, artifacts: [] })).ok, false);
  assert.equal(JSON.parse(await ops.run({ action: 'rules' }, state)).ok, false);   // 未就绪
  const calls = [];
  bridge.set({ run: async (b) => { calls.push(['run', b.op]); return { title: 'r' }; }, propose: async (b) => { calls.push(['propose', b.op]); return { title: 'p' }; } });
  await ops.run({ action: 'rules' }, state);
  await ops.run({ action: 'ban', target: 'u@x.com' }, state);
  assert.deepEqual(calls, [['run', 'rules'], ['propose', 'ban']]);   // 改动只能走待确认
  assert.deepEqual(state.artifacts.map((a) => a.type), ['perm_card', 'perm_card']);
  assert.equal(JSON.parse(await ops.run({ action: 'confirm' }, state)).ok, false);   // AI 不能自己确认
  console.log('console_ops tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
