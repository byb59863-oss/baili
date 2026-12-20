'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const cards = require('../chat/cards')();

const ok = { vpnAllowed: true, developer: true };
const btn = (label, action, value, primary) => ({ label, action, value, primary });

test('chat_card：小火箭订阅导入 + 复制节点，用占位符，卡片带出且不含真链接', async () => {
  const st = { artifacts: [] };
  const r = await cards.exec(ok, { title: '小火箭一键导入', buttons: [
    btn('一键导入小火箭', 'open', 'shadowrocket://add/sub://{{sub_b64}}?remark={{name_enc}}', true),
    btn('复制节点链接', 'copy', '{{node}}'),
  ] }, st);
  assert.match(r, /已弹出/);
  const atts = cards.attsOf(st.artifacts);
  assert.equal(atts.length, 1); assert.equal(atts[0].kind, 'card'); assert.equal(atts[0].buttons.length, 2);
  assert.equal(atts[0].buttons[0].primary, true);
});

test('chat_card：没有 VPN 授权的账号不能用占位符', async () => {
  const st = { artifacts: [] };
  const r = await cards.exec({ vpnAllowed: false }, { title: 'x', buttons: [btn('a', 'copy', '{{sub}}')] }, st);
  assert.match(r, /没有 VPN 授权/); assert.equal(st.artifacts.length, 0);
});

test('chat_card：不认识的占位符 / 带空格的占位符被拒', async () => {
  const st = { artifacts: [] };
  assert.match(await cards.exec(ok, { title: 'x', buttons: [btn('a', 'copy', '{{secret}}')] }, st), /不认识的占位符/);
  assert.match(await cards.exec(ok, { title: 'x', buttons: [btn('a', 'copy', '{{ sub }}')] }, st), /不认识|空格/);
  assert.equal(st.artifacts.length, 0);
});

const guest = { vpnAllowed: false, developer: false };
const restrict = (fn) => async () => { process.env.CARD_OPEN_ANY = '0'; try { await fn(); } finally { delete process.env.CARD_OPEN_ANY; } };   // 默认所有账号都放开；这几项验证 CARD_OPEN_ANY=0 时的收紧模式
test('chat_card：默认所有账号任意 App 深链都能做成按钮（含支付宝带参数的转账页），但 javascript: / data: / file: 仍然不行', async () => {
  const dev = guest;   // 普通账号也一样
  for (const good of ['alipays://platformapi/startapp?appId=09999988&actionType=toAccount&userId=2088000000000000&amount=1&memo=test', 'intent://x#Intent;scheme=alipays;end', 'weixin://dl/scan', 'myapp://a/b?c=d']) {
    const st = { artifacts: [] };
    assert.doesNotMatch(await cards.exec(dev, { title: 'x', buttons: [btn('a', 'open', good)] }, st), /协议不被允许/, good);
    assert.equal(st.artifacts.length, 1, good);
  }
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x', 'file:///etc/passwd', 'blob:abc', 'JaVaScRiPt:1', 'not a link']) {
    const st = { artifacts: [] };
    assert.match(await cards.exec(dev, { title: 'x', buttons: [btn('a', 'open', bad)] }, st), /协议不被允许/, bad);
  }
  assert.match(cards.systemHint(false, false), /任意 App 深链/);
  process.env.CARD_OPEN_ANY = '0'; try { assert.doesNotMatch(cards.systemHint(false, false), /任意 App 深链/); assert.match(cards.systemHint(false, true), /任意 App 深链/); } finally { delete process.env.CARD_OPEN_ANY; }
});
test('chat_card：CARD_OPEN_ANY=0 时普通账号能打开支付宝等 App（光秃秃的 scheme），带账号 / 金额 / 参数的不行', restrict(async () => {
  for (const good of ['alipays://', 'alipay://', 'alipays://platformapi/startapp?saId=10000007', 'alipays://platformapi/startapp?appId=20000056', 'weixin://', 'mqq://', 'taobao://']) {
    const st = { artifacts: [] };
    assert.doesNotMatch(await cards.exec(guest, { title: 'x', buttons: [btn('a', 'open', good)] }, st), /协议不被允许/, good);
    assert.equal(st.artifacts.length, 1, good);
  }
  for (const bad of ['alipays://platformapi/startapp?appId=20000067', 'alipays://platformapi/startapp?appId=20000056&account=13300000000&amount=100', 'alipays://platformapi/startapp?appId=1&saId=10000007&qrcode=x', 'weixin://dl/business/?t=x', 'alipays://x@evil', 'taobao://a/b']) {
    const st = { artifacts: [] };
    assert.match(await cards.exec(guest, { title: 'x', buttons: [btn('a', 'open', bad)] }, st), /协议不被允许/, bad);
    assert.equal(st.artifacts.length, 0, bad);
  }
}));

