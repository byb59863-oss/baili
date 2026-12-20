'use strict';
const swallow = require('../core/swallow');
/* ============================================================
 * 网页直链（sitehost.js）：AI 做的 HTML 直接在本站用链接访问，带通用后端（上传 / 下载 / 共享数据 / 多人同步）。
 *
 * 生命周期完全跟着文件库：链接指向文件库里那条记录。缓存里的到期（默认 7 天）→ 链接失效、访客数据一起删；
 * 移到「当前页面」→ 长期有效。删掉文件 = 下线网页。访客上传的东西放 DATA_DIR/sites/<文件id>/。
 *
 * 路由（公开，不用登录；链接里带签名，猜不出来）：
 *   GET  /s/<id>-<sig>            外壳页（给网页提供按浏览器保存的 localStorage）
 *   GET  /s/<id>-<sig>/raw        网页本体（沙箱 CSP，注入 window.site）
 *   GET  /s/<id>-<sig>/api/data   共享数据 ?since=版本号
 *   POST /s/<id>-<sig>/api/data   {op:set|remove|push|incr, key, value}
 *   GET  /s/<id>-<sig>/api/files  上传的文件列表
 *   POST /s/<id>-<sig>/api/files?name=   上传（请求体 = 文件字节）
 *   GET  /s/<id>-<sig>/api/files/<fid>[?dl=1]
 *   POST /s/<id>-<sig>/api/delete {id}
 * 发布（要登录）：POST /api/site/publish {name, content} 或 {id}
 *
 * 安全：网页是 AI 写的、不可信。没有 allow-same-origin → 源是 null，读不到本站 Cookie；
 * 因此上面的 api 要开 CORS *（不带凭证），本站其它接口不受影响。
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('../core/datadir');

const MB = 1024 * 1024;
const ROOT = path.join(DATA_DIR, 'sites');
const LIMIT = { file: 20 * MB, site: 100 * MB, count: 200, data: 2 * MB, value: 200 * 1024, keys: 500, list: 1000, all: 2048 * MB };
const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
// 只有这些类型允许在浏览器里直接打开；其它（尤其 html / svg）一律当附件下载
const INLINE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg' };

const bad = (m, c) => Object.assign(new Error(m), { statusCode: c || 400 });
let D = { secret: '', log: console.log, readBody: null };
let totalBytes = null;   // 所有网页访客文件的总大小（首次用到时扫一遍）

function init(deps) { D = Object.assign(D, deps || {}); totalBytes = null; }

const sign = (id) => crypto.createHmac('sha256', String(D.secret)).update('site:' + id).digest('hex').slice(0, 20);
const urlOf = (id) => '/s/' + id + '-' + sign(id);
function parseToken(t) {
  const m = /^([a-f0-9]{24})-([a-f0-9]{20})$/.exec(String(t || ''));
  if (!m) return '';
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1]))) ? m[1] : '';
}

const dirOf = (id) => path.join(ROOT, id);
function readJson(fp, dflt) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') { swallow('sitehost.readJson', e); throw bad('网页数据损坏，暂时读不了', 500); } return dflt; }
}
function writeJson(fp, v) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp + '.tmp', JSON.stringify(v));
  fs.renameSync(fp + '.tmp', fp);
}
const loadData = (id) => readJson(path.join(dirOf(id), 'data.json'), { v: 0, data: {} });
const loadFiles = (id) => readJson(path.join(dirOf(id), 'files.json'), { files: [] }).files;
const saveFiles = (id, files) => writeJson(path.join(dirOf(id), 'files.json'), { files });
const sumSize = (files) => files.reduce((a, f) => a + (f.size || 0), 0);
function total() {
  if (totalBytes !== null) return totalBytes;
  let n = 0;
  try { for (const id of fs.readdirSync(ROOT)) n += sumSize(loadFiles(id)); } catch (e) { if (e.code !== 'ENOENT') swallow('sitehost.total', e); }
  totalBytes = n;
  return n;
}

/* 文件库删记录时调用（到期清理 / 手动删除 / 注销账号） */
function drop(id) {
  if (!/^[a-f0-9]{24}$/.test(String(id))) return;
  try { fs.rmSync(dirOf(id), { recursive: true, force: true }); totalBytes = null; } catch (e) { swallow('sitehost.drop', e); }
}
function listIds() { try { return fs.readdirSync(ROOT).filter((x) => /^[a-f0-9]{24}$/.test(x)); } catch (_) { return []; } }

/* ---------- 限频（按访问者 IP） ---------- */
const hits = new Map();
function limit(req, kind, max) {
  const ip = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop() || (req.socket && req.socket.remoteAddress) || '').trim();
  const k = kind + ':' + ip, now = Date.now();
  let r = hits.get(k);
  if (!r || now - r.t > 60000) { r = { t: now, n: 0 }; hits.set(k, r); }
  if (hits.size > 5000) for (const [key, v] of hits) if (now - v.t > 60000) hits.delete(key);
  if (++r.n > max) throw bad('操作太频繁了，歇一会儿再试', 429);
}

