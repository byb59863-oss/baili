'use strict';
// 网页直链：发布 → 公开访问 → 上传 / 下载 / 共享数据 → 到期失效、移到文件库保留、删除下线
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
const wenjian = require('../files/wenjian');
const sitehost = require('../files/sitehost');
const swallowPool = require('./helpers/fake-wj-pool');

const pool = swallowPool();
wenjian.init({ getPool: () => pool, noTimers: true, log: () => {}, stashDays: 7, isDevSub: () => false });
sitehost.init({ secret: 'test-secret', log: () => {} });
const PAGE = '<!DOCTYPE html><html><body><h1>你好</h1></body></html>';
let base, server;
test.before(async () => {
  server = http.createServer((req, res) => sitehost.handle(req, res, (id) => wenjian.sitePage(id)));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());
const post = (url, body) => fetch(url, { method: 'POST', body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });

test('发布进缓存、可直接访问；签名不对打不开', async () => {
  const r = await wenjian.publishSite('u1', { name: 'a.html', content: PAGE });
  assert.strictEqual(r.tier, 'stash');
  assert.ok(r.expiresAt > Date.now());
  const shell = await fetch(base + r.url);
  assert.strictEqual(shell.status, 200);
  assert.doesNotMatch(shell.headers.get('content-security-policy'), /allow-same-origin/);
  const raw = await fetch(base + r.url + '/raw');
  assert.match(raw.headers.get('content-security-policy'), /^sandbox /);
  assert.doesNotMatch(raw.headers.get('content-security-policy'), /allow-same-origin/);
  const text = await raw.text();
  assert.ok(text.startsWith('<!DOCTYPE html><script>'));
  assert.match(text, /你好/);
  assert.strictEqual((await fetch(base + r.url.slice(0, -1) + (r.url.endsWith('0') ? '1' : '0'))).status, 404);
  await assert.rejects(wenjian.publishSite('u2', { id: r.id }), /不存在/);
});

test('上传 / 下载 / 删除 / 共享数据', async () => {
  const r = await wenjian.publishSite('u1', { name: 'b.html', content: PAGE + '<!-- b -->' });
  const api = base + r.url + '/api/';
  const up = await (await post(api + 'files?name=' + encodeURIComponent('../恶意.html'), '<script>alert(1)</script>')).json();
  assert.strictEqual(up.file.name, '.._恶意.html');
  const dl = await fetch(api + 'files/' + up.file.id);
  assert.match(dl.headers.get('content-disposition'), /^attachment/);   // 访客传的 html 绝不能在本站直接打开
  assert.strictEqual(dl.headers.get('content-type'), 'application/octet-stream');
  assert.strictEqual(await dl.text(), '<script>alert(1)</script>');
  assert.strictEqual(dl.headers.get('access-control-allow-origin'), '*');
  await post(api + 'data', { op: 'push', key: 'msg', value: 'hi' });
  await Promise.all(Array.from({ length: 10 }, () => post(api + 'data', { op: 'incr', key: 'n' })));
  const d = await (await fetch(api + 'data')).json();
  assert.deepStrictEqual(d.data, { msg: ['hi'], n: 10 });
  assert.strictEqual((await (await fetch(api + 'data?since=' + d.v)).json()).same, true);
  assert.strictEqual((await post(api + 'data', { op: 'set', key: '__proto__', value: 1 })).status, 400);
  assert.strictEqual((await post(api + 'data', { op: 'set', key: 'big', value: 'x'.repeat(210 * 1024) })).status, 413);
  assert.strictEqual((await post(api + 'files?name=big.bin', Buffer.alloc(sitehost.LIMIT.file + 1))).status, 413);
  assert.strictEqual((await post(api + 'delete', { id: up.file.id })).status, 200);
  assert.strictEqual((await fetch(api + 'files/' + up.file.id)).status, 404);
});

test('缓存到期失效并删掉访客数据；移到文件库的保留；删除即下线', async () => {
  const a = await wenjian.publishSite('u3', { name: 'c.html', content: PAGE + '<!-- c -->' });
  const b = await wenjian.publishSite('u3', { name: 'd.html', content: PAGE + '<!-- d -->' });
  for (const x of [a, b]) await post(base + x.url + '/api/files?name=f.txt', 'abc');
  pool.rows.find((r) => r.id === b.id).tier = 'page';
  for (const r of pool.rows.filter((r) => r.owner_key === 'u3')) r.tier_at = Date.now() - 8 * 24 * 3600 * 1000;
  assert.strictEqual((await fetch(base + a.url)).status, 404);   // 还没跑清理就已经失效
  await wenjian.purgeExpired();
  assert.ok(!sitehost.listIds().includes(a.id));
  assert.ok(sitehost.listIds().includes(b.id));
  assert.strictEqual((await fetch(base + b.url + '/raw')).status, 200);
  assert.strictEqual((await wenjian.publishSite('u3', { id: b.id })).expiresAt, 0);
  await wenjian.purgeOwner('u3');
  assert.strictEqual((await fetch(base + b.url)).status, 404);
  assert.ok(!sitehost.listIds().includes(b.id));
});

test('「想怎么写怎么写」不是提问，不能拦掉网页生成；真提问照样拦', () => {
  const { pageBlockedForQuestion } = require('../chat/chat-tool-helpers');
  for (const t of ['你自己写代码想怎么写怎么写', '随便，你看着办', '想做什么就做什么', '怎么都行，自由发挥', '你写点代码']) assert.strictEqual(pageBlockedForQuestion(t), false, t);
  for (const t of ['图片是不是代码', '这是怎么回事', '你写代码一般怎么写？', '随便问一下，这是什么原理', '为什么写代码会报错']) assert.strictEqual(pageBlockedForQuestion(t), true, t);
});
