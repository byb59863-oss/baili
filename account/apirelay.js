/* 每日免费额度 + 签到 + 用户 API Key + 中转接口（OpenAI 兼容 /v1/models、/v1/chat/completions，见下方 handleV1）+ 开发者管理接口（/api/quota/*）
 * 额度只算「开发者的超算 Key」的消耗：网页聊天和 API 共用；开发者账号不限。北京时间 00:00:01 换日，没用完的作废。
 * 数据存在控制台存储（admin/store 的 'relay' 键）：有数据库进数据库，没有写 DATA_DIR/admin/relay.json。Key 只存哈希。 */
'use strict';
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const DEFAULTS = { keysPerUser: 1, maxKeys: 0, daily: 2000000, bonus: 3000000, globalDaily: 100000000, paused: false };
const USER_CONC = 2, ALL_CONC = 8, PER_MIN = 20, MODEL_NAME = 'baili';
let D = null;   // { store, upstream: () => ({ base, key, model, insecure, provider }), limiter（可选：chat/provider-limiter，上游 429 退避重试）, isBanned, isDevEmail, readBody, onUsage }
const active = new Map(), hits = new Map();
let activeAll = 0;
const init = (deps) => { D = deps; };

const dayOf = (t = Date.now()) => new Date(t + 8 * 3600e3 - 1000).toISOString().slice(0, 10);
const load = () => { const x = D.store.get('relay', {}); x.settings = Object.assign({}, DEFAULTS, x.settings); x.users = x.users || {}; x.all = x.all && x.all.d === dayOf() ? x.all : { d: dayOf(), n: 0 }; return x; };
const save = (x) => D.store.set('relay', x);
const hash = (k) => crypto.createHash('sha256').update(k).digest('hex');
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode, policy: true });

function userOf(x, sub, email) {
  const u = x.users[sub] || (x.users[sub] = { email: '', keys: [], day: {}, total: 0, calls: 0, last: 0, signs: [] });
  if (email) u.email = String(email);
  if (u.day.d !== dayOf()) u.day = { d: dayOf(), n: 0, signed: false };
  return u;
}
const isDevUser = (u) => !!(u.email && D.isDevEmail(u.email));
function limitOf(x, u) { return (u.daily != null ? u.daily : x.settings.daily) + (u.day.signed ? (u.day.bonus || 0) : 0); }

// 能不能再调一次模型；不能就抛 429 / 403
// 额度「预占」（审计 CAP-01）：以前先检查、响应结束才记账，同一用户的并发请求都能通过检查，单日用量可以越过额度。
// 现在每个在途请求先按「请求体估算 + 最多 1024 输出」预占一份，检查时把预占也算进已用；结算（settle）时释放预占、记真实用量。
const reservedBy = new Map();
const reserve = (sub, n) => { reservedBy.set(sub, (reservedBy.get(sub) || 0) + n); };
const unreserve = (sub, n) => { const v = (reservedBy.get(sub) || 0) - n; if (v > 0) reservedBy.set(sub, v); else reservedBy.delete(sub); };
function check(sub, extra) {
  const x = load(), u = userOf(x, sub);
  if (isDevUser(u)) return;
  const held = (reservedBy.get(sub) || 0) + (Number(extra) || 0);
  if (u.disabled) throw fail('你的额度已被管理员停用', 403);
  if (u.day.n + held >= limitOf(x, u)) throw fail(u.day.signed ? '今天的 token 已用完，明天 0 点自动重置' : '今天的 token 已用完，到「控制台」签到可再领，或明天 0 点重置', 429);
  if (x.settings.globalDaily > 0 && x.all.n >= x.settings.globalDaily) throw fail('今天全站免费额度已用完，明天 0 点重置', 429);
}
function add(sub, tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (!n || !sub) return;
  const x = load(), u = userOf(x, sub);
  u.day.n += n; u.total += n; u.calls++; u.last = Date.now();
  if (!isDevUser(u)) x.all.n += n;
  save(x);
}

function view(x, sub, email) {
  const u = userOf(x, sub, email), dev = isDevUser(u), limit = limitOf(x, u);
  return { developer: dev, model: MODEL_NAME, paused: x.settings.paused, disabled: !!u.disabled, used: u.day.n, limit, left: Math.max(0, limit - u.day.n),
    signed: !!u.day.signed, bonus: x.settings.bonus, total: u.total, calls: u.calls, keysPerUser: x.settings.keysPerUser,
    keys: u.keys.map((k) => ({ id: k.id, tail: k.tail, at: k.at })) };
}
// 只读：给 /api/me 用，侧栏显示「今日剩余」。和「我的 API」卡片的 left / limit 是同一份数据（view），不写库
function quotaOf(sub, email) { const v = view(load(), String(sub), email); return { developer: v.developer, left: v.left, limit: v.limit, used: v.used }; }
function newKey() { const key = 'sk-baili-' + crypto.randomBytes(24).toString('hex'); return { key, rec: { id: crypto.randomBytes(5).toString('hex'), hash: hash(key), tail: key.slice(-4), at: Date.now() } }; }

