'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createVpn = require('../chat/vpn');
const V = createVpn;   // 纯函数挂在工厂函数上

const VLESS = 'vless://11111111-2222-3333-4444-555555555555@203.0.113.10:45933?type=tcp&security=reality&pbk=KEY&sni=www.microsoft.com#Baili-Baili';
const VMESS = 'vmess://' + Buffer.from(JSON.stringify({ ps: '备用', add: 'example.com', port: 443, net: 'ws', tls: 'tls', id: 'SECRET-UUID' })).toString('base64');
const SUB_B64 = Buffer.from(VLESS + '\n' + VMESS + '\n').toString('base64');

function mk(cfgObj, getImpl) {
  const axios = { get: getImpl || (async () => ({ data: SUB_B64, headers: { 'subscription-userinfo': 'upload=1048576; download=2097152; total=10737418240; expire=1800000000' } })) };
  return createVpn({ axios, cfg: (k, d) => (cfgObj[k] !== undefined ? cfgObj[k] : d) });
}
const ON = { VPN_SUB_URL: 'http://203.0.113.10:2096/sub/abcd1234efgh', VPN_NAME: 'Baili VPN' };

test('parseNode：不带 uuid / 密码，只留展示字段', () => {
  const n = V.parseNode(VLESS);
  assert.deepEqual(n, { name: 'Baili-Baili', protocol: 'vless', host: '203.0.113.10', port: '45933', security: 'reality', network: 'tcp' });
  assert.ok(!JSON.stringify(n).includes('11111111'));
  const m = V.parseNode(VMESS);
  assert.equal(m.name, '备用'); assert.equal(m.host, 'example.com'); assert.ok(!JSON.stringify(m).includes('SECRET'));
  assert.equal(V.parseNode('not a link'), null);
});

test('parseSubBody：base64 / 明文都能读', () => {
  assert.equal(V.parseSubBody(SUB_B64).length, 2);
  assert.equal(V.parseSubBody(VLESS + '\n' + VMESS).length, 2);
  assert.deepEqual(V.parseSubBody(''), []);
});

test('parseUserinfo / fmt', () => {
  assert.deepEqual(V.parseUserinfo('upload=1; download=2; total=100; expire=0'), { used: 3, total: 100, expire: 0 });
  assert.equal(V.parseUserinfo(''), null);
  assert.equal(V.fmtBytes(1073741824), '1.00 GB');
  assert.equal(V.fmtExpire(0), '不限期');
  assert.equal(V.fmtExpire(1800000000), '2027-01-15');
});

test('maskUrl：密钥只露前 4 位', () => {
  const m = V.maskUrl('http://203.0.113.10:2096/sub/abcd1234efgh');
  assert.equal(m, 'http://203.0.113.10:2096/sub/abcd…');
  assert.ok(!m.includes('efgh'));
  assert.equal(V.maskUrl(''), '（未配置）');
});

test('importLinks：v2rayNG 链接里订阅地址被编码', () => {
  const l = V.importLinks('http://1.2.3.4:2096/sub/k?a=b', 'Baili VPN');
  assert.equal(l.copy, 'http://1.2.3.4:2096/sub/k?a=b');
  assert.equal(l.v2rayng, 'v2rayng://install-sub?url=http%3A%2F%2F1.2.3.4%3A2096%2Fsub%2Fk%3Fa%3Db#Baili%20VPN');
});

test('canUse：没配 / 没登录 / 非授权账号 都不行；开发者和白名单邮箱可以', () => {
  const off = mk({});
  assert.equal(off.enabled(), false);
  assert.equal(off.canUse({ email: 'a@b.c' }, true), false);
  const on = mk(Object.assign({ VPN_ALLOWED_EMAILS: 'Friend@x.com, other@y.com' }, ON));
  assert.equal(on.enabled(), true);
  assert.equal(on.canUse(null, true), false);
  assert.equal(on.canUse({ email: 'rand@x.com' }, false), false);
  assert.equal(on.canUse({ email: 'rand@x.com' }, true), true);
  assert.equal(on.canUse({ email: 'friend@X.com' }, false), true);
});

