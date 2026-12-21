'use strict';
/* aegnt-cookies.js：实时浏览器的「登录态」保管（v2：同一个网站可以保存多个账号）。
 *
 * 数据模型（每个用户一份，整份 AES-256-GCM 加密后存一行）：
 *   { v:2, defaults:{ 网站组: 档案id }, profiles:[ { id, group, label, ident, cookies[], ls:{origin:{k:v}},
 *                                                    stale, needLogin, createdAt, updatedAt } ] }
 *   「网站组」= groupOf(域名)：x.com / google / microsoft（一家公司的多个域名算一组）。
 *   「档案」= 这个网站上的一个账号：有自己的 Cookie 和 localStorage，互不覆盖。
 *   旧版（v1）是一个扁平的 Cookie 数组：读到就自动按网站组拆成「账号1」，id 由网站组算出来，所以迁移前后 id 不变。
 *
 * 存储：优先 MySQL（server.js 在数据库就绪后调用 attachDb：密钥 + 每个用户一行，表 <前缀>aegnt_cookies）；
 *       数据库没就绪 / 写失败时退回 DATA_DIR/aegntcookies.json（权限 600），数据库恢复后会再搬进去。
 *       密钥和密文同在一个库里：只能防「拿到备份文件的人读不懂」，防不了拿到整个数据库的人。
 *
 * 怎么保存：
 *   1. 用户导入（Cookie-Editor JSON）→ importText：可以指定存进哪个账号 / 新建账号；不指定时按 localStorage 以外的
 *      「稳定身份 Cookie」（c_user / twid / ds_user_id…）判断是不是同一个账号，不同就自动新建。
 *   2. 在窗口里登录（不管 AI 还是用户做的）→ harvest 检测到登录 Cookie 自动建档，不用先导入、也不用点「交还」。
 *   3. 窗口按「网站 → 账号」绑定（Session.bind）：回写只写进自己绑定的账号，两个窗口可以同时登两个号，互不串。
 * 安全：list() 永远不返回值；日志不打印值；解密失败时拒绝一切写入（防止用空数据覆盖掉还能救回来的数据，并先备份密文）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）

const MAX_COOKIES = 10000;      // 每个用户最多保存多少条 Cookie
const MAX_PROFILES = 40;        // 每个用户最多多少个账号档案
const MAX_PER_GROUP = 10;       // 每个网站最多多少个账号
const MAX_VALUE = 4096;
const MAX_INPUT = 300 * 1024;
const LS_MAX_TOTAL = 150000, LS_MAX_VALUE = 20000, LS_MAX_KEYS = 200;   // 每个账号每个网站保存的 localStorage 上限

let MASTER = null, ENV_KEY = false;
let DB_FILE = '';
let DB = { users: {} };         // uid -> 密文
let POOL = null, TABLE = '';
let FILE_KEY = null, FILE_USERS = {};
let _dbChain = Promise.resolve();
let _dbErr = '';

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const envHex = String(process.env.COOKIES_KEY || '').trim();
  if (/^[0-9a-f]{64}$/i.test(envHex)) { MASTER = Buffer.from(envHex, 'hex'); ENV_KEY = true; }
  else if (envHex) console.error('[cookies] ⚠⚠ COOKIES_KEY 已设置但不是 64 位十六进制（长度 ' + envHex.length + '），已忽略并退回旧密钥——若数据已按新密钥重加密，登录态会全部解不开！请检查 .env 该行是否被其他配置粘连。');
  const keyFile = path.join(dataDir, 'aegntcookies.key');
  let hex = '';
  try { hex = fs.readFileSync(keyFile, 'utf8').trim(); } catch (_) { /* 第一次启动没有密钥文件 */ }
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    hex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyFile, hex, { mode: 0o600 });
  }
  if (!ENV_KEY) MASTER = Buffer.from(hex, 'hex');
  DB_FILE = path.join(dataDir, 'aegntcookies.json');
  try { DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) || { users: {} }; } catch (_) { DB = { users: {} }; }
  if (!DB.users) DB.users = {};
  FILE_KEY = Buffer.from(hex, 'hex'); FILE_USERS = Object.assign({}, DB.users);
}
const ready = () => !!MASTER;
const storage = () => (POOL ? 'db' : 'file');

// ---------- 持久化 ----------
function writeFileNow() {
  if (!DB_FILE) return;
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB), { mode: 0o600 });
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.warn('[cookies] 写文件失败：' + String((e && e.message) || e).slice(0, 100)); }
}
function dbQueue(fn) {
  _dbChain = _dbChain.then(fn).catch((e) => {
    _dbErr = String((e && e.message) || e).slice(0, 120);
    console.warn('[cookies] 写入数据库失败（已同时写文件兜底）：' + _dbErr);
    writeFileNow();   // 数据库写失败：文件里留一份，别丢登录态
  });
  return _dbChain;
}
function persist(uid) {
  if (POOL) {
    const k = 'u:' + String(uid), v = DB.users[String(uid)], pool = POOL, table = TABLE;
    dbQueue(async () => {
      if (v) await pool.query(`INSERT INTO ${table} (k, v, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at)`, [k, v, Date.now()]);
      else await pool.query(`DELETE FROM ${table} WHERE k=?`, [k]);
    });
    return;
  }
  writeFileNow();
}
// 等所有排队的数据库写入完成（测试 / 关机用）
const flush = () => _dbChain;