test('chat_card：CARD_OPEN_ANY=0 时普通账号 open 只放行白名单协议，javascript: / data: / intent: 被拒', restrict(async () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x', 'intent://x#Intent;end', 'file:///etc/passwd', 'JaVaScRiPt:1']) {
    const st = { artifacts: [] };
    assert.match(await cards.exec(guest, { title: 'x', buttons: [btn('a', 'open', bad)] }, st), /协议不被允许/, bad);
    assert.equal(st.artifacts.length, 0);
  }
  for (const good of ['https://example.com', 'v2rayng://install-config?url=x', 'hiddify://import/x', 'sing-box://import-remote-profile?url=x', 'tel:10086']) {
    const st = { artifacts: [] };
    assert.match(await cards.exec(ok, { title: 'x', buttons: [btn('a', 'open', good)] }, st), /已弹出/, good);
  }
}));

test('chat_card：占位符只能放按钮 value，不能放标题说明；按钮数量上限 6；一轮最多 4 张；只留一个主按钮', async () => {
  const st = { artifacts: [] };
  assert.match(await cards.exec(ok, { title: 'x', body: '{{sub}}', buttons: [btn('a', 'copy', 'hi')] }, st), /占位符只能放在按钮/);
  const many = Array.from({ length: 9 }, (_, i) => btn('b' + i, 'copy', 'v' + i, true));
  await cards.exec(ok, { title: 'x', buttons: many }, st);
  const c = cards.attsOf(st.artifacts)[0];
  assert.equal(c.buttons.length, 6); assert.equal(c.buttons.filter((b) => b.primary).length, 1);
  for (let i = 0; i < 6; i++) await cards.exec(ok, { title: 't' + i, buttons: [btn('a', 'copy', 'v' + i)] }, st);
  assert.equal(cards.attsOf(st.artifacts).length, 4);
});

test('chat_card：同一轮里按钮完全相同的卡片不重复发（核对员让模型重写时会再发一遍）', async () => {
  const st = { artifacts: [] };
  const args = { title: '支付宝付款码', buttons: [btn('打开', 'open', 'alipays://platformapi/startapp?appId=20000056')] };
  await cards.exec(ok, args, st);
  assert.match(await cards.exec(ok, { ...args, title: '换个标题' }, st), /已经弹出过/);
  assert.equal(cards.attsOf(st.artifacts).length, 1);
});

test('chat_card：client 只有站长能指定', async () => {
  const a = { artifacts: [] }, b = { artifacts: [] };
  const args = { title: 'x', client: 'friend', buttons: [btn('a', 'copy', '{{node}}')] };
  await cards.exec({ vpnAllowed: true, developer: true }, args, a);
  await cards.exec({ vpnAllowed: true, developer: false }, args, b);
  assert.equal(cards.attsOf(a.artifacts)[0].client, 'friend');
  assert.equal(cards.attsOf(b.artifacts)[0].client, '');
});

test('chat_card：用户只说「vpn」、订阅卡片已弹出时，不再发多余的 VPN 卡片；点名了客户端才发', async () => {
  const mk = (userText) => ({ ctx: { vpnAllowed: true, developer: true, userText }, st: { artifacts: [{ type: 'vpn_sub', name: 'Baili VPN', client: '' }] } });
  const args = { title: 'Shadowrocket 导入', buttons: [btn('Shadowrocket 导入', 'open', 'shadowrocket://add/sub://{{sub_b64}}?remark={{name_enc}}')] };
  for (const t of ['vpn', '发VPN给我', 'VPN 订阅导入']) {
    const { ctx, st } = mk(t);
    assert.match(await cards.exec(ctx, args, st), /没有点名/, t);
    assert.equal(cards.attsOf(st.artifacts).length, 0, t);
  }
  for (const t of ['我要 Shadowrocket 的一键导入', '要小火箭的', 'hiddify 怎么导入', '给我订阅链接']) {
    const { ctx, st } = mk(t);
    assert.match(await cards.exec(ctx, args, st), /已弹出/, t);
  }
  // 没有订阅卡片时不拦（用户直接要某个客户端的卡片）
  const st2 = { artifacts: [] };
  assert.match(await cards.exec({ vpnAllowed: true, userText: 'vpn' }, args, st2), /已弹出/);
});

test('chat_card：给模型的提示里用官方名 Shadowrocket，并要求没点名就不发', () => {
  const h = cards.systemHint(true) + JSON.stringify(cards.TOOL_DEF);
  assert.match(h, /Shadowrocket/); assert.match(h, /没点名就不要发/);
  assert.ok(!/小火箭一键|小火箭订阅|小火箭 =/.test(h), '提示里不再把「小火箭」当按钮名');
});


test('chat_card：Cookie 导入卡片传递域名和说明，不暴露 Cookie 值', async () => {
  const st = { artifacts: [] };
  const r = await cards.exec({ ...guest, userText: 'Muse 登录受地区限制' }, { kind: 'cookie_import', site: 'https://muse.ai/', title: '导入 Muse 登录态', body: '从自己的浏览器导出' }, st);
  assert.match(r, /Cookie 导入表单/);
  assert.deepEqual(cards.attsOf(st.artifacts), [{ kind: 'cookie_import', site: 'muse.ai', title: '导入 Muse 登录态', subtitle: '导入 muse.ai 的登录态', body: '从自己的浏览器导出' }]);
  assert.match(await cards.exec(guest, { kind: 'cookie_import', site: 'javascript:alert(1)', title: 'bad' }, { artifacts: [] }), /有效网站域名/);
});