test('run：给模型的文字不含完整链接和 uuid，并且只弹一张卡片', async () => {
  const vpn = mk(ON);
  const state = { artifacts: [] };
  const t1 = await vpn.run({}, {}, state);
  assert.match(t1, /共 2 个节点/);
  assert.match(t1, /Baili-Baili/);
  assert.match(t1, /已用 3\.0 MB \/ 共 10\.00 GB；到期：2027-01-15/);
  assert.ok(!t1.includes('abcd1234efgh'), '完整密钥不能出现在给模型的文字里');
  assert.ok(!t1.includes('11111111'), 'uuid 不能出现');
  assert.equal(state.artifacts.length, 1);
  await vpn.run({}, { show_card: true }, state);
  assert.equal(state.artifacts.length, 1, '同一轮不重复弹卡片');
  const atts = vpn.attsOf(state.artifacts);
  assert.deepEqual(atts, [{ kind: 'vpn_sub', name: 'Baili VPN', client: '', proto: 'vless', nodes: 2, used: 3145728, total: 10737418240, expire: 1800000000 }]);
  assert.ok(!JSON.stringify(atts).includes('abcd1234efgh'), '卡片数据里没有订阅密钥');
});

test('run：show_card=false 只用文字回答，不弹卡片', async () => {
  const vpn = mk(ON);
  const state = { artifacts: [] };
  await vpn.run({}, { show_card: false }, state);
  assert.equal(state.artifacts.length, 0);
});

test('run：订阅读不到时如实告诉模型，卡片照样能弹（链接本身没问题）', async () => {
  const vpn = mk(ON, async () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; });
  const state = { artifacts: [] };
  const t = await vpn.run({}, {}, state);
  assert.match(t, /暂时读不到（ECONNREFUSED）/);
  assert.equal(state.artifacts.length, 1);
  assert.equal(vpn.attsOf(state.artifacts)[0].nodes, -1);
});

test('run：没配置时不抛错', async () => {
  const t = await mk({}).run({}, {}, { artifacts: [] });
  assert.match(t, /还没配置/);
});

test('linkPayload：完整链接只从这里出（给 /api/vpn/link）', () => {
  const p = mk(ON).linkPayload();
  assert.equal(p.copy, ON.VPN_SUB_URL);
  assert.ok(p.v2rayng.startsWith('v2rayng://install-sub?url='));
  assert.equal(p.name, 'Baili VPN');
});

test('snapshot：60 秒内复用，不重复请求订阅', async () => {
  let n = 0;
  const vpn = mk(ON, async () => { n++; return { data: SUB_B64, headers: {} }; });
  await vpn.snapshot(); await vpn.snapshot();
  assert.equal(n, 1);
  await vpn.snapshot(true);
  assert.equal(n, 2);
});

test('linkFor：除订阅链接外，还给出节点原始链接（vless://…），读不到订阅时给空数组而不报错', async () => {
  const LINE = 'vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@1.2.3.4:45933?type=tcp&security=reality#Baili';
  const ok = createVpnForTest(async () => ({ data: Buffer.from(LINE + '\n').toString('base64'), headers: {} }));
  const r = await ok.linkFor('', true);
  assert.deepStrictEqual(r.links, [LINE]);
  assert.equal(r.node, LINE);
  assert.match(r.copy, /^http:\/\/1\.2\.3\.4:2096\/sub\//);
  const bad = createVpnForTest(async () => { throw new Error('boom'); });
  const r2 = await bad.linkFor('', true);
  assert.deepStrictEqual(r2.links, []);
  assert.equal(r2.node, '');
  assert.match(r2.copy, /^http:\/\/1\.2\.3\.4:2096\/sub\//);
});
function createVpnForTest(get) {
  return require('../chat/vpn')({ axios: { get }, cfg: (k, d) => ({ VPN_SUB_URL: 'http://1.2.3.4:2096/sub/KEY123456', VPN_NAME: 'Baili VPN' }[k] || d) });
}

test('importLinks：有节点链接时 import 走 install-config（手机不用联网拉订阅），没有就退回 install-sub', () => {
  const node = 'vless://u@1.2.3.4:443?security=reality#n';
  const a = V.importLinks('http://1.2.3.4:2096/sub/k', 'Baili VPN', node);
  assert.equal(a.import, 'v2rayng://install-config?url=' + encodeURIComponent(node));
  assert.equal(a.v2rayng.startsWith('v2rayng://install-sub?url='), true);
  const b = V.importLinks('http://1.2.3.4:2096/sub/k', 'Baili VPN');
  assert.equal(b.import, b.v2rayng); assert.equal(b.v2rayng_node, '');
});