async function attachDb(pool, table) {
  if (!MASTER) throw new Error('Cookie 保管模块没有初始化');
  table = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!table) throw new Error('缺少表名');
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (k VARCHAR(191) NOT NULL PRIMARY KEY, v MEDIUMTEXT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [rows] = await pool.query(`SELECT k, v FROM ${table}`);
  const km = rows.find((r) => r.k === 'master');
  const dbHex = km ? String(km.v).trim() : '';
  const up = (k, v) => pool.query(`INSERT INTO ${table} (k, v, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at)`, [k, v, Date.now()]);
  let migrated = 0, merged = 0;
  if (ENV_KEY) {
    const candidates = [];
    if (/^[0-9a-f]{64}$/.test(dbHex)) candidates.push(Buffer.from(dbHex, 'hex'));
    if (FILE_KEY && !candidates.some((k) => k.equals(FILE_KEY))) candidates.push(FILE_KEY);
    const users = {}; let failed = 0;
    for (const r of rows) if (String(r.k).startsWith('u:')) {
      let v = r.v, done = false;
      try { decrypt(r.v, MASTER); done = true; } catch (_) { /* 还没迁到新密钥 */ }
      if (!done) for (const ok of candidates) {
        if (ok.equals(MASTER)) continue;
        try { const nv = encrypt(decrypt(r.v, ok)); decrypt(nv, MASTER); v = nv; await up(r.k, v); done = true; break; } catch (_) {}
      }
      if (!done) { failed++; console.error('[cookies] ⚠⚠ 用户 ' + String(r.k).slice(2, 10) + ' 的登录态用新旧密钥都解不开，保留原密文不覆盖'); }
      users[String(r.k).slice(2)] = v;
    }
    const localUsers = Object.assign({}, FILE_USERS, DB.users);
    for (const uid of Object.keys(localUsers)) {
      if (users[uid]) continue;
      const raw = localUsers[uid];
      let plain = null;
      for (const key of [MASTER, FILE_KEY]) {
        try { plain = decrypt(raw, key); break; } catch (_) { /* 尝试可用的旧密钥 */ }
      }
      if (plain === null) {
        console.error('[cookies] ⚠ 用户 ' + String(uid).slice(0, 8) + ' 的文件登录态无法迁入数据库，保留原密文');
        continue;
      }
      users[uid] = encrypt(plain);
      await up('u:' + uid, users[uid]);
      migrated++;
    }
    DB.users = users;
    if (km && !failed) await pool.query(`DELETE FROM ${table} WHERE k='master'`);
    else if (km) console.error('[cookies] ⚠ 有 ' + failed + ' 个用户迁移失败，保留 master 行以便恢复');
  } else if (/^[0-9a-f]{64}$/.test(dbHex)) {
    const dbKey = Buffer.from(dbHex, 'hex');
    const users = {};
    for (const r of rows) if (String(r.k).startsWith('u:')) users[String(r.k).slice(2)] = r.v;
    MASTER = dbKey; DB.users = users;
    for (const uid of Object.keys(FILE_USERS)) {
      if (users[uid]) continue;
      try {
        const MK = MASTER; MASTER = FILE_KEY;
        let plain; try { plain = decrypt(FILE_USERS[uid]); } finally { MASTER = MK; }
        users[uid] = encrypt(plain); await up('u:' + uid, users[uid]); merged++;
      } catch (_) { /* 文件密钥解不开：这份文件不是配套的，跳过 */ }
    }
  } else {
    await up('master', Buffer.from(MASTER).toString('hex'));
    for (const uid of Object.keys(DB.users)) { await up('u:' + uid, DB.users[uid]); migrated++; }
  }
  POOL = pool; TABLE = table; _dbErr = '';
  console.log('[cookies] 已改用数据库保存（表 ' + table + '）：' + Object.keys(DB.users).length + ' 个用户' + (migrated ? '，从文件搬入 ' + migrated + ' 个' : '') + (merged ? '，合并文件里的 ' + merged + ' 个' : ''));
  return { users: Object.keys(DB.users).length, migrated, merged };
}

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', MASTER, iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
function decrypt(s, key) {
  const [v, iv, tag, ct] = String(s).split('.');
  if (v !== 'v1') throw new Error('bad format');
  const d = crypto.createDecipheriv('aes-256-gcm', key || MASTER, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// ---------- 网站组 ----------
const FAMILY = [
  { id: 'microsoft', re: /(^|\.)(microsoft|live|bing|office|office365|outlook|msn|microsoftonline|msauth|msftauth|windows|sharepoint|copilot)\.(com|net|cn)$/ },
  { id: 'google', re: /(^|\.)(google|youtube|gstatic|googleusercontent)\.(com|cn)$/ },
];
function groupOf(domain) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  for (const f of FAMILY) if (f.re.test(d)) return f.id;
  const l = d.split('.');
  if (l.length <= 2) return d;
  const sl = l[l.length - 2];
  return (l[l.length - 1].length === 2 && ['co', 'com', 'org', 'net', 'gov', 'edu'].includes(sl)) ? l.slice(-3).join('.') : l.slice(-2).join('.');
}
function siteHost(u) {
  try {
    const h = new URL(String(u)).hostname.toLowerCase();
    if (!/^https?:$/.test(new URL(String(u)).protocol) || !h || h.indexOf('.') === -1) return '';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(':') >= 0 || /(^|\.)(localhost|local|internal|lan)$/.test(h)) return '';
    return h;
  } catch (_) { return ''; }
}

// ---------- 档案存储（读 / 写 / 迁移） ----------
const emptyStore = () => ({ v: 2, defaults: {}, profiles: [] });
const newId = () => 'p' + crypto.randomBytes(4).toString('hex');
const legacyId = (group) => 'p' + crypto.createHash('sha1').update('legacy:' + group).digest('hex').slice(0, 8);

