// Cookie 登录态 v2：同站多账号、旧数据迁移、自动建档、窗口绑定、解密失败保护、数据库保存
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function fresh() {
  delete require.cache[require.resolve('../aegnt/aegnt-cookies.js')];
  const C = require('../aegnt/aegnt-cookies.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  C.init(dir);
  return { C, dir };
}
const ck = (name, value, domain, extra) => Object.assign({ name, value, domain: domain || '.x.com', path: '/', secure: true, httpOnly: true, expirationDate: Math.floor(Date.now() / 1000) + 86400 * 30 }, extra || {});
const exp = (arr) => JSON.stringify(arr);

// 内存假数据库：只认 cookies 表用到的几条 SQL
function fakePool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, a = []) {
      if (/^CREATE/.test(sql)) return [[]];
      if (/^SELECT k, v/.test(sql)) return [[...rows].map(([k, r]) => ({ k, v: r.v }))];
      if (/^INSERT INTO/.test(sql)) { rows.set(a[0], { v: a[1], at: a[2] }); return [{}]; }
      if (/^DELETE FROM/.test(sql)) { rows.delete(a[0]); return [{}]; }
      throw new Error('假数据库不认识：' + sql);
    },
  };
}
// 假页面：Network.getAllCookies / setCookies / deleteCookies + localStorage
function fakePage(url, cookies, lsData) {
  const st = { cookies: cookies.slice(), set: [], ls: Object.assign({}, lsData || {}), onNew: [] };
  const cdp = {
    async send(m, p) {
      if (m === 'Network.getAllCookies') return { cookies: st.cookies.map((c) => Object.assign({ session: false }, c, { expires: c.expirationDate || c.expires || 0 })) };
      if (m === 'Network.setCookies') { st.set.push(...p.cookies); for (const c of p.cookies) st.cookies.push(Object.assign({}, c, { expires: c.expires })); return {}; }
      if (m === 'Network.deleteCookies') { st.cookies = st.cookies.filter((c) => !(c.name === p.name && c.domain === p.domain)); return {}; }
      return {};
    },
    async detach() {},
  };
  return {
    st, url: () => url, createCDPSession: async () => cdp,
    evaluate: async (fn) => { const s = String(fn); if (/localStorage.clear/.test(s)) { st.ls = {}; return; } return { origin: new URL(url).origin, items: Object.entries(st.ls) }; },
    evaluateOnNewDocument: async (fn, arg) => { st.onNew.push(arg); },
  };
}

test('旧版扁平 Cookie 自动迁移成「账号1」，id 稳定', () => {
  const { C } = fresh();
  // 直接用旧格式写一份密文：用 importText 不行（它写新格式），所以走 _test.migrateV1
  const st = C._test.migrateV1([ck('auth_token', 't1'), ck('ct0', 'c1', '.x.com'), ck('SID', 's', '.google.com')]);
  assert.strictEqual(st.profiles.length, 2);
  assert.ok(st.profiles.every((p) => p.label === '账号1'));
  const again = C._test.migrateV1([ck('auth_token', 't1')]);
  assert.strictEqual(again.profiles[0].id, st.profiles.find((p) => p.group === 'x.com').id, '同一个网站迁移出来的 id 不变');
});

test('同一网站导入第二个账号不会覆盖第一个（有稳定身份 Cookie）', () => {
  const { C } = fresh();
  const r1 = C.importText('u1', exp([ck('auth_token', 'AAAA1111AAAA1111'), ck('twid', 'u%3D111')]));
  assert.strictEqual(r1.profiles[0].created, true);
  const r2 = C.importText('u1', exp([ck('auth_token', 'BBBB2222BBBB2222'), ck('twid', 'u%3D222')]));
  assert.strictEqual(r2.profiles[0].created, true, '身份不同 → 自动新建账号');
  const site = C.list('u1').find((s) => s.domain === 'x.com');
  assert.strictEqual(site.accounts.length, 2);
  assert.deepStrictEqual(site.accounts.map((a) => a.label), ['账号1', '账号2']);
  // 同一个账号再导入（令牌换了）→ 更新原账号，不新建
  const r3 = C.importText('u1', exp([ck('auth_token', 'CCCC3333CCCC3333'), ck('twid', 'u%3D111')]));
  assert.strictEqual(r3.profiles[0].created, false);
  assert.strictEqual(r3.profiles[0].id, r1.profiles[0].id);
  assert.strictEqual(C.list('u1')[0].accounts.length, 2);
});

