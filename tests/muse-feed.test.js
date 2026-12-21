'use strict';
// 对话里的后台任务：只送「从对话派出来」的任务；结果只送一次；别人的看不到；等确认的任务会通知
let DatabaseSync = null; try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { /* 老版本 Node 没有就跳过 */ }
const test = require('node:test');
const assert = require('node:assert');
const storeLib = require('../task/store');
const { createEngine } = require('../task/engine');

function fakePool() {
  const db = new DatabaseSync(':memory:');
  return { async query(sql, args = []) {
    if (/^\s*CREATE/.test(sql)) { db.exec(sql.replace(/ENGINE=.*$/s, '').replace(/,\s*KEY \w+\s*\([^)]*\)/g, '').replace('BIGINT AUTO_INCREMENT PRIMARY KEY', 'INTEGER PRIMARY KEY AUTOINCREMENT')); return [[]]; }
    const st = db.prepare(sql);
    if (/^\s*SELECT/.test(sql)) return [st.all(...args).map((r) => ({ ...r }))];
    return [{ affectedRows: Number(st.run(...args).changes) }];
  } };
}
const T = (name, fn) => test(name, { skip: !DatabaseSync }, fn);
const PLAN = '[{"title":"收集资料"},{"title":"发布到网站","external":true}]';
function setup(model, opts = {}) {
  const store = storeLib.create({ getPool: () => fakePool0 });
  const fakePool0 = fakePool();
  const prompts = [];
  const engine = createEngine(Object.assign({ store, runModel: async (task, o) => { prompts.push(o.prompt); return model(o, task); } }, opts));
  const drain = async () => { for (let i = 0; i < 6; i++) { await engine.tick(); await engine.idle(); } };
  return { engine, store, prompts, drain };
}
const ok = async (o) => (o.noTools ? { text: '[{"title":"做页面"}]' } : { text: '页面做好了【步骤完成】', atts: [{ kind: 'page', name: 'a.html', url: '/p/a', previewUrl: '/p/a' }] });

T('从对话派出的任务：做完后出现在 feed，通知一次后不再出现；老任务（没有 conv）不送', async () => {
  const { engine, drain } = setup(ok);
  const id = await engine.create('u1', { prompt: '做页面', conv: 'c1' }, '{}', 'h');
  await engine.create('u1', { prompt: '老任务' }, '{}', 'h');
  let f = await engine.feed('u1');
  assert.equal(f.active.length, 1); assert.equal(f.active[0].conv, 'c1'); assert.equal(f.notices.length, 0);
  await drain();
  f = await engine.feed('u1');
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].id, id); assert.equal(f.notices[0].status, 'done');
  assert.equal(f.notices[0].deliver.atts[0].previewUrl, '/p/a');
  assert.equal(f.active.length, 0);
  assert.deepEqual(await engine.markNotified('u1', [id]), [id]);
  f = await engine.feed('u1');
  assert.equal(f.notices.length, 0);
});

T('别人的任务看不到，也不能替别人标记已通知', async () => {
  const { engine, drain } = setup(ok);
  const id = await engine.create('u1', { prompt: '做页面', conv: 'c1' }, '{}', 'h');
  await drain();
  assert.equal((await engine.feed('u2')).notices.length, 0);
  assert.deepEqual(await engine.markNotified('u2', [id]), []);
  assert.equal((await engine.feed('u1')).notices.length, 1);
});

T('执行员缺用户决定停下来等确认：feed 里是一条待确认通知；通知后同意，继续做完又通知一次', async () => {
  let calls = 0;
  const model = async (o) => (o.noTools ? { text: PLAN } : (++calls === 1 ? { text: '发布到网站前需要你定一下【需要确认：发布到网站吗】' } : { text: '好了【步骤完成】' }));
  const { engine, drain } = setup(model);
  const id = await engine.create('u1', { prompt: '写周报并发布', conv: 'c1' }, '{}', 'h');
  await drain();
  let f = await engine.feed('u1');
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].status, 'confirm'); assert.match(f.notices[0].memo, /发布/);
  await engine.markNotified('u1', [id]);
  assert.equal((await engine.feed('u1')).notices.length, 0);
  await new Promise((r) => setTimeout(r, 5));   // updated_at 要比 notified_at 晚
  await engine.action('u1', id, 'approve'); await drain();
  f = await engine.feed('u1');
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].status, 'done');
});

T('chatBrief：给对话员的清单，包含还在动的和最近结束的', async () => {
  const { engine, drain } = setup(ok);
  await engine.create('u1', { prompt: '做页面', conv: 'c1' }, '{}', 'h');
  let b = await engine.chatBrief('u1', 'c1');
  assert.equal(b.length, 1); assert.ok(['queued', 'running'].includes(b[0].status));
  await drain();
  b = await engine.chatBrief('u1', 'c1');
  assert.equal(b[0].status, 'done');
  assert.equal((await engine.chatBrief('u2', 'c1')).length, 0);
});

T('没有浏览器接管入口时，给执行员的提示里明说不要 handoff', async () => {
  const { engine, prompts, drain } = setup(ok, { allowHandoff: false });
  await engine.create('u1', { prompt: '做页面', conv: 'c1' }, '{}', 'h');
  await drain();
  assert.ok(prompts.some((p) => /没有浏览器接管入口/.test(p)));
  const on = setup(ok, { allowHandoff: true });
  await on.engine.create('u1', { prompt: '做页面', conv: 'c1' }, '{}', 'h');
  await on.drain();
  assert.ok(!on.prompts.some((p) => /没有浏览器接管入口/.test(p)));
});

T('内部自测任务全链路隔离：不进任务列表、pulse、feed、chatBrief 或通知', async () => {
  const { engine } = setup(ok);
  const internalId = await engine.create('u1', { prompt: '续跑自测暂停了', conv: 'c1', internal: true }, '{}', 'h');
  const userId = await engine.create('u1', { prompt: '用户真实网页任务', conv: 'c1' }, '{}', 'h');
  assert.deepEqual((await engine.list('u1')).map((t) => t.id), [userId]);
  assert.deepEqual((await engine.chatBrief('u1', 'c1')).map((t) => t.id), [userId]);
  assert.ok(!(await engine.pulse('u1')).some((t) => t.id === internalId));
  const f = await engine.feed('u1');
  assert.ok(!f.active.some((t) => t.id === internalId));
  assert.ok(!f.notices.some((t) => t.id === internalId));
  assert.deepEqual(await engine.markNotified('u1', [internalId]), []);
});

T('聊天上下文只带当前 conv 的活跃/近期任务，旧 paused 仍留在用户任务页', async () => {
  const { engine } = setup(ok);
  const paused = await engine.create('u1', { prompt: '旧对话暂停任务', conv: 'old-conv' }, '{}', 'h');
  const sameConv = await engine.create('u1', { prompt: '当前对话任务', conv: 'current-conv' }, '{}', 'h');
  await engine.action('u1', paused, 'pause');
  assert.deepEqual((await engine.chatBrief('u1', 'current-conv')).map((t) => t.id), [sameConv]);
  assert.ok((await engine.list('u1')).some((t) => t.id === paused));
  assert.deepEqual(await engine.chatBrief('u1', ''), [], '无 conv 不猜测其它对话的任务');
});