function migrateV1(arr) {   // 旧版扁平数组 → 每个网站组一个「账号1」
  const st = emptyStore(), by = new Map();
  for (const c of arr) { if (!c || !c.domain) continue; const g = groupOf(c.domain); if (!by.has(g)) by.set(g, []); by.get(g).push(c); }
  const now = Date.now();
  for (const [g, cks] of by) {
    const id = legacyId(g);
    st.profiles.push({ id, group: g, label: '账号1', ident: '', cookies: cks, ls: {}, stale: false, needLogin: false, createdAt: now, updatedAt: now });
    st.defaults[g] = id;
  }
  return st;
}
const _backedUp = new Set();
function backupRaw(uid, raw) {   // 解不开的密文先备份一份，免得后面被覆盖
  const key = String(uid);
  if (_backedUp.has(key)) return; _backedUp.add(key);
  const k = 'bak:' + key + ':' + Date.now();
  console.warn('[cookies] ⚠ 用户 ' + key.slice(0, 8) + ' 的登录态数据解密失败：已拒绝写入并备份密文（' + k.slice(0, 40) + '）。多半是密钥不配套（换服务器没带 aegntcookies.key / 数据库里的 master 被改过）。');
  if (POOL) { const pool = POOL, table = TABLE; dbQueue(async () => { await pool.query(`INSERT INTO ${table} (k, v, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at)`, [k, raw, Date.now()]); }); }
  else { try { fs.writeFileSync((DB_FILE || 'aegntcookies.json') + '.bad-' + key.slice(0, 12) + '-' + Date.now(), raw, { mode: 0o600 }); } catch (e) { swallow('cookies.backup', e, { level: 'error' }); } }
}
// 返回 { store, broken }。broken = 有数据但解不开：调用方一律不许写。
function readStore(uid) {
  if (!MASTER || !uid) return { store: emptyStore(), broken: false };
  const raw = DB.users[String(uid)];
  if (!raw) return { store: emptyStore(), broken: false };
  try {
    const j = JSON.parse(decrypt(raw));
    if (Array.isArray(j)) return { store: migrateV1(j), broken: false };
    if (j && j.v === 2 && Array.isArray(j.profiles)) { j.defaults = j.defaults || {}; return { store: j, broken: false }; }
    throw new Error('unknown format');
  } catch (e) {
    backupRaw(uid, raw);
    return { store: emptyStore(), broken: true };
  }
}
function writeStore(uid, store) {
  const live = store.profiles.filter((p) => p.cookies.length || (p.ls && Object.keys(p.ls).length));
  store.profiles = live;
  for (const g of Object.keys(store.defaults)) if (!live.some((p) => p.id === store.defaults[g])) delete store.defaults[g];
  for (const p of live) if (!store.defaults[p.group] || !live.some((x) => x.id === store.defaults[p.group])) store.defaults[p.group] = p.id;
  if (!live.length) delete DB.users[String(uid)];
  else DB.users[String(uid)] = encrypt(JSON.stringify(store));
  persist(uid);
}
function mustRead(uid) {
  if (!MASTER) throw new Error('Cookie 保管模块没有初始化');
  if (!uid) throw new Error('请先登录');
  const r = readStore(uid);
  if (r.broken) throw new Error('已保存的登录态解密失败（密钥不配套），为避免覆盖原数据已拒绝写入。请把原来的 aegntcookies.key 放回数据目录，或联系管理员。');
  return r.store;
}
const status = (uid) => ({ storage: storage(), broken: readStore(uid).broken, dbError: _dbErr });

// ---------- 解析 / 规范化 ----------
const SAME = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
const DOMAIN_RE = /^\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function normalize(c, defDomain) {
  if (!c || typeof c !== 'object') return null;
  const name = typeof c.name === 'string' ? c.name : '';
  const value = c.value == null ? '' : String(c.value);
  if (!name || name.length > 256 || /[\s;=,\x00-\x1f]/.test(name)) return null;
  if (value.length > MAX_VALUE || /[\x00-\x08\x0a-\x1f]/.test(value)) return null;
  const domain = String(c.domain || defDomain || '').trim().toLowerCase();
  if (!domain || domain.length > 253 || !DOMAIN_RE.test(domain) || domain.indexOf('.') === -1) return null;
  let p = String(c.path || '/');
  if (p[0] !== '/' || p.length > 512 || /[\x00-\x1f;]/.test(p)) p = '/';
  const out = { name, value, domain, path: p, secure: !!c.secure, httpOnly: !!c.httpOnly };
  const ss = SAME[String(c.sameSite || '').toLowerCase()];
  if (ss) { out.sameSite = ss; if (ss === 'None') out.secure = true; }
  const exp = Number(c.expirationDate != null ? c.expirationDate : c.expires);
  if (Number.isFinite(exp) && exp > 0) {
    if (exp < Date.now() / 1000) return 'expired';
    out.expires = Math.round(exp);
  }
  return out;
}
function parseInput(text, defDomain) {
  const s = String(text == null ? '' : text).trim();
  if (!s) throw new Error('没有内容：请粘贴 Cookie-Editor 里 Export 出来的内容');
  if (s.length > MAX_INPUT) throw new Error('内容太长了（超过 ' + Math.round(MAX_INPUT / 1024) + 'KB），只导出需要登录的那个网站的 Cookie');
  if (s[0] === '[' || s[0] === '{') {
    let j;
    try { j = JSON.parse(s); } catch (_) { throw new Error('不是有效的 JSON：请确认是整段复制的，开头是 [ 结尾是 ]'); }
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.cookies) ? j.cookies : null);
    if (!arr) throw new Error('JSON 里没找到 Cookie 列表');
    return arr.map((c) => normalize(c, defDomain));
  }
  const dom = String(defDomain || '').trim();
  if (!dom) throw new Error('这种写法需要同时填网站域名（比如 .x.com）；建议直接用 Cookie-Editor 的 Export（JSON）');
  return s.split(/;\s*/).map((kv) => {
    const i = kv.indexOf('=');
    if (i < 1) return null;
    return normalize({ name: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim(), domain: dom, secure: true }, dom);
  });
}
const keyOf = (c) => c.domain + '|' + c.path + '|' + c.name;

// ---------- 登录 Cookie 识别 ----------
// 强：基本只有登录后才有。弱（名字像登录 + 值够长）：只对「已经存过 / 用户亲手登录过」的网站才算。
const MS_LOGIN = /^(MSPAuth|MSPProf|ESTSAUTH\w*|RPSSecAuth|RPSAuth|WLSSC|__Host-MSAAUTHP|MSAAUTH\w*|sessionid(_ss)?|sid_guard|sid_tt|SAPISID|auth_token)$/;
const LOGIN_RE = /^(sessionid(_ss)?|sid_guard|sid_tt|uid_tt|SAPISID|__Secure-[13]PSID|auth_token|ct0_auth|MSPAuth|ESTSAUTH\w*|RPSSecAuth|RPSAuth|WLSSC|__Host-MSAAUTHP|MSAAUTH\w*|c_user|xs|li_at|SID|connect\.sid|_session_id|__Secure-next-auth\.session-token|next-auth\.session-token|access_token|id_token|jwt|remember_token|user_session|_github_sess|z_c0|SESSDATA|DedeUserID|passport_sid|login_token|token)$/i;
const AUTHISH = /(^|[_.-])(auth|session|sess|sid|login|token|jwt)([_.-]|$)/i;
const IDENT_RE = /^(c_user|twid|ds_user_id|dp_user_id|DedeUserID|passport_uid|login_uid|athena_uid|user_?id|uid)$/i;   // 稳定的「是哪个账号」标识（轮换登录令牌时它不变）
const isStrongLogin = (c) => !!(c && c.name && c.value && LOGIN_RE.test(c.name));
const isWeakLogin = (c) => !!(c && c.name && c.value && AUTHISH.test(c.name) && String(c.value).length >= 16);
function identOf(cks) {
  const c = cks.find((x) => IDENT_RE.test(x.name) && x.value && String(x.value).length <= 80);
  return c ? String(c.value).replace(/^"|"$/g, '') : '';
}
// 登录 Cookie 名字不在白名单、令牌放在 localStorage 的网站：只对「确定登录过」的网站（用户交还 / AI 完成登录 / 手动存为账号）放宽
const TRACKER_RE = /^(_ga\w*|_gid|_gat\w*|_gcl_\w+|_fbp|_fbc|_clck|_clsk|_uet\w*|_hj\w*|__cf\w*|cf_clearance|_cfuvid|__utm\w*|_pk_\w+|ajs_\w+|amplitude\w*|mp_\w+|__stripe\w*|_dd_s|NID|IDE|test_cookie|datadome|__ddg\w*|_px\w*|ak_bmsc|bm_\w+|incap_\w+|visid_\w+|nlbi_\w+|AWSALB\w*)$/i;
const LS_TOKEN_KEY = /(token|auth|session|jwt|login|credential|access|refresh)/i;
const isOpaqueSession = (c) => !!(c && c.name && c.value && c.httpOnly && String(c.value).length >= 16 && !TRACKER_RE.test(c.name));
const lsHasToken = (kv) => !!kv && Object.entries(kv).some(([k, v]) => LS_TOKEN_KEY.test(k) && String(v).length >= 16);
const loginNames = (cks) => new Set(cks.filter((c) => isStrongLogin(c) || isWeakLogin(c)).map((c) => c.name));