test('没有身份 Cookie 时：默认合并进默认账号；指定新账号 / 指定名字才会新建', () => {
  const { C } = fresh();
  C.importText('u1', exp([ck('sessionid', 'S1S1S1S1S1S1S1S1', '.a.com')]));
  const r = C.importText('u1', exp([ck('sessionid', 'S2S2S2S2S2S2S2S2', '.a.com')]));
  assert.strictEqual(r.profiles[0].created, false);
  const n = C.importText('u1', exp([ck('sessionid', 'S3S3S3S3S3S3S3S3', '.a.com')]), '', { newAccount: true, label: '工作号' });
  assert.strictEqual(n.profiles[0].label, '工作号');
  const byName = C.importText('u1', exp([ck('sessionid', 'S4S4S4S4S4S4S4S4', '.a.com')]), '', { account: '工作号' });
  assert.strictEqual(byName.profiles[0].id, n.profiles[0].id);
  assert.strictEqual(C.list('u1')[0].accounts.length, 2);
});

test('list 永远不返回 Cookie 值；用户之间隔离', () => {
  const { C } = fresh();
  C.importText('u1', exp([ck('auth_token', 'SECRETSECRETSECRET'), ck('twid', 'u%3D1')]));
  assert.ok(!JSON.stringify(C.list('u1')).includes('SECRETSECRET'));
  assert.strictEqual(C.list('u2').length, 0);
  assert.strictEqual(C.cookiesFor('u2').length, 0);
});

test('plan：窗口绑定的账号 > 默认；new = 不载入；失效账号跳过', () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const b = C.importText('u1', exp([ck('auth_token', 'BBBBBBBBBBBBBBBB'), ck('twid', 'u%3D2')])).profiles[0];
  const val = (pl) => (pl.cookies.find((c) => c.name === 'auth_token') || {}).value;
  assert.strictEqual(val(C.plan('u1', {})), 'AAAAAAAAAAAAAAAA', '默认是第一个');
  assert.strictEqual(val(C.plan('u1', { 'x.com': b.id })), 'BBBBBBBBBBBBBBBB');
  assert.strictEqual(val(C.plan('u1', { 'x.com': 'new' })), undefined);
  C.updateAccount('u1', b.id, { makeDefault: true });
  assert.strictEqual(val(C.plan('u1', {})), 'BBBBBBBBBBBBBBBB');
  C.markStale('u1', 'x.com', b.id);
  assert.strictEqual(val(C.plan('u1', { 'x.com': b.id })), 'AAAAAAAAAAAAAAAA', '失效的不载入，退回健康的账号');
  assert.ok(C.isStale('u1', 'x.com', b.id));
  C.clearStale('u1', 'x.com', b.id);
  assert.ok(!C.isStale('u1', 'x.com', b.id));
  void a;
});

test('改名 / 默认 / 删除单个账号；重名拒绝', () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const b = C.importText('u1', exp([ck('auth_token', 'BBBBBBBBBBBBBBBB'), ck('twid', 'u%3D2')])).profiles[0];
  C.updateAccount('u1', a.id, { label: '主号' });
  assert.throws(() => C.updateAccount('u1', b.id, { label: '主号' }), /已经有叫/);
  assert.ok(C.removeProfile('u1', a.id) > 0);
  const site = C.list('u1')[0];
  assert.strictEqual(site.accounts.length, 1);
  assert.ok(site.accounts[0].isDefault, '删掉默认后，剩下的自动成为默认');
  assert.ok(C.remove('u1', 'x.com') > 0);
  assert.strictEqual(C.list('u1').length, 0);
});

test('harvest：从没存过的网站，登录后自动建档（不用先导入，也不用交还）', async () => {
  const { C } = fresh();
  const page = fakePage('https://www.site.org/home', [ck('sessionid', 'LOGINLOGINLOGIN1', '.site.org'), ck('theme', 'dark', '.site.org')], { token: 'abc' });
  const bind = {};
  const r = await C.harvest(page, 'u1', { force: true, bind, key: 'w1' });
  assert.ok(r.ok && r.created.length === 1, JSON.stringify(r));
  const site = C.list('u1').find((s) => s.domain === 'site.org');
  assert.strictEqual(site.accounts[0].label, '账号1');
  assert.ok(site.accounts[0].hasStorage, 'localStorage 也存了');
  assert.strictEqual(bind['site.org'], site.accounts[0].id, '窗口自动绑定到新账号');
  // 下次新开窗口：自动载入
  const p2 = fakePage('about:blank', [], {});
  const inj = await C.injectPlan(p2, 'u1', {});
  assert.ok(inj.count >= 2);
  assert.strictEqual(p2.st.onNew.length, 1, 'localStorage 通过 evaluateOnNewDocument 恢复');
});

