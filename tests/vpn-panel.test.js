'use strict';
/* 用一个假的 3x-ui 面板（进程内 HTTP 服务）测面板客户端和 vpn_panel 工具：登录、会话过期重登、增删改、订阅链接、删除要二次确认、密钥不外泄。 */
const test = require('node:test'); const assert = require('node:assert/strict');
const http = require('http');
const createPanel = require('../chat/vpn-panel');
const createVpn = require('../chat/vpn');

const BASE = '/gTestPath123';
const UUID1 = '11111111-2222-3333-4444-555555555555';
const SUBID1 = 'subidOWNER00001';
function mkState() {
  return {
    sessions: new Set(), logins: 0, calls: [],
    settings: { subEnable: true, subPort: 2096, subPath: '/sub/', subDomain: '', subURI: '', subCertFile: '', subKeyFile: '' },
    inbounds: [{
      id: 1, remark: '主节点', protocol: 'vless', port: 45933, enable: true, up: 5, down: 10, total: 0, expiryTime: 0,
      settings: JSON.stringify({ clients: [{ id: UUID1, flow: 'xtls-rprx-vision', email: 'owner', limitIp: 0, totalGB: 0, expiryTime: 0, enable: true, tgId: '', subId: SUBID1, comment: '', reset: 0 }], decryption: 'none' }),
      streamSettings: JSON.stringify({ network: 'tcp', security: 'reality' }),
      clientStats: [{ email: 'owner', up: 1048576, down: 2097152, total: 0, expiryTime: 0 }],
    }],
  };
}
function startMock(st) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (obj, code = 200, hdr = {}) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, hdr)); res.end(JSON.stringify(obj)); };
      if (!req.url.startsWith(BASE)) return send({}, 404);
      const path = req.url.slice(BASE.length);
      const form = Object.fromEntries(new URLSearchParams(body));
      if (st.block403) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Forbidden by WAF rule 77'); }
      if (st.strict && req.method === 'GET' && (path === '/' || path === '')) {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=abc; Path=' + BASE });
        return res.end('<html><head><meta name="csrf-token" content="TOK123"></head><body>login</body></html>');
      }
      if (st.strict && req.method === 'POST' && (req.headers['x-csrf-token'] !== 'TOK123' || !req.headers.origin || !/sid=abc/.test(req.headers.cookie || ''))) {
        res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Forbidden: csrf token mismatch');
      }
      if (path === '/login' && req.method === 'POST') {
        st.logins++;
        if (form.username === 'admin' && form.password === 'pw123') { const tok = 'sess' + st.logins; st.sessions.add(tok); return send({ success: true, msg: '登录成功', obj: null }, 200, { 'Set-Cookie': '3x-ui=' + tok + '; Path=' + BASE + '; HttpOnly' }); }
        return send({ success: false, msg: '用户名或密码错误' });
      }
      const m = /3x-ui=([^;]+)/.exec(req.headers.cookie || '');
      if (path === '/panel/' || path === '/panel') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(m ? '<meta name="csrf-token" content="TOK123">' : ''); }
      if (!m || !st.sessions.has(m[1])) return send({}, 404);   // 3x-ui：没登录的 API 请求返回 404
      st.calls.push(req.method + ' ' + path);
      const ib = () => st.inbounds[0];
      const cs = () => JSON.parse(ib().settings);
      const put = (o) => { ib().settings = JSON.stringify(o); };
      if (path === '/panel/api/inbounds/list') return send({ success: true, obj: st.inbounds });
      if (path === '/panel/api/inbounds/onlines') return send({ success: true, obj: ['owner'] });
      const sp = st.settingsPath || '/panel/setting/all';
      if (path === sp) return send({ success: true, obj: st.settings });
      if (path === '/panel/api/inbounds/addClient') { const o = cs(); o.clients.push(...JSON.parse(form.settings).clients); put(o); return send({ success: true, msg: 'ok' }); }
      let mm;
      if ((mm = /^\/panel\/api\/inbounds\/updateClient\/(.+)$/.exec(path))) {
        const key = decodeURIComponent(mm[1]); const o = cs(); const i = o.clients.findIndex((c) => c.id === key || c.password === key || c.email === key);
        if (i < 0) return send({ success: false, msg: 'not found' });
        o.clients[i] = JSON.parse(form.settings).clients[0]; put(o); return send({ success: true });
      }
      if ((mm = /^\/panel\/api\/inbounds\/(\d+)\/delClient\/(.+)$/.exec(path))) {
        const key = decodeURIComponent(mm[2]); const o = cs(); o.clients = o.clients.filter((c) => c.id !== key && c.password !== key && c.email !== key); put(o); return send({ success: true });
      }
      if ((mm = /^\/panel\/api\/inbounds\/(\d+)\/resetClientTraffic\/(.+)$/.exec(path))) {
        const em = decodeURIComponent(mm[2]); ib().clientStats.forEach((s) => { if (s.email === em) { s.up = 0; s.down = 0; } }); return send({ success: true });
      }
      send({}, 404);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}
