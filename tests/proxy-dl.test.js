'use strict';
/* 流式中转下载：签名校验、边拉边转发（不落盘）、Range、用户取消时断开上游、不是开放代理 */
const test = require('node:test'); const assert = require('node:assert/strict');
const http = require('http'); const dns = require('dns');
const H = require('../aegnt/aegnt-helpers');
H.assertPublicUrl = async (u) => new URL(u);
H.safeDnsLookup = dns.lookup;
process.env.RDL_IDLE_ABORT_MS = '200';
const proxyDl = require('../aegnt/proxy-dl'); proxyDl.init('s3cret');

const BODY = Buffer.alloc(300000, 7);
let up, upBase, proxy, pBase, upClosed = 0, hits = 0;
test.before(async () => {
  up = http.createServer((req, res) => {
    if (req.url === '/trickle') {   // 先发一半，停 600ms 再发另一半：用来验证「不用等下完就开始发给用户」
      hits++; res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': BODY.length });
      res.write(BODY.subarray(0, 150000)); setTimeout(() => res.end(BODY.subarray(150000)), 600); return;
    }
    if (req.url === '/f.apk') {
      hits++;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) { const a = +m[1], b = m[2] ? +m[2] : BODY.length - 1; res.writeHead(206, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Range': `bytes ${a}-${b}/${BODY.length}`, 'Content-Length': b - a + 1 }); return res.end(BODY.subarray(a, b + 1)); }
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': BODY.length, 'Accept-Ranges': 'bytes' }); return res.end(BODY);
    }
    if (req.url === '/jump') { res.writeHead(302, { Location: '/f.apk' }); return res.end(); }
    if (req.url === '/slow') { res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': 99999999 }); res.write(Buffer.alloc(65536)); req.on('close', () => { upClosed++; }); return; }
    if (req.url === '/page.apk') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>login</html>'); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r)); upBase = 'http://127.0.0.1:' + up.address().port;
  // 模拟 server.js 里的路由：登录账号 = 请求头 x-user
  proxy = http.createServer(async (req, res) => {
    const rd = proxyDl.verify(String(req.headers['x-user'] || ''), req.url);
    if (!rd) { res.writeHead(403); return res.end('bad'); }
    await proxyDl.stream(req, res, rd.url, rd.name);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r)); pBase = 'http://127.0.0.1:' + proxy.address().port;
});
test.after(() => { for (const s of [up, proxy]) { s.closeAllConnections && s.closeAllConnections(); s.close(); } });

const get = (path, headers) => new Promise((resolve, reject) => {
  http.get(pBase + path, { headers }, (res) => { const cs = []; res.on('data', (c) => cs.push(c)); res.on('end', () => resolve({ res, body: Buffer.concat(cs) })); }).on('error', reject);
});

test('完整转发：内容一致、attachment 头带中文文件名、有 Content-Length、跟随跳转', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/jump', '软件 v1.apk');
  assert.match(link, /^\/api\/rdl\?u=/);
  const { res, body } = await get(link, { 'x-user': 'u1' });
  assert.equal(res.statusCode, 200);
  assert.ok(body.equals(BODY));
  assert.equal(res.headers['content-length'], String(BODY.length));
  assert.match(res.headers['content-disposition'], /^attachment; filename\*=UTF-8''%E8%BD%AF%E4%BB%B6%20v1\.apk$/);
  assert.equal(res.headers['content-type'], 'application/octet-stream');
});
test('Range：断点续传返回 206 + Content-Range', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/f.apk', 'a.apk');
  const { res, body } = await get(link, { 'x-user': 'u1', Range: 'bytes=1000-1999' });
  assert.equal(res.statusCode, 206); assert.equal(body.length, 1000);
  assert.equal(res.headers['content-range'], 'bytes 1000-1999/' + BODY.length);
});
test('不是开放代理：别人的账号 / 改过的网址 / 过期 / 没密钥都不放行', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/f.apk', 'a.apk');
  assert.equal((await get(link, { 'x-user': 'u2' })).res.statusCode, 403, '账号不一致');
  assert.equal((await get(link, {})).res.statusCode, 403, '没登录');
  const forged = link.replace(/u=[\w-]+/, 'u=' + Buffer.from('http://evil.example/x').toString('base64url'));
  assert.equal((await get(forged, { 'x-user': 'u1' })).res.statusCode, 403, '改了网址签名就对不上');
  const old = link.replace(/e=\d+/, 'e=1');
  assert.equal((await get(old, { 'x-user': 'u1' })).res.statusCode, 403, '过期');
  assert.equal(proxyDl.signUrl('', upBase + '/f.apk', 'a'), '', '没账号不生成');
});
test('原地址返回网页（登录页等）→ 502，不把垃圾当文件发', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/page.apk', 'x.apk');
  const { res } = await get(link, { 'x-user': 'u1' });
  assert.equal(res.statusCode, 502);
});
test('边下边发：上游还没拉完，用户已经收到前半截；最终内容完整', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/trickle', 't.zip');
  const t0 = Date.now(); let firstAt = 0; const cs = [];
  await new Promise((resolve, reject) => {
    http.get(pBase + link, { headers: { 'x-user': 'u1' } }, (res) => { res.on('data', (c) => { if (!firstAt) firstAt = Date.now() - t0; cs.push(c); }); res.on('end', resolve); }).on('error', reject);
  });
  assert.ok(firstAt < 450, '第一批数据 ' + firstAt + 'ms 就到了（不用等上游全部下完）');
  assert.ok(Buffer.concat(cs).equals(BODY));
});
test('同一个文件再下一次：直接用临时文件，不再访问原网址；Range 也能读', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/f.apk', 'a.apk');
  await get(link, { 'x-user': 'u1' });
  const before = hits;
  const { res, body } = await get(link, { 'x-user': 'u1', Range: 'bytes=299000-' });
  assert.equal(hits, before, '没有再请求原网址');
  assert.equal(res.statusCode, 206); assert.equal(body.length, 1000);
});
test('用户取消下载 → 一会儿后断开上游（不会在服务器上白拉）', async () => {
  const link = proxyDl.signUrl('u1', upBase + '/slow', 'big.zip');
  await new Promise((resolve) => {
    const r = http.get(pBase + link, { headers: { 'x-user': 'u1' } }, (res) => { res.once('data', () => { r.destroy(); resolve(); }); });
  });
  for (let i = 0; i < 30 && !upClosed; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(upClosed, 1);
});