// ---------- 档案操作 ----------
function nextLabel(store, group) {
  let n = 0;
  for (const p of store.profiles) if (p.group === group) { const m = /^账号(\d+)$/.exec(p.label || ''); if (m) n = Math.max(n, Number(m[1])); }
  return '账号' + (n + 1);
}
function checkLabel(label) {
  const s = String(label == null ? '' : label).replace(/[\x00-\x1f]/g, '').trim().slice(0, 30);
  return s;
}
function createProfile(store, group, label) {
  if (store.profiles.length >= MAX_PROFILES) throw new Error('账号太多了（上限 ' + MAX_PROFILES + ' 个），先删掉不用的');
  if (store.profiles.filter((p) => p.group === group).length >= MAX_PER_GROUP) throw new Error('这个网站已经有 ' + MAX_PER_GROUP + ' 个账号了，先删掉不用的');
  const now = Date.now();
  const p = { id: newId(), group, label: checkLabel(label) || nextLabel(store, group), ident: '', cookies: [], ls: {}, stale: false, needLogin: false, createdAt: now, updatedAt: now };
  store.profiles.push(p);
  if (!store.defaults[group]) store.defaults[group] = p.id;
  return p;
}
// ref：档案 id / 标签（账号2、工作号）/ 纯数字（=账号N）/ 'new'。找不到返回 null。
function findProfile(store, group, ref) {
  const r = String(ref == null ? '' : ref).trim();
  if (!r) return null;
  const ps = store.profiles.filter((p) => !group || p.group === group);
  let hit = ps.find((p) => p.id === r) || ps.find((p) => p.label === r) || ps.find((p) => String(p.label).toLowerCase() === r.toLowerCase());
  if (!hit && /^\d+$/.test(r)) hit = ps.find((p) => p.label === '账号' + r);
  if (!hit) { const c = ps.filter((p) => String(p.label).toLowerCase().includes(r.toLowerCase())); if (c.length === 1) hit = c[0]; }
  return hit || null;
}
// 一个网站组里默认用哪个：设置过默认的 > 没失效且没掉登录的最近用过的 > 最近用过的
function pickDefault(store, group) {
  const ps = store.profiles.filter((p) => p.group === group);
  if (!ps.length) return null;
  const d = ps.find((p) => p.id === store.defaults[group]);
  if (d && !d.stale) return d;
  const ok = ps.filter((p) => !p.stale).sort((a, b) => (a.needLogin ? 1 : 0) - (b.needLogin ? 1 : 0) || b.updatedAt - a.updatedAt);
  return ok[0] || null;
}
function mergeCookies(p, list) {
  const map = new Map(p.cookies.map((c) => [keyOf(c), c]));
  let added = 0, updated = 0;
  for (const c of list) { const k = keyOf(c); const old = map.get(k); if (!old) added++; else if (old.value !== c.value) updated++; map.set(k, c); }
  p.cookies = [...map.values()];
  return { added, updated };
}

// 导入：同账号同域同路径同名的覆盖，其他保留。opt: { account: 档案id/标签, newAccount: true, label }
function importText(uid, text, defDomain, opt) {
  opt = opt || {};
  const store = mustRead(uid);
  const parsed = parseInput(text, defDomain);
  const good = parsed.filter((c) => c && c !== 'expired');
  const expired = parsed.filter((c) => c === 'expired').length;
  const bad = parsed.length - good.length - expired;
  if (!good.length) throw new Error(expired ? '这些 Cookie 都已经过期了：请重新登录一次再导出' : '没有可用的 Cookie（格式不对）');
  const byGroup = new Map();
  for (const c of good) { const g = groupOf(c.domain); if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(c); }
  let added = 0, updated = 0;
  const touched = [], noLogin = [];
  for (const [g, cks] of byGroup) {
    const ident = identOf(cks);
    let target = null, created = false;
    const ref = String(opt.account == null ? '' : opt.account).trim();
    if (opt.newAccount || ref === 'new') { target = createProfile(store, g, opt.label); created = true; }
    else if (ref) {
      target = findProfile(store, g, ref);
      if (!target) { target = createProfile(store, g, ref); created = true; }   // 写了个新名字：就新建这个名字的账号
    } else {
      if (ident) target = store.profiles.find((p) => p.group === g && p.ident === ident) || null;
      if (!target) {
        const d = pickDefault(store, g) || store.profiles.find((p) => p.group === g);
        if (d && ident && d.ident && d.ident !== ident) { target = createProfile(store, g, opt.label); created = true; }   // 另一个账号：自动新建，别覆盖
        else if (d) target = d;
        else { target = createProfile(store, g, opt.label); created = true; }
      }
    }
    if (opt.label && !created) { const l = checkLabel(opt.label); if (l) target.label = l; }
    if (ident) target.ident = ident;
    const r = mergeCookies(target, cks);
    added += r.added; updated += r.updated;
    target.stale = false; target.needLogin = false; target.updatedAt = Date.now();
    if (created && !store.defaults[g]) store.defaults[g] = target.id;
    if (g === 'microsoft' && !cks.some((c) => MS_LOGIN.test(c.name) && c.value)) noLogin.push(g);
    touched.push({ id: target.id, label: target.label, group: g, created });
  }
  if (store.profiles.reduce((s, p) => s + p.cookies.length, 0) > MAX_COOKIES) throw new Error('保存的 Cookie 太多了（上限 ' + MAX_COOKIES + ' 条），先删掉不用的网站');
  writeStore(uid, store);
  console.log('[cookies] 用户 ' + String(uid).slice(0, 8) + ' 导入 ' + good.length + ' 条（新增 ' + added + '，更新 ' + updated + '，过期 ' + expired + '，无效 ' + bad + '）→ ' + touched.map((t) => t.group + '/' + t.label + (t.created ? '(新)' : '')).join(' '));
  return { added, updated, expired, invalid: bad, noLoginCookie: noLogin, profiles: touched, group: touched[0] && touched[0].group, profileId: touched[0] && touched[0].id };
}

