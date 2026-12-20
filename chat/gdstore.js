/* 聊天记录存到用户自己的谷歌云盘（drive.appdata 隐藏应用目录：云盘界面里看不到，只有本站用这个账号的授权能读写）。
 *
 * 布局：每个对话一个文件 c_<id>.json（完整对话），外加 index.json（对话列表的摘要，打开「记录」时只读这一个）。
 * 服务器只在内存里缓存（15 分钟没人用就丢），不落盘；写入时先写云盘，成功才算保存成功。
 * index.json 只是加速用的：每次载入都会和云盘里实际的文件对账，不一致就以对话文件为准重建。
 */
'use strict';

const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const API = 'https://www.googleapis.com/drive/v3/files';
const UP = 'https://www.googleapis.com/upload/drive/v3/files';
const CACHE_IDLE_MS = 15 * 60 * 1000;
const FETCH_PAR = 6;

let D = { http: null, getToken: null, log: () => {} };
const CACHE = new Map();   // owner -> { idx:Map(id->meta), convs:Map(id->conv), files:Map(name->driveId), idxFileId, loaded, full, ts, q:Promise, idxTimer }

function init(deps) { D = Object.assign(D, deps || {}); }

const err = (msg, code) => Object.assign(new Error(msg), { statusCode: code || 502 });
const cname = (id) => 'c_' + String(id).replace(/[^a-zA-Z0-9_-]/g, '_') + '.json';

function metaOf(c) {
  const msgs = Array.isArray(c.messages) ? c.messages : [];
  const lastUser = msgs.slice().reverse().find((x) => x && x.role === 'user');
  return {
    id: c.id, title: c.title || '', custom: c.custom !== false, titleAI: !!c.titleAI, titleTries: c.titleTries || 0,
    createdAt: c.createdAt || 0, updatedAt: c.updatedAt || 0, messageCount: msgs.length,
    preview: lastUser ? String(lastUser.show || lastUser.content || '').replace(/\s+/g, ' ').slice(0, 64) : '',
    ua: msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length,   // 对话里一问一答的条数：补标题时要用
  };
}

async function call(owner, cfg) {
  let tok = await D.getToken(owner);
  for (let i = 0; i < 2; i++) {
    try {
      return await D.http(Object.assign({ timeout: 30000, headers: {}, maxBodyLength: Infinity, maxContentLength: Infinity }, cfg, { headers: Object.assign({}, cfg.headers, { Authorization: 'Bearer ' + tok }) }));
    } catch (e) {
      const st = e && e.response && e.response.status;
      if (st === 401 && i === 0) { tok = await D.getToken(owner, true); continue; }
      if (st === 403 && /quota|storageQuota|limit/i.test(JSON.stringify((e.response && e.response.data) || ''))) throw err('你的谷歌云盘空间不够了，聊天记录没能保存', 507);
      if (st === 404) throw err('云盘里找不到这条记录', 404);
      if (st === 401 || st === 403) throw err('谷歌云盘授权失效，请重新登录并勾选云盘权限', 401);
      throw err('连不上谷歌云盘：' + String((e && e.response && e.response.data && e.response.data.error && (e.response.data.error.message || e.response.data.error)) || (e && e.message) || e).slice(0, 160), 502);
    }
  }
}

async function listFiles(owner) {
  const out = []; let pageToken = '';
  do {
    const r = await call(owner, { method: 'get', url: API, params: { spaces: 'appDataFolder', pageSize: 1000, fields: 'nextPageToken,files(id,name)', pageToken: pageToken || undefined } });
    out.push(...((r.data && r.data.files) || [])); pageToken = r.data && r.data.nextPageToken;
  } while (pageToken);
  return out;
}
async function readJson(owner, fileId) {
  const r = await call(owner, { method: 'get', url: API + '/' + encodeURIComponent(fileId), params: { alt: 'media' }, responseType: 'text', transformResponse: (x) => x });
  try { return JSON.parse(r.data); } catch (_) { return null; }
}
async function writeJson(owner, name, obj, fileId) {
  const body = JSON.stringify(obj);
  if (fileId) {
    await call(owner, { method: 'patch', url: UP + '/' + encodeURIComponent(fileId), params: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, data: body });
    return fileId;
  }
  const bd = 'bl' + Math.random().toString(36).slice(2);
  const multi = '--' + bd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name, parents: ['appDataFolder'] }) +
    '\r\n--' + bd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + body + '\r\n--' + bd + '--';
  const r = await call(owner, { method: 'post', url: UP, params: { uploadType: 'multipart', fields: 'id' }, headers: { 'Content-Type': 'multipart/related; boundary=' + bd }, data: Buffer.from(multi, 'utf8') });
  return r.data && r.data.id;
}
async function removeFile(owner, fileId) {
  try { await call(owner, { method: 'delete', url: API + '/' + encodeURIComponent(fileId) }); } catch (e) { if (e.statusCode !== 404) throw e; }
}
async function pmap(items, n, fn) {
  const res = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}

// 同一个账号的云盘写操作排队，避免同一个对话被并发建出两个文件
function enqueue(st, fn) { const p = (st.q || Promise.resolve()).then(fn, fn); st.q = p.catch(() => {}); return p; }

