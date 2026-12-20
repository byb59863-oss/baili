/* 3x-ui 面板客户端：用面板账号密码登录，读入站 / 客户端 / 流量，能新增 / 修改 / 重置流量 / 删除客户端，并算出订阅链接。
 *
 * 配置（密钥放 .env，也可以放 config.json）：
 *   VPN_PANEL_URL    面板地址，带随机路径，例如 http://203.0.113.10:28543/<随机路径>（粘贴 .../panel/clients 也行，会自动去掉 /panel 以后的部分）
 *   VPN_PANEL_USER   面板账号
 *   VPN_PANEL_PASS   面板密码
 *   VPN_SUB_HOST     （可选）订阅链接里的主机名；面板地址写成 http://127.0.0.1:端口/... 时必填公网 IP / 域名，否则订阅链接会指向 127.0.0.1
 *
 * 账号密码只在服务器里用：不进模型上下文、不进日志、不进聊天记录。
 * 面板接口按 3x-ui 2.x 的 /panel/api/inbounds/* 写；列表接口找不到时退回老版本的 /panel/inbound/list。
 * 面板开了两步验证（2FA）的话，这里不支持登录。 */
'use strict';
const crypto = require('crypto');

const GB = 1073741824;
const CLIENT_PROTOCOLS = new Set(['vless', 'vmess', 'trojan']);

function parseJsonSafe(s, d) { try { return JSON.parse(s); } catch (_) { return d; } }
function randStr(n) { return crypto.randomBytes(Math.ceil(n * 0.75)).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, n).padEnd(n, 'x'); }
function randSubId() { return crypto.randomBytes(8).toString('hex'); }

/** 入站 + 客户端整理成好用的结构（clients 里带上 stat；settings 里的密钥字段原样保留，只供内部用，不给模型） */
function normalizeInbound(ib) {
  const settings = typeof ib.settings === 'string' ? parseJsonSafe(ib.settings, {}) : (ib.settings || {});
  const stream = typeof ib.streamSettings === 'string' ? parseJsonSafe(ib.streamSettings, {}) : (ib.streamSettings || {});
  const stats = Array.isArray(ib.clientStats) ? ib.clientStats : [];
  const clients = (Array.isArray(settings.clients) ? settings.clients : []).map((c) => {
    const st = stats.find((s) => s && String(s.email).toLowerCase() === String(c.email || '').toLowerCase()) || {};
    return Object.assign({}, c, { _stat: { up: Number(st.up) || 0, down: Number(st.down) || 0 } });
  });
  return {
    id: Number(ib.id), remark: String(ib.remark || ''), protocol: String(ib.protocol || '').toLowerCase(), port: Number(ib.port) || 0,
    enable: ib.enable !== false, up: Number(ib.up) || 0, down: Number(ib.down) || 0, total: Number(ib.total) || 0, expiryTime: Number(ib.expiryTime) || 0,
    security: String(stream.security || 'none'), network: String(stream.network || 'tcp'), settings, clients,
  };
}

/** 客户端在面板接口里的标识：vless/vmess 用 id，trojan 用 password，其余用 email */
function clientKey(proto, c) {
  if (proto === 'trojan') return c.password || c.email;
  if (proto === 'vless' || proto === 'vmess') return c.id || c.email;
  return c.email;
}

