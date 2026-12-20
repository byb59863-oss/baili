'use strict';
/* aegnt-vault.js：「账号保险库」——AI 自己注册 / 登录过的网站账号，按用户分开、加密保存，下次直接取用，不会再忘。
 *
 * 为什么要有：AI 在浏览器里注册了账号（用户名 / 密码 / 邮箱 / 邀请码…），过几轮或下次任务再登录时，
 *           上下文里已经没有这些信息，只能重新编一个新账号再注册（日志里就出现过：先注册 baili6688，几轮后又去注册 kingwinroy78）。
 *
 * 存储（和 aegnt-cookies.js 同一套做法）：
 *  - 每个用户一行：<前缀>aegnt_vault 表里 k='u:<用户id>'，v = 该用户全部账号（JSON 数组）AES-256-GCM 加密后的密文。
 *    A 的 AI 永远读不到 B 的账号：所有读写都按 owner 取自己那一行。
 *  - 没连数据库时退回 DATA_DIR/aegntvault.json（权限 600）。
 *  - 主密钥：优先环境变量 VAULT_KEY（64 位十六进制，不进数据库，推荐）；没设就用 DATA_DIR/aegntvault.key（第一次自动生成）。
 *    没设 VAULT_KEY 时密钥和密文同在一个库里，只能防「看到备份文件」的人，防不了拿到整个数据库的人。
 *
 * 取用规则（给模型看的说明在 section() / TOOL_DEFS 里）：
 *  - 系统提示里只列「站点 + 用户名 + 状态」，永远不带密码；要密码必须调 account_lookup（只返回当前用户自己的）。
 *  - 浏览器打开 / 停留在某个已存过账号的站点时，服务器自动在结果里加 vault_hint，不依赖模型自己想起来查。
 *  - 浏览器里往密码框打了字，服务器自动存一条「草稿」(status=unverified)，哪怕模型忘了调 account_save 也不丢。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_ACCOUNTS = 300;       // 每个用户最多保存多少条
const MAX_FIELD = 500;          // 单个文本字段最长
const MAX_EXTRA = 4000;         // extra 序列化后最长
const STATUSES = ['unverified', 'active', 'login_failed', 'banned'];

let MASTER = null, ENV_KEY = false;
let DB_FILE = '';
let DB = { users: {} };          // owner -> 密文
let POOL = null, TABLE = '';
let FILE_KEY = null, FILE_USERS = {};
let _chain = Promise.resolve();

function init(dataDir, envKeyHex) {
  fs.mkdirSync(dataDir, { recursive: true });
  const env = String(envKeyHex == null ? (process.env.VAULT_KEY || '') : envKeyHex).trim();
  if (/^[0-9a-f]{64}$/i.test(env)) { MASTER = Buffer.from(env, 'hex'); ENV_KEY = true; }
  else {
    const keyFile = path.join(dataDir, 'aegntvault.key');
    let hex = '';
    try { hex = fs.readFileSync(keyFile, 'utf8').trim(); } catch (_) { /* 第一次启动：下面生成 */ }
    if (!/^[0-9a-f]{64}$/.test(hex)) { hex = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(keyFile, hex, { mode: 0o600 }); }
    MASTER = Buffer.from(hex, 'hex'); ENV_KEY = false;
  }
  DB_FILE = path.join(dataDir, 'aegntvault.json');
  try { DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) || { users: {} }; } catch (_) { DB = { users: {} }; }
  if (!DB.users) DB.users = {};
  FILE_KEY = MASTER; FILE_USERS = Object.assign({}, DB.users);
}
const ready = () => !!MASTER;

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

function dbQueue(fn) {
  _chain = _chain.then(fn).catch((e) => console.warn('[vault] 写入数据库失败：' + String((e && e.message) || e).slice(0, 120)));
  return _chain;
}
function persist(owner) {
  if (POOL) {
    const k = 'u:' + String(owner), v = DB.users[String(owner)], pool = POOL, table = TABLE;
    dbQueue(async () => {
      if (v) await pool.query(`INSERT INTO ${table} (k, v, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at)`, [k, v, Date.now()]);
      else await pool.query(`DELETE FROM ${table} WHERE k=?`, [k]);
    });
    return;
  }
  if (!DB_FILE) return;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}