function readRaw(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false;
    if (Number(req.headers['content-length']) > cap) { req.resume(); return reject(bad('文件太大了（上限 ' + Math.round(cap / MB) + 'MB）', 413)); }
    req.on('data', (c) => { if (over) return; size += c.length; if (size > cap) { over = true; chunks.length = 0; reject(bad('内容太大了', 413)); } else chunks.push(c); });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readRaw(req, LIMIT.value + 4096);
  try { return JSON.parse(buf.toString('utf8') || '{}') || {}; } catch (_) { throw bad('请求内容不是合法 JSON'); }
}

/* ---------- 共享数据 ---------- */
function mutate(id, body) {
  const op = String(body.op || ''), key = String(body.key || '');
  if (!key || key.length > 100 || key === '__proto__') throw bad('key 无效（1~100 个字符）');
  const store = loadData(id), data = store.data;
  const had = Object.prototype.hasOwnProperty.call(data, key);
  if (op === 'remove') delete data[key];
  else {
    if (!had && Object.keys(data).length >= LIMIT.keys) throw bad('数据条目太多了', 413);
    const value = body.value === undefined ? null : body.value;
    if (op === 'set') data[key] = value;
    else if (op === 'push') {
      const arr = had && Array.isArray(data[key]) ? data[key] : [];
      arr.push(value);
      data[key] = arr.slice(-LIMIT.list);
    } else if (op === 'incr') data[key] = (had && Number(data[key]) || 0) + (value === null ? 1 : Number(value) || 0);
    else throw bad('不认识的操作');
    if (Buffer.byteLength(JSON.stringify(data[key])) > LIMIT.value) throw bad('这一项太大了（上限 200KB），大内容请用文件上传', 413);
  }
  store.v += 1;
  if (Buffer.byteLength(JSON.stringify(store)) > LIMIT.data) throw bad('网页数据已满（上限 2MB）', 413);
  writeJson(path.join(dirOf(id), 'data.json'), store);
  return { v: store.v, value: data[key] === undefined ? null : data[key] };
}

const pub = (f) => ({ id: f.id, name: f.name, size: f.size, type: f.type, time: f.time });
function addFile(id, name, buf) {
  if (!buf.length) throw bad('文件是空的');
  const files = loadFiles(id);
  if (files.length >= LIMIT.count) throw bad('文件数量已满（上限 ' + LIMIT.count + ' 个）', 413);
  if (sumSize(files) + buf.length > LIMIT.site) throw bad('这个网页的空间已满（上限 100MB）', 413);
  if (total() + buf.length > LIMIT.all) throw bad('服务器网页空间已满', 507);
  const clean = Array.from(String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()).slice(-120).join('') || '文件';
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(clean) || [])[1];
  const f = { id: crypto.randomBytes(12).toString('hex'), name: clean, size: buf.length, type: INLINE[String(ext || '').toLowerCase()] || 'application/octet-stream', time: Date.now() };
  fs.mkdirSync(path.join(dirOf(id), 'files'), { recursive: true });
  fs.writeFileSync(path.join(dirOf(id), 'files', f.id), buf);
  files.push(f); saveFiles(id, files); totalBytes += buf.length;
  return pub(f);
}
function delFile(id, fid) {
  const files = loadFiles(id), i = files.findIndex((f) => f.id === fid);
  if (i < 0) throw bad('文件不存在', 404);
  const [f] = files.splice(i, 1);
  saveFiles(id, files);
  try { fs.unlinkSync(path.join(dirOf(id), 'files', f.id)); } catch (e) { swallow('sitehost.unlink', e); }
  if (totalBytes !== null) totalBytes -= f.size;
}

function sendFile(req, res, id, fid, asDl) {
  const f = loadFiles(id).find((x) => x.id === fid);
  const fp = f && path.join(dirOf(id), 'files', f.id);
  if (!f || !fs.existsSync(fp)) throw bad('文件不存在', 404);
  const inline = !asDl && f.type !== 'application/octet-stream';
  const hdr = { 'Content-Type': inline ? f.type : 'application/octet-stream', 'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="file' + ((/\.[A-Za-z0-9]{1,8}$/.exec(f.name) || [''])[0]) + '"' + "; filename*=UTF-8''" + encodeURIComponent(f.name),
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const rg = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (rg && (rg[1] || rg[2])) {
    const s = rg[1] ? +rg[1] : Math.max(0, f.size - +rg[2]);
    const e = rg[1] && rg[2] ? Math.min(+rg[2], f.size - 1) : f.size - 1;
    if (s > e || s >= f.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + f.size }); return res.end(); }
    res.writeHead(206, Object.assign(hdr, { 'Content-Range': 'bytes ' + s + '-' + e + '/' + f.size, 'Content-Length': e - s + 1 }));
    return fs.createReadStream(fp, { start: s, end: e }).pipe(res);
  }
  res.writeHead(200, Object.assign(hdr, { 'Content-Length': f.size }));
  return fs.createReadStream(fp).pipe(res);
}