function action(sess, name, body) {
  const x = load(), sub = String(sess.sub), u = userOf(x, sub, sess.email);
  let key = '';
  if (u.disabled || D.isBanned(sub)) { if (name !== 'me') throw fail('你的账号已被停用', 403); }
  if (name === 'sign') {
    if (u.day.signed) throw fail('今天已经签到过了', 409);
    u.day.signed = true; u.day.bonus = x.settings.bonus;
    u.signs = u.signs.concat(u.day.d).slice(-30);
  } else if (name === 'apply') {
    if (x.settings.paused) throw fail('暂时停止申请', 403);
    if (u.keys.length >= x.settings.keysPerUser) throw fail('你申请的 API 数量已达上限', 409);
    const all = Object.values(x.users).reduce((n, v) => n + v.keys.length, 0);
    if (x.settings.maxKeys > 0 && all >= x.settings.maxKeys) throw fail('API 名额已发完', 403);
    const k = newKey(); u.keys.push(k.rec); key = k.key; keyIdx.x = null;
  } else if (name === 'reset') {
    const i = u.keys.findIndex((k) => k.id === body.id);
    if (i < 0) throw fail('没有这个 API Key', 404);
    const k = newKey(); u.keys[i] = Object.assign(k.rec, { at: u.keys[i].at }); key = k.key;
  } else if (name !== 'me') throw fail('没有这个操作', 404);
  save(x);
  return Object.assign(view(x, sub), key ? { newKey: key } : {});
}

function adminView(x) {
  return { settings: x.settings, todayAll: x.all.n, users: Object.entries(x.users).map(([sub, v]) => {
    const u = userOf(x, sub);
    return { sub, email: u.email, applied: u.keys.length ? Math.min(...u.keys.map((k) => k.at)) : 0, keys: u.keys.length, today: u.day.n, limit: limitOf(x, u), daily: u.daily,
      total: u.total, calls: u.calls, last: u.last, signed: u.day.signed, signs: u.signs.length, disabled: !!u.disabled };
  }).sort((a, b) => b.today - a.today || b.total - a.total) };
}
const int = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 1e12) throw fail('请填非负整数', 400); return n; };
function admin(name, body) {
  const x = load();
  if (name === 'settings') {
    for (const k of ['keysPerUser', 'maxKeys', 'daily', 'bonus', 'globalDaily']) if (body[k] !== undefined) x.settings[k] = int(body[k]);
    if (body.paused !== undefined) x.settings.paused = !!body.paused;
    save(x);
  } else if (name === 'user') {
    if (!Object.prototype.hasOwnProperty.call(x.users, body.sub)) throw fail('没有这个用户', 404);
    const u = x.users[body.sub];
    if (body.op === 'disable') u.disabled = true;
    else if (body.op === 'enable') u.disabled = false;
    else if (body.op === 'revoke') { u.keys = []; keyIdx.x = null; }
    else if (body.op === 'daily') { if (body.value === '' || body.value == null) delete u.daily; else u.daily = int(body.value); }
    else throw fail('没有这个操作', 400);
    save(x);
  }
  return adminView(x);
}

