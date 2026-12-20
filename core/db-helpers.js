// 数据持久化辅助函数（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。
const fs = require('fs');
const fsp = require('fs').promises; // [P0] 异步化改造：引入 fs.promises 用于异步IO
const path = require('path');
const { DATA_DIR, migrateDirFiles } = require('./datadir');
const { swallow } = require('./swallow');

const USERS_DIR = path.join(DATA_DIR, 'users');

const ACCESS_FILE = path.join(DATA_DIR, 'access.json');

const LESSONS_FILE = path.join(DATA_DIR, 'lessons.jsonl');

const OWNER_MEMORY_FILE = path.join(DATA_DIR, 'owner_memory.json');

const dbStore = {
  ready: false, mode: 'file', pool: null,
  users: new Map(), accessUsers: new Map(), ownerNotes: [], lessons: [],
  tools: new Map(), dirtyTools: new Set(), deletedTools: new Set(), // Tool Forge 自造工具：name -> { meta, source, prevSource }
  dirtyUsers: new Set(), dirtyAccess: false, dirtyNotes: false, dirtyLessons: false,
  timer: null, flushing: false,
};

function cloneJson(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }

function dbJson(v, def) { if (v == null || v === '') return def; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (_) { /* [P0] 故意忽略：JSON解析失败返回默认值，数据库字段损坏时兜底 */ return def; } }

function defaultUserData() { return { profile: null, conversations: [], aegntTasks: [] }; }

function normalizeUserData(d) {
  d = d && typeof d === 'object' ? d : defaultUserData();
  if (!Array.isArray(d.conversations)) d.conversations = [];
  if (!Array.isArray(d.aegntTasks)) d.aegntTasks = [];
  return d;
}