/* ---------- 注入网页的 SDK（用 toString 生成；源码里不能出现闭合 script 标签的字面量） ---------- */
function siteSdk() {
  var base = location.href.split(/[?#]/)[0].replace(/raw$/, '') + 'api/';
  function req(url, opt) {
    return fetch(base + url, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
    });
  }
  function post(url, body) { return req(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  function op(name, key, value) { return post('data', { op: name, key: String(key), value: value }).then(function (j) { return j.value; }); }
  function all() { return req('data').then(function (j) { return j.data; }); }
  var site = window.site = {
    get: function (k) { return all().then(function (d) { return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : null; }); },
    all: all,
    set: function (k, v) { return op('set', k, v); },
    remove: function (k) { return op('remove', k); },
    push: function (k, v) { return op('push', k, v); },
    incr: function (k, n) { return op('incr', k, n === undefined ? 1 : n); },
    upload: function (file, name) { return req('files?name=' + encodeURIComponent(name || (file && file.name) || '文件'), { method: 'POST', body: file }).then(function (j) { return j.file; }); },
    files: function () { return req('files').then(function (j) { return j.files; }); },
    fileUrl: function (id) { return base + 'files/' + id; },
    download: function (id) { var a = document.createElement('a'); a.href = base + 'files/' + id + '?dl=1'; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); },
    deleteFile: function (id) { return post('delete', { id: id }).then(function () { return true; }); },
    onChange: function (fn, ms) {   // 别人改了数据 / 传了文件就回调 fn(data, files)；返回停止函数
      var last = -1, stopped = false, timer = 0;
      function tick() {
        if (stopped) return;
        var next = function () { if (!stopped) timer = setTimeout(tick, Math.max(1500, ms || 2500)); };
        if (document.hidden) return next();
        req('data?since=' + last).then(function (j) {
          if (j.same) return;
          return req('files').then(function (f) { last = j.v; fn(j.data, f.files); });
        }).catch(function (e) { console.warn(e); }).then(next);
      }
      tick();
      return function () { stopped = true; clearTimeout(timer); };
    }
  };
  // 按浏览器保存的 localStorage：沙箱里原生的不可用，由外壳页代存
  var mem = {};
  try { if (window.name.indexOf('site-ls:') === 0) mem = JSON.parse(window.name.slice(8)) || {}; } catch (e) {}
  function flush() { try { window.name = 'site-ls:' + JSON.stringify(mem); parent.postMessage({ type: 'site-ls', data: mem }, '*'); } catch (e) {} }
  function storage(m, save) {
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
      setItem: function (k, v) { m[k] = String(v); save(); },
      removeItem: function (k) { delete m[k]; save(); },
      clear: function () { Object.keys(m).forEach(function (k) { delete m[k]; }); save(); },
      key: function (i) { return Object.keys(m)[i] || null; },
      get length() { return Object.keys(m).length; }
    };
  }
  try { Object.defineProperty(window, 'localStorage', { value: storage(mem, flush), configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'sessionStorage', { value: storage({}, function () {}), configurable: true }); } catch (e) {}
  // 兼容聊天预览里的 window.baili：存档类照常能用；要登录账号的 AI / 语音接口在公开链接里不开放（网页按约定走自带逻辑）
  var ok = function (v) { return Promise.resolve(v); };
  var no = function () { return Promise.reject(new Error('公开链接里不能用这个功能，请在聊天里打开')); };
  window.baili = {
    available: false, version: 2, ask: no, speak: no, listen: no, talk: no, say: no, send: no,
    stopSpeak: ok, stopListen: ok, report: ok,
    save: function (k, v) { localStorage.setItem('baili:' + k, JSON.stringify(v === undefined ? null : v)); return ok(true); },
    load: function (k) { var v = localStorage.getItem('baili:' + k); return ok(v === null ? null : JSON.parse(v)); },
    remove: function (k) { localStorage.removeItem('baili:' + k); return ok(true); },
    toast: function (t) { var d = document.createElement('div'); d.textContent = String(t); d.style.cssText = 'position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:2147483647;background:rgba(30,20,40,.92);color:#fff;padding:8px 16px;border-radius:999px;font:14px sans-serif'; document.body.appendChild(d); setTimeout(function () { d.remove(); }, 2200); return ok(true); },
    vibrate: function (ms) { if (navigator.vibrate) navigator.vibrate(ms || 20); return ok(true); },
    fullscreen: function () { return ok(document.documentElement.requestFullscreen && document.documentElement.requestFullscreen()); },
    user: function () { return ok({ loggedIn: false, name: '' }); }
  };
}
function inject(html) {
  const sdk = '<script>(' + siteSdk.toString() + ')();</' + 'script>';
  const m = String(html).match(/^﻿?\s*<!doctype[^>]*>/i);
  return m ? html.slice(0, m[0].length) + sdk + html.slice(m[0].length) : sdk + html;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function shell(token, title, nonce) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>' + esc(title) +
    '</title><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>' +
    // iframe 必须先设好 name 再插进页面，沙箱里的网页才读得到本地存档
    '<script nonce="' + nonce + '">(function(){var f=document.createElement("iframe"),K="site-ls:' + token + '",s="{}";try{s=localStorage.getItem(K)||"{}"}catch(e){}' +
    'f.id="f";f.title=document.title;f.setAttribute("sandbox","' + SANDBOX + '");f.setAttribute("allow","fullscreen; clipboard-write; autoplay");f.name="site-ls:"+s;' +
    'addEventListener("message",function(e){var d=e.data;if(e.source!==f.contentWindow||!d||d.type!=="site-ls")return;try{var v=JSON.stringify(d.data);if(v.length<=200000)localStorage.setItem(K,v)}catch(_){}});' +
    'f.src="/s/' + token + '/raw"+location.hash;document.body.appendChild(f)})();</' + 'script></body></html>';
}

/* ---------- 路由 ----------
 * lookup(id) → { name, html() } 或 null（不存在 / 已到期 / 不是网页） */
async function handle(req, res, lookup) {
  const u = new URL(req.url, 'http://x');
  const m = /^\/s\/([a-f0-9-]+)(\/.*)?$/.exec(u.pathname);
  const route = (m && m[2]) || '';
  const isApi = route.startsWith('/api/');
  const cors = isApi ? { 'Access-Control-Allow-Origin': '*' } : {};
  const json = (code, obj) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors)); res.end(JSON.stringify(obj)); };
  const gone = () => {
    if (isApi) return json(404, { error: '网页不存在或已过期' });
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><p style="font:16px sans-serif;padding:24px">这个网页不存在或已过期。</p>');
  };
  try {
    if (isApi && req.method === 'OPTIONS') {
      res.writeHead(204, Object.assign({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' }, cors));
      return res.end();
    }
    const id = m && parseToken(m[1]);
    if (!id) return gone();
    limit(req, 'read', 600);
    const page = await lookup(id);
    if (!page) return gone();
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (get && (route === '' || route === '/')) {
      const nonce = crypto.randomBytes(12).toString('base64');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; frame-src 'self'" });
      return res.end(shell(m[1], page.name.replace(/\.html?$/i, ''), nonce));
    }
    if (get && route === '/raw') {
      const out = Buffer.from(inject(await page.html()), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': out.length, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': 'sandbox ' + SANDBOX });
      return res.end(out);
    }
    if (get && route === '/api/data') {
      const store = loadData(id);
      return json(200, u.searchParams.get('since') === String(store.v) ? { v: store.v, same: true } : store);
    }
    if (get && route === '/api/files') return json(200, { files: loadFiles(id).map(pub) });
    const fm = get && /^\/api\/files\/([a-f0-9]{24})$/.exec(route);
    if (fm) return sendFile(req, res, id, fm[1], u.searchParams.get('dl') === '1');
    if (req.method === 'POST' && route === '/api/data') { limit(req, 'write', 120); const body = await readJsonBody(req); return json(200, mutate(id, body)); }
    if (req.method === 'POST' && route === '/api/files') {
      limit(req, 'upload', 30);
      const buf = await readRaw(req, LIMIT.file);
      const file = addFile(id, u.searchParams.get('name'), buf);
      const store = loadData(id); store.v += 1; writeJson(path.join(dirOf(id), 'data.json'), store);   // 让 onChange 知道有新文件
      return json(200, { file });
    }
    if (req.method === 'POST' && route === '/api/delete') {
      limit(req, 'write', 120);
      const body = await readJsonBody(req);
      delFile(id, String(body.id || ''));
      const store = loadData(id); store.v += 1; writeJson(path.join(dirOf(id), 'data.json'), store);
      return json(200, { ok: true });
    }
    return gone();
  } catch (e) {
    if (!e.statusCode) D.log('[网页直链] 出错：' + (e && e.stack || e));
    if (res.headersSent) return res.end();
    return json(e.statusCode || 500, { error: e.statusCode ? e.message : '服务器出错了' });
  }
}

module.exports = { init, handle, urlOf, parseToken, drop, listIds, LIMIT, _inject: inject };