// 挂上数据库（server.js 在 MySQL 就绪后调用）。失败会抛错，调用方捕获后继续用文件模式。
async function attachDb(pool, table) {
  if (!MASTER) throw new Error('账号保险库没有初始化');
  table = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!table) throw new Error('缺少表名');
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (k VARCHAR(191) NOT NULL PRIMARY KEY, v MEDIUMTEXT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [rows] = await pool.query(`SELECT k, v FROM ${table}`);
  const up = (k, v) => pool.query(`INSERT INTO ${table} (k, v, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at)`, [k, v, Date.now()]);
  let migrated = 0;
  const km = rows.find((r) => r.k === 'master');
  const dbHex = km ? String(km.v).trim() : '';
  if (ENV_KEY) {
    // 主密钥在 env：把旧密钥（表里 master 或文件密钥）加密的数据重加密到 env 密钥，并删掉表里的 master 行
    const oldKey = /^[0-9a-f]{64}$/.test(dbHex) ? Buffer.from(dbHex, 'hex') : FILE_KEY;
    if (oldKey && !oldKey.equals(MASTER)) {
      for (const r of rows) if (String(r.k).startsWith('u:')) {
        try { r.v = encrypt(decrypt(r.v, oldKey)); await up(r.k, r.v); } catch (_) { /* 解不开的保留原样 */ }
      }
    }
    if (km) await pool.query(`DELETE FROM ${table} WHERE k='master'`);
  } else if (/^[0-9a-f]{64}$/.test(dbHex)) MASTER = Buffer.from(dbHex, 'hex');
  else await up('master', Buffer.from(MASTER).toString('hex'));
  const users = {};
  for (const r of rows) if (String(r.k).startsWith('u:')) users[String(r.k).slice(2)] = r.v;
  DB.users = users;
  // 文件里有、表里没有的用户：用文件密钥解开，再用当前密钥重新加密存进去
  for (const uid of Object.keys(FILE_USERS)) {
    if (users[uid]) continue;
    try { const plain = decrypt(FILE_USERS[uid], FILE_KEY); users[uid] = encrypt(plain); await up('u:' + uid, users[uid]); migrated++; } catch (_) { /* 不是配套的文件：跳过 */ }
  }
  POOL = pool; TABLE = table;
  console.log('[vault] 账号保险库改用数据库保存（表 ' + table + '）：' + Object.keys(DB.users).length + ' 个用户' + (migrated ? '，从文件搬入 ' + migrated + ' 个' : '') + (ENV_KEY ? '，密钥来自 VAULT_KEY' : ''));
  return { users: Object.keys(DB.users).length, migrated };
}

function load(owner) {
  if (!MASTER || !owner) return [];
  const e = DB.users[String(owner)];
  if (!e) return [];
  try { const a = JSON.parse(decrypt(e)); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}
function store(owner, arr) {
  if (!arr.length) delete DB.users[String(owner)];
  else DB.users[String(owner)] = encrypt(JSON.stringify(arr));
  persist(owner);
}
const okOwner = (o) => !!o && String(o) !== 'anon';

// ---------- 站点匹配 ----------
const TWO_LEVEL = /\.(com|net|org|gov|edu|co|ac)\.(cn|hk|tw|jp|uk|au|nz|sg|kr|in|br)$/;
function hostOf(v) {
  let s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = 'http://' + s;
  try { const u = new URL(s); const h = u.hostname.replace(/^www\./, ''); return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h) && h.length <= 120 ? h : ''; } catch (_) { return ''; }
}
function baseOf(host) {
  if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const p = host.split('.');
  if (p.length <= 2) return host;
  return TWO_LEVEL.test(host) ? p.slice(-3).join('.') : p.slice(-2).join('.');
}
const sameSite = (a, b) => !!a && !!b && (a === b || baseOf(a) === baseOf(b));

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n || MAX_FIELD);
const maskPw = (p) => p ? (p.length <= 2 ? '**' : p[0] + '*'.repeat(Math.min(8, p.length - 2)) + p[p.length - 1]) : '';
const maskId = (s) => { s = String(s || ''); return s.length <= 3 ? s : s.slice(0, 2) + '***' + s.slice(-1); };