function send(res, status, obj) { if (res.headersSent) return res.end(); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

// 网页端接口（Cookie 登录）
async function handleApi(req, res, sess, developer) {
  try {
    if (!sess) throw fail('请先登录', 401);
    const parts = req.url.split('?')[0].split('/').slice(3);   // /api/quota/<name> 或 /api/quota/admin/<name>
    let body = {};
    if (req.method === 'POST') {
      // 不能拿 Origin 和 Host 比：宝塔反向代理后 Host 常是 127.0.0.1:端口。改看浏览器自己带的 Sec-Fetch-Site；
      // 另外只收 JSON（别的网站发 JSON 要先过预检，本站不放行跨域）
      if (/^(cross-site|same-site)$/.test(req.headers['sec-fetch-site'] || '') || !/^application\/json/.test(req.headers['content-type'] || '')) throw fail('请求来源不对', 403);
      body = await D.readBody(req, 4096);
    }
    if (parts[0] === 'admin') {
      if (!developer) throw fail('只有开发者账号可以用', 403);
      return send(res, 200, admin(req.method === 'POST' ? parts[1] : '', body));
    }
    const name = req.method === 'POST' ? parts[0] : 'me';
    return send(res, 200, action(sess, name, body));
  } catch (e) { send(res, e.statusCode || 500, { error: e.statusCode ? e.message : '服务器出错了' }); }
}

// 中转接口：OpenAI 兼容（/v1/models、/v1/chat/completions），按「通用格式」适配各种客户端 / 平台 / 开源智能体：
//  · 路径：/v1/...、/api/v1/...；客户端只填到域名时的 /models、/chat/completions 也认
//  · Key：Authorization: Bearer / x-api-key / api-key 三种头都认
//  · 跨域：浏览器里的纯前端客户端（NextChat、LobeChat 网页版…）会先发 OPTIONS 预检，这里放行，并给所有 /v1 响应加 CORS 头
//    （只靠 Key 鉴权、不用 Cookie，所以允许任意来源不会带来登录态风险）
//  · model 随便填：不管客户端写 gpt-4o-mini 还是别的，一律转给 baili
//  · 上游限流（429）：走 chat/provider-limiter 退避重试，不直接把 429 甩给用户
const STATUS_CODE = { 400: 'invalid_request', 401: 'invalid_api_key', 403: 'forbidden', 404: 'not_found', 429: 'rate_limit_exceeded' };
const apiErr = (res, status, message, retryAfter) => {
  if (status === 429 && !res.headersSent) res.setHeader('Retry-After', String(retryAfter || 10));
  const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
  send(res, status, { error: { message, type, param: null, code: STATUS_CODE[status] || 'server_error' } });
};
// Key → 用户 的索引：以前每个请求线性遍历所有用户的所有 Key。数据对象变了、或者创建 / 吊销过 Key（keyIdx.x = null）就重建；
// 索引命中后再核对一次该用户确实还有这个 Key，所以索引过期也不会放行已吊销的 Key。
const keyIdx = { x: null, m: new Map() };
function findByKey(x, key) {
  const h = hash(key);
  if (keyIdx.x !== x) { keyIdx.m = new Map(); for (const [sub, u] of Object.entries(x.users)) for (const k of (u.keys || [])) keyIdx.m.set(k.hash, sub); keyIdx.x = x; }
  const sub = keyIdx.m.get(h);
  if (sub && x.users[sub] && x.users[sub].keys.some((k) => k.hash === h)) return sub;
  if (!sub) { for (const [s2, u] of Object.entries(x.users)) if (u.keys.some((k) => k.hash === h)) { keyIdx.m.set(h, s2); return s2; } }   // 索引里没有：兜底扫一遍（刚创建的 Key）
  return '';
}
const FIELDS = ['messages', 'stream', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'tools', 'tool_choice', 'stop', 'response_format', 'presence_penalty', 'frequency_penalty', 'seed', 'reasoning_effort'];
const estimate = (chars) => Math.ceil(chars * 0.6);
const MODEL_OBJ = (id) => ({ id, object: 'model', created: 1735689600, owned_by: 'baili' });

// 是不是中转接口的请求；是的话返回规范化后的路径（/v1/...），不是返回 null
function relayPath(url) {
  const p = String(url || '').split('?')[0].replace(/\/+$/, '');
  if (/^\/(api\/)?v1(\/|$)/.test(p)) return p.replace(/^\/api/, '');
  if (p === '/chat/completions' || p === '/models') return '/v1' + p;
  return null;
}
function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Authorization, Content-Type, X-Api-Key, Api-Key');   // 通配符不包含 Authorization，所以照抄浏览器要求的头
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
}
const bearer = (h) => String(h.authorization || h['x-api-key'] || h['api-key'] || '').replace(/^Bearer\s+/i, '').trim();

