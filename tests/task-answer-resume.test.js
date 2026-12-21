'use strict';
// 2026-12-21 结账地址事故回归：执行员卡点提问 → 停在 confirm（不原地重试）→
// 用户答复经 amend 写进任务说明 → 续跑执行员上下文含答复；同因无新信息不重试；
// 任务上下文不混入系统注入/任务汇报。
const test = require('node:test');
const assert = require('node:assert');
let DatabaseSync = null; try { ({ DatabaseSync} = require('node:sqlite'));} catch (_) {}
const storeLib = require('../task/store');
const { createEngine} = require('../task/engine');
const frontAgent = require('../chat/front-agent');

function fakePool() {
const db = new DatabaseSync(':memory:');
return { async query(sql, args = []) {
if (/^\s*CREATE/.test(sql)) { db.exec(sql.replace(/ENGINE=.*$/s, '').replace(/,\s*KEY \w+\s*\([^)]*\)/g, '').replace('BIGINT AUTO_INCREMENT PRIMARY KEY', 'INTEGER PRIMARY KEY AUTOINCREMENT')); return [[]];}
const st = db.prepare(sql);
if (/^\s*SELECT/.test(sql)) return [st.all(...args).map((r) => ({...r}))];
return [{ affectedRows: Number(st.run(...args).changes)}];
},
async getConnection() { const self = this; return { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, query: (sql, a) => self.query(sql, a)};}};
}
function setup(model) {
const pool = fakePool(); const store = storeLib.create({ getPool: () => pool });
const prompts = [];
const clock = { t: Date.now() };
const engine = createEngine({ store, now: () => clock.t, runModel: async (task, o) => { prompts.push(o.prompt); return model(o, task, prompts);}});
const drain = async () => { for (let i = 0; i < 6; i++) { await engine.tick(); await engine.idle();}};
return { store, engine, prompts, drain, clock };
}
const T = (name, fn) => test(name, { skip:!DatabaseSync}, fn);

T('卡点提问停在 confirm，用户答复 amend 后执行员上下文含答复并完成', async () => {
let calls = 0;
const x = setup(async () => {
calls++;
if (calls === 1) return { text: '页面要填收货城市，我不知道填哪个\u3010需要确认：收货城市填哪个\u3011', tokens: { in: 100, out: 10}};
return { text: '已按答复填好\u3010步骤完成\u3011', tokens: { in: 100, out: 10}};
});
const id = await x.engine.create('a', { prompt: '在示例站填收货信息'}, '{}', 'h');
await x.drain();
let d = await x.engine.detail('a', id);
assert.equal(d.status, 'confirm', '缺用户决定时停靠等答复，不原地重试');
assert.equal(calls, 1, '只跑一次就停，不烧重试');
await x.engine.amend('a', id, { note: '收货城市填大理'}, '{}', 'h');
await x.drain();
d = await x.engine.detail('a', id);
assert.equal(d.status, 'done');
assert.match(x.prompts[1], /收货城市填大理/, '续跑执行员上下文必须含用户答复');
});

T('failed 任务也能 amend 带答复续跑', async () => {
let calls = 0;
const x = setup(async () => {
calls++;
if (calls <= 2) return { text: '做不到\u3010无法完成：缺少目标城市\u3011', tokens: { in: 100, out: 10}};
return { text: '好了\u3010步骤完成\u3011', tokens: { in: 100, out: 10}};
});
const id = await x.engine.create('a', { prompt: '填收货信息'}, '{}', 'h');
await x.drain(); x.clock.t += 6000; await x.drain();
let d = await x.engine.detail('a', id);
assert.equal(d.status, 'failed', '同一卡点无新信息第二次就停，不重试第三次');
assert.equal(calls, 2);
await x.engine.amend('a', id, { note: '城市填大理'}, '{}', 'h');
await x.drain();
d = await x.engine.detail('a', id);
assert.equal(d.status, 'done');
assert.match(x.prompts[2], /城市填大理/);
});

T('withContext 不混入系统注入和任务汇报', () => {
const out = frontAgent.withContext('任务说明', [
{ role: 'user', content: '下载这个视频 https://example.com/v\n\n'},
{ role: 'assistant', content: '旧任务汇报内容', taskReport: true},
{ role: 'user', content: '打开GPT输入卡号'},
]);
assert.doesNotMatch(out, /系统已执行视频下载/);
assert.doesNotMatch(out, /旧任务汇报内容/);
assert.match(out, /打开GPT输入卡号/);
});