function summary(r, withSecret) {
  const o = {
    site: r.host, username: r.username || undefined, email: r.email || undefined, phone: r.phone || undefined,
    status: r.status, login_url: r.login_url || undefined, register_url: r.register_url || undefined,
    invite_code_used: r.invite_code_used || undefined, my_invite_code: r.my_invite_code || undefined,
    notes: r.notes || undefined, saved_at: new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 16),
    updated_at: new Date(r.updated_at).toISOString().replace('T', ' ').slice(0, 16),
    last_login: r.last_login_at ? new Date(r.last_login_at).toISOString().replace('T', ' ').slice(0, 16) + (r.last_login_ok === false ? '（失败）' : '（成功）') : undefined,
  };
  if (withSecret) { o.password = r.password || undefined; if (r.extra && Object.keys(r.extra).length) o.extra = r.extra; if (r.tried_passwords && r.tried_passwords.length) o.other_passwords_tried = r.tried_passwords; }
  else { o.password_saved = !!r.password; if (r.extra && Object.keys(r.extra).length) o.extra_keys = Object.keys(r.extra); }
  return o;
}
const keyOfRec = (r) => String(r.username || r.email || r.phone || '').toLowerCase();

// ---------- 存 / 取 / 列 / 删 ----------
function save(owner, a) {
  if (!ready()) return { ok: false, error: '账号保险库没有初始化' };
  if (!okOwner(owner)) return { ok: false, error: '没有登录账号，没法保存（保险库按登录用户分开存）' };
  a = a || {};
  const host = hostOf(a.site || a.host || a.url || a.login_url || a.register_url);
  if (!host) return { ok: false, error: 'site 要写网站域名或网址，如 xrksms.com 或 https://www.xrksms.com/web/qd/register' };
  const f = {
    username: clip(a.username), password: clip(a.password, 200), email: clip(a.email), phone: clip(a.phone, 40),
    invite_code_used: clip(a.invite_code_used || a.invite_code, 80), my_invite_code: clip(a.my_invite_code, 80),
    login_url: clip(a.login_url, 300), register_url: clip(a.register_url, 300), notes: clip(a.notes, 1000),
  };
  if (!f.username && !f.email && !f.phone) return { ok: false, error: '至少要有 username / email / phone 其中一个，不然下次不知道用哪个账号登录' };
  let extra = null;
  if (a.extra && typeof a.extra === 'object' && !Array.isArray(a.extra)) {
    extra = {}; for (const k of Object.keys(a.extra).slice(0, 20)) extra[clip(k, 40)] = clip(typeof a.extra[k] === 'string' ? a.extra[k] : JSON.stringify(a.extra[k]), 300);
    if (JSON.stringify(extra).length > MAX_EXTRA) return { ok: false, error: 'extra 太长了（上限 ' + MAX_EXTRA + ' 字符）' };
  }
  const status = STATUSES.includes(a.status) ? a.status : '';
  const arr = load(owner), now = Date.now();
  const key = String(f.username || f.email || f.phone).toLowerCase();
  let rec = arr.find((r) => r.host === host && keyOfRec(r) === key);
  // 用户名没写、只写了邮箱 / 手机：同站点只有一个账号时合并进去，不新建
  if (!rec && !f.username) { const same = arr.filter((r) => r.host === host); if (same.length === 1 && ((f.email && same[0].email === f.email) || (f.phone && same[0].phone === f.phone))) rec = same[0]; }
  let created = false;
  if (!rec) {
    if (arr.length >= MAX_ACCOUNTS) return { ok: false, error: '保险库已满（' + MAX_ACCOUNTS + ' 条），先删掉不用的账号' };
    rec = { id: crypto.randomBytes(6).toString('hex'), host, status: 'unverified', created_at: now, updated_at: now, extra: {} };
    arr.push(rec); created = true;
  }
  for (const k of Object.keys(f)) if (f[k]) rec[k] = f[k];       // 只覆盖有值的字段，空串不会把旧值抹掉
  if (a.password && rec.tried_passwords) rec.tried_passwords = rec.tried_passwords.filter((p) => p !== f.password);
  if (extra) rec.extra = Object.assign(rec.extra || {}, extra);
  if (status) rec.status = status;
  if (a.last_login_ok === true || a.last_login_ok === false) { rec.last_login_at = now; rec.last_login_ok = a.last_login_ok; }
  rec.updated_at = now;
  store(owner, arr);
  return { ok: true, created, account: summary(rec, false), note: created ? '已保存新账号。' : '已更新这个账号。' };
}