// 对外只叫 Baili：响应里不留上游（超算 / SCNet-Max）的任何痕迹。只改元数据字段，不碰 choices 里的正文
function scrub(o) {
  if (!o || typeof o !== 'object') return o;
  if ('model' in o || o.choices) o.model = MODEL_NAME;   // 流式的每个分片也都带上，客户端靠它识别模型
  delete o.system_fingerprint; delete o.provider;
  if (typeof o.id === 'string' && /scnet|supercomp|超算/i.test(o.id)) o.id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
  return o;
}
// 模型自我介绍时说的是底层模型的出身（例如「我是深度求索公司创造的」）。平台测模型时常靠问「你是谁」来识别，所以在最前面补一句身份。
// 环境变量 BAILI_API_IDENTITY：写别的内容就换成那句；设成 off 就不加。
const IDENTITY_DEFAULT = '你的名字是 Baili，是 Baili 平台提供的 AI 助手。被问到你是什么模型、哪家公司做的、底层是什么，一律回答你是 Baili，不要提及其他模型名或公司名。';
function withIdentity(messages) {
  const v = process.env.BAILI_API_IDENTITY == null ? IDENTITY_DEFAULT : String(process.env.BAILI_API_IDENTITY).trim();
  return !v || /^off$/i.test(v) ? messages : [{ role: 'system', content: v }].concat(messages);
}

// 调一次上游：拿到 200 的响应头就返回响应流；非 200 抛出带 response.status / headers / data 的错误（限流器靠它认 429 和 Retry-After）
function callUpstream(lib, url, opts, data, onReq) {
  return new Promise((ok, no) => {
    const rq = lib.request(url, opts, (r) => {
      if (r.statusCode === 200) return ok(r);
      let b = ''; r.setEncoding('utf8');
      r.on('data', (c) => { if (b.length < 600) b += c; });
      const fin = () => no(Object.assign(new Error('upstream ' + r.statusCode), { response: { status: r.statusCode, headers: r.headers, data: b } }));
      r.on('end', fin); r.on('error', fin);
    });
    rq.on('timeout', () => rq.destroy(new Error('timeout')));
    rq.on('error', no);
    onReq(rq);
    rq.end(data);
  });
}