test('harvest：匿名游客（没有登录 Cookie）不建档；乱逛的网站不建档', async () => {
  const { C } = fresh();
  const page = fakePage('https://www.news.com/', [ck('_ga', 'GA1.2.123456789.1', '.news.com'), ck('theme', 'dark', '.news.com')], {});
  const r = await C.harvest(page, 'u1', { force: true, bind: {}, key: 'w1' });
  assert.ok(r.ok);
  assert.strictEqual(C.list('u1').length, 0);
});

test('harvest：两个窗口同一网站各绑一个账号，回写互不串', async () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const b = C.importText('u1', exp([ck('auth_token', 'BBBBBBBBBBBBBBBB'), ck('twid', 'u%3D2')])).profiles[0];
  const p1 = fakePage('https://x.com/home', [ck('auth_token', 'A-ROTATED-AAAAAAAA'), ck('twid', 'u%3D1')]);
  const p2 = fakePage('https://x.com/home', [ck('auth_token', 'B-ROTATED-BBBBBBBB'), ck('twid', 'u%3D2')]);
  await C.harvest(p1, 'u1', { force: true, bind: { 'x.com': a.id }, key: 'w1' });
  await C.harvest(p2, 'u1', { force: true, bind: { 'x.com': b.id }, key: 'w2' });
  const val = (id) => C.plan('u1', { 'x.com': id }).cookies.find((c) => c.name === 'auth_token').value;
  assert.strictEqual(val(a.id), 'A-ROTATED-AAAAAAAA');
  assert.strictEqual(val(b.id), 'B-ROTATED-BBBBBBBB');
  assert.strictEqual(C.list('u1')[0].accounts.length, 2);
});

test('harvest：在窗口里换了号（身份 Cookie 变了）→ 新建账号，原账号保留', async () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const page = fakePage('https://x.com/home', [ck('auth_token', 'ZZZZZZZZZZZZZZZZ'), ck('twid', 'u%3D9')]);
  const bind = { 'x.com': a.id };
  const r = await C.harvest(page, 'u1', { force: true, bind, key: 'w1' });
  assert.strictEqual(r.created.length, 1);
  assert.notStrictEqual(bind['x.com'], a.id);
  assert.strictEqual(C.plan('u1', { 'x.com': a.id }).cookies.find((c) => c.name === 'auth_token').value, 'AAAAAAAAAAAAAAAA');
});

test('harvest：被网站踢下线（登录 Cookie 没了）→ 不覆盖，标记需重新登录；重新登录后恢复', async () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const out = fakePage('https://x.com/', [ck('guest_id', 'v1%3A123', '.x.com')]);
  await C.harvest(out, 'u1', { force: true, bind: { 'x.com': a.id }, key: 'w1' });
  const acc = C.list('u1')[0].accounts[0];
  assert.ok(acc.needLogin);
  assert.strictEqual(C.plan('u1', { 'x.com': a.id }).cookies.find((c) => c.name === 'auth_token').value, 'AAAAAAAAAAAAAAAA', '原登录 Cookie 没被匿名值覆盖');
  const back = fakePage('https://x.com/home', [ck('auth_token', 'NEWNEWNEWNEWNEWN'), ck('twid', 'u%3D1')]);
  await C.harvest(back, 'u1', { force: true, bind: { 'x.com': a.id }, key: 'w1' });
  assert.ok(!C.list('u1')[0].accounts[0].needLogin);
});