function legacyUserFilePath(sub) { return path.join(USERS_DIR, String(sub || '').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json'); }

// [P0] 异步化改造：legacyLoadUserData 改为 async
async function legacyLoadUserData(sub) {
  try {
    const data = await fsp.readFile(legacyUserFilePath(sub), 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    return normalizeUserData(JSON.parse(data));
  }
  catch (_) { /* [P0] 故意忽略：用户文件不存在时返回默认数据，新用户正常 */ return defaultUserData(); }
}

// [P0] 异步化改造：legacySaveUserData 改为 async
async function legacySaveUserData(sub, data) {
  try {
    await fsp.mkdir(USERS_DIR, { recursive: true }); // [P0] 异步化改造：避免阻塞事件循环
    await fsp.writeFile(legacyUserFilePath(sub), JSON.stringify(normalizeUserData(data), null, 2)); // [P0] 异步化改造
  } catch (e) { console.error('[db-helpers] legacySaveUserData failed:', String((e && e.message) || e).slice(0, 100)); }
}

// [P0] 异步化改造：legacyLoadAccessData 改为 async
async function legacyLoadAccessData() {
  try {
    const data = await fsp.readFile(ACCESS_FILE, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    const d = JSON.parse(data);
    return (d && d.users) ? d : { users: {} };
  } catch (_) { /* [P0] 故意忽略：access文件不存在时返回空结构，首次启动正常 */ return { users: {} }; }
}

// [P0] 异步化改造：legacySaveAccessData 改为 async
async function legacySaveAccessData(d) {
  try {
    await fsp.mkdir(path.dirname(ACCESS_FILE), { recursive: true }); // [P0] 异步化改造
    await fsp.writeFile(ACCESS_FILE, JSON.stringify(d || { users: {} }, null, 2)); // [P0] 异步化改造
  } catch (e) { console.error('[db-helpers] legacySaveAccessData failed:', String((e && e.message) || e).slice(0, 100)); }
}

// [P0] 异步化改造：legacyLoadOwnerNotes 改为 async
async function legacyLoadOwnerNotes() {
  try {
    const data = await fsp.readFile(OWNER_MEMORY_FILE, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    const d = JSON.parse(data);
    return Array.isArray(d) ? d : [];
  } catch (_) { /* [P0] 故意忽略：文件不存在时返回空数组 */ return []; }
}

// [P0] 异步化改造：legacySaveOwnerNotes 改为 async
async function legacySaveOwnerNotes(notes) {
  try {
    await fsp.writeFile(OWNER_MEMORY_FILE, JSON.stringify(notes || [], null, 2)); // [P0] 异步化改造：避免阻塞事件循环
  } catch (e) { console.error('[db-helpers] legacySaveOwnerNotes failed:', String((e && e.message) || e).slice(0, 100)); }
}

// [P0] 异步化改造：legacyLoadLessons 改为 async
async function legacyLoadLessons() {
  try {
    const data = await fsp.readFile(LESSONS_FILE, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    return data.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { /* [P0] 故意忽略：单行JSON损坏跳过 */ return null; } }).filter(Boolean).slice(-40);
  } catch (_) { /* [P0] 故意忽略：文件不存在时返回空数组 */ return []; }
}

// [P0] 异步化改造：legacySaveLessons 改为 async
async function legacySaveLessons(lessons) {
  try {
    await fsp.mkdir(path.dirname(LESSONS_FILE), { recursive: true }); // [P0] 异步化改造
    await fsp.writeFile(LESSONS_FILE, (lessons || []).map((l) => JSON.stringify(l)).join('\n') + '\n'); // [P0] 异步化改造
  } catch (e) { console.error('[db-helpers] legacySaveLessons failed:', String((e && e.message) || e).slice(0, 100)); }
}

// [P0] 异步化改造：loadUserData 改为 async（因为 legacyLoadUserData 现在是 async）
async function loadUserData(sub) {
  if (dbStore.ready) return cloneJson(normalizeUserData(dbStore.users.get(String(sub)))) || defaultUserData();
  return legacyLoadUserData(sub); // [P0] 异步化改造：现在返回 Promise
}

// [P0] 异步化改造：loadAccessData 改为 async
async function loadAccessData() {
  if (!dbStore.ready) return legacyLoadAccessData(); // [P0] 异步化改造：现在返回 Promise
  const users = {}; for (const [k, v] of dbStore.accessUsers.entries()) users[k] = cloneJson(v);
  return { users };
}

// [P0] 异步化改造：storageGetOwnerNotes 改为 async
async function storageGetOwnerNotes() {
  if (dbStore.ready) return cloneJson(dbStore.ownerNotes) || [];
  return (await legacyLoadOwnerNotes()); // [P0] 异步化改造
}

// [P0] 异步化改造：storageGetLessons 改为 async
async function storageGetLessons() {
  if (dbStore.ready) return cloneJson(dbStore.lessons) || [];
  return (await legacyLoadLessons()); // [P0] 异步化改造
}

// ---------------------------------------------------------------------------
// 同步版本（方案 A）：会话校验等热路径每个请求都要读用户数据，不应该每次 await 磁盘。
// - MySQL 模式（dbStore.ready）：数据本来就在内存里，同步读取零 IO。
// - 文件模式：用 fs 同步读写，仅作为启动期 / 降级路径（与 P0 之前的行为一致，也避免“异步写还没落盘、同步读读到旧数据”）。
// 异步版本（loadUserData 等）保留，给已经在 async 上下文里的调用方使用。
// ---------------------------------------------------------------------------
function legacyLoadUserDataSync(sub) {
  try { return normalizeUserData(JSON.parse(fs.readFileSync(legacyUserFilePath(sub), 'utf8'))); }
  catch (_) { /* 用户文件不存在时返回默认数据，新用户正常 */ return defaultUserData(); }
}
function legacySaveUserDataSync(sub, data) {
  try {
    fs.mkdirSync(USERS_DIR, { recursive: true });
    fs.writeFileSync(legacyUserFilePath(sub), JSON.stringify(normalizeUserData(data), null, 2));
  } catch (e) { console.error('[db-helpers] legacySaveUserDataSync failed:', String((e && e.message) || e).slice(0, 100)); }
}
function legacyLoadAccessDataSync() {
  try { const d = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8')); return (d && d.users) ? d : { users: {} }; }
  catch (_) { /* access 文件不存在时返回空结构，首次启动正常 */ return { users: {} }; }
}
function legacySaveAccessDataSync(d) {
  try {
    fs.mkdirSync(path.dirname(ACCESS_FILE), { recursive: true });
    fs.writeFileSync(ACCESS_FILE, JSON.stringify(d || { users: {} }, null, 2));
  } catch (e) { console.error('[db-helpers] legacySaveAccessDataSync failed:', String((e && e.message) || e).slice(0, 100)); }
}
function legacyLoadOwnerNotesSync() {
  try { const d = JSON.parse(fs.readFileSync(OWNER_MEMORY_FILE, 'utf8')); return Array.isArray(d) ? d : []; }
  catch (_) { return []; }
}
function legacySaveOwnerNotesSync(notes) {
  try { fs.writeFileSync(OWNER_MEMORY_FILE, JSON.stringify(notes || [], null, 2)); }
  catch (e) { console.error('[db-helpers] legacySaveOwnerNotesSync failed:', String((e && e.message) || e).slice(0, 100)); }
}
function legacyLoadLessonsSync() {
  try {
    return fs.readFileSync(LESSONS_FILE, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean).slice(-40);
  } catch (_) { return []; }
}
function legacySaveLessonsSync(lessons) {
  try {
    fs.mkdirSync(path.dirname(LESSONS_FILE), { recursive: true });
    fs.writeFileSync(LESSONS_FILE, (lessons || []).map((l) => JSON.stringify(l)).join('\n') + '\n');
  } catch (e) { console.error('[db-helpers] legacySaveLessonsSync failed:', String((e && e.message) || e).slice(0, 100)); }
}
function readJsonFileSync(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e && e.code !== 'ENOENT') swallow('db-helpers.readJsonFileSync', e, { level: 'error' }); return fallback; } // 文件坏了回退默认值会掩盖数据丢失，必须留痕
}
function loadUserDataSync(sub) {
  if (dbStore.ready) return cloneJson(normalizeUserData(dbStore.users.get(String(sub)))) || defaultUserData();
  return legacyLoadUserDataSync(sub);
}
function loadAccessDataSync() {
  if (!dbStore.ready) return legacyLoadAccessDataSync();
  const users = {}; for (const [k, v] of dbStore.accessUsers.entries()) users[k] = cloneJson(v);
  return { users };
}
function storageGetOwnerNotesSync() {
  if (dbStore.ready) return cloneJson(dbStore.ownerNotes) || [];
  return legacyLoadOwnerNotesSync();
}
function storageGetLessonsSync() {
  if (dbStore.ready) return cloneJson(dbStore.lessons) || [];
  return legacyLoadLessonsSync();
}

function generatedToolList() { return Array.from(dbStore.tools.values()).map((t) => t.meta); }

function getGeneratedToolSource(name) { const t = dbStore.tools.get(String(name)); return t ? t.source : null; }

// [P0] 异步化改造：importUsersFromDir 改为 async
async function importUsersFromDir(dir) {
  let n = 0;
  let exists;
  try { await fsp.access(dir); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
  if (!exists) return 0;
  let files;
  try { files = await fsp.readdir(dir); } catch (_) { return 0; } // [P0] 异步化改造
  for (const f of files.filter((x) => x.endsWith('.json'))) {
    const sub = f.replace(/\.json$/, '');
    if (dbStore.users.has(sub)) continue;
    try {
      const raw = await fsp.readFile(path.join(dir, f), 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      const d = normalizeUserData(JSON.parse(raw));
      if (d.profile || d.conversations.length || d.aegntTasks.length) { dbStore.users.set(sub, d); dbStore.dirtyUsers.add(sub); n++; } // 必须标脏，否则永远不会真正写进数据库
    } catch (e) { console.error('[db-helpers] importUsersFromDir skip file:', f, String((e && e.message) || e).slice(0, 80)); }
  }
  return n;
}

// [P0] 异步化改造：readJsonFile 改为 async
async function readJsonFile(file, fallback) {
  try {
    const data = await fsp.readFile(file, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    return JSON.parse(data);
  } catch (e) { if (e && e.code !== 'ENOENT') swallow('db-helpers.readJsonFile', e, { level: 'error' }); return fallback; } // 同上：JSON 损坏不许静默
}

module.exports = {
  USERS_DIR,
  ACCESS_FILE,
  LESSONS_FILE,
  OWNER_MEMORY_FILE,
  dbStore,
  cloneJson,
  dbJson,
  defaultUserData,
  normalizeUserData,
  legacyUserFilePath,
  legacyLoadUserData,
  legacySaveUserData,
  legacyLoadAccessData,
  legacySaveAccessData,
  legacyLoadOwnerNotes,
  legacySaveOwnerNotes,
  legacyLoadLessons,
  legacySaveLessons,
  loadUserData,
  loadAccessData,
  storageGetOwnerNotes,
  storageGetLessons,
  generatedToolList,
  getGeneratedToolSource,
  importUsersFromDir,
  readJsonFile,
  // 同步版本（热路径 / 降级路径）
  legacyLoadUserDataSync,
  legacySaveUserDataSync,
  legacyLoadAccessDataSync,
  legacySaveAccessDataSync,
  legacyLoadOwnerNotesSync,
  legacySaveOwnerNotesSync,
  legacyLoadLessonsSync,
  legacySaveLessonsSync,
  loadUserDataSync,
  loadAccessDataSync,
  storageGetOwnerNotesSync,
  storageGetLessonsSync,
  readJsonFileSync,
};