async function setup(extra, flags) {
  const st = Object.assign(mkState(), flags || {}); const srv = await startMock(st);
  const url = 'http://127.0.0.1:' + srv.address().port + BASE;
  const conf = Object.assign({ VPN_PANEL_URL: url, VPN_PANEL_USER: 'admin', VPN_PANEL_PASS: 'pw123', VPN_NAME: 'Baili VPN' }, extra || {});
  const cfg = (k, d) => (conf[k] !== undefined ? conf[k] : d);
  return { st, srv, cfg, vpn: createVpn({ axios: { get: async () => { throw new Error('不该走订阅链接'); } }, cfg }), panel: createPanel({ cfg }), close: () => { srv.closeAllConnections(); srv.close(); } };
}
const DEV = (userText, extra) => Object.assign({ developer: true, owner: 'u1', userText: userText || '' }, extra);

test('登录 + 读入站 + 订阅链接按面板设置算出', async () => {
  const t = await setup();
  const ibs = await t.panel.listInbounds();
  assert.equal(ibs.length, 1); assert.equal(ibs[0].clients[0].email, 'owner'); assert.equal(ibs[0].security, 'reality');
  const d = t.panel.defaultClient(ibs);
  assert.equal(d.c.email, 'owner');
  assert.equal(await t.panel.subUrlFor(d.c), 'http://127.0.0.1:2096/sub/' + SUBID1);
  t.st.settings.subURI = 'https://sub.example.com/s/';
  assert.equal(await t.panel.subUrlFor(d.c), 'https://sub.example.com/s/' + SUBID1);
  t.close();
});

test('面板地址粘成 .../panel/clients 也能用', async () => {
  const t = await setup();
  const p = createPanel({ cfg: (k, d) => ({ VPN_PANEL_URL: t.panel.baseUrl() + '/panel/clients', VPN_PANEL_USER: 'admin', VPN_PANEL_PASS: 'pw123' }[k] || d) });
  assert.equal(p.baseUrl(), t.panel.baseUrl());
  assert.equal((await p.listInbounds()).length, 1);
  t.close();
});

test('密码错：报错里不带密码', async () => {
  const t = await setup({ VPN_PANEL_PASS: 'WRONGpassXYZ' });
  await assert.rejects(() => t.panel.listInbounds(), (e) => /面板登录失败/.test(e.message) && !/WRONGpassXYZ/.test(e.message));
  t.close();
});

test('会话过期（接口返回 404）：自动重新登录再试一次', async () => {
  const t = await setup();
  await t.panel.listInbounds(); assert.equal(t.st.logins, 1);
  t.st.sessions.clear();
  assert.equal((await t.panel.listInbounds()).length, 1); assert.equal(t.st.logins, 2);
  t.close();
});

test('新增客户端：uuid / subId 自动生成，flow 沿用已有客户端；重名被拒', async () => {
  const t = await setup();
  const ibs = await t.panel.listInbounds();
  const { c } = await t.panel.addClient(ibs, { email: 'friend1', totalGB: 50, expireDays: 30, limitIp: 2 });
  assert.match(c.id, /^[0-9a-f-]{36}$/); assert.equal(c.flow, 'xtls-rprx-vision'); assert.equal(c.totalGB, 50 * 1073741824); assert.ok(c.expiryTime > Date.now() + 29 * 86400e3);
  const after = await t.panel.listInbounds();
  assert.equal(after[0].clients.length, 2);
  await assert.rejects(() => t.panel.addClient(after, { email: 'FRIEND1' }), /已存在/);
  await assert.rejects(() => t.panel.addClient(after, { email: 'bad name!' }), /只能用/);
  t.close();
});

test('停用 / 改流量、重置流量、删除都落到面板上', async () => {
  const t = await setup();
  let ibs = await t.panel.listInbounds();
  await t.panel.addClient(ibs, { email: 'friend2' });
  ibs = await t.panel.listInbounds();
  const hit = t.panel.findClient(ibs, 'friend2');
  await t.panel.updateClient(hit, { enable: false, totalGB: 10 });
  ibs = await t.panel.listInbounds();
  const c2 = t.panel.findClient(ibs, 'friend2').c;
  assert.equal(c2.enable, false); assert.equal(c2.totalGB, 10 * 1073741824);
  await t.panel.resetTraffic(t.panel.findClient(ibs, 'owner'));
  ibs = await t.panel.listInbounds();
  assert.equal(t.panel.findClient(ibs, 'owner').c._stat.up, 0);
  await t.panel.deleteClient(t.panel.findClient(ibs, 'friend2'));
  ibs = await t.panel.listInbounds();
  assert.equal(ibs[0].clients.length, 1);
  t.close();
});