test('harvest：bind=new 的窗口，登录后建成新账号；switchAccount 清旧载新', async () => {
  const { C } = fresh();
  const a = C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')])).profiles[0];
  const page = fakePage('https://x.com/home', [ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')], { k: 'v' });
  const bind = { 'x.com': a.id };
  const r = await C.switchAccount(page, 'u1', 'x.com', 'new', { bind });
  assert.strictEqual(r.bind, 'new');
  assert.strictEqual(page.st.cookies.filter((c) => /x\.com$/.test(c.domain)).length, 0, '旧账号的 Cookie 清掉了');
  bind['x.com'] = 'new';
  page.st.cookies.push(ck('auth_token', 'NNNNNNNNNNNNNNNN'), ck('twid', 'u%3D5'));
  const h = await C.harvest(page, 'u1', { force: true, bind, key: 'w1' });
  assert.strictEqual(h.created.length, 1);
  assert.strictEqual(C.list('u1')[0].accounts.length, 2);
  const back = await C.switchAccount(page, 'u1', 'x.com', '账号1', { bind });
  assert.strictEqual(back.bind, a.id);
  assert.ok(page.st.set.some((c) => c.value === 'AAAAAAAAAAAAAAAA'));
  await assert.rejects(C.switchAccount(page, 'u1', 'x.com', '不存在的号', { bind }), /没有叫/);
});

test('解密失败：拒绝一切写入，不覆盖原数据，并备份密文', async () => {
  const { C, dir } = fresh();
  C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')]));
  // 换一把密钥（模拟迁移服务器没带 aegntcookies.key）
  const before = JSON.parse(fs.readFileSync(path.join(dir, 'aegntcookies.json'), 'utf8')).users.u1;
  fs.writeFileSync(path.join(dir, 'aegntcookies.key'), crypto.randomBytes(32).toString('hex'));
  delete require.cache[require.resolve('../aegnt/aegnt-cookies.js')];
  const C2 = require('../aegnt/aegnt-cookies.js'); C2.init(dir);
  assert.throws(() => C2.importText('u1', exp([ck('auth_token', 'XXXXXXXXXXXXXXXX')])), /解密失败/);
  const page = fakePage('https://x.com/home', [ck('auth_token', 'XXXXXXXXXXXXXXXX'), ck('twid', 'u%3D1')]);
  const h = await C2.harvest(page, 'u1', { force: true, bind: {}, key: 'w' });
  assert.strictEqual(h.ok, false);
  assert.throws(() => C2.remove('u1', ''), /解密失败/);
  assert.strictEqual(C2.status('u1').broken, true);
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'aegntcookies.json'), 'utf8')).users.u1;
  assert.strictEqual(after, before, '原密文原封不动');
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.bad-')), '密文已备份');
});

test('数据库模式：账号档案存进数据库表，重启后能读回；文件里的旧数据自动搬进去', async () => {
  const { C, dir } = fresh();
  C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')]));   // 先写进文件
  const pool = fakePool();
  const info = await C.attachDb(pool, 'baili_aegnt_cookies');
  assert.strictEqual(info.migrated, 1);
  assert.strictEqual(C.storage(), 'db');
  assert.ok(pool.rows.has('master') && pool.rows.has('u:u1'));
  C.importText('u1', exp([ck('auth_token', 'BBBBBBBBBBBBBBBB'), ck('twid', 'u%3D2')]));
  await C.flush();
  assert.ok(!/BBBBBBBB|twid/.test(pool.rows.get('u:u1').v), '库里是密文');
  // 模拟换服务器：没有任何本地文件，只靠数据库
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ck2-'));
  delete require.cache[require.resolve('../aegnt/aegnt-cookies.js')];
  const C2 = require('../aegnt/aegnt-cookies.js'); C2.init(dir2);
  await C2.attachDb(pool, 'baili_aegnt_cookies');
  assert.strictEqual(C2.list('u1')[0].accounts.length, 2, '新服务器从数据库读回两个账号');
  assert.strictEqual(C2.plan('u1', {}).cookies.length > 0, true);
});

test('配置 COOKIES_KEY 时数据库只保存 Cookie 密文，不写入明文主密钥行', async () => {
  const previous = process.env.COOKIES_KEY;
  process.env.COOKIES_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const { C } = fresh();
    C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')]));
    const pool = fakePool();
    await C.attachDb(pool, 'cookies_external_key');
    await C.flush();
    assert.ok(!pool.rows.has('master'));
    assert.ok(/^[\w+/=.-]+$/.test(pool.rows.get('u:u1').v));
    assert.ok(!pool.rows.get('u:u1').v.includes('AAAAAAAA'));
  } finally {
    if (previous === undefined) delete process.env.COOKIES_KEY;
    else process.env.COOKIES_KEY = previous;
  }
});

