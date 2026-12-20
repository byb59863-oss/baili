'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const R = require('../account/apirelay');

const mem = new Map();
const readBody = (req) => new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } }); });
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok('http://127.0.0.1:' + s.address().port)));

test('额度、签到、申请、中转、管理', async () => {
  const up = http.createServer(async (req, res) => {
    const b = await readBody(req);
    assert.equal(req.headers.authorization, 'Bearer upstream-secret');
    assert.equal(b.model, 'SCNet-Max');
    const usage = { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 };
    if (!b.stream) return res.end(JSON.stringify({ model: 'SCNet-Max', choices: [{ message: { content: 'hi' } }], usage }));
    res.write('data: {"model":"SCNet-Max","choices":[{"delta":{"content":"hi"}}]}\n\n');
    res.end('data: ' + JSON.stringify({ model: 'SCNet-Max', choices: [], usage }) + '\n\ndata: [DONE]\n\n');
  });
  const upBase = await listen(up);
  R.init({ store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => mem.set(k, JSON.stringify(v)) },
    isDevEmail: (e) => e === 'dev@x', isBanned: () => false, readBody, upstream: () => ({ base: upBase, key: 'upstream-secret', model: 'SCNet-Max' }) });
  const srv = http.createServer((req, res) => {
    if (R.relayPath(req.url)) return R.handleV1(req, res);
    const who = req.headers['x-who'];
    return R.handleApi(req, res, who ? { sub: who, email: who + '@x' } : null, who === 'dev');
  });
  const base = await listen(srv);
  const api = async (who, path, body, extra) => { const r = await fetch(base + '/api/quota/' + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ 'x-who': who, 'Content-Type': 'application/json' }, extra), body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };
  const chat = (key, body) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify(Object.assign({ messages: [{ role: 'user', content: 'x' }] }, body)) });

  assert.equal((await api('', 'me'))[0], 401);
  assert.equal((await api('a', 'me'))[1].left, 2000000);
  assert.equal((await api('a', 'sign', {}))[1].limit, 5000000);
  assert.equal((await api('a', 'sign', {}))[0], 409);
  assert.equal((await api('a', 'apply', {}, { 'Sec-Fetch-Site': 'cross-site' }))[0], 403);
  // 反向代理场景：Origin 和 Node 看到的 Host 不一样，正常请求不能被拦
  assert.equal((await api('b', 'sign', {}, { Origin: 'https://baili.bond', 'Sec-Fetch-Site': 'same-origin' }))[0], 200);
  const key = (await api('a', 'apply', {}))[1].newKey;
  assert.match(key, /^sk-baili-/);
  assert.equal((await api('a', 'apply', {}))[0], 409);
  assert.ok(!mem.get('relay').includes(key), '不存明文 Key');

  assert.equal((await chat('sk-baili-wrong', {})).status, 401);
  const j = await (await chat(key, {})).json();
  assert.equal(j.model, 'baili');
  const sse = await (await chat(key, { stream: true })).text();
  assert.ok(sse.includes('[DONE]') && !sse.includes('SCNet'));
  assert.equal((await api('a', 'me'))[1].used, 200);

  assert.equal((await api('a', 'admin'))[0], 403);
  assert.equal((await api('dev', 'admin'))[1].users.find((u) => u.sub === 'a').today, 200);
  await api('dev', 'admin/user', { sub: 'a', op: 'daily', value: 0 });
  await api('dev', 'admin/settings', { bonus: 0 });
  R.add('a', 5000000);
  assert.equal((await chat(key, {})).status, 429);
  assert.throws(() => R.check('a'), /用完/);
  await api('dev', 'admin/user', { sub: 'a', op: 'revoke' });
  assert.equal((await chat(key, {})).status, 401);
  srv.close(); up.close(); srv.closeAllConnections(); up.closeAllConnections();
});

test('北京时间 00:00:01 换日', () => {
  assert.equal(R.dayOf(Date.parse('2026-11-29T00:00:00+08:00')), '2026-11-28');
  assert.equal(R.dayOf(Date.parse('2026-11-29T00:00:01+08:00')), '2026-11-29');
});