// ---------- 列表（只有名字，没有值） ----------
function accountView(p, now) {
  const live = p.cookies.filter((c) => !(c.expires && c.expires < now));
  const exps = live.filter((c) => isStrongLogin(c) && c.expires > 0).map((c) => c.expires);
  return {
    id: p.id, label: p.label, count: live.length, names: live.slice(0, 40).map((c) => c.name),
    needLogin: !!p.needLogin, stale: !!p.stale, hasStorage: !!(p.ls && Object.keys(p.ls).length),
    updatedAt: p.updatedAt || 0, expiresDays: exps.length ? Math.max(0, Math.round((Math.min(...exps) - now) / 86400)) : null,
  };
}
function list(uid) {
  const now = Date.now() / 1000;
  const { store } = readStore(uid);
  const by = new Map();
  for (const p of store.profiles) { if (!by.has(p.group)) by.set(p.group, []); by.get(p.group).push(p); }
  const out = [];
  for (const [g, ps] of by) {
    const def = pickDefault(store, g) || ps[0];
    const accounts = ps.sort((a, b) => a.createdAt - b.createdAt).map((p) => Object.assign(accountView(p, now), { isDefault: !!def && p.id === def.id }));
    const d = accounts.find((a) => a.isDefault) || accounts[0];
    out.push({ domain: g, group: g, count: d ? d.count : 0, names: d ? d.names : [], accounts });
  }
  return out.filter((s) => s.accounts.some((a) => a.count)).sort((a, b) => a.domain.localeCompare(b.domain));
}
// 把「账号参数」（id / 标签 / 'new'）解析成档案 id；找不到抛错（错误里列出已有账号，给 AI 看）
function resolveRef(uid, group, ref) {
  const r = String(ref == null ? '' : ref).trim();
  if (!r) return '';
  if (r === 'new') return 'new';
  const { store } = readStore(uid);
  const p = findProfile(store, group, r);
  if (!p) throw new Error('这个网站下没有叫「' + r + '」的账号（已有：' + (store.profiles.filter((x) => x.group === group).map((x) => x.label).join('、') || '无') + '；要登录新账号用 account:"new"）');
  return p.id;
}

// 某个网站有哪些账号（给 AI 看，没有值）
function accountsOf(uid, group) {
  const { store } = readStore(uid);
  const def = pickDefault(store, group);
  return store.profiles.filter((p) => p.group === group).map((p) => ({ id: p.id, label: p.label, isDefault: !!def && def.id === p.id, needLogin: !!p.needLogin, stale: !!p.stale }));
}

// ---------- 改名 / 默认 / 删除 ----------
function updateAccount(uid, id, patch) {
  const store = mustRead(uid);
  const p = store.profiles.find((x) => x.id === String(id));
  if (!p) throw new Error('没有这个账号');
  patch = patch || {};
  if (patch.label != null) {
    const l = checkLabel(patch.label);
    if (!l) throw new Error('名称不能为空');
    if (store.profiles.some((x) => x.group === p.group && x.id !== p.id && String(x.label).toLowerCase() === l.toLowerCase())) throw new Error('这个网站下已经有叫「' + l + '」的账号了');
    p.label = l;
  }
  if (patch.makeDefault) store.defaults[p.group] = p.id;
  writeStore(uid, store);
  return { id: p.id, label: p.label, group: p.group };
}
function removeProfile(uid, id) {
  const store = mustRead(uid);
  const p = store.profiles.find((x) => x.id === String(id));
  if (!p) return 0;
  const n = p.cookies.length;
  store.profiles = store.profiles.filter((x) => x.id !== p.id);
  writeStore(uid, store);
  return n;
}
// 删除：给 id 只删这个账号；给域名删这个网站的所有账号（含子域）；都不给全删。返回删掉的 Cookie 条数。
function remove(uid, domain, id) {
  if (id) return removeProfile(uid, id);
  const store = mustRead(uid);
  const d = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  const g = d ? groupOf(d) : '';
  let n = 0;
  if (!d) { n = store.profiles.reduce((s, p) => s + p.cookies.length, 0); store.profiles = []; }
  else {
    const keep = [];
    for (const p of store.profiles) {
      const hit = p.group === g || p.group === d || p.cookies.some((c) => { const cd = c.domain.replace(/^\./, ''); return cd === d || cd.endsWith('.' + d); });
      if (hit) n += p.cookies.length; else keep.push(p);
    }
    store.profiles = keep;
  }
  writeStore(uid, store);
  return n;
}

// ---------- 给浏览器用 ----------
// 这一次该载入哪些账号：bind（窗口绑定）> 网站默认。'new' = 这个网站不载入任何账号（新建账号流程）。
// 控制台授权：某些网站借用开发者的登录态。share(uid) → { from: 开发者uid, groups: ['example.com'] }
let share = () => ({ from: '', groups: [] });
function setShare(fn) { share = fn; }
function sharedGroups(uid) { const s = share(uid); return s.from && s.from !== String(uid) ? s : { from: '', groups: [] }; }
// 这个页面用的是不是借来的登录态（是的话不许执行页面脚本，否则能把 Cookie / 令牌读出来）
function isBorrowed(uid, url) {
  const h = siteHost(url);
  return !!h && sharedGroups(uid).groups.includes(groupOf(h));
}
function groupsOf(uid) { return readStore(uid).store.profiles.map((p) => p.group); }
// 用户自己的档案；被共享的网站整组换成开发者的默认账号
function effectiveStore(uid) {
  const r = readStore(uid), s = sharedGroups(uid);
  if (!s.groups.length || r.broken) return r;
  const dev = readStore(s.from);
  if (dev.broken) return r;
  const store = { v: 2, defaults: Object.assign({}, r.store.defaults), profiles: r.store.profiles.filter((p) => !s.groups.includes(p.group)) };
  for (const g of s.groups) {
    const p = pickDefault(dev.store, g);
    if (p) { store.profiles.push(p); store.defaults[g] = p.id; }
  }
  return { store, broken: false };
}