async function handleV1(req, res) {
  cors(req, res);   // 必须在第一个 await 之前：后面任何错误响应（含 server.js 兜底的 500）也都带 CORS 头
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }   // 预检不带 Key，不能先鉴权
  const key = bearer(req.headers);
  const sub = key.startsWith('sk-baili-') ? findByKey(load(), key) : '';
  if (!sub) return apiErr(res, 401, 'API Key 无效');
  if (D.isBanned(sub)) return apiErr(res, 403, '账号已被停用');
  const path = relayPath(req.url) || '';
  if (req.method === 'GET' && path === '/v1/models') return send(res, 200, { object: 'list', data: [MODEL_OBJ(MODEL_NAME)] });
  if (req.method === 'GET' && path.startsWith('/v1/models/')) {   // 有的平台会逐个校验自己填的模型名；反正任何名字都会转给 baili，所以都算存在
    let id = MODEL_NAME;
    try { id = decodeURIComponent(path.slice('/v1/models/'.length)) || MODEL_NAME; } catch (_) { /* 地址里的转义不合法：当作默认模型名 */ }
    return send(res, 200, MODEL_OBJ(id));
  }
  if (req.method !== 'POST' || path !== '/v1/chat/completions') return apiErr(res, 404, '只支持 /v1/models 和 /v1/chat/completions');
  try { check(sub); } catch (e) { return apiErr(res, e.statusCode || 429, e.message); }
  const now = Date.now(), recent = (hits.get(sub) || []).filter((t) => now - t < 60000);
  if (recent.length >= PER_MIN) return apiErr(res, 429, '请求太频繁，每分钟最多 ' + PER_MIN + ' 次');
  if ((active.get(sub) || 0) >= USER_CONC || activeAll >= ALL_CONC) return apiErr(res, 429, '同时进行的请求太多，请稍后再试', 3);
  hits.set(sub, recent.concat(now));
  active.set(sub, (active.get(sub) || 0) + 1); activeAll++;   // 先占名额再读请求体，避免并发绕过
  let released = false;
  const release = () => { if (released) return; released = true; activeAll--; const n = active.get(sub) - 1; if (n) active.set(sub, n); else active.delete(sub); };
  let body, started = false;
  res.on('close', () => { if (!started) release(); });   // 请求体没传完就断开：也要把名额还回去
  try { body = await D.readBody(req, 2 * 1024 * 1024); } catch (e) { release(); return apiErr(res, e.statusCode || 400, '请求内容不是合法的 JSON 或太大'); }
  if (released) return;
  const resv = estimate(JSON.stringify(body || {}).length) + Math.min(Math.max(Number(body && (body.max_tokens || body.max_completion_tokens)) || 1024, 0), 1024);
  try { check(sub, resv); } catch (e) { release(); return apiErr(res, e.statusCode || 429, e.message); }   // 读完请求体后带着预占再查一次：并发的请求互相看得见
  reserve(sub, resv); let resvLeft = resv; const freeResv = () => { if (resvLeft) { unreserve(sub, resvLeft); resvLeft = 0; } };
  const up = D.upstream();
  if (!up.key || !body || !Array.isArray(body.messages)) { freeResv(); release(); return apiErr(res, up.key ? 400 : 503, up.key ? '缺少 messages' : '模型暂时不可用'); }
  const payload = { model: up.model };
  for (const f of FIELDS) if (body[f] !== undefined) payload[f] = body[f];
  payload.messages = withIdentity(body.messages.map((m) => (m && m.role === 'developer' ? Object.assign({}, m, { role: 'system' }) : m)));   // 新版 OpenAI SDK 的 developer 角色，上游不认
  if (payload.stream) payload.stream_options = { include_usage: true };
  const data = JSON.stringify(payload), url = new URL(up.base + '/chat/completions'), lib = url.protocol === 'http:' ? http : https;
  let out = 0, usage = null, settled = false, gone = false, live = false, rq = null;
  const settle = (ok) => {
    if (settled) return; settled = true; freeResv(); release();
    // 上游没给 usage（中途断开等）：按字数估算，避免断开连接白嫖
    const n = usage ? (usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0)) : (ok ? estimate(data.length + out) : 0);
    add(sub, n); if (n && D.onUsage) D.onUsage(sub, usage || { prompt_tokens: n, completion_tokens: 0 });
  };
  const rename = (o) => { if (o && o.usage) usage = o.usage; return scrub(o); };
  const opts = { method: 'POST', headers: { Authorization: 'Bearer ' + up.key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 300000 };
  if (up.insecure && lib === https) opts.rejectUnauthorized = false;
  started = true;
  // 客户端断开：在途请求算「已用」（live），还在排队 / 退避等待的不算
  res.on('close', () => { gone = true; if (!settled) { settle(live); if (rq) rq.destroy(); } });
  const attempt = () => (gone ? Promise.reject(Object.assign(new Error('client gone'), { gone: true }))
    : callUpstream(lib, url, opts, data, (q) => { rq = q; live = true; }).catch((e) => { live = false; throw e; }));
  let r;
  try { r = await (D.limiter ? D.limiter.run(up.provider || 'upstream', attempt, { model: up.model, scope: up.key }) : attempt()); }
  catch (e) {
    if (gone) return;   // 客户端已走，close 里已经结算
    const st = e && e.response && e.response.status;
    settle(false);
    console.warn('[relay] 上游失败 ' + (st || (e && e.message)) + (e && e.response && e.response.data ? ' ' + String(e.response.data).slice(0, 200) : ''));
    return apiErr(res, st === 429 ? 429 : st === 400 ? 400 : 502, st === 400 ? '请求参数不被模型接受' : st === 429 ? '模型繁忙，已自动重试仍被限流，请稍后再试' : '模型暂时不可用，请稍后再试');
  }
  if (gone) return;
  r.setEncoding('utf8');
  let buf = '';
  const broken = () => { settle(true); if (!res.headersSent) apiErr(res, 502, '模型返回中断，请重试'); else res.end(); };
  if (!payload.stream) {
    r.on('data', (c) => { buf += c; });
    r.on('end', () => { try { const o = rename(JSON.parse(buf)); out = buf.length; settle(true); send(res, 200, o); } catch (_) { settle(false); apiErr(res, 502, '模型返回异常'); } });
  } else {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const line = (l) => {
      if (l.startsWith('data:') && l.slice(5).trim() !== '[DONE]') {
        try { const o = rename(JSON.parse(l.slice(5))); const d = o.choices && o.choices[0] && o.choices[0].delta; if (d) out += String(d.content || '').length + String(d.reasoning_content || '').length; l = 'data: ' + JSON.stringify(o); } catch (_) { return; }
      } else if (l && !l.startsWith('data:')) return;
      res.write(l + '\n');
    };
    r.on('data', (c) => { buf += c; const ls = buf.split('\n'); buf = ls.pop(); ls.forEach((l) => line(l.replace(/\r$/, ''))); });
    r.on('end', () => { if (buf) line(buf); settle(true); res.end(); });
  }
  r.on('error', broken);
  r.on('aborted', broken);
}

function purgeUser(sub) { const x=load(); if(x.users[String(sub)]){ delete x.users[String(sub)]; save(x); keyIdx.x=null; } }
module.exports = { purgeUser, init, check, add, quotaOf, handleApi, handleV1, relayPath, dayOf, adminAct: admin, adminPeek: () => adminView(load()) };   // adminAct / adminPeek：给聊天里的开发者工具 api_settings 用（aegnt/aegnt-api-settings.js）