test('vpn_panel overview：给模型的文字没有 uuid / subId / 密码', async () => {
  const t = await setup();
  const txt = await t.vpn.runPanel(DEV('看下面板'), { action: 'overview' }, { artifacts: [] });
  assert.match(txt, /1 个入站，1 个客户端/); assert.match(txt, /owner/); assert.match(txt, /【在线】/); assert.match(txt, /3\.0 MB/);
  assert.ok(!txt.includes(UUID1) && !txt.includes(SUBID1) && !txt.includes('pw123'));
  t.close();
});

test('vpn_panel：不是开发者一律拒绝；没配面板也不抛错', async () => {
  const t = await setup();
  assert.match(await t.vpn.runPanel({ developer: false }, { action: 'overview' }, {}), /只有站长/);
  const v2 = createVpn({ axios: {}, cfg: (k, d) => d });
  assert.match(await v2.runPanel(DEV(), { action: 'overview' }, {}), /还没配置 3x-ui 面板/);
  assert.equal(v2.toolDefs(DEV()).length, 1);
  assert.equal(t.vpn.toolDefs(DEV()).length, 2); assert.equal(t.vpn.toolDefs({ developer: false }).length, 1);
  t.close();
});

test('vpn_panel add_client：新增并弹出该客户端的卡片（卡片里没有链接）', async () => {
  const t = await setup();
  const state = { artifacts: [] };
  const txt = await t.vpn.runPanel(DEV('给朋友加一个 50G 30天'), { action: 'add_client', client: 'friend3', total_gb: 50, expire_days: 30 }, state);
  assert.match(txt, /新增客户端「friend3」/);
  const atts = t.vpn.attsOf(state.artifacts);
  assert.equal(atts.length, 1); assert.equal(atts[0].client, 'friend3');
  assert.ok(!JSON.stringify(atts).includes('2096/sub'));
  t.close();
});

test('删除要二次确认：同一轮带 confirm 不放行，下一条消息肯定回答才执行', async () => {
  const t = await setup();
  await t.vpn.runPanel(DEV('加 friend4'), { action: 'add_client', client: 'friend4' }, { artifacts: [] });
  const r1 = await t.vpn.runPanel(DEV('删掉 friend4'), { action: 'delete_client', client: 'friend4', confirm: true }, {});
  assert.match(r1, /待确认/);                                   // 模型直接带 confirm=true 也不行
  const r2 = await t.vpn.runPanel(DEV('删掉 friend4'), { action: 'delete_client', client: 'friend4', confirm: true }, {});
  assert.match(r2, /待确认/);                                   // 同一条消息里再来一次也不行
  const r3 = await t.vpn.runPanel(DEV('随便聊聊'), { action: 'delete_client', client: 'friend4', confirm: true }, {});
  assert.match(r3, /待确认/);                                   // 新消息但不是肯定回答
  const r4 = await t.vpn.runPanel(DEV('确认删除'), { action: 'delete_client', client: 'friend4', confirm: true }, {});
  assert.match(r4, /已删除/);
  assert.equal((await t.panel.listInbounds())[0].clients.length, 1);
  t.close();
});

test('站长自己订阅用的客户端：删除 / 停用被拦下', async () => {
  const t = await setup();
  assert.match(await t.vpn.runPanel(DEV('x'), { action: 'delete_client', client: 'owner', confirm: true }, {}), /自己订阅在用/);
  assert.match(await t.vpn.runPanel(DEV('x'), { action: 'update_client', client: 'owner', enable: false }, {}), /自己订阅在用/);
  assert.equal((await t.panel.listInbounds())[0].clients[0].enable, true);
  t.close();
});

test('vpn_subscription 走面板：节点 / 流量来自面板；卡片；打码链接；非开发者不能指定别人的客户端', async () => {
  const t = await setup();
  let ibs = await t.panel.listInbounds();
  await t.panel.addClient(ibs, { email: 'friend5', totalGB: 5 });
  t.vpn.snapshot; // 触发缓存清理由 runPanel 负责；这里直接强制刷新
  const state = { artifacts: [] };
  const txt = await t.vpn.run(DEV('发VPN'), {}, state);
  assert.match(txt, /共 1 个节点/); assert.match(txt, /主节点/); assert.match(txt, /已用 3\.0 MB/);
  assert.ok(!txt.includes(SUBID1) && !txt.includes(UUID1));
  assert.match(txt, /http:\/\/127\.0\.0\.1:2096\/sub\/subi…/);
  assert.equal(t.vpn.attsOf(state.artifacts)[0].client, '');
  // 开发者指定客户端
  const st2 = { artifacts: [] };
  await t.vpn.run(DEV('发 friend5 的'), { client: 'friend5' }, st2);
  assert.equal(t.vpn.attsOf(st2.artifacts)[0].client, 'friend5');
  // 非开发者指定 client 无效
  const st3 = { artifacts: [] };
  await t.vpn.run({ developer: false }, { client: 'friend5' }, st3);
  assert.equal(t.vpn.attsOf(st3.artifacts)[0].client, '');
  t.close();
});