function plan(uid, bind) {
  const { store, broken } = effectiveStore(uid);
  bind = Object.assign({}, bind);
  for (const g of sharedGroups(uid).groups) delete bind[g];
  const now = Date.now() / 1000;
  const used = {}, cookies = [], ls = {};
  if (broken) return { cookies, ls, bind: used, broken: true };
  const groups = new Set(store.profiles.map((p) => p.group));
  for (const g of groups) {
    if (bind[g] === 'new') { used[g] = 'new'; continue; }
    let p = bind[g] ? store.profiles.find((x) => x.id === bind[g] && x.group === g) : null;
    if (p && p.stale) p = null;
    if (!p) p = pickDefault(store, g);
    if (!p || p.stale) continue;
    used[g] = p.id;
    for (const c of p.cookies) if (!(c.expires && c.expires < now)) cookies.push(c);
    for (const [o, kv] of Object.entries(p.ls || {})) ls[o] = kv;
  }
  return { cookies, ls, bind: used, broken: false };
}
// 兼容旧调用：所有网站「默认账号」的 Cookie 平铺（抖音下载同步等用）
function cookiesFor(uid, opt) {
  return plan(uid, (opt && opt.bind) || null).cookies;
}

const HDR_BUDGET = 9000, HDR_MAX = 60;
const KEEP_FIRST = /^(sessionid(_ss)?|sid_guard|sid_tt|SAPISID|auth_token|MSPAuth|MSPProf|MSPOK|MSPRequ|MSPSoftVis|ESTSAUTH\w*|esctx\w*|buid|fpc|stsservicecookie|x-ms-\w+|RPSSecAuth|RPSAuth|RPSMaybe|WLSSC|PPAuth|NAP|ANON|ANONCHK|WLID|_U|_RwBf|_SS|SRCHUSR|SRCHD|SRCHUID|SRCHHPGUSR|MUID|MUIDB|MC1|MS0|__Host-.*|__Secure-.*|.*MSAAUTH.*|.*auth.*|.*token.*|.*session.*|.*login.*)$/i;
function trimForHeader(list) {
  const byDom = new Map();
  for (const c of list) {
    const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!byDom.has(d)) byDom.set(d, []);
    byDom.get(d).push(c);
  }
  const out = [];
  for (const arr of byDom.values()) {
    const seen = new Set();
    arr.sort((a, b) => (KEEP_FIRST.test(b.name) ? 1 : 0) - (KEEP_FIRST.test(a.name) ? 1 : 0) || (b.expires || 0) - (a.expires || 0));
    let bytes = 0, n = 0;
    for (const c of arr) {
      const k = c.name + '|' + (c.path || '/');
      if (seen.has(k)) continue;
      const sz = String(c.name).length + String(c.value).length + 3;
      if (!KEEP_FIRST.test(c.name) && (bytes + sz > HDR_BUDGET || n >= HDR_MAX)) continue;
      seen.add(k); bytes += sz; n++; out.push(c);
    }
  }
  return out;
}
async function cdpOf(page) { return typeof page.createCDPSession === 'function' ? page.createCDPSession() : page.target().createCDPSession(); }
async function setCookiesOn(page, cks) {
  if (!cks.length) return 0;
  try {
    const cdp = await cdpOf(page);
    try { await cdp.send('Network.setCookies', { cookies: cks }); } finally { try { await cdp.detach(); } catch (_) { /* 已断开 */ } }
    return cks.length;
  } catch (_) {
    try { await page.setCookie(...cks); return cks.length; } catch (e) { console.log('[cookies] 写入浏览器失败：' + String((e && e.message) || e).slice(0, 80)); return 0; }
  }
}
async function injectLs(page, ls) {
  const keys = Object.keys(ls || {});
  if (!keys.length || !page || typeof page.evaluateOnNewDocument !== 'function') return 0;
  try {
    // 只在「同一个 origin 且这个 key 还没有」时写入：不覆盖页面自己刚生成的值
    await page.evaluateOnNewDocument((m) => { try { const o = m[location.origin]; if (!o) return; for (const k in o) { if (localStorage.getItem(k) === null) localStorage.setItem(k, o[k]); } } catch (e) { /* 页面禁了存储 */ } }, ls);
    return keys.length;
  } catch (_) { return 0; }
}
// 把这个用户的账号写进一个页面（所在的无痕上下文）。返回 { count, bind }：bind 是「网站组 → 实际载入的档案 id」，调用方存到窗口上。
async function injectPlan(page, uid, bind) {
  const pl = plan(uid, bind);
  const cks = trimForHeader(pl.cookies);
  if (cks.length < pl.cookies.length) console.log('[cookies] 载入前精简 ' + pl.cookies.length + ' → ' + cks.length + ' 条（防请求头过长）');
  if (!page) return { count: 0, bind: pl.bind };
  const n = await setCookiesOn(page, cks);
  await injectLs(page, pl.ls);
  return { count: n, bind: pl.bind };
}
async function inject(page, uid, bind) { return (await injectPlan(page, uid, bind)).count; }