async function state(owner) {
  owner = String(owner);
  let st = CACHE.get(owner);
  if (!st) { st = { idx: new Map(), convs: new Map(), files: new Map(), idxFileId: '', loaded: false, full: false, ts: Date.now(), q: null, idxTimer: null, loading: null }; CACHE.set(owner, st); }
  st.ts = Date.now();
  if (st.loaded) return st;
  if (!st.loading) {
    st.loading = (async () => {
      const files = await listFiles(owner);
      st.files = new Map(files.map((f) => [f.name, f.id]));
      st.idxFileId = st.files.get('index.json') || '';
      let idx = [];
      if (st.idxFileId) { try { const j = await readJson(owner, st.idxFileId); if (Array.isArray(j)) idx = j; } catch (_) { /* [P0] 故意忽略：Google Drive索引读取失败用空索引兜底 */ } }
      const map = new Map(idx.filter((m) => m && m.id).map((m) => [m.id, m]));
      // 对账：以云盘里真实存在的对话文件为准
      const present = new Set();
      for (const name of st.files.keys()) { const m = /^c_(.+)\.json$/.exec(name); if (m) present.add(m[1]); }
      for (const id of Array.from(map.keys())) if (!present.has(cname(id).slice(2, -5)) && !present.has(id)) map.delete(id);
      const missing = [];
      for (const id of present) if (!map.has(id)) missing.push(id);
      await pmap(missing, FETCH_PAR, async (id) => { const j = await readJson(owner, st.files.get('c_' + id + '.json')); if (j && j.id) { st.convs.set(j.id, j); map.set(j.id, metaOf(j)); } });
      st.idx = map; st.loaded = true;
      if (missing.length) scheduleIndex(owner, st);
    })().finally(() => { st.loading = null; });
  }
  await st.loading;
  return st;
}

function scheduleIndex(owner, st) {
  if (st.idxTimer) return;
  st.idxTimer = setTimeout(() => {
    st.idxTimer = null;
    enqueue(st, async () => {
      const id = await writeJson(owner, 'index.json', Array.from(st.idx.values()), st.idxFileId);
      if (id) { st.idxFileId = id; st.files.set('index.json', id); }
    }).catch((e) => D.log('[云盘记录] 写入目录失败：' + e.message));
  }, 2500);
  if (st.idxTimer.unref) st.idxTimer.unref();
}

async function loadConv(owner, st, id) {
  if (st.convs.has(id)) return st.convs.get(id);
  const fid = st.files.get(cname(id));
  if (!fid) return null;
  const j = await readJson(owner, fid);
  if (j && j.id) st.convs.set(j.id, j);
  return j;
}

/* ---------- 对外接口（都是异步的，返回值形状和服务器本地存储的版本一致）---------- */
async function list(owner) { const st = await state(owner); return Array.from(st.idx.values()).sort((a, b) => b.updatedAt - a.updatedAt); }
async function get(owner, id) { const st = await state(owner); if (!st.idx.has(id)) return null; return loadConv(owner, st, id); }
async function all(owner) {
  const st = await state(owner);
  if (!st.full) {
    const need = Array.from(st.idx.keys()).filter((id) => !st.convs.has(id));
    await pmap(need, FETCH_PAR, (id) => loadConv(owner, st, id));
    st.full = true;
  }
  return Array.from(st.idx.keys()).map((id) => st.convs.get(id)).filter(Boolean);
}
async function put(owner, conv, maxConvs) {
  const st = await state(owner);
  const name = cname(conv.id);
  await enqueue(st, async () => {
    const fid = await writeJson(owner, name, conv, st.files.get(name));
    if (fid) st.files.set(name, fid);
  });
  st.convs.set(conv.id, conv); st.idx.set(conv.id, metaOf(conv));
  if (maxConvs && st.idx.size > maxConvs) {   // 超过上限：删最旧的
    const old = Array.from(st.idx.values()).sort((a, b) => b.updatedAt - a.updatedAt).slice(maxConvs);
    for (const m of old) { try { await del(owner, m.id, true); } catch (_) { /* [P0] 故意忽略：旧文件删除失败不影响新文件写入 */ } }
  }
  scheduleIndex(owner, st);
}
async function del(owner, id, quiet) {
  const st = await state(owner);
  const name = cname(id);
  const fid = st.files.get(name);
  await enqueue(st, async () => { if (fid) await removeFile(owner, fid); });
  st.files.delete(name); st.convs.delete(id); st.idx.delete(id);
  if (!quiet) scheduleIndex(owner, st);
}
/* 账号注销：把这个账号在云盘隐藏目录里的所有记录删掉 */
async function wipe(owner) {
  const files = await listFiles(owner);
  await pmap(files, 4, (f) => removeFile(owner, f.id));
  CACHE.delete(String(owner));
}
function forget(owner) { const st = CACHE.get(String(owner)); if (st && st.idxTimer) clearTimeout(st.idxTimer); CACHE.delete(String(owner)); }
/* 退出前把还没写出去的目录写完 */
async function flushAll() {
  for (const [owner, st] of CACHE) {
    if (!st.idxTimer) continue;
    clearTimeout(st.idxTimer); st.idxTimer = null;
    try { const id = await writeJson(owner, 'index.json', Array.from(st.idx.values()), st.idxFileId); if (id) st.idxFileId = id; } catch (__e) { /* [P0] 故意忽略：索引写入失败不影响数据操作 */ swallow('gdstore.writeJson', __e, { level: 'error' }); }
  }
}
setInterval(() => { const now = Date.now(); for (const [o, st] of CACHE) if (now - st.ts > CACHE_IDLE_MS && !st.idxTimer && !st.loading) CACHE.delete(o); }, 60 * 1000).unref();

module.exports = { init, list, get, all, put, del, wipe, forget, flushAll, metaOf };
