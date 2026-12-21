'use strict';
/* 走真实的聊天工具循环：模型调 vpn_subscription → 工具被执行、卡片随回复带出、完整订阅链接不进模型上下文。 */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const create = require('../chat/chat-tool-loop');
const createVpn = require('../chat/vpn');

const SECRET = 'SECRETKEY9876';
const SUB = Buffer.from('vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@1.2.3.4:45933?type=tcp&security=reality#节点A\n').toString('base64');
const vpn = createVpn({
  axios: { get: async () => ({ data: SUB, headers: { 'subscription-userinfo': 'upload=0; download=0; total=0; expire=0' } }) },
  cfg: (k, d) => ({ VPN_SUB_URL: 'http://1.2.3.4:2096/sub/' + SECRET, VPN_NAME: 'Baili VPN' }[k] || d),
});

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vpnchat-'));
const script = []; const sent = [];
axios.post = async (url, payload) => {
  if (!payload.tools) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
  sent.push(payload);
  const n = script.shift(); if (!n) throw new Error('剧本用完');
  return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
};
const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
const run = create({
  vpn,
  makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [] }, x),
  errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
});
const ctxOf = (vpnAllowed) => ({ emit() {}, owner: 'u1', convKey: 'c1', developer: true, vpnAllowed, userText: '发VPN给我', tag: 't', aborted: () => false, liveView: null });
const msgs = [{ role: 'user', content: '发VPN给我' }];
const toolNames = (p) => (p.tools || []).map((t) => t.function.name);

test('授权账号：模型能看到 vpn_subscription，调用后回复带订阅卡片，且密钥不进模型上下文', async () => {
  script.length = 0; sent.length = 0;
  script.push(tc('vpn_subscription', {}));
  script.push({ role: 'assistant', content: '订阅卡片发你了，点上面的按钮就行。' });
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf(true));
  assert.ok(toolNames(sent[0]).includes('vpn_subscription'), '第一步就该提供这个工具');
  assert.match(sent[0].messages[0].content, /VPN 订阅/, '系统提示里有 VPN 说明');
  assert.match(r.content, /卡片/);
  assert.deepStrictEqual(r.atts.filter((a) => a.kind === 'vpn_sub').map((a) => [a.name, a.nodes]), [['Baili VPN', 1]]);
  const everything = JSON.stringify(sent) + JSON.stringify(r);
  assert.ok(!everything.includes(SECRET), '完整订阅密钥不能出现在发给模型的内容或返回里');
  assert.ok(!everything.includes('aaaaaaaa-bbbb'), 'uuid 不能出现');
  const toolMsg = sent[1].messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
  assert.match(toolMsg, /共 1 个节点/); assert.match(toolMsg, /节点A/);
});

test('没授权的账号：不给工具、不加系统提示', async () => {
  script.length = 0; sent.length = 0;
  script.push({ role: 'assistant', content: '这个我帮不了。' });
  const r = await run('m1', 'sys', msgs, { deep: false }, ctxOf(false));
  assert.ok(!toolNames(sent[0]).includes('vpn_subscription'));
  assert.ok(!/【VPN 订阅】/.test(sent[0].messages[0].content));
  assert.ok(!(r.atts || []).some((a) => a.kind === 'vpn_sub'));
});

test('开发者 + 配了面板：模型能看到 vpn_panel，聊天循环里能执行；非开发者看不到', async () => {
  const fakePanel = {
    configured: () => true,
    listInbounds: async () => [{ id: 1, remark: '主节点', protocol: 'vless', port: 443, enable: true, up: 0, down: 0, security: 'reality', network: 'tcp',
      clients: [{ email: 'owner', id: 'UUID-SECRET-1', subId: 'SUBSECRET', enable: true, totalGB: 0, expiryTime: 0, limitIp: 0, _stat: { up: 1024, down: 2048 } }] }],
    onlines: async () => ['owner'], findClient: () => null, defaultClient: () => null,
  };
  const vpn2 = createVpn({ axios: {}, cfg: (k, d) => d, panel: fakePanel });
  const run2 = create({
    vpn: vpn2,
    makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [] }, x),
    errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
  });
  script.length = 0; sent.length = 0;
  script.push(tc('vpn_panel', { action: 'overview' }));
  script.push({ role: 'assistant', content: '面板里有 1 个入站、1 个客户端。' });
  const r = await run2('m1', 'sys', msgs, { deep: false }, ctxOf(true));
  assert.ok(toolNames(sent[0]).includes('vpn_panel'));
  assert.match(sent[0].messages[0].content, /vpn_panel/);
  const toolMsg = sent[1].messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
  assert.match(toolMsg, /1 个入站，1 个客户端/); assert.match(toolMsg, /owner/);
  assert.ok(!(JSON.stringify(sent) + JSON.stringify(r)).includes('UUID-SECRET-1') && !(JSON.stringify(sent)).includes('SUBSECRET'));
  // 非开发者（只有 VPN 授权）：没有 vpn_panel
  script.length = 0; sent.length = 0;
  script.push({ role: 'assistant', content: '好的。' });
  await run2('m1', 'sys', msgs, { deep: false }, Object.assign(ctxOf(true), { developer: false }));
  assert.ok(toolNames(sent[0]).includes('vpn_subscription') && !toolNames(sent[0]).includes('vpn_panel'));
});

test('聊天卡片：模型调 chat_card 做小火箭导入卡片，卡片随回复带出，按钮里是占位符、密钥不进模型上下文', async () => {
  const run2 = create({
    vpn, cards: require('../chat/cards')(),
    makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [] }, x),
    errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
  });
  script.length = 0; sent.length = 0;
  script.push(tc('chat_card', { title: '小火箭一键导入', buttons: [
    { label: '一键导入小火箭', action: 'open', value: 'shadowrocket://add/sub://{{sub_b64}}?remark={{name_enc}}', primary: true },
    { label: '复制节点链接', action: 'copy', value: '{{node}}' },
  ] }));
  script.push({ role: 'assistant', content: '点上面的按钮就行。' });
  const r = await run2('m1', 'sys', [{ role: 'user', content: '我要小火箭的一键导入' }], { deep: false }, ctxOf(true));
  assert.ok(toolNames(sent[0]).includes('chat_card'), '模型能看到 chat_card');
  assert.match(sent[0].messages[0].content, /打开 App 的卡片/);
  const card = r.atts.find((a) => a.kind === 'card');
  assert.ok(card, '回复带出卡片'); assert.equal(card.buttons.length, 2);
  assert.match(card.buttons[0].value, /\{\{sub_b64\}\}/);
  const everything = JSON.stringify(sent) + JSON.stringify(r);
  assert.ok(!everything.includes(SECRET) && !everything.includes('aaaaaaaa-bbbb'), '真链接不进模型上下文，也不进返回');
});