module.exports = function createPanel(deps) {
  const { cfg } = deps;
  const doFetch = deps.fetch || globalThis.fetch;
  const read = (k, d) => String((typeof cfg === 'function' ? cfg(k, d) : d) || '').trim();
  const baseUrl = () => read('VPN_PANEL_URL', '').replace(/\/panel(\/.*)?$/i, '').replace(/\/+$/, '');
  const configured = () => /^https?:\/\/[^\s]+$/i.test(baseUrl()) && !!read('VPN_PANEL_USER', '') && !!read('VPN_PANEL_PASS', '');

  let cookie = '';
  let csrf = '';
  let loginP = null;
  const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
  const origin = () => { try { return new URL(baseUrl()).origin; } catch (_) { return ''; } };

  /** 像浏览器一样发请求：带 Origin / Referer / UA；新版面板有防跨站令牌（CSRF）时一并带上 */
  async function raw(method, path, form) {
    const headers = { Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA, Origin: origin(), Referer: baseUrl() + '/' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) { headers['X-CSRF-Token'] = csrf; headers['X-XSRF-TOKEN'] = csrf; }
    let body;
    if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'; body = new URLSearchParams(form).toString(); }
    return doFetch(baseUrl() + path, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  }
  /** 只认面板的标准返回（带 success 字段的 JSON）；404 / 跳转登录页 / HTML 都算「没拿到」，交给上层重新登录 */
  async function readJson(r) {
    if (r.status === 404 || (r.status >= 300 && r.status < 400)) return null;
    const j = parseJsonSafe(await r.text(), null);
    return j && typeof j === 'object' && 'success' in j ? j : null;
  }
  const mergeCookies = (r) => {
    const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    if (!sc.length) return;
    const jar = new Map(cookie.split('; ').filter(Boolean).map((kv) => [kv.split('=')[0], kv]));
    sc.forEach((c) => { const kv = c.split(';')[0]; if (kv) jar.set(kv.split('=')[0], kv); });
    cookie = [...jar.values()].join('; ');
  };
  /** 从页面 / 响应头里找 CSRF 令牌（meta csrf-token、window.csrfToken、X-CSRF-Token 头）；没有就算了 */
  async function sniffCsrf(r) {
    const h = r.headers.get('x-csrf-token') || r.headers.get('x-xsrf-token');
    if (h) { csrf = h; return; }
    const t = await r.text().catch(() => '');
    const m = /<meta[^>]+name=["']csrf[-_]?token["'][^>]+content=["']([^"']+)["']/i.exec(t) || /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf[-_]?token["']/i.exec(t) || /csrf[_-]?token["']?\s*[:=]\s*["']([^"']{8,})["']/i.exec(t);
    if (m) csrf = m[1];
  }
  /** 失败时给出面板返回的原话（前 100 字），方便判断是谁拦的 */
  async function explain(r) {
    const t = (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 100);
    return 'HTTP ' + r.status + (t ? '，面板返回：' + t : '');
  }

  async function login() {
    if (loginP) return loginP;
    loginP = (async () => {
      cookie = ''; csrf = '';
      try { const g = await raw('GET', '/'); mergeCookies(g); await sniffCsrf(g); } catch (_) { /* 取不到登录页也继续试登录 */ }
      const r = await raw('POST', '/login', { username: read('VPN_PANEL_USER', ''), password: read('VPN_PANEL_PASS', '') });
      const copy = r.clone();
      const j = await readJson(r);
      if (!j || j.success !== true) {
        const why = j && j.msg ? String(j.msg).slice(0, 80) : await explain(copy);
        throw new Error('面板登录失败：' + why + (j ? '' : '（检查 VPN_PANEL_URL 里的随机路径、账号、密码；或面板限制了来源 IP / 域名）'));
      }
      mergeCookies(r);
      if (!cookie) throw new Error('面板登录成功但没有返回会话 cookie');
      try { const g = await raw('GET', '/panel/'); mergeCookies(g); await sniffCsrf(g); } catch (_) { /* 没有令牌也行 */ }
    })().finally(() => { loginP = null; });
    return loginP;
  }

  /** 会话还有效吗？（用入站列表探一下：能返回面板的标准 JSON 就算有效） */
  async function sessionAlive() {
    try { return !!(await readJson(await raw('GET', '/panel/api/inbounds/list'))); } catch (_) { return false; }
  }

  /** 调一个面板接口；拿不到 JSON 时先看会话是否还活着：活着 = 这个路径在这个版本里不存在（直接报，不重登）；死了 = 会话过期，自动重新登录再试一次 */
  async function call(method, path, form) {
    if (!cookie) await login();
    let r = await raw(method, path, form);
    let j = await readJson(r);
    if (!j) {
      if (await sessionAlive()) { const e = new Error('面板接口没有返回 JSON（HTTP ' + r.status + '）：' + path); e.noJson = true; throw e; }
      await login();
      r = await raw(method, path, form);
      j = await readJson(r);
    }
    if (!j) { const e = new Error('面板接口没有返回 JSON（HTTP ' + r.status + '）：' + path); e.noJson = true; throw e; }
    if (j.success === false) throw new Error('面板拒绝：' + String(j.msg || '').slice(0, 120));
    return j.obj !== undefined ? j.obj : j;
  }

  async function listInbounds() {
    let arr;
    try { arr = await call('GET', '/panel/api/inbounds/list'); } catch (e) {
      if (!e.noJson) throw e;
      arr = await call('POST', '/panel/inbound/list');   // 老版本
    }
    return (Array.isArray(arr) ? arr : []).map(normalizeInbound);
  }
  async function onlines() {
    try { const a = await call('POST', '/panel/api/inbounds/onlines'); return Array.isArray(a) ? a.map((x) => String(x).toLowerCase()) : []; } catch (_) { return []; }
  }
  /** 面板的订阅设置：各版本接口位置不一样，按顺序试；「defaultSettings」是前端自己用来拼订阅链接的那个，里面有现成的 subURI */
  const SETTING_PATHS = [['POST', '/panel/setting/all'], ['POST', '/panel/api/setting/all'], ['GET', '/panel/api/setting/all'], ['POST', '/panel/setting/defaultSettings'], ['POST', '/panel/api/setting/defaultSettings']];
  async function getSettings() {
    const tried = [];
    for (const [m, p] of SETTING_PATHS) {
      try { const o = await call(m, p); if (o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length) return o; } catch (e) { if (!e.noJson) throw e; tried.push(p); }
    }
    throw new Error('读不到面板的订阅设置（试过：' + tried.join('、') + '）。可以在 .env 里直接填 VPN_SUB_URL（面板里客户端的订阅链接）');
  }

  /** 找客户端：email 精确（忽略大小写），否则唯一包含 */
  function findClient(inbounds, ref) {
    const q = String(ref || '').trim().toLowerCase();
    if (!q) return null;
    const all = [];
    inbounds.forEach((ib) => ib.clients.forEach((c) => all.push({ ib, c })));
    const exact = all.filter((x) => String(x.c.email || '').toLowerCase() === q);
    if (exact.length === 1) return exact[0];
    const part = all.filter((x) => String(x.c.email || '').toLowerCase().includes(q));
    return part.length === 1 ? part[0] : null;
  }
  /** 默认客户端（站长自己订阅用的）：VPN_PANEL_CLIENT 指定的，否则第一个启用的、有 subId 的 */
  function defaultClient(inbounds) {
    const want = read('VPN_PANEL_CLIENT', '');
    if (want) return findClient(inbounds, want);
    for (const ib of inbounds) { if (!ib.enable) continue; const c = ib.clients.find((x) => x.enable !== false && x.subId); if (c) return { ib, c }; }
    return null;
  }

  /** 订阅链接：优先用面板里设的 subURI，否则按 订阅域名/面板主机 + 订阅端口 + 订阅路径 + subId 拼 */
  async function subUrlFor(client) {
    if (!client || !client.subId) throw new Error('这个客户端没有订阅 ID（subId）');
    const s = await getSettings();
    if (s.subEnable === false) throw new Error('面板里还没开订阅服务（面板设置 → 订阅）');
    const uri = String(s.subURI || '').trim();
    if (uri) return uri.replace(/\/+$/, '') + '/' + client.subId;
    const https = !!(s.subCertFile && s.subKeyFile);
    const host = String(s.subDomain || '').trim() || read('VPN_SUB_HOST', '') || new URL(baseUrl()).hostname;   // 面板地址写成 127.0.0.1 时，用 VPN_SUB_HOST 指定手机该连的公网 IP / 域名
    const port = Number(s.subPort) || 2096;
    let p = String(s.subPath || '/sub/'); if (!p.startsWith('/')) p = '/' + p; if (!p.endsWith('/')) p += '/';
    return (https ? 'https' : 'http') + '://' + host + (port === (https ? 443 : 80) ? '' : ':' + port) + p + client.subId;
  }

  function pickInbound(inbounds, ref) {
    const cands = inbounds.filter((ib) => CLIENT_PROTOCOLS.has(ib.protocol));
    if (ref !== undefined && ref !== null && String(ref).trim() !== '') {
      const q = String(ref).trim().toLowerCase();
      const hit = cands.filter((ib) => String(ib.id) === q || ib.remark.toLowerCase() === q);
      if (hit.length === 1) return hit[0];
      const part = cands.filter((ib) => ib.remark.toLowerCase().includes(q));
      if (part.length === 1) return part[0];
      throw new Error('找不到入站「' + ref + '」（可用：' + cands.map((x) => '#' + x.id + ' ' + x.remark).join('、') + '）');
    }
    const on = cands.filter((ib) => ib.enable);
    if (on.length === 1) return on[0];
    if (!on.length) throw new Error('没有可加客户端的入站（支持 vless / vmess / trojan）');
    throw new Error('有多个入站，请指定要加到哪个：' + on.map((x) => '#' + x.id + ' ' + x.remark).join('、'));
  }

  function expiryMs(days) { const d = Number(days) || 0; return d > 0 ? Date.now() + Math.round(d * 86400e3) : 0; }

  async function addClient(inbounds, { inbound, email, totalGB, expireDays, limitIp }) {
    const ib = pickInbound(inbounds, inbound);
    const em = String(email || '').trim();
    if (!/^[\w.@-]{1,60}$/.test(em)) throw new Error('客户端名只能用字母数字和 _ . @ -（1~60 位）');
    if (inbounds.some((x) => x.clients.some((c) => String(c.email).toLowerCase() === em.toLowerCase()))) throw new Error('客户端「' + em + '」已存在（面板里 email 不能重复）');
    const tmpl = ib.clients.find((c) => c.flow) || {};
    const c = { email: em, limitIp: Number(limitIp) || 0, totalGB: Math.max(0, Math.round((Number(totalGB) || 0) * GB)), expiryTime: expiryMs(expireDays), enable: true, tgId: '', subId: randSubId(), comment: '', reset: 0 };
    if (ib.protocol === 'trojan') c.password = randStr(10);
    else { c.id = crypto.randomUUID(); c.flow = tmpl.flow || ''; }
    await call('POST', '/panel/api/inbounds/addClient', { id: String(ib.id), settings: JSON.stringify({ clients: [c] }) });
    return { ib, c };
  }

  /** changes: { enable, totalGB, expireDays, limitIp, comment }（只改给了的项） */
  async function updateClient(hit, changes) {
    const { ib } = hit;
    const base = Object.assign({}, hit.c); delete base._stat;
    if (changes.enable !== undefined) base.enable = !!changes.enable;
    if (changes.totalGB !== undefined) base.totalGB = Math.max(0, Math.round((Number(changes.totalGB) || 0) * GB));
    if (changes.expireDays !== undefined) base.expiryTime = expiryMs(changes.expireDays);
    if (changes.limitIp !== undefined) base.limitIp = Math.max(0, Number(changes.limitIp) || 0);
    if (changes.comment !== undefined) base.comment = String(changes.comment).slice(0, 100);
    await call('POST', '/panel/api/inbounds/updateClient/' + encodeURIComponent(clientKey(ib.protocol, hit.c)), { id: String(ib.id), settings: JSON.stringify({ clients: [base] }) });
    return base;
  }
  async function deleteClient(hit) {
    await call('POST', '/panel/api/inbounds/' + hit.ib.id + '/delClient/' + encodeURIComponent(clientKey(hit.ib.protocol, hit.c)));
  }
  async function resetTraffic(hit) {
    await call('POST', '/panel/api/inbounds/' + hit.ib.id + '/resetClientTraffic/' + encodeURIComponent(hit.c.email));
  }

  return { configured, baseUrl, listInbounds, onlines, getSettings, findClient, defaultClient, subUrlFor, addClient, updateClient, deleteClient, resetTraffic, _reset() { cookie = ''; } };
};

Object.assign(module.exports, { normalizeInbound, clientKey, GB });
