'use strict';
// 聊天版权限控制台：查看卡片、改动、撤销、AI 提议需确认、接口鉴权
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-card-'));
const policy = require('../admin/policy');
policy.init(dir, { isDeveloper: (s) => s === 'dev' });
const mails = [], kicked = [], deleted = [];
const host = {
  listAccounts: async () => [{ sub: 'email_a', email: 'a@x.com', isDeveloper: false }, { sub: 'dev', email: 'd@x.com', isDeveloper: true }],
  kick: async (s) => { kicked.push(s); }, sendMail: async (m) => { mails.push(m); return { ok: true }; },
  deleteAccount: async (s) => { deleted.push(s); }, developerCookieSites: async () => [],
};
const app = require('../admin/console').create({ host });
const find = (c, label) => c.buttons.concat(...c.rows.map((r) => r.buttons || [])).find((b) => b.label === label);

test('所有查看卡片都能生成', async () => {
  for (const op of ['home', 'rules', 'accounts', 'history', 'reload']) assert.ok((await app.run({ op })).title);
  assert.equal((await app.run({ op: 'account', target: 'a@x.com' })).title, '账号详情');
});
test('封号 → 规则卡片带解除按钮 → 解除后恢复', async () => {
  const r = await app.run({ op: 'ban', target: 'A@x.com', notify: true, reason: '测试' });
  assert.equal(r.title, '已生效'); assert.equal(policy.isBanned('email_a'), true);
  assert.deepEqual(kicked, ['email_a']); assert.equal(mails.length, 1);
  await app.run(find(await app.run({ op: 'rules' }), '解除').act);
  assert.equal(policy.isBanned('email_a'), false);
});
test('修改限额记录改前改后，可撤销一次；后来又改过就拒绝撤销', async () => {
  const set = (limit) => app.run({ op: 'set_rule', effect: 'limit', resource: 'chat', limit: String(limit), period: 'day', targets: '' });
  const first = await set(10);
  const second = await set(50);
  assert.match(second.rows[0].before, /10/);
  await assert.rejects(() => app.run(find(first, '撤销').act), /又改过/);
  const undo = find(second, '撤销').act;
  await app.run(undo);
  assert.equal(policy.listRules()[0].limit, 10);
  await assert.rejects(() => app.run(undo), /撤销过/);
  const h = await app.run({ op: 'history' });
  assert.ok(h.rows.length >= 3);
});
test('开发者不能被封；空上限被拒', async () => {
  await assert.rejects(() => app.run({ op: 'ban', target: 'd@x.com' }), /开发者/);
  await assert.rejects(() => app.run({ op: 'limit', target: 'a@x.com', limit: '' }), /上限/);
});
test('AI 提议：确认前不生效，确认只能用一次', async () => {
  const c = await app.propose({ op: 'ban', target: 'a@x.com' });
  assert.equal(policy.isBanned('email_a'), false);
  const act = find(c, '确认执行').act;
  await app.run(act);
  assert.equal(policy.isBanned('email_a'), true);
  await assert.rejects(() => app.run(act), /过期|执行过/);
});
test('删号要输对邮箱', async () => {
  await assert.rejects(() => app.run({ op: 'delete', target: 'a@x.com', typed: 'x', confirmed: true }), /不一致/);
  assert.equal(deleted.length, 0);
  await app.run({ op: 'delete', target: 'a@x.com', typed: 'a@x.com' });
  assert.deepEqual(deleted, ['email_a']);
});
test('接口：非开发者 404，没带自定义头 403', async () => {
  const call = async (developer, headers) => {
    let code; const res = { writeHead: (c) => { code = c; }, end: () => {} };
    await app.handle({ url: '/api/console', method: 'POST', headers }, res, { developer, readBody: async () => ({ op: 'home' }) });
    return code;
  };
  assert.equal(await call(false, { 'x-baili-console': '1' }), 404);
  assert.equal(await call(true, {}), 403);
  assert.equal(await call(true, { 'x-baili-console': '1' }), 200);
  assert.equal(await app.handle({ url: '/admin' }, {}, {}), false);
});