test('通用适配：CORS 预检、多种路径与 Key 头、任意模型名、上游 429 自动重试', async (t) => {
  // This test verifies two 429 retries; the provider limiter defaults to zero
  // retries unless the provider explicitly opts in. Keep the test isolated from
  // the machine's .env and restore the caller's setting when it finishes.
  const priorRetry429 = process.env.SCNET_RETRY_429;
  process.env.SCNET_RETRY_429 = '2';
  t.after(() => {
    if (priorRetry429 === undefined) delete process.env.SCNET_RETRY_429;
    else process.env.SCNET_RETRY_429 = priorRetry429;
  });
  const seen = [];
  let mode = 'flaky', hitsUp = 0;
  const up = http.createServer(async (req, res) => {
    const b = await readBody(req); hitsUp++; seen.push(b);
    if (mode === 'always429' || (mode === 'flaky' && hitsUp <= 2)) { res.writeHead(429, { 'Retry-After': '0' }); return res.end('Request Rate Reaches Maximum Limit'); }
    res.end(JSON.stringify({ model: 'SCNet-Max', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 10 } }));
  });
  const upBase = await listen(up);
  const m2 = new Map();
  R.init({ store: { get: (k, d) => (m2.has(k) ? JSON.parse(m2.get(k)) : d), set: (k, v) => m2.set(k, JSON.stringify(v)) },
    isDevEmail: () => false, isBanned: () => false, readBody, limiter: require('../chat/provider-limiter'),
    upstream: () => ({ base: upBase, key: 'upstream-secret', model: 'SCNet-Max', provider: 'scnet' }) });
  const srv = http.createServer((req, res) => {
    if (R.relayPath(req.url)) return R.handleV1(req, res);
    return R.handleApi(req, res, { sub: 'u', email: 'u@x' }, false);
  });
  const base = await listen(srv);
  const key = (await (await fetch(base + '/api/quota/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).newKey;
  const body = (extra) => JSON.stringify(Object.assign({ model: 'gpt-4o-mini', messages: [{ role: 'developer', content: 'be brief' }, { role: 'user', content: 'x' }] }, extra));

  // 预检：不带 Key 也要放行，并照抄浏览器要求的头
  const pre = await fetch(base + '/v1/chat/completions', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,x-stainless-os' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
  // 错误响应也带 CORS 头，且是 OpenAI 的错误格式
  const bad = await fetch(base + '/v1/models', { headers: { Authorization: 'Bearer nope' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('access-control-allow-origin'), '*');
  assert.equal((await bad.json()).error.code, 'invalid_api_key');

  // /models、/api/v1/models/<任意名>
  assert.equal((await (await fetch(base + '/models', { headers: { Authorization: 'Bearer ' + key } })).json()).data[0].id, 'baili');
  assert.equal((await (await fetch(base + '/api/v1/models/gpt-4o-mini', { headers: { 'x-api-key': key } })).json()).id, 'gpt-4o-mini');

  // /api/v1 路径 + x-api-key 头 + 任意模型名 + developer 角色；上游前两次 429，第三次成功
  const r1 = await fetch(base + '/api/v1/chat/completions', { method: 'POST', headers: { 'x-api-key': key }, body: body() });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).model, 'baili');
  assert.equal(hitsUp, 3);
  assert.equal(seen[2].model, 'SCNet-Max');
  assert.equal(seen[2].messages[0].role, 'system');

  // 只填到域名的客户端：/chat/completions
  mode = 'ok';
  assert.equal((await fetch(base + '/chat/completions', { method: 'POST', headers: { 'api-key': key }, body: body() })).status, 200);

  // 一直 429：重试用完后给 429 + Retry-After，格式是 rate_limit_error
  mode = 'always429';
  const r2 = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: body() });
  assert.equal(r2.status, 429);
  assert.ok(r2.headers.get('retry-after'));
  assert.equal((await r2.json()).error.type, 'rate_limit_error');

  // 请求体不是对象：400，不能把服务打挂
  assert.equal((await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: 'null' })).status, 400);
  srv.close(); up.close(); srv.closeAllConnections(); up.closeAllConnections();
});