test('linkFor：默认给站长自己的订阅；只有开发者能指定别的客户端；带 v2rayng 导入链接', async () => {
  const t = await setup();
  let ibs = await t.panel.listInbounds();
  const { c } = await t.panel.addClient(ibs, { email: 'friend6' });
  const own = await t.vpn.linkFor('', true);
  assert.equal(own.copy, 'http://127.0.0.1:2096/sub/' + SUBID1);
  assert.match(own.v2rayng, /^v2rayng:\/\/install-sub\?url=http%3A%2F%2F127\.0\.0\.1%3A2096%2Fsub%2F/);
  const other = await t.vpn.linkFor('friend6', true);
  assert.equal(other.copy, 'http://127.0.0.1:2096/sub/' + c.subId);
  const sneaky = await t.vpn.linkFor('friend6', false);   // 非开发者：忽略 client，只给默认
  assert.equal(sneaky.copy, 'http://127.0.0.1:2096/sub/' + SUBID1);
  await assert.rejects(() => t.vpn.linkFor('不存在', true), /找不到客户端/);
  t.close();
});

test('只配面板、不配 VPN_SUB_URL：功能也算启用，且授权规则不变', async () => {
  const t = await setup({ VPN_ALLOWED_EMAILS: 'a@b.com' });
  assert.equal(t.vpn.enabled(), true);
  assert.equal(t.vpn.canUse({ email: 'a@b.com' }, false), true);
  assert.equal(t.vpn.canUse({ email: 'x@y.com' }, false), false);
  assert.equal(t.vpn.canUse({ email: 'x@y.com' }, true), true);
  t.close();
});

test('新版面板要 Origin + CSRF 令牌（严格模式）：先取登录页拿令牌，登录和后续写操作都带上', async () => {
  const t = await setup({}, { strict: true });
  const ibs = await t.panel.listInbounds();
  assert.equal(ibs.length, 1);
  await t.panel.addClient(ibs, { email: 'csrfuser' });
  assert.equal((await t.panel.listInbounds())[0].clients.length, 2);
  t.close();
});

test('面板返回 403：报错里带上面板的原话，且不带密码', async () => {
  const t = await setup({}, { block403: true });
  await assert.rejects(() => t.panel.listInbounds(), (e) => /HTTP 403/.test(e.message) && /WAF rule 77/.test(e.message) && !/pw123/.test(e.message));
  t.close();
});

test('VPN_SUB_HOST：面板走 127.0.0.1 时，订阅链接用公网主机名', async () => {
  const t = await setup({ VPN_SUB_HOST: '203.0.113.10' });
  const d = t.panel.defaultClient(await t.panel.listInbounds());
  assert.equal(await t.panel.subUrlFor(d.c), 'http://203.0.113.10:2096/sub/' + SUBID1);
  t.close();
});

test('订阅设置接口换了位置（新版）：自动换路径找，不反复重新登录', async () => {
  const t = await setup({}, { settingsPath: '/panel/api/setting/all' });
  const d = t.panel.defaultClient(await t.panel.listInbounds());
  assert.equal(await t.panel.subUrlFor(d.c), 'http://127.0.0.1:2096/sub/' + SUBID1);
  assert.equal(t.st.logins, 1, '路径不存在不该触发重新登录');
  t.close();
});

test('只有 defaultSettings 能用（里面有 subURI）：照样算出订阅链接', async () => {
  const t = await setup({}, { settingsPath: '/panel/setting/defaultSettings' });
  t.st.settings.subURI = 'http://203.0.113.10:2096/sub/';
  const d = t.panel.defaultClient(await t.panel.listInbounds());
  assert.equal(await t.panel.subUrlFor(d.c), 'http://203.0.113.10:2096/sub/' + SUBID1);
  t.close();
});

test('订阅设置全都读不到：报清楚试过哪些路径，并提示直接填 VPN_SUB_URL', async () => {
  const t = await setup({}, { settingsPath: '/nope' });
  const d = t.panel.defaultClient(await t.panel.listInbounds());
  await assert.rejects(() => t.panel.subUrlFor(d.c), (e) => /试过/.test(e.message) && /VPN_SUB_URL/.test(e.message) && /setting\/all/.test(e.message));
  t.close();
});