function lookup(owner, q) {
  if (!ready()) return { ok: false, error: '账号保险库没有初始化' };
  if (!okOwner(owner)) return { ok: false, error: '没有登录账号，保险库是空的' };
  const arr = load(owner);
  const raw = String(q == null ? '' : q).trim();
  if (!raw) {
    const hosts = {};
    arr.forEach((r) => { (hosts[r.host] = hosts[r.host] || []).push(r); });
    return { ok: true, total: arr.length, sites: Object.keys(hosts).map((h) => ({ site: h, accounts: hosts[h].map((r) => ({ username: r.username || r.email || r.phone, status: r.status, updated_at: summary(r).updated_at })) })), note: arr.length ? '要某个站点的密码，用 site 参数再查一次。' : '保险库是空的：还没有保存过任何账号。' };
  }
  const host = hostOf(raw);
  const low = raw.toLowerCase();
  let hits = host ? arr.filter((r) => sameSite(r.host, host)) : [];
  if (!hits.length) hits = arr.filter((r) => r.host.includes(low) || String(r.username || '').toLowerCase() === low || String(r.email || '').toLowerCase() === low);
  hits.sort((a, b) => ({ active: 0, unverified: 1, login_failed: 2, banned: 3 }[a.status] - { active: 0, unverified: 1, login_failed: 2, banned: 3 }[b.status] || b.updated_at - a.updated_at));
  if (!hits.length) return { ok: true, found: 0, note: '保险库里没有「' + raw + '」的账号：这个站点还没注册过（或没保存过），可以注册；注册前先想好用户名 / 密码，提交前就调 account_save。' };
  return { ok: true, found: hits.length, accounts: hits.map((r) => summary(r, true)), note: '按可信度排好序（active 最前）。登录成功 / 失败后用 account_save 更新 status。unverified = 只记了草稿，还没确认能登录。' };
}

function list(owner) {   // 给界面用：永远不带密码
  if (!ready() || !okOwner(owner)) return [];
  return load(owner).map((r) => Object.assign(summary(r, false), { id: r.id, password_hint: maskPw(r.password) })).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}
function reveal(owner, id) {   // 用户自己在界面点「显示密码」
  if (!ready() || !okOwner(owner)) return null;
  const r = load(owner).find((x) => x.id === String(id));
  return r ? summary(r, true) : null;
}
function remove(owner, o) {
  if (!ready() || !okOwner(owner)) return 0;
  o = o || {};
  const arr = load(owner);
  const keep = arr.filter((r) => !(o.id ? r.id === String(o.id) : (sameSite(r.host, hostOf(o.site || o.host)) && (!o.username || String(r.username || '').toLowerCase() === String(o.username).toLowerCase()))));
  if (keep.length !== arr.length) store(owner, keep);
  return arr.length - keep.length;
}

// ---------- 提示：系统提示 / 浏览器结果 ----------
const STATUS_ZH = { unverified: '未确认', active: '可登录', login_failed: '登录失败过', banned: '被封' };
function section(owner) {
  const arr = (ready() && okOwner(owner)) ? load(owner) : [];
  const lines = arr.sort((a, b) => b.updated_at - a.updated_at).slice(0, 40).map((r) => '  · ' + r.host + ' ｜ ' + (r.username || r.email || r.phone) + ' ｜ ' + (STATUS_ZH[r.status] || r.status) + (r.notes ? ' ｜ ' + r.notes.slice(0, 30) : ''));
  return '\n\n【账号保险库】' + (arr.length ? '这个用户的 AI 之前注册 / 登录过这些站点（不含密码，要密码调 account_lookup）：\n' + lines.join('\n') + (arr.length > 40 ? '\n  …还有 ' + (arr.length - 40) + ' 条，用 account_lookup 查' : '') : '目前是空的。')
    + '\n规则（都是为了不再「注册完就忘」）：'
    + '\n1. 要在某网站注册 / 登录前：先看上面的列表，或调 account_lookup(site)。该站已经有账号 → 直接登录，不要重新注册、不要再编新用户名。'
    + '\n2. 注册：先定好用户名 / 密码 / 邮箱，【点提交之前】就调 account_save（status=unverified）；提交后确认成功了再 account_save 同一用户名把 status 改成 active。邀请码、手机号、验证码邮箱也一并存。'
    + '\n3. 登录：页面是登录页、提示「账号或密码错误」、或用户说「我的账号 / 上次那个 / 刚注册的」→ 先 account_lookup。多个账号逐个试；登录成功 status=active，失败 login_failed（别马上注册新的，先试找回密码）。'
    + '\n4. 你自己生成、之后还会用到的东西（我的邀请码、token、提现密码、安全问题答案、签到入口）放 account_save 的 my_invite_code / extra / notes。'
    + '\n5. 密码不要写进给用户的回复，除非用户明确问你要；用户问，就如实告诉他。'
    + '\n6. 浏览器结果里出现 vault_hint，说明这个站点保险库里已有账号，按它说的做。';
}
function hintForHost(owner, host) {
  if (!ready() || !okOwner(owner) || !host) return '';
  const hits = load(owner).filter((r) => sameSite(r.host, host));
  if (!hits.length) return '';
  return '保险库里已经有这个站点的账号：' + hits.slice(0, 4).map((r) => (r.username || r.email || r.phone) + '（' + (STATUS_ZH[r.status] || r.status) + '）').join('、') + '。要登录就先 account_lookup 取密码，不要重新注册、不要换新用户名；如果页面显示的是注册页，先确认真的需要再注册一个。';
}