test('数据库写失败时退回写文件，不丢登录态', async () => {
  const { C, dir } = fresh();
  const pool = fakePool();
  await C.attachDb(pool, 't1');
  const q = pool.query.bind(pool);
  pool.query = async (sql, a) => { if (/^INSERT INTO/.test(sql) && a[0] === 'u:u1') throw new Error('db down'); return q(sql, a); };
  C.importText('u1', exp([ck('auth_token', 'AAAAAAAAAAAAAAAA'), ck('twid', 'u%3D1')]));
  await C.flush();
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'aegntcookies.json'), 'utf8')).users.u1, '文件里有兜底');
});

test('数量上限：每个网站最多 N 个账号', () => {
  const { C } = fresh();
  for (let i = 0; i < C._test.MAX_PER_GROUP; i++) C.importText('u1', exp([ck('sessionid', 'S' + i + 'S' + i + 'S' + i + 'S' + i + 'S' + i, '.a.com')]), '', { newAccount: true });
  assert.throws(() => C.importText('u1', exp([ck('sessionid', 'ZZZZZZZZZZZZZZZZZZ', '.a.com')]), '', { newAccount: true }), /已经有/);
});

// ---- 回归：AI 完成登录后，Cookie 名字不在白名单 / 令牌在 localStorage 的网站也要存下来 ----
const OPQ = 'abcdef0123456789abcdef0123456789';
test('harvest：用户交还 / AI 完成登录的网站（handed），Cookie 名字不认识也建档', async () => {
  const { C } = fresh();
  const page = fakePage('https://muse.ai/app', [ck('_s', OPQ, '.muse.ai'), ck('_ga', 'GA1.2.1234567890.1234567890', '.muse.ai', { httpOnly: false })]);
  const bind = {};
  const r = await C.harvest(page, 'u1', { force: true, bind, key: 'w', sites: ['https://muse.ai/app'], hosts: ['https://muse.ai/app'] });
  assert.strictEqual(r.created.length, 1, '登录过的网站：不认识名字的 httpOnly 会话 Cookie 也算登录');
  assert.ok(C.plan('u1', {}).cookies.some((c) => c.name === '_s'), '下次载入能带上');
});
test('harvest：登录过的网站只有 localStorage 令牌（没有强 Cookie）也建档并存 localStorage', async () => {
  const { C } = fresh();
  const page = fakePage('https://muse.ai/app', [ck('_ga', 'GA1.2.1234567890', '.muse.ai', { httpOnly: false })], { access_token: 'jwt.' + OPQ });
  const r = await C.harvest(page, 'u1', { force: true, bind: {}, key: 'w', sites: ['https://muse.ai/app'], hosts: ['https://muse.ai/app'] });
  assert.strictEqual(r.created.length, 1);
  assert.deepStrictEqual(C.plan('u1', {}).ls['https://muse.ai'], { access_token: 'jwt.' + OPQ });
});
test('harvest：没登录过的网站，只有不认识名字的 Cookie → 仍然不建档（乱逛不留痕）', async () => {
  const { C } = fresh();
  const page = fakePage('https://muse.ai/app', [ck('_s', OPQ, '.muse.ai')]);
  const r = await C.harvest(page, 'u1', { force: true, bind: {}, key: 'w', sites: [], hosts: ['https://muse.ai/app'] });
  assert.strictEqual(C.list('u1').length, 0);
  assert.ok(!r.created);
});
test('harvest：手动「存为账号」不管有没有登录迹象都存（以前点了也存不上）', async () => {
  const { C } = fresh();
  const page = fakePage('https://muse.ai/app', [ck('mid', 'x', '.muse.ai', { httpOnly: false })]);
  const r = await C.harvest(page, 'u1', { force: true, bind: {}, key: 'w', capture: true, label: '我的号' });
  assert.strictEqual(r.created.length, 1);
  assert.strictEqual(C.list('u1')[0].accounts[0].label, '我的号');
});
test('harvest：只存 handed 网站的登录态，别的网站的 Cookie 不会被带进档案', async () => {
  const { C } = fresh();
  const page = fakePage('https://muse.ai/app', [ck('_s', OPQ, '.muse.ai'), ck('sess_x', OPQ, '.other.com')]);
  await C.harvest(page, 'u1', { force: true, bind: {}, key: 'w', sites: ['https://muse.ai/app'], hosts: ['https://muse.ai/app'] });
  assert.ok(C.plan('u1', {}).cookies.every((c) => /muse\.ai$/.test(c.domain)));
});
