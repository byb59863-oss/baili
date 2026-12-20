'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../account/apirelay');
const adminStore = require('../admin/store');
const tool = require('../aegnt/aegnt-api-settings');
const consoleOps = require('../aegnt/aegnt-console-ops');

const mem = new Map(), audits = [];
adminStore.audit = (e) => { audits.push(e); };   // 不往磁盘写记录
R.init({ store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => mem.set(k, JSON.stringify(v)) }, isDevEmail: (e) => e === 'dev@x', isBanned: () => false, readBody: async () => ({}), upstream: () => ({}) });
const dev = { developer: true };
const call = async (args, state) => JSON.parse(await tool.run(args, state || dev));

test('工具参数的 type 全是单个字符串（Kimi / Gemini 不接受数组 type）', () => {
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if ('type' in node && typeof node.type !== 'string') assert.fail(path + '.type 不是字符串：' + JSON.stringify(node.type));
    for (const [k, v] of Object.entries(node.properties || {})) walk(v, path + '.' + k);
    if (node.items) walk(node.items, path + '[]');
  };
  for (const t of [tool, consoleOps]) { const f = t.getFunctionDef().function; walk(f.parameters, f.name); }
});

test('数字写法：300万 / 3m / 1.5亿 / 带逗号', () => {
  const p = tool.parseNum;
  assert.equal(p('300万'), 3000000); assert.equal(p('3m'), 3000000); assert.equal(p('1.5亿'), 150000000);
  assert.equal(p('3,000,000'), 3000000); assert.equal(p(2000000), 2000000); assert.equal(p('2000 tokens'), 2000);
  assert.ok(Number.isNaN(p('很多'))); assert.ok(Number.isNaN(p('-5'))); assert.ok(Number.isNaN(p('0.5'))); assert.ok(Number.isNaN(p('')));
});

test('只有开发者能用', async () => {
  assert.equal((await call({ action: 'get' }, { developer: false })).ok, false);
  assert.equal((await call({ action: 'nope' })).ok, false);
});

test('get：设置 + 今天全站已用 + 账号数', async () => {
  const r = await call({ action: 'get' });
  assert.equal(r.ok, true);
  assert.match(r.summary, /每天免费 token：2000000（200万）/);
  assert.match(r.summary, /签到赠送 token：3000000（300万）/);
  assert.match(r.summary, /有记录的账号 0 个/);
});

test('set：认「300万」，返回改前 → 改后，写进改动记录；写错的数字一项都不改', async () => {
  audits.length = 0;
  const r = await call({ action: 'set', daily: '300万', paused: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.changed, ['daily：2000000（200万） → 3000000（300万）', 'paused：false → true']);
  assert.match(r.summary, /暂停申请：是/);
  assert.equal(audits.length, 1); assert.equal(audits[0].type, 'change'); assert.equal(audits[0].rows.length, 2);
  const same = await call({ action: 'set', daily: 3000000 });   // 本来就是这个值
  assert.equal(same.ok, true); assert.deepEqual(same.changed, []); assert.equal(audits.length, 1);   // 没变化不记
  const bad = await call({ action: 'set', daily: '很多', bonus: '500万' });
  assert.equal(bad.ok, false); assert.match(bad.error, /没有改任何东西/);
  assert.equal(JSON.parse(mem.get('relay')).settings.bonus, 3000000);   // bonus 也没被改
  await call({ action: 'set', paused: false });
});

test('账号：user_get / user_daily / user_disable', async () => {
  const http = require('http');
  const srv = http.createServer((req, res) => R.handleApi(req, res, { sub: 'u1', email: 'u1@x.com' }, false));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const r0 = await fetch('http://127.0.0.1:' + srv.address().port + '/api/quota/me'); assert.equal(r0.status, 200);
  srv.close();

  const g = await call({ action: 'user_get', target: 'U1@x.com' });
  assert.equal(g.ok, true); assert.match(g.summary, /u1@x\.com：今天已用 0/); assert.match(g.summary, /单独额度：跟随全站/);
  assert.equal((await call({ action: 'user_get', target: 'nobody@x.com' })).ok, false);
  assert.equal((await call({ action: 'user_get' })).ok, false);

  const d = await call({ action: 'user_daily', target: 'u1@x.com', value: '500万' });
  assert.equal(d.ok, true); assert.equal(d.before, '每天免费：跟随全站'); assert.match(d.now, /单独额度：5000000（500万）/);
  const bad = await call({ action: 'user_daily', target: 'u1@x.com', value: 'abc' });
  assert.equal(bad.ok, false); assert.match((await call({ action: 'user_get', target: 'u1@x.com' })).summary, /5000000/);
  const back = await call({ action: 'user_daily', target: 'u1@x.com' });   // 留空 = 跟随全站
  assert.match(back.now, /单独额度：跟随全站/);

  const off = await call({ action: 'user_disable', target: 'u1@x.com' });
  assert.equal(off.ok, true); assert.match(off.now, /额度已被停用/);
  assert.match((await call({ action: 'get' })).summary, /被停用 1 个/);
  assert.match((await call({ action: 'user_enable', target: 'u1@x.com' })).now, /正常/);
});

test('作废 Key 必须 confirm=true', async () => {
  const no = await call({ action: 'user_revoke_key', target: 'u1@x.com' });
  assert.equal(no.ok, false); assert.match(no.error, /confirm=true/);
  assert.equal((await call({ action: 'user_revoke_key', target: 'u1@x.com', confirm: true })).ok, true);
});