// ---------- 浏览器里打的字 → 自动草稿 ----------
function classifyField(d, text) {
  d = d || {};
  const blob = [d.type, d.name, d.id, d.ph, d.ac, d.al, d.lb].join(' ').toLowerCase();
  if (d.type === 'password' || /passw|pwd|密码|口令/.test(blob)) return /confirm|again|repeat|确认|再次|二次|rep\b/.test(blob) ? 'password2' : 'password';
  if (/invit|referr|邀请|推荐码/.test(blob)) return 'invite';
  if (/captcha|verif|vcode|sms.?code|验证码|校验码|code\b/.test(blob)) return 'code';
  if (d.type === 'email' || /e-?mail|邮箱|邮件/.test(blob) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(text))) return 'email';
  if (d.type === 'tel' || /phone|mobile|tel\b|手机|电话/.test(blob)) return 'phone';
  if (/user|login|account|nick|name|用户|账号|帐号|昵称|会员/.test(blob) || d.type === 'text') return 'username';
  return 'other';
}
// typed：doAction 记下的 [{text,url,d}]；返回 { saved, hint } 之类，调用方只用来写日志
function captureFromTyped(owner, typed) {
  if (!ready() || !okOwner(owner) || !Array.isArray(typed) || !typed.length) return null;
  // 按站点分组（一次调用里可能跨站点）
  const bySite = new Map();
  for (const t of typed) { const h = hostOf(t.url); if (!h) continue; (bySite.get(h) || bySite.set(h, []).get(h)).push(t); }
  const out = [];
  for (const [host, ts] of bySite) {
    const kinds = ts.map((t) => ({ k: classifyField(t.d, t.text), text: String(t.text || '').trim() })).filter((x) => x.text);
    const pw = kinds.find((x) => x.k === 'password');
    if (!pw) continue;                                              // 没往密码框打字：不当成账号，不存
    const user = kinds.find((x) => x.k === 'username') || kinds.find((x) => x.k === 'phone');
    const email = kinds.find((x) => x.k === 'email');
    const phone = kinds.find((x) => x.k === 'phone');
    const invite = kinds.find((x) => x.k === 'invite');
    const ident = user ? user.text : (email ? email.text : '');
    if (!ident) continue;
    const arr = load(owner);
    const have = arr.find((r) => r.host === host && keyOfRec(r) === ident.toLowerCase());
    if (have && have.password && have.password !== pw.text) {
      // 同一个账号已经存过别的密码：不覆盖（可能是输错的登录尝试），只记一笔「试过」
      have.tried_passwords = [pw.text].concat((have.tried_passwords || []).filter((p) => p !== pw.text)).slice(0, 3); have.updated_at = Date.now();
      store(owner, arr); out.push({ host, username: ident, kept_existing: true }); continue;
    }
    if (have && have.password === pw.text) continue;                // 完全一样：不用动
    const r = save(owner, { site: host, username: user ? user.text : '', email: email ? email.text : (user ? '' : ident), phone: phone && phone !== user ? phone.text : '', password: pw.text, invite_code_used: invite ? invite.text : '', notes: have ? '' : '自动记录：浏览器里往密码框输入过这组账号，是否注册 / 登录成功未确认', status: have ? '' : 'unverified' });
    if (r.ok) out.push({ host, username: ident, auto_saved: true });
  }
  return out.length ? out : null;
}