// 在已开着的窗口里切换某个网站的账号：先存好当前的，清掉这个网站的 Cookie / localStorage，再载入目标账号。
// ref：档案 id / 标签 / 'new'（空白，等用户登录新账号）。返回 { ok, bind: 档案id|'new', label }
async function switchAccount(page, uid, group, ref, opt) {
  opt = opt || {};
  const store = mustRead(uid);
  let target = null;
  if (String(ref).trim() !== 'new') {
    target = findProfile(store, group, ref);
    if (!target) throw new Error('这个网站下没有叫「' + ref + '」的账号（已有：' + (store.profiles.filter((p) => p.group === group).map((p) => p.label).join('、') || '无') + '）');
  }
  if (opt.bind && opt.bind[group] && opt.bind[group] === (target ? target.id : 'new') && !opt.force) return { ok: true, bind: opt.bind[group], same: true, label: target ? target.label : '' };
  if (opt.harvestFirst) { try { await opt.harvestFirst(); } catch (_) { /* 存不了就算了，继续切换 */ } }
  try {
    const cdp = await cdpOf(page);
    try {
      const r = await cdp.send('Network.getAllCookies');
      for (const c of ((r && r.cookies) || [])) {
        if (groupOf(String(c.domain || '').replace(/^\./, '')) !== group) continue;
        await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }).catch(() => {});
      }
    } finally { try { await cdp.detach(); } catch (_) { /* 已断开 */ } }
  } catch (_) { /* 清不掉就尽量载入新的 */ }
  try { await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (e) { /* 页面禁了存储 */ } }); } catch (_) { /* 页面不可执行脚本 */ }
  if (target) {
    const now = Date.now() / 1000;
    await setCookiesOn(page, trimForHeader(target.cookies.filter((c) => !(c.expires && c.expires < now))));
    await injectLs(page, target.ls || {});
  }
  return { ok: true, bind: target ? target.id : 'new', label: target ? target.label : '新账号' };
}

// ---------- 「已失效」登记（持久化到档案里，重启后还在） ----------
function markStale(uid, group, id) {
  try {
    const { store, broken } = readStore(uid);
    if (broken) return;
    const ps = store.profiles.filter((p) => p.group === group);
    const p = (id && ps.find((x) => x.id === id)) || pickDefault(store, group) || ps[0];
    if (p && !p.stale) { p.stale = true; writeStore(uid, store); }
  } catch (_) { /* 登记失败不影响主流程 */ }
}
function clearStale(uid, group, id) {
  try {
    const { store, broken } = readStore(uid);
    if (broken) return;
    let ch = false;
    for (const p of store.profiles) if (p.group === group && (!id || p.id === id) && p.stale) { p.stale = false; ch = true; }
    if (ch) writeStore(uid, store);
  } catch (_) { /* 解除失败不影响主流程 */ }
}
function isStale(uid, group, id) {
  const { store } = readStore(uid);
  const ps = store.profiles.filter((p) => p.group === group);
  if (id) { const p = ps.find((x) => x.id === id); return !!(p && p.stale); }
  return ps.length > 0 && ps.every((p) => p.stale);
}

