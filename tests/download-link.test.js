'use strict';
/* send_download_link：只探测直链（读响应头就断开）→ 发「点了直接下载」的卡片；文件不经过服务器。
 * 本地测试服务器是内网地址，所以把公网校验临时换成放行（真实的校验逻辑在 aegnt-helpers，别处另有测试）。 */
const test = require('node:test'); const assert = require('node:assert/strict');
const http = require('http'); const dns = require('dns');
const H = require('../aegnt/aegnt-helpers');
H.assertPublicUrl = async (u) => new URL(u);
H.safeDnsLookup = dns.lookup;
const { probeFile, pickMode } = require('../aegnt/file-fetch');
const proxyDl = require('../aegnt/proxy-dl'); proxyDl.init('test-secret');

let srv, base, bodyBytesSent = 0;
test.before(async () => {
  srv = http.createServer((req, res) => {
    if (req.url === '/app.apk') { res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': '52428800' }); bodyBytesSent += 1; res.write(Buffer.alloc(65536)); return; }   // 不结束：探测不该等整个文件
    if (req.url === '/dl') { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': "attachment; filename*=UTF-8''%E6%89%8B%E5%86%8C.pdf", 'Content-Length': '1234' }); return res.end(Buffer.alloc(1234)); }
    if (req.url === '/inline.pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': '99' }); return res.end(Buffer.alloc(99)); }
    if (req.url === '/page') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<html>登录</html>'); }
    if (req.url === '/jump') { res.writeHead(302, { Location: '/app.apk' }); return res.end(); }
    res.writeHead(404); res.end('nope');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + srv.address().port;
});
test.after(() => { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); });

test('probeFile：二进制文件直链 → 文件名 / 大小对，且不等整个文件下完（秒回）', async () => {
  const t0 = Date.now();
  const r = await probeFile(base + '/app.apk', 'v2rayNG.apk');
  assert.equal(r.name, 'v2rayNG.apk'); assert.equal(r.size, 52428800);
  assert.ok(Date.now() - t0 < 2000, '只读响应头，不下载正文');
});
test('probeFile：跟随跳转；没给文件名就用地址里的名字', async () => {
  const r = await probeFile(base + '/jump');
  assert.equal(r.name, 'app.apk'); assert.equal(r.size, 52428800);
});
test('probeFile：attachment 头里的中文文件名；https 的 attachment / 二进制 = frame，http 一律 tab', async () => {
  const r = await probeFile(base + '/dl');
  assert.equal(r.name, '手册.pdf'); assert.equal(r.size, 1234);
  assert.equal(r.mode, 'tab', 'http 链接：浏览器会拦「从 https 页面发起的不安全下载」，所以走新标签页');
});
test('pickMode：https 的 attachment / 二进制 = frame（当前页直接下）；会被浏览器显示的类型或 http = tab', () => {
  assert.equal(pickMode('https://github.com/x/y/releases/download/v1/app.apk', 'application/vnd.android.package-archive', false), 'frame');
  assert.equal(pickMode('https://a.com/f', 'application/octet-stream', false), 'frame');
  assert.equal(pickMode('https://a.com/f.pdf', 'application/pdf', true), 'frame', '有 attachment 头：浏览器会下载而不是显示');
  assert.equal(pickMode('https://a.com/f.pdf', 'application/pdf', false), 'tab');
  assert.equal(pickMode('https://a.com/pic.png', 'image/png', false), 'tab');
  assert.equal(pickMode('http://a.com/app.apk', 'application/octet-stream', true), 'tab');
});
test('probeFile：网页 / 404 不是文件直链，直接报错（不会发一张下不了的卡片）', async () => {
  await assert.rejects(() => probeFile(base + '/page'), /网页，不是文件直链/);
  await assert.rejects(() => probeFile(base + '/missing'), /HTTP 404/);
});
test('probeFile：没有 attachment 的 pdf 会被浏览器直接显示 → tab', async () => {
  const r = await probeFile(base + '/inline.pdf');
  assert.equal(r.mode, 'tab');
});

test('聊天流程：模型调 send_download_link → 回复带下载卡片（同源中转地址、不存文件库）', async () => {
  const axios = require('axios'); const fs = require('fs'); const os = require('os'); const path = require('path');
  const core = require('../aegnt/aegnt-agent'); const create = require('../chat/chat-tool-loop');
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const script = []; const sent = [];
  axios.post = async (url, payload) => {
    if (!payload.tools) return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"ok":true,"unsupported":[]}' } }] } };
    sent.push(payload); const n = script.shift(); if (!n) throw new Error('剧本用完');
    return { data: { choices: [{ finish_reason: n.tool_calls ? 'tool_calls' : 'stop', message: n }] }, usage: {} };
  };
  const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
  const saved = [];
  const run = create({
    cards: require('../chat/cards')(),
    makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [], fileLibSave: async (...a) => { saved.push(a); return { id: 'x' }; } }, x),
    errMsg: (e) => e.message, CHAT_TOOL_STEPS: 30, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'off', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core, DATA_DIR: DATA,
  });
  const ctx = { emit() {}, owner: 'u1', convKey: 'c1', developer: true, userText: '发软件给我', tag: 't', aborted: () => false, liveView: null };
  const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  script.push(tc('send_download_link', { url: base + '/jump', filename: 'v2rayNG.apk', title: 'v2rayNG 安卓客户端', body: '通用版，装好后回来点订阅卡片导入。', button: '下载安装包' }));
  script.push({ role: 'assistant', content: 'v2rayNG 发你了，点一下就下载。' });
  const r = await run('m1', 'sys', [{ role: 'user', content: '发软件给我' }], { deep: false }, ctx);
  assert.ok(sent[0].tools.map((t) => t.function.name).includes('send_download_link'), '模型能看到这个工具');
  const card = (r.atts || []).find((a) => a.kind === 'card');
  assert.ok(card, '回复带出 AI 自己写的下载卡片');
  assert.equal(card.title, 'v2rayNG 安卓客户端'); assert.equal(card.body, '通用版，装好后回来点订阅卡片导入。');
  assert.equal(card.buttons[0].label, '下载安装包'); assert.equal(card.buttons[0].action, 'open');
  assert.match(card.buttons[0].value, /^\/api\/rdl\?u=/); assert.ok(!card.buttons[0].value.includes('127.0.0.1'), '卡片里不暴露原网址明文');
  assert.match(card.subtitle, /50\.0 MB/);
  assert.ok(!(r.atts || []).some((a) => a.kind === 'file' || a.kind === 'rfile' || a.kind === 'vpn_sub'), '没有旧的文件卡片，也没有节点卡片');
  assert.equal(saved.length, 0, '没有下载到服务器、没有存文件库');
});