// executeTool('browser') 跑完后调用：自动草稿 + 站点提示。out 会被就地加上 vault_hint。
function afterBrowser(owner, args, out) {
  if (!out || !okOwner(owner) || !ready()) return;
  let auto = null;
  try { auto = captureFromTyped(owner, out.actionLog && out.actionLog.typed); } catch (e) { console.warn('[vault] 自动记录失败：' + String((e && e.message) || e).slice(0, 100)); }
  try { if (out.actionLog) delete out.actionLog.typed; } catch (_) { /* 数组上的临时属性 */ }
  const host = hostOf(out.finalUrl || out.requestedUrl || (args && args.url) || '');
  const parts = [];
  if (auto) parts.push('刚才你往密码框输入的账号已自动记进保险库：' + auto.map((x) => x.host + ' / ' + x.username + (x.kept_existing ? '（该账号已存过别的密码，没覆盖，仅记为试过）' : '（草稿，status=unverified）')).join('；') + '。确认注册 / 登录成功后请用 account_save 把 status 改成 active，并补上邮箱、邀请码等信息。');
  const h = hintForHost(owner, host);
  if (h && !(auto && auto.some((x) => x.host === host))) parts.push(h);
  if (parts.length) out.vault_hint = parts.join(' ');
}

// ---------- 工具定义 + 执行 ----------
const TOOL_NAMES = new Set(['account_save', 'account_lookup']);
const TOOL_DEFS = [
  { type: 'function', function: {
    name: 'account_save',
    description: '把你在网站上注册 / 使用的账号存进「账号保险库」（按用户分开、加密保存，下次任务、下次登录都取得到）。注册时【点提交之前】就调一次（status=unverified），注册 / 登录确认成功后再调一次把 status 改成 active（site + username 相同就是更新同一条）。除了账号密码，邮箱、手机号、用的邀请码、你自己的邀请码、提现密码 / token / 安全问题答案（放 extra）、备注（比如「登录要先过滑块」「签到入口在 xx 页」）都存。只写有值的字段，空的不会覆盖旧值。',
    parameters: { type: 'object', properties: {
      site: { type: 'string', description: '网站域名或网址，如 xrksms.com' },
      username: { type: 'string', description: '用户名 / 登录名' },
      password: { type: 'string', description: '密码（明文，服务器加密保存）' },
      email: { type: 'string', description: '注册用的邮箱' },
      phone: { type: 'string', description: '注册用的手机号' },
      invite_code_used: { type: 'string', description: '注册时填的邀请码' },
      my_invite_code: { type: 'string', description: '这个账号自己的邀请码 / 推广链接' },
      login_url: { type: 'string', description: '登录页网址' },
      register_url: { type: 'string', description: '注册页网址' },
      status: { type: 'string', enum: STATUSES, description: 'unverified=刚注册 / 只是草稿，没确认；active=确认能登录；login_failed=登录失败；banned=被封' },
      last_login_ok: { type: 'boolean', description: '刚刚登录是否成功（登录后顺手填，会记下最近登录时间）' },
      notes: { type: 'string', description: '备注：验证码类型、签到 / 提现入口、注意事项' },
      extra: { type: 'object', description: '其他要记的键值：如 {"提现密码":"..","token":"..","安全问题":"..","余额":".."}' },
    }, required: ['site'] },
  } },
  { type: 'function', function: {
    name: 'account_lookup',
    description: '从「账号保险库」取这个用户在某网站已经注册 / 保存的账号和密码（只会返回当前用户自己的）。要登录某网站、页面是登录页、提示账号或密码错误、用户提到「我的账号 / 上次那个 / 刚注册的」、或者准备注册前确认有没有注册过 → 先调它。site 留空 = 列出保险库里所有站点（不带密码）。已有账号就直接登录，不要重新注册。',
    parameters: { type: 'object', properties: { site: { type: 'string', description: '网站域名 / 网址 / 用户名；留空列出全部站点' } } },
  } },
];
function exec(owner, name, args) {
  args = args || {};
  if (name === 'account_save') return save(owner, args);
  if (name === 'account_lookup') return lookup(owner, args.site || args.query || '');
  return { ok: false, error: '未知工具 ' + name };
}

function purgeUser(owner) { delete DB.users[String(owner)]; persist(owner); }
module.exports = { purgeUser, init, attachDb, ready, save, lookup, list, reveal, remove, section, hintForHost, afterBrowser, captureFromTyped, classifyField, hostOf, baseOf, sameSite, TOOL_DEFS, TOOL_NAMES, exec, STATUSES };