// ---------- 回写：把浏览器里新发 / 刷新过的登录态存回档案 ----------
const SESSION_KEEP_DAYS = 30;
const _lastHarvest = new Map();
async function readLocalStorage(page) {
  try {
    const r = await Promise.race([
      page.evaluate(() => { try { return { origin: location.origin, items: Object.entries(localStorage) }; } catch (e) { return null; } }),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (!r || !r.origin || !Array.isArray(r.items)) return null;
    const kv = {}; let total = 0, n = 0;
    for (const [k, v] of r.items) {
      if (typeof k !== 'string' || typeof v !== 'string' || v.length > LS_MAX_VALUE || k.length > 200) continue;
      if (total + k.length + v.length > LS_MAX_TOTAL || n >= LS_MAX_KEYS) break;
      kv[k] = v; total += k.length + v.length; n++;
    }
    return n ? { origin: r.origin, kv } : null;
  } catch (_) { return null; }
}
// opt: { force, key（窗口 id，限速用）, bind（窗口绑定表，会被就地更新）, sites（用户亲手登录过的网址）, hosts（访问过的网址）, capture（手动「存为账号」）, label }
async function harvest(page, uid, opt) {
  opt = opt || {};
  if (!MASTER || !uid || !page) return { ok: false, reason: 'not-ready' };
  const rk = String(uid) + '|' + String(opt.key || '');
  const now = Date.now();
  if (!opt.force && now - (_lastHarvest.get(rk) || 0) < 20000) return { ok: true, skipped: true };
  _lastHarvest.set(rk, now);
  if (_lastHarvest.size > 400) for (const [k, t] of _lastHarvest) if (now - t > 600000) _lastHarvest.delete(k);
  const pre = readStore(uid);
  if (pre.broken) return { ok: false, reason: 'decrypt-failed' };
  const bind = opt.bind || {};
  const handed = new Set();   // 用户亲手登录过 / 手动「存为账号」的网站组：第一次也存
  for (const s of (Array.isArray(opt.sites) ? opt.sites : [])) { const h = siteHost(s); if (h) handed.add(groupOf(h)); }
  let curUrl = ''; try { curUrl = page.url(); } catch (_) { /* 页面已关 */ }
  const curHost = siteHost(curUrl), curGroup = curHost ? groupOf(curHost) : '';
  if (opt.capture) { if (!curGroup) return { ok: false, reason: 'no-site' }; handed.add(curGroup); }
  const seen = new Set();   // 这个窗口访问过的网站组：只有出现强登录 Cookie 才会自动建档
  for (const s of (Array.isArray(opt.hosts) ? opt.hosts : [])) { const h = siteHost(s); if (h) seen.add(groupOf(h)); }
  if (curGroup) seen.add(curGroup);
  const cand = new Set([...pre.store.profiles.map((p) => p.group), ...Object.keys(bind), ...handed, ...seen]);
  if (!cand.size) return { ok: true, saved: 0, reason: 'no-candidate' };
  let live = [];
  try {
    const cdp = await cdpOf(page);
    try { const r = await Promise.race([cdp.send('Network.getAllCookies'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]); live = (r && r.cookies) || []; }
    finally { try { await cdp.detach(); } catch (_) { /* 已断开 */ } }
  } catch (e) { return { ok: false, reason: String((e && e.message) || e).slice(0, 60) }; }
  const lsNow = curGroup && cand.has(curGroup) ? await readLocalStorage(page) : null;

  // 所有等待都做完了：现在才读档案、改、写（同步完成，不会和别的回写交错）
  const rd = readStore(uid);
  if (rd.broken) return { ok: false, reason: 'decrypt-failed' };
  const store = rd.store;
  let changed = false, saved = 0;
  const created = [], touched = [];
  const toCookie = (c) => normalize({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
    expirationDate: (c.session || !(c.expires > 0)) ? Math.round(now / 1000 + SESSION_KEEP_DAYS * 86400) : c.expires }, c.domain);

  for (const g of sharedGroups(uid).groups) cand.delete(g);   // 借来的登录态绝不存进用户自己的档案
  for (const g of cand) {
    const liveG = live.filter((c) => c && c.name && c.value != null && c.value !== '' && groupOf(String(c.domain || '').replace(/^\./, '')) === g);
    const profs = store.profiles.filter((p) => p.group === g);
    const boundId = bind[g];
    const wantsNew = boundId === 'new';
    let bound = (boundId && !wantsNew) ? (profs.find((p) => p.id === boundId) || null) : null;
    const strong = liveG.some(isStrongLogin);
    const isHanded = handed.has(g);
    let hasLogin = strong || ((isHanded || profs.length > 0) && liveG.some(isWeakLogin));
    // 确定登录过的网站（isHanded）：Cookie 名字不认识也算，localStorage 里有令牌也算（以前这两种情况一条都存不下来）
    if (!hasLogin && isHanded) hasLogin = liveG.some(isOpaqueSession) || (!!lsNow && g === curGroup && lsHasToken(lsNow.kv));
    // 手动「存为账号」：本来就说了不管有没有检测到登录迹象，当前网站有任何 Cookie / localStorage 就存（以前这里仍然要求检测到登录迹象，按钮点了也存不上）
    if (!hasLogin && opt.capture && g === curGroup && (liveG.length || (lsNow && Object.keys(lsNow.kv).length))) hasLogin = true;

    // 保护：这个账号以前有登录 Cookie，现在浏览器里一条都没有 = 被网站踢下线 / 退出了。不回写，免得用登出状态的匿名值盖掉；标记「需重新登录」
    if (bound && !wantsNew) {
      const names = loginNames(bound.cookies);
      if (names.size && !liveG.some((c) => names.has(c.name))) { if (!bound.needLogin) { bound.needLogin = true; changed = true; } continue; }
    }
    if (!hasLogin) continue;   // 没有登录迹象：不新建，也不拿匿名值更新

    const ident = identOf(liveG);
    let target = null;
    if (ident) target = profs.find((p) => p.ident === ident) || null;
    if (!target && bound) {
      if (!ident || !bound.ident) target = bound;
      else if (bound.ident === ident) target = bound;
      // 绑定的账号 ident 和现在登录的不一样：在窗口里换了号 → 新建
    }
    if (!target && !bound && !wantsNew && profs.length) {
      // 窗口没绑定账号、这个网站已经有档案：默认那个健康且没有 ident 冲突就沿用，否则新建
      const d = pickDefault(store, g);
      if (d && !d.needLogin && !d.stale && (!ident || !d.ident)) target = d;
    }
    if (!target) {
      if (!(strong || isHanded)) continue;   // 只有弱信号、又不是用户亲手登录过的网站：不自动建档
      try { target = createProfile(store, g, opt.label); } catch (e) { console.log('[cookies] 自动建档失败：' + e.message); continue; }
      created.push({ id: target.id, label: target.label, group: g });
    }
    if (ident && !target.ident) target.ident = ident;
    if (ident && target.ident && target.ident !== ident) continue;   // 理论上不会发生：保险
    if (opt.capture && opt.label && !created.length) { const l = checkLabel(opt.label); if (l) target.label = l; }

    const map = new Map(target.cookies.map((c) => [keyOf(c), c]));
    let add = 0, upd = 0;
    for (const c of liveG) {
      const n = toCookie(c);
      if (!n || n === 'expired') continue;
      const k = keyOf(n), old = map.get(k);
      if (!old) { map.set(k, n); add++; continue; }
      if (old.value !== n.value || (n.expires && (!old.expires || Math.abs(n.expires - old.expires) > 3600))) { map.set(k, Object.assign({}, old, n)); upd++; }
    }
    let all = [...map.values()];
    if (all.length > 3000) { all.sort((a, b) => (b.expires || 0) - (a.expires || 0)); all = all.slice(0, 3000); }
    if (add || upd) { target.cookies = all; target.updatedAt = Date.now(); saved += add + upd; changed = true; }
    if (target.stale || target.needLogin) { target.stale = false; target.needLogin = false; changed = true; }
    if (lsNow && g === curGroup) {
      const oldJ = JSON.stringify((target.ls || {})[lsNow.origin] || {});
      if (oldJ !== JSON.stringify(lsNow.kv)) { target.ls = Object.assign({}, target.ls || {}, { [lsNow.origin]: lsNow.kv }); changed = true; }
    }
    bind[g] = target.id;
    touched.push(target.id);
  }
  if (!changed) return { ok: true, saved: 0 };
  const total = store.profiles.reduce((s, p) => s + p.cookies.length, 0);
  if (total > MAX_COOKIES) { console.log('[cookies] Cookie 总数超过上限，本次回写放弃'); return { ok: false, reason: 'too-many' }; }
  writeStore(uid, store);
  for (const c of created) console.log('[cookies] 用户 ' + String(uid).slice(0, 8) + ' 在 ' + c.group + ' 登录成功：已自动保存为「' + c.label + '」');
  if (saved) console.log('[cookies] 用户 ' + String(uid).slice(0, 8) + ' 回写登录态：' + saved + ' 条变化');
  return { ok: true, saved, created, profiles: touched };
}

// 某网站的登录 Cookie 有没有保存、大约几天后过期（不返回值）。bind：窗口绑定，没有就看默认账号。
function sessionInfo(uid, domRe, nameRe, bind) {
  const now = Date.now() / 1000;
  const hit = cookiesFor(uid, { bind }).filter((c) => domRe.test(String(c.domain || '').replace(/^\./, '')) && nameRe.test(c.name) && c.value && !(c.expires && c.expires < now));
  if (!hit.length) return { saved: false };
  const exps = hit.map((c) => c.expires).filter((e) => e > 0);
  return { saved: true, days: exps.length ? Math.max(0, Math.round((Math.min(...exps) - now) / 86400)) : null };
}

function purgeUser(uid) { delete DB.users[String(uid)]; persist(String(uid)); if (POOL) { const pool=POOL, table=TABLE; dbQueue(async () => { await pool.query(`DELETE FROM ${table} WHERE k=? OR k LIKE ?`, ['u:'+String(uid), 'bak:'+String(uid)+':%']); }); } }
module.exports = {
  purgeUser,
  attachDb, flush, storage, status, init, ready, groupOf, siteHost, normalize,
  importText, list, accountsOf, updateAccount, removeProfile, remove,
  setShare, isBorrowed, groupsOf, plan, cookiesFor, resolveRef, inject, injectPlan, switchAccount, harvest, sessionInfo,
  markStale, clearStale, isStale,
  _test: { readStore, migrateV1, identOf, loginNames, findProfile, pickDefault, MAX_PER_GROUP },
};
