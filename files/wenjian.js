'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
/* ============================================================
 * 文件库（wenjian.js）——右侧「文件」按钮的后端，接法和 kk.js 一样：server.js 只做 init() 和把 /api/wenjian/* 交给 handle()。
 *
 * 这个账号产生的所有文件都在这里：AI 生成的图 / 视频 / 网页 / 代码文件、编译出的 APK、聊天和消息里发的图片视频文件、手动上传的文件。
 * 产生文件的地方调用 archive*()（全部是「失败只打日志、不影响原功能」），文件库自己再按内容 sha256 去重。
 *
 * 两层（tier）：
 *   page  当前页面：重要文件，不会自动删（以后同步谷歌云盘）。手动点「上传」的文件直接进这里。
 *   stash 缓存（缓存）：自动归档的文件先进这里，STASH_DAYS（默认 7）天后自动永久删除；
 *         可以多选删除，也可以「放到当前页面」（放过去后就不在缓存显示，也不会被自动清理）。
 *
 * 数据：元数据进数据库表 DB_PREFIX + wj_files；文件本体放 DATA_DIR/files/<账号哈希>/<id><后缀>（项目目录之外）。
 *   【云盘唯一存储模式】WENJIAN_DRIVE_ONLY（默认开，设 0 关闭）：账号连了谷歌云盘后，「当前页面」的文件传到云盘、核对大小一致就删掉服务器上的本体，
 *   之后读取时由服务器从用户云盘实时转发（支持 Range），删除时连云盘里那份一起移进回收站。没连云盘的账号仍然存在 DATA_DIR/files。
 * 容量：没连谷歌云盘的账号，当前页面上限 WENJIAN_QUOTA_MB（默认 100MB，开发者不限）；连了谷歌云盘的账号改看他自己云盘的剩余空间（免费 15GB 等，见 gdQuota）；缓存另算，WENJIAN_STASH_MB（默认 500MB），满了先挤掉最旧的缓存。
 * 接口（都要登录，只能看/删自己的）：
 *   GET  /api/wenjian/list              文件列表（两层都在里面）+ 统计
 *   GET  /api/wenjian/file?id=&dl=1     读文件（图片/视频/网页内联预览；视频支持拖动进度条；网页带沙箱 CSP）
 *   POST /api/wenjian/upload?name=&tier=  上传（请求体就是文件原始字节，单个最大 30MB；tier 默认 page）
 *   POST /api/wenjian/move {ids,tier}   在两层之间移动
 *   POST /api/wenjian/order {ids,from}  保存拖动排序（ids 按显示顺序，from = 第一个的下标；单次最多 500 个）
 *   POST /api/wenjian/delete {id|ids}   彻底删除（记录 + 服务器本体 + 云盘里这份和所有同内容副本，不进回收站）；返回 drivePending = 云盘还没删完（自动重试）
 *   GET  /api/wenjian/gdrive/status     谷歌云盘连接状态（每个账号各连各的）
 *   POST /api/wenjian/gdrive/start {folder}  拿谷歌授权页地址（前端跳转过去）
 *   GET  /api/wenjian/gdrive/callback   谷歌授权完回到这里（换令牌、建文件夹、开始同步）
 *   POST /api/wenjian/gdrive/sync       马上同步一次
 *   POST /api/wenjian/gdrive/disconnect 断开（收回令牌；云盘里已经传过去的文件不动）
 * 对应前端：wenjian-ui.js。
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('../core/datadir');
const sitehost = require('./sitehost');   // 网页直链：访客数据跟着文件记录一起删

let D = { getPool: () => null, prefix: 'baili_', readBody: null, log: console.log, isDevSub: () => false, quotaMb: 100, stashMb: 500, stashDays: 7, driveOnly: true };
let T = {};
let schemaReady = false, schemaTried = 0, maintTimer = null, reconciled = false;
const bad = (m, c) => Object.assign(new Error(m), { statusCode: c || 400 });
const E = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';

const MB = 1024 * 1024, DAY = 24 * 3600 * 1000;
const FILES_DIR = path.join(DATA_DIR, 'files');
const THUMB_DIR = path.join(DATA_DIR, 'thumbs');                     // 照片缩略图缓存（文件库列表用，避免手机一次解码几百张原图）
const MEDIA_DIR = path.join(DATA_DIR, 'downloads', 'media');      // 生成的视频先落在这里（7 天后清理），文件库另存一份
const MAX_UPLOAD = 50 * MB;                                       // 浏览器手动上传：单个最大 50MB
const MAX_ARCHIVE = 150 * MB;                                     // 服务器自动归档（视频 / APK / 消息附件）：单个最大 150MB
const LIST_MAX = Infinity;                                       // 文件列表不限条数
const IDS_MAX = 500;

const KIND_BY_EXT = {
  zip: 'zip', '7z': 'zip', rar: 'zip', tar: 'zip', gz: 'zip', tgz: 'zip',
  apk: 'apk', aab: 'apk',
  html: 'html', htm: 'html',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', bmp: 'image',
  mp4: 'video', webm: 'video', mov: 'video', mkv: 'video', m4v: 'video',
};
const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
};
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };
const kindOf = (name) => KIND_BY_EXT[extOf(name)] || 'other';
function cleanName(s) {
  let n = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  if (Array.from(n).length > 120) { const e = extOf(n); n = Array.from(n).slice(0, 110).join('') + (e ? '.' + e : ''); }
  return n || '未命名文件';
}
const tierOf = (v) => (v === 'page' ? 'page' : 'stash');
const stashMs = () => Math.max(1, Number(D.stashDays) || 7) * DAY;
const stashCap = () => Math.max(50, Number(D.stashMb) || 500) * MB;
const quotaBytes = () => Math.max(1, Number(D.quotaMb) || 100) * MB;

function init(deps) {
  D = Object.assign(D, deps || {});
  const p = D.prefix;
  T = { files: p + 'wj_files', gd: p + 'wj_gdrive', tomb: p + 'wj_gdrive_tomb', gone: p + 'wj_deleted' };
  try { fs.mkdirSync(FILES_DIR, { recursive: true }); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
  if (!maintTimer && !D.noTimers) {   // 缓存到期清理：启动 45 秒后跑一次（顺便对账），之后每小时一次
    setTimeout(() => maintenance().catch(() => {}), 45 * 1000).unref();
    maintTimer = setInterval(() => maintenance().catch(() => {}), 3600 * 1000);
    maintTimer.unref();
  }
}

let schemaPromise = null;
async function ensureSchema(p) {
  await p.query(`CREATE TABLE IF NOT EXISTS ${T.files} (id VARCHAR(24) PRIMARY KEY, owner_key VARCHAR(191) NOT NULL, kind VARCHAR(10) NOT NULL,
    name VARCHAR(255) NOT NULL, mime VARCHAR(100) NOT NULL DEFAULT '', size BIGINT NOT NULL, sha CHAR(64) NOT NULL, source VARCHAR(12) NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL) ${E}`);
  // 老表升级：加「层」和「进入这一层的时间」。老记录一律算当前页面（不会被自动清理）
  for (const [col, ddl] of [['tier', "VARCHAR(5) NOT NULL DEFAULT 'page'"], ['tier_at', 'BIGINT NOT NULL DEFAULT 0']]) {
    try { await p.query(`ALTER TABLE ${T.files} ADD COLUMN ${col} ${ddl}`); }
    catch (e) { if (!(e && (e.errno === 1060 || /duplicate column/i.test(String(e.message))))) throw e; }
  }
  // 谷歌云盘：每个账号一行（自己授权自己的云盘；令牌用 SESSION_SECRET 派生的密钥加密后存）+ 文件表里记「已传到云盘的文件 id」
  await p.query(`CREATE TABLE IF NOT EXISTS ${T.gd} (owner_key VARCHAR(191) PRIMARY KEY, email VARCHAR(191) NOT NULL DEFAULT '', refresh_token TEXT NOT NULL,
    folder_name VARCHAR(100) NOT NULL, folder_id VARCHAR(100) NOT NULL DEFAULT '', err VARCHAR(255) NOT NULL DEFAULT '', broken TINYINT NOT NULL DEFAULT 0,
    connected_at BIGINT NOT NULL) ${E}`);
  // 墓碑：本站已删除、但云盘里那份还没移进回收站的文件 id。对账时据此跳过，删过的文件不会被当成新文件补回来
  await p.query(`CREATE TABLE IF NOT EXISTS ${T.tomb} (owner_key VARCHAR(191) NOT NULL, gd_id VARCHAR(100) NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (owner_key, gd_id)) ${E}`);
  try { await p.query(`ALTER TABLE ${T.tomb} ADD COLUMN perm TINYINT NOT NULL DEFAULT 0`); }   // 1 = 用户亲手删的：云盘里永久删除；0 = 自动清理：只移进回收站
  catch (e) { if (!(e && (e.errno === 1060 || /duplicate column/i.test(String(e.message))))) throw e; }
  // 用户亲手删掉的内容（按 sha256 记）：云盘里同一内容的其他副本也要删，对账和补库都不许再补回来。重新上传同一份文件时清掉
  await p.query(`CREATE TABLE IF NOT EXISTS ${T.gone} (owner_key VARCHAR(191) NOT NULL, sha CHAR(64) NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (owner_key, sha)) ${E}`);
  try { await p.query(`ALTER TABLE ${T.gd} ADD COLUMN appdata TINYINT NOT NULL DEFAULT 0`); }   // 1 = 授权时带了 drive.appdata：这个账号的聊天记录存在他自己的云盘里
  catch (e) { if (!(e && (e.errno === 1060 || /duplicate column/i.test(String(e.message))))) throw e; }
  try { await p.query(`ALTER TABLE ${T.files} ADD COLUMN gd_id VARCHAR(100) NOT NULL DEFAULT ''`); }
  catch (e) { if (!(e && (e.errno === 1060 || /duplicate column/i.test(String(e.message))))) throw e; }
  // 拖动排序的位置：0 = 没排过（排在最前，按时间新到旧），1.. = 用户拖出来的顺序
  try { await p.query(`ALTER TABLE ${T.files} ADD COLUMN sort_pos INT NOT NULL DEFAULT 0`); }
  catch (e) { if (!(e && (e.errno === 1060 || /duplicate column/i.test(String(e.message))))) throw e; }
  try { await p.query(`CREATE UNIQUE INDEX ux_${T.files}_owner_sha ON ${T.files}(owner_key, sha)`); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.ddl', __e, { expect: ['ER_DUP_KEYNAME', 'ER_DUP_FIELDNAME'], level: 'error' }); }
  try { await p.query(`CREATE INDEX ix_${T.files}_owner_time ON ${T.files}(owner_key, created_at)`); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.ddl', __e, { expect: ['ER_DUP_KEYNAME', 'ER_DUP_FIELDNAME'], level: 'error' }); }
  try { await p.query(`CREATE INDEX ix_${T.files}_tier_at ON ${T.files}(tier, tier_at)`); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.ddl', __e, { expect: ['ER_DUP_KEYNAME', 'ER_DUP_FIELDNAME'], level: 'error' }); }
  try { await p.query(`CREATE INDEX ix_${T.files}_owner_tier_time ON ${T.files}(owner_key, tier, created_at)`); } catch (__e) { swallow('wenjian.ddl', __e, { expect: ['ER_DUP_KEYNAME', 'ER_DUP_FIELDNAME'], level: 'error' }); }
  try { await p.query(`CREATE INDEX ix_${T.files}_owner_name_size ON ${T.files}(owner_key, name, size)`); } catch (__e) { swallow('wenjian.ddl', __e, { expect: ['ER_DUP_KEYNAME', 'ER_DUP_FIELDNAME'], level: 'error' }); }
}
async function pool() {
  const p = D.getPool();
  if (!p) throw bad('数据库还没连上，文件库暂时不能用', 503);
  if (schemaReady) return p;
  // 同时进来的多个请求共用同一次建表；失败后 15 秒内不重试，之后自动重试
  if (!schemaPromise) {
    if (schemaTried && Date.now() - schemaTried < 15000) throw bad('文件库的表还没准备好，请稍后再试', 503);
    schemaTried = Date.now();
    schemaPromise = ensureSchema(p).then(() => { schemaReady = true; }, (e) => { schemaPromise = null; D.log('[文件库] 建表失败：' + e.message); throw bad('文件库的表创建失败：' + e.message, 503); });
  }
  await schemaPromise;
  return p;
}

const ownerDir = (owner) => path.join(FILES_DIR, crypto.createHash('sha256').update(String(owner)).digest('hex').slice(0, 16));
const filePathOf = (owner, id, name) => path.join(ownerDir(owner), id + (extOf(name) ? '.' + extOf(name) : ''));

async function usage(p, owner, tier) {
  const [r] = tier
    ? await p.query(`SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b FROM ${T.files} WHERE owner_key=? AND tier=?`, [owner, tier])
    : await p.query(`SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b FROM ${T.files} WHERE owner_key=?`, [owner]);
  return { count: Number(r[0].n) || 0, bytes: Number(r[0].b) || 0 };
}

/* 删掉一批记录（记录 + 本体）。rows = [{id, name}]，都已确认属于 owner
 * opts.permanent = 用户亲手删除：记住内容、云盘里永久删除（调用方随后用 gdPurgeDeleted 清云盘）；不带 = 自动清理，云盘里那份只进回收站 */
async function removeRows(p, owner, rows, opts) {
  let n = 0;
  const trashGids = [];
  for (let i = 0; i < rows.length; i += 100) {
    const part = rows.slice(i, i + 100);
    const ph = part.map(() => '?').join(',');
    const permanent = !!(opts && opts.permanent);
    if (permanent) {   // 不管云盘现在开没开、连没连都要记：以后连上了才知道哪些不能补回来
      const [s] = await p.query(`SELECT sha,gd_id FROM ${T.files} WHERE owner_key=? AND id IN (${ph})`, [owner].concat(part.map((r) => r.id)));
      await addGone(p, owner, s.map((x) => x.sha).filter(Boolean));
      await addTombs(p, owner, s.map((x) => x.gd_id).filter(Boolean), true);
    } else if (gdOn() && !(opts && opts.keepDrive)) {   // 只要开了云盘功能：云盘里那份（本体或备份）都要一起移进云盘回收站。以前只在「云盘唯一存储」模式才处理，默认的「本地+云盘备份」模式删了本地、云盘那份留着，重启后对账又把它补回来 = 「删了又出现」
      // 先记墓碑、再删记录：墓碑写失败就整次删除报错（不删），免得云盘里留下一份对账时又被补回来的孤儿
      const [g] = await p.query(`SELECT gd_id FROM ${T.files} WHERE owner_key=? AND id IN (${ph})`, [owner].concat(part.map((r) => r.id)));
      const gids = g.map((x) => x.gd_id).filter(Boolean);
      if (gids.length) { await addTombs(p, owner, gids); trashGids.push(...gids); }
    }
    await p.query(`DELETE FROM ${T.files} WHERE owner_key=? AND id IN (${ph})`, [owner].concat(part.map((r) => r.id)));
    part.forEach((r) => { durCache.delete(r.id); for (const suf of ['.jpg', '.view.jpg', '.poster.jpg', '.dur', '.meta.json', '.play.mp4', '.play.sm.mp4', '.play.l.mp4', '.play.m.mp4', '.play.s.mp4']) { try { fs.unlinkSync(path.join(THUMB_DIR, r.id + suf)); } catch (__e) { if (__e.code !== 'ENOENT') swallow('wenjian.thumbUnlink', __e); } } });
    part.forEach((r) => { try { fs.unlinkSync(filePathOf(owner, r.id, r.name)); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); } });
    part.forEach((r) => sitehost.drop(r.id));
    n += part.length;
  }
  if (trashGids.length) gdTrashMany(p, owner, trashGids).catch(() => {});   // 后台慢慢移，不拖慢删除
  return n;
}

/* 缓存装不下了：挤掉这个账号最旧的缓存文件（反正 7 天后也会被清理） */
async function makeRoomInStash(p, owner, size) {
  for (let guard = 0; guard < 50; guard++) {
    const us = await usage(p, owner, 'stash');
    if (us.bytes + size <= stashCap()) return;
    const [old] = await p.query(`SELECT id,name FROM ${T.files} WHERE owner_key=? AND tier='stash' ORDER BY tier_at ASC LIMIT 20`, [owner]);
    if (!old.length) return;
    await removeRows(p, owner, old);
  }
}
async function checkPageRoom(p, owner, addBytes) {
  if (D.isDevSub(owner)) return;
  if (gdOn()) {   // 连了谷歌云盘：容量看用户自己云盘的剩余空间（免费用户 15GB 等），不再用站长设的 100MB
    const q = await gdQuota(owner);
    if (q) {
      if (q.limit == null) return;   // 云盘不限容量（部分企业版账号）
      const [[pend]] = await p.query(`SELECT COALESCE(SUM(size),0) AS n FROM ${T.files} WHERE owner_key=? AND tier='page' AND gd_id=''`, [owner]);   // 还没传上去的也要算
      if (q.used + (Number(pend.n) || 0) + addBytes > q.limit) throw bad('你的谷歌云盘空间不够了（已用 ' + fmtCap(q.used) + ' / ' + fmtCap(q.limit) + '），清理一下云盘再传', 413);
      return;
    }
  }
  const u = await usage(p, owner, 'page');
  if (u.bytes + addBytes > quotaBytes()) throw bad('当前页面已满（上限 ' + Math.round(quotaBytes() / MB) + 'MB），先删掉一些旧文件，或把不需要的留在缓存', 413);
}

/* ---------- 入库（核心）：o = { name, buf | srcPath, source, tier } ---------- */
const putInflight = new Map();   // 同一账号同名同大小的文件同时入库（重复点下载/任务重试）：合并成一次，不重复哈希+拷贝
async function put(owner, o, maxBytes) {
  if (o && o.srcPath) {
    let key = '';
    try { key = String(owner) + '|' + cleanName(o.name) + '|' + fs.statSync(o.srcPath).size; } catch (_) { /* 文件不在了：让 putInner 报原来的错 */ }
    if (key) {
      const hit = putInflight.get(key);
      if (hit) return hit;
      const pr = putInner(owner, o, maxBytes);
      putInflight.set(key, pr);
      try { return await pr; } finally { if (putInflight.get(key) === pr) putInflight.delete(key); }
    }
  }
  return putInner(owner, o, maxBytes);
}
async function putInner(owner, o, maxBytes) {
  owner = String(owner || '');
  if (!owner) throw bad('请先登录', 401);
  const p = await pool();
  const name = cleanName(o.name), tier = tierOf(o.tier);
  let size, sha;
  if (o.srcPath) {
    const st = fs.statSync(o.srcPath); size = st.size;
    if (!size) throw bad('文件是空的');
    if (size > maxBytes) throw bad('文件太大了（上限 ' + Math.round(maxBytes / MB) + 'MB）', 413);
  } else {
    const buf = o.buf;
    if (!buf || !buf.length) throw bad('文件是空的');
    size = buf.length;
    if (size > maxBytes) throw bad('文件太大了（上限 ' + Math.round(maxBytes / MB) + 'MB）', 413);
  }
  // 已有同一份文件时的处理（同名同大小预检与 sha 精确去重共用）：缓存里的转正到当前页面，不重复存
  const handleDup = async (d) => {
    if (!d) return null;
    if (!d.gd_id && !fs.existsSync(filePathOf(owner, d.id, d.name || name))) {
      // 记录在、本体没了（也没在云盘）：这条是坏记录，删掉后按新文件重新存，免得发出去永远 404
      await p.query(`DELETE FROM ${T.files} WHERE id=? AND owner_key=?`, [d.id, owner]);
      return null;
    }
    if (tier === 'page' && d.tier !== 'page') {
      await checkPageRoom(p, owner, Number(d.size) || size);
      await p.query(`UPDATE ${T.files} SET tier='page', tier_at=?, sort_pos=0 WHERE id=? AND owner_key=?`, [Date.now(), d.id, owner]);
      gdSchedule(owner);
      return { id: d.id, dup: true, promoted: true, tier: 'page', size: Number(d.size) || size };
    }
    return { id: d.id, dup: true, tier: d.tier, size: Number(d.size) || size };
  };
  if (o.srcPath) {
    // 下载到库去重：同名+同大小直接认作同一份，连哈希都不用算（大 APK/视频重复下载此前要整文件读两遍）
    const [pre] = await p.query(`SELECT id,tier,size,name,gd_id FROM ${T.files} WHERE owner_key=? AND name=? AND size=? ORDER BY (tier='page') DESC, created_at DESC LIMIT 1`, [owner, name, size]);
    const preHit = await handleDup(pre[0]);
    if (preHit) return Object.assign(preHit, { dupBy: 'name-size' });
    sha = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256'); const s = fs.createReadStream(o.srcPath, { highWaterMark: MB });
      s.on('data', (c) => h.update(c)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', reject);
    });
  } else {
    sha = crypto.createHash('sha256').update(o.buf).digest('hex');
  }
  // 用户亲手删过的内容：补库脚本不许放回来；用户重新上传 / 重新生成同一份，就当他又要了
  const [wasGone] = await p.query(`SELECT sha FROM ${T.gone} WHERE owner_key=? AND sha=?`, [owner, sha]);
  if (wasGone.length) {
    if (o.skipDeleted) return { id: '', dup: true, deleted: true };
    await p.query(`DELETE FROM ${T.gone} WHERE owner_key=? AND sha=?`, [owner, sha]);
  }
  const dupOf = async () => {
    const [dup] = await p.query(`SELECT id,tier,size,name,gd_id FROM ${T.files} WHERE owner_key=? AND sha=?`, [owner, sha]);
    return handleDup(dup[0]);
  };
  const hit = await dupOf(); if (hit) return hit;
  if (tier === 'page') await checkPageRoom(p, owner, size); else await makeRoomInStash(p, owner, size);
  const id = crypto.randomBytes(12).toString('hex');
  const fp = filePathOf(owner, id, name);
  await fs.promises.mkdir(path.dirname(fp), { recursive: true });
  // 异步拷贝：此前 copyFileSync/writeFileSync 拷 100MB+ 的 APK 时整个服务（聊天/发文件）一起卡住
  if (o.srcPath) await fs.promises.copyFile(o.srcPath, fp); else await fs.promises.writeFile(fp, o.buf);
  if (fs.statSync(fp).size !== size) { try { fs.unlinkSync(fp); } catch (e) { swallow('wenjian.removeChangedUpload', e); } throw bad('文件在保存时被改动了，请重新下载一次', 409); }
  const now = Date.now();
  try {
    await p.query(`INSERT INTO ${T.files} (id,owner_key,kind,name,mime,size,sha,source,created_at,tier,tier_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [id, owner, kindOf(name), name, String(o.mime || MIME_BY_EXT[extOf(name)] || '').slice(0, 100), size, sha, String(o.source || '').slice(0, 12), Number(o.createdAt) > 0 ? Math.floor(Number(o.createdAt)) : now, tier, now]);
  } catch (e) {
    try { fs.unlinkSync(fp); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); }
    if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062 || /unique/i.test(String(e.message)))) {   // 两个请求同时存同一份内容
      const h2 = await dupOf(); if (h2) return h2;
    }
    throw e;
  }
  if (tier === 'page') gdSchedule(owner);
  // 缩略图/封面后台预生成（不阻塞入库）：之后开文件列表直接命中缓存，不用现抽帧排队
  const kind = kindOf(name);
  if (kind === 'image') makeThumb(id, fp, false).catch(() => {});
  else if (kind === 'video') { probeMeta(id, fp).then(() => makePoster(id, fp)).catch(() => {}); faststartIfNeeded(id, fp); ensureTiers(id, fp); }   // 入库即探测+封面+三档转码（Claude P0）
  return { id, dup: false, tier, size };
}

/* ---------- 给其他模块用的归档接口：都不抛错、不阻塞（失败只打日志）。自动归档的文件一律先进「缓存」 ---------- */
const quiet = (what, pr) => Promise.resolve(pr).catch((e) => D.log('[文件库] ' + what + ' 归档跳过：' + (e && e.message ? e.message : e)));
function archiveBuffer(owner, name, buf, source, tier) { return quiet(name, put(owner, { name, buf, source, tier: tier || 'stash' }, MAX_ARCHIVE)); }
function archiveFile(owner, name, srcPath, source, tier) { return quiet(name, put(owner, { name, srcPath, source, tier: tier || 'stash' }, MAX_ARCHIVE)); }
function dataUrlToBuf(u) {
  const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(u || ''));
  return m ? { mime: m[1], buf: Buffer.from(m[2], 'base64') } : null;
}
const IMG_EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
function nameWithExt(name, fallbackBase, ext) {
  const n = cleanName(name || fallbackBase);
  return extOf(n) ? n : n + '.' + ext;
}
// 一条「生成物」：html / 图片 data URL / 本地视频链接（/media-files/xxx.mp4）/ 其他文本文件（js、py、md、txt、json、css……任何后缀）
function archiveOne(owner, a, source) {
  if (!owner || !a) return null;
  const url = String(a.url || a.content || '');
  const type = a.type || a.kind;
  if (a.truncated || (a.quality && a.quality.passed === false)) return null;
  if (type === 'image') {
    const d = dataUrlToBuf(url);
    if (d && d.mime.startsWith('image/')) return archiveBuffer(owner, nameWithExt(a.filename || a.name, '图片', IMG_EXT_BY_MIME[d.mime] || 'png'), d.buf, source);
    return null;
  }
  if (type === 'video') {
    const m = /^\/media-files\/([a-f0-9]{24}\.mp4)(\?.*)?$/.exec(url);
    if (m) return archiveFile(owner, nameWithExt(a.filename || a.name, '视频', 'mp4'), path.join(MEDIA_DIR, m[1]), source);
    return null;
  }
  if (typeof a.content === 'string' && a.content.length > 0) {
    if (type === 'html') {
      if (a.content.length <= 20) return null;
      return archiveBuffer(owner, nameWithExt(a.filename || a.name, '网页', 'html'), Buffer.from(a.content, 'utf8'), source);
    }
    const nm = a.filename || a.name;
    if (!nm) return null;   // 没有文件名的文本不当文件
    const ext = type === 'json' ? 'json' : type === 'text' ? 'txt' : (extOf(nm) || 'txt');
    return archiveBuffer(owner, nameWithExt(nm, '文件', ext), Buffer.from(a.content, 'utf8'), source);
  }
  return null;
}
// 聊天回复：out.atts（生成的图 / 视频）+ out.files（AI 写的文件，任何后缀；只跳过被截断的）
function archiveChatOut(owner, out) {
  try {
    if (!owner || !out) return;
    (Array.isArray(out.atts) ? out.atts : []).forEach((a) => archiveOne(owner, a, 'chat'));
    (Array.isArray(out.files) ? out.files : []).forEach((f) => {
      if (!f || f.truncated || typeof f.content !== 'string' || !f.name) return;
      archiveOne(owner, { type: kindOf(f.name) === 'html' ? 'html' : 'file', filename: f.name, content: f.content }, 'chat');
    });
  } catch (e) { D.log('[文件库] 聊天产物归档出错：' + e.message); }
}
// 用户自己在聊天里发的图（data: 图片）
function archiveUserImages(owner, imgs) {
  try {
    if (!owner) return;
    (Array.isArray(imgs) ? imgs : []).slice(0, 6).forEach((u) => archiveOne(owner, { type: 'image', url: u, filename: '聊天图片-' + Date.now().toString(36) }, 'chat'));
  } catch (e) { D.log('[文件库] 聊天图片归档出错：' + e.message); }
}
// Agent 任务产物
function archiveArtifacts(owner, arts) {
  try { if (!owner || owner === 'anon') return; (Array.isArray(arts) ? arts : []).forEach((a) => archiveOne(owner, a, 'agent')); }
  catch (e) { D.log('[文件库] Agent 产物归档出错：' + e.message); }
}

/* ---------- 网页直链：发布（拿链接）与公开读取 ---------- */
// 发布 = 确保这个网页在文件库里（新内容进「缓存」，到期自动删），返回直链
async function publishSite(owner, o) {
  const p = await pool();
  let id = String((o && o.id) || '');
  if (!id) {
    const content = String((o && o.content) || '');
    if (content.length <= 20) throw bad('网页内容是空的');
    let name = cleanName((o && o.name) || '网页.html');
    if (!/\.html?$/i.test(name)) name += '.html';
    id = (await put(owner, { name, buf: Buffer.from(content, 'utf8'), source: 'chat', tier: 'stash' }, MAX_ARCHIVE)).id;
  }
  const [r] = await p.query(`SELECT id,kind,tier,tier_at FROM ${T.files} WHERE id=? AND owner_key=?`, [id, String(owner)]);
  if (!r.length) throw bad('文件不存在（可能已经过期删除）', 404);
  if (r[0].kind !== 'html') throw bad('只有网页文件能生成链接');
  const stash = r[0].tier === 'stash';
  return { ok: true, id, url: sitehost.urlOf(id), tier: stash ? 'stash' : 'page', expiresAt: stash ? Number(r[0].tier_at) + stashMs() : 0 };
}
async function sitePage(id) {
  const p = await pool();
  const [r] = await p.query(`SELECT id,owner_key,kind,name,gd_id,tier,tier_at FROM ${T.files} WHERE id=?`, [id]);
  if (!r.length || r[0].kind !== 'html') return null;
  const f = r[0];
  if (f.tier === 'stash' && Number(f.tier_at) < Date.now() - stashMs()) return null;   // 到期即失效，不等每小时那次清理
  return {
    name: f.name,
    async html() {
      let text;
      try { text = fs.readFileSync(filePathOf(f.owner_key, f.id, f.name), 'utf8'); }
      catch (e) {
        if (e.code !== 'ENOENT' || !f.gd_id) throw e;
        text = (await aiLoadBuf(p, f.owner_key, f, MAX_ARCHIVE)).toString('utf8');   // 本体只在云盘里
      }
      return D.signMediaHtml ? D.signMediaHtml(text, f.owner_key) : text;
    },
  };
}

/* ---------- 维护：缓存到期清理 + 启动对账 ---------- */
async function purgeExpired() {
  const p = await pool();
  const cutoff = Date.now() - stashMs();
  let total = 0;
  for (let round = 0; round < 40; round++) {
    const [rows] = await p.query(`SELECT id,owner_key,name FROM ${T.files} WHERE tier='stash' AND tier_at<? LIMIT 500`, [cutoff]);
    if (!rows.length) break;
    const by = {};
    rows.forEach((r) => { (by[r.owner_key] = by[r.owner_key] || []).push(r); });
    for (const o of Object.keys(by)) total += await removeRows(p, o, by[o]);
  }
  if (total) D.log('[文件库] 缓存到期清理：删除 ' + total + ' 个文件');
  return total;
}
// 对账：记录在但本体没了 → 删记录；本体在但没记录（且超过 1 小时）→ 删孤儿文件。比例异常（可能是数据目录挂错了）时什么都不动。
async function reconcile() {
  const p = await pool();
  const [rows] = await p.query(`SELECT id,owner_key,name,gd_id FROM ${T.files}`);
  const have = new Set(), missing = {};
  let miss = 0;
  rows.forEach((r) => {
    const fp = filePathOf(r.owner_key, r.id, r.name);
    have.add(fp);
    if (!fs.existsSync(fp) && !r.gd_id) { (missing[r.owner_key] = missing[r.owner_key] || []).push(r); miss++; }   // 云盘唯一存储：本体在云盘里，本地没有是正常的
  });
  let rm = 0, orphan = 0;
  if (miss && !(rows.length >= 10 && miss / rows.length > 0.5)) {
    for (const o of Object.keys(missing)) rm += await removeRows(p, o, missing[o]);
  } else if (miss) D.log('[文件库] 对账：' + miss + '/' + rows.length + ' 条记录找不到本体，比例异常，已跳过清理（请检查 DATA_DIR）');
  try {
    for (const d of fs.readdirSync(FILES_DIR)) {
      const dir = path.join(FILES_DIR, d);
      let names = []; try { names = fs.readdirSync(dir); } catch (_) { continue; }
      for (const n of names) {
        const fp = path.join(dir, n);
        if (have.has(fp)) continue;
        try { if (Date.now() - fs.statSync(fp).mtimeMs > 3600 * 1000) { fs.unlinkSync(fp); orphan++; } } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); }
      }
    }
  } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); }
  const alive = new Set(rows.map((r) => r.id));
  if (rows.length) sitehost.listIds().forEach((id) => { if (!alive.has(id)) sitehost.drop(id); });   // 兜底：没有记录的网页访客数据
  if (rm || orphan) D.log('[文件库] 对账：清掉 ' + rm + ' 条无本体的记录、' + orphan + ' 个无记录的孤儿文件');
  return { missingRows: rm, orphanFiles: orphan };
}
async function maintenance() {
  try { await purgeExpired(); if (!reconciled) { reconciled = true; await reconcile(); } await gdSweep(); await reclaimLocal(); }
  catch (e) { D.log('[文件库] 维护出错：' + (e && e.message)); }
}

/* ---------- 读请求体（原始字节） ---------- */
function readRaw(req, cap) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (len > cap) { req.resume(); return reject(bad('文件太大了（单个最大 ' + Math.round(cap / MB) + 'MB）', 413)); }
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > cap) { reject(bad('文件太大了（单个最大 ' + Math.round(cap / MB) + 'MB）', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* 缩略图：装了 sharp 就生成 256px 的小 jpg 并缓存到磁盘；没装就返回 null（调用方回退成原图）。同时最多 2 张在生成，避免服务器被几百张图一起压垮 */
let sharpMod; let thumbBusy = 0; const thumbWait = [];
const thumbJobs = new Map(), posterJobs = new Map(), durCache = new Map();
function getSharp() { if (sharpMod === undefined) { try { sharpMod = require('sharp'); } catch (_) { sharpMod = null; } } return sharpMod; }
function makeThumb(id, srcPath, view) {
  const k = id + (view ? ':view' : '');
  if (thumbJobs.has(k)) return thumbJobs.get(k);
  const pr = makeThumbInner(id, srcPath, view);
  thumbJobs.set(k, pr);
  pr.then(() => thumbJobs.delete(k), () => thumbJobs.delete(k));
  return pr;
}
async function makeThumbInner(id, srcPath, view) {
  const sharp = getSharp(); if (!sharp) return null;
  const out = path.join(THUMB_DIR, id + (view ? '.view.jpg' : '.jpg'));
  try { if (fs.statSync(out).size > 0) return out; } catch (_) { /* 还没有 */ }
  if (thumbBusy >= 2) await new Promise((r) => thumbWait.push(r));
  thumbBusy++;
  let tmp = '';
  try {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
    tmp = out + '.tmp' + crypto.randomBytes(3).toString('hex');
    const img = sharp(srcPath, { failOn: 'none', limitInputPixels: 268402689 }).rotate();
    if (view) await img.resize(1080, 1080, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(tmp);
    else await img.resize(256, 256, { fit: 'cover' }).jpeg({ quality: 70 }).toFile(tmp);
    fs.renameSync(tmp, out);
    return out;
  } catch (e) { if (tmp) { try { fs.unlinkSync(tmp); } catch (cleanupError) { swallow('wenjian.thumbnail.cleanup', cleanupError); } } return null; }
  finally { thumbBusy--; const w = thumbWait.shift(); if (w) w(); }
}
/* 视频封面：服务器 ffmpeg 抽一帧缓存成小 jpg（此前手机浏览器自己下载视频片段截帧，
   一条封面要拉几 MB、14 个视频排队截，文件页被拖死）。时长 ffprobe 一并缓存，列表直接下发。 */
const { execFile } = require('child_process');
let posterBusy = 0; const posterWait = [];
function makePoster(id, srcPath) {
  if (posterJobs.has(id)) return posterJobs.get(id);
  const pr = makePosterInner(id, srcPath);
  posterJobs.set(id, pr);
  pr.then(() => posterJobs.delete(id), () => posterJobs.delete(id));
  return pr;
}
async function makePosterInner(id, srcPath) {
  const out = path.join(THUMB_DIR, id + '.poster.jpg');
  const meta = await probeMeta(id, srcPath).catch(() => null);
  // 旧版 320 方图封面：meta 就绪后按新比例重抽（posterV 标记在 meta 里）
  try { if (fs.statSync(out).size > 0 && meta && meta.posterV === 2) return out; } catch (_) {}
  if (posterBusy >= 2) await new Promise((r) => posterWait.push(r));
  posterBusy++;
  let tmp = '';
  try {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
    tmp = out + '.tmp' + crypto.randomBytes(3).toString('hex') + '.jpg';
    const w = meta && meta.w || 0, h = meta && meta.h || 0;
    // 保留原比例不裁切：竖屏短边720，横屏长边1280
    const vf = (w && h && h > w)
      ? "scale='min(720,iw)':-2:flags=lanczos,setsar=1"
      : "scale='min(1280,iw)':-2:flags=lanczos,setsar=1";
    const grab = (ss) => new Promise((resolve, reject) => execFile('ffmpeg',
      ['-v', 'error', '-ss', String(ss), '-i', srcPath, '-frames:v', '1', '-vf', vf, '-q:v', '4', '-y', tmp],
      { timeout: 30000 }, (e) => (e ? reject(e) : resolve())));
    try { await grab(0); } catch (_) { await grab(0.5); }
    fs.renameSync(tmp, out);
    if (meta) { meta.posterV = 2; metaCache.set(id, meta); try { fs.writeFileSync(path.join(THUMB_DIR, id + '.meta.json'), JSON.stringify(meta)); } catch (e) { swallow('wenjian.posterMeta.write', e, { level: 'error' }); } }
    return out;
  } catch (e) { if (tmp) { try { fs.unlinkSync(tmp); } catch (cleanupError) { swallow('wenjian.poster.cleanup', cleanupError); } } return null; }
  finally { posterBusy--; const w2 = posterWait.shift(); if (w2) w2(); }
}
function posterDur(id) {
  const c = durCache.get(id); if (c) return c;
  try { const d = Number(fs.readFileSync(path.join(THUMB_DIR, id + '.dur'), 'utf8')) || 0; if (d) durCache.set(id, d); return d; } catch (_) { return 0; }
}
/* 流畅版：720p 上限 1.5Mbps 的 H.264（Jellyfin/Immich 的做法：原文件留档，在线播转码版）。
   服务器上行只有 10Mbps、还要走 VPN，原文件 3.6Mbps 起步必然卡；流畅版秒开。后台生成+缓存。 */
/* faststart：moov 在文件尾的 MP4 必须下到尾才能播（大厂点播的标准处理是 moov 前置）。
   入库时检测，尾置就无损重排（-c copy 不重新编码，画质零损失），后台跑不阻塞入库。 */
function faststartIfNeeded(id, fp) {
  if (!/\.(mp4|m4v|mov)$/i.test(fp)) return;
  let fd; try { fd = fs.openSync(fp, 'r'); } catch (_) { return; }
  const head = Buffer.alloc(262144);
  let n = 0; try { n = fs.readSync(fd, head, 0, head.length, 0); } catch (_) {} finally { try { fs.closeSync(fd); } catch (_) {} }
  if (head.subarray(0, n).includes(Buffer.from('moov'))) return;   // 已前置
  const tmp = fp + '.fs' + crypto.randomBytes(3).toString('hex') + '.mp4';
  const c = require('child_process').spawn('nice', ['-n', '19', 'ffmpeg', '-nostdin', '-y', '-v', 'error', '-i', fp,
    '-c', 'copy', '-movflags', '+faststart', tmp], { stdio: 'ignore' });
  const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) { swallow('wenjian.faststart.kill', e); } }, 10 * 60 * 1000);
  c.on('error', (e) => { clearTimeout(t); swallow('wenjian.faststart.spawn', e); try { fs.unlinkSync(tmp); } catch (cleanupError) { swallow('wenjian.faststart.cleanup', cleanupError); } });
  c.on('close', async (code) => {
    clearTimeout(t);
    try {
      if (code !== 0 || !(fs.statSync(tmp).size > 10240)) { try { fs.unlinkSync(tmp); } catch (e) { swallow('wenjian.faststart.invalidOutput', e); } return; }
      fs.renameSync(tmp, fp);
      const p = await pool();
      await p.query('UPDATE ' + T.files + ' SET size=? WHERE id=?', [fs.statSync(fp).size, id]);
    } catch (e) { swallow('wenjian.faststart.finish', e); try { fs.unlinkSync(tmp); } catch (cleanupError) { swallow('wenjian.faststart.cleanup', cleanupError); } }
  });
}
/* ===== Claude P0：meta 探测 + 三档转码 ===== */
const metaCache = new Map(), metaJobs = new Map();
function metaOf(id) {
  const c = metaCache.get(id); if (c) return c;
  try { const m = JSON.parse(fs.readFileSync(path.join(THUMB_DIR, id + '.meta.json'), 'utf8')); metaCache.set(id, m); return m; } catch (_) { return null; }
}
function probeMeta(id, srcPath) {
  const c = metaOf(id); if (c && c.w) return Promise.resolve(c);
  if (metaJobs.has(id)) return metaJobs.get(id);
  const pr = new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name,r_frame_rate,avg_frame_rate,bit_rate:stream_tags=rotate:stream_side_data=rotation:format=duration,bit_rate',
      '-of', 'json', srcPath], { timeout: 15000 }, (e, stdout) => {
      let m = null;
      try {
        const j = JSON.parse(stdout), st = (j.streams || [])[0] || {}, fmt = j.format || {};
        const rot = Math.abs(Number((st.side_data_list && st.side_data_list[0] && st.side_data_list[0].rotation) || (st.tags && st.tags.rotate) || 0));
        let w = Number(st.width) || 0, h = Number(st.height) || 0;
        if (rot === 90 || rot === 270) { const t = w; w = h; h = t; }
        const fr = String(st.avg_frame_rate || st.r_frame_rate || '30/1').split('/');
        const fps = Math.round((Number(fr[0]) / (Number(fr[1]) || 1)) * 100) / 100 || 30;
        m = { w, h, codec: st.codec_name || '', rotation: rot, fps,
          bitrate: Number(fmt.bit_rate) || Number(st.bit_rate) || 0,
          dur: Math.round(Number(fmt.duration) || 0), posterV: (metaOf(id) || {}).posterV || 0 };
        fs.mkdirSync(THUMB_DIR, { recursive: true });
        fs.writeFileSync(path.join(THUMB_DIR, id + '.meta.json'), JSON.stringify(m));
        if (m.dur) { durCache.set(id, m.dur); try { fs.writeFileSync(path.join(THUMB_DIR, id + '.dur'), String(m.dur)); } catch (e) { swallow('wenjian.duration.write', e); } }
        metaCache.set(id, m);
      } catch (e) { swallow('wenjian.meta.probe', e); }
      metaJobs.delete(id); resolve(m);
    });
  });
  metaJobs.set(id, pr); return pr;
}
const TIERS = {
  l: { cap: 1080, crf: 21, maxrate: '5500k', bufsize: '11000k' },
  m: { cap: 720, crf: 22, maxrate: '2800k', bufsize: '5600k' },
  s: { cap: 540, crf: 23, maxrate: '1400k', bufsize: '2800k' },
};
function tierPath(id, t) { return path.join(THUMB_DIR, id + '.play.' + t + '.mp4'); }
function playPath(id) { return tierPath(id, 'l'); }   // 1080 下限：只生成 L 档
const tierQueue = []; let tierBusy = false; const tierQueued = new Set();
function ensureTiers(id, srcPath) {
  // 返回已就绪档位表；缺档入队（并发1，单次解码 split 输出）
  const ready = {};
  for (const t of Object.keys(TIERS)) { try { if (fs.statSync(tierPath(id, t)).size > 10240) ready[t] = tierPath(id, t); } catch (_) {} }
  const m0 = metaOf(id), short0 = m0 ? Math.min(m0.w || 0, m0.h || 0) : 0;
  const origOk = m0 && m0.codec === 'h264' && short0 > 0 && short0 <= 1080 && m0.bitrate > 0 && m0.bitrate <= 6500000;   // 原文件本身可播，不必转 L
  if (!ready.l && !origOk && !tierQueued.has(id)) {
    tierQueued.add(id); tierQueue.push({ id, srcPath }); pumpTiers();
  }
  return ready;
}
function ensurePlay(id, srcPath) { const r = ensureTiers(id, srcPath); return r.l || r.m || r.s || null; }
async function pumpTiers() {
  if (tierBusy) return; const job = tierQueue.shift(); if (!job) return;
  tierBusy = true;
  try { await transcodeTiers(job.id, job.srcPath); } catch (_) {}
  tierQueued.delete(job.id); tierBusy = false; pumpTiers();
}
async function transcodeTiers(id, srcPath) {
  const meta = await probeMeta(id, srcPath).catch(() => null);
  if (!meta || !meta.w) return;
  const short = Math.min(meta.w, meta.h);
  // 1080 下限：只转 L 档（源<1080 时 scale 不放大，按源分辨率转）；原文件 h264<=1080 且<=6.5Mbps 可直接播则不转
  let want = [];
  try { if (fs.statSync(tierPath(id, 'l')).size <= 10240) want = ['l']; } catch (_) { want = ['l']; }
  if (meta.codec === 'h264' && short <= 1080 && meta.bitrate > 0 && meta.bitrate <= 6500000) want = [];
  if (!want.length) return;
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  const g = Math.max(24, Math.round(2 * (meta.fps || 30)));
  const remuxL = meta.codec === 'h264' && short <= 1080 && meta.bitrate > 0 && meta.bitrate <= 6000000;
  const args = ['-nostdin', '-y', '-v', 'error', '-i', srcPath];
  const tmps = {};
  const enc = want.filter((t) => !(t === 'l' && remuxL));
  if (enc.length) {
    const splits = enc.map((t) => '[v' + t + ']').join('');
    const chains = enc.map((t) => {
      const cap = TIERS[t].cap;
      return '[v' + t + "]scale='if(gt(iw,ih),-2,min(" + cap + ",iw))':'if(gt(iw,ih),min(" + cap + ",ih),-2)':flags=lanczos,setsar=1[o" + t + ']';
    }).join(';');
    args.push('-filter_complex', '[0:v]split=' + enc.length + splits + ';' + chains);
    for (const t of enc) {
      const tmp = tierPath(id, t) + '.tmp' + crypto.randomBytes(3).toString('hex') + '.mp4'; tmps[t] = tmp;
      args.push('-map', '[o' + t + ']', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', String(TIERS[t].crf), '-maxrate', TIERS[t].maxrate, '-bufsize', TIERS[t].bufsize,
        '-g', String(g), '-keyint_min', String(g), '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', tmp);
    }
  }
  if (want.includes('l') && remuxL) {
    const tmp = tierPath(id, 'l') + '.tmp' + crypto.randomBytes(3).toString('hex') + '.mp4'; tmps.l = tmp;
    args.push('-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', tmp);
  }
  const t0 = Date.now();
  await new Promise((resolve) => {
    const c = require('child_process').spawn('nice', ['-n', '19', 'ffmpeg'].concat(args), { stdio: 'ignore' });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) {} }, 30 * 60 * 1000);
    c.on('error', () => { clearTimeout(t); resolve(); });
    c.on('close', () => { clearTimeout(t); resolve(); });
  });
  for (const t of Object.keys(tmps)) {
    try { if (fs.statSync(tmps[t]).size > 10240) fs.renameSync(tmps[t], tierPath(id, t)); else fs.unlinkSync(tmps[t]); }
    catch (e) { swallow('wenjian.transcode.finish', e); try { fs.unlinkSync(tmps[t]); } catch (cleanupError) { swallow('wenjian.transcode.cleanup', cleanupError); } }
  }
  D.log('[文件库] L档转码 ' + id + ' ' + want.join('/') + ' 用时' + Math.round((Date.now() - t0) / 1000) + 's');
}
function sendFileRanged(req, res, fp, size, headers) {
  const hdr = Object.assign({ 'Accept-Ranges': 'bytes' }, headers);
  const ifRange = String(req.headers['if-range'] || '');
  const rg = (ifRange && hdr.ETag && ifRange !== hdr.ETag) ? null   // 文件已换版：忽略 Range 回整文件，免得拼出坏文件
    : /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  if (rg && (rg[1] || rg[2])) {
    const s0 = rg[1] ? +rg[1] : Math.max(0, size - +rg[2]);
    const e0 = rg[1] && rg[2] ? Math.min(+rg[2], size - 1) : size - 1;
    if (s0 > e0 || s0 >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    res.writeHead(206, Object.assign(hdr, { 'Content-Range': 'bytes ' + s0 + '-' + e0 + '/' + size, 'Content-Length': e0 - s0 + 1 }));
    if (req.method === 'HEAD') return res.end();
    return pipeFile(res, fp, { start: s0, end: e0 });
  }
  res.writeHead(200, Object.assign(hdr, { 'Content-Length': size }));
  if (req.method === 'HEAD') return res.end();
  return pipeFile(res, fp);
}
/* 把本地文件流给浏览器。两个坑：
 * ① 读流没有 error 监听：播放 / 下载到一半文件被删（或磁盘出错），'error' 事件没人接 = 整个 Node 进程崩溃；
 * ② 浏览器中途断开（关查看器、拖进度条会不停地断开重连）时，pipe 不会关掉读流，文件句柄一直漏到 GC。 */
function pipeFile(res, fp, range) {
  const rs = fs.createReadStream(fp, Object.assign({ highWaterMark: 256 * 1024 }, range));   // 大 APK/视频少几次系统调用、吞吐更稳
  const stop = () => { try { rs.destroy(); } catch (_) { /* 已经关了 */ } };
  rs.on('error', () => { try { if (!res.headersSent) { res.writeHead(404); res.end(); } else res.destroy(); } catch (_) { /* 连接已断 */ } });
  res.on('close', stop);
  rs.pipe(res);
}

const cleanIds = (v) => Array.from(new Set((Array.isArray(v) ? v : [v]).map((x) => String(x || '')).filter((x) => /^[a-f0-9]{24}$/.test(x)))).slice(0, IDS_MAX);
// HTML 中嵌入的媒体签名只有 6 小时；页面本身不能被浏览器按普通文件长缓存。
function fileCacheControl(kind) { return kind === 'html' ? 'no-store' : 'private, max-age=86400'; }
function canReturnNotModified(kind, req) { return kind !== 'html' && !(req && req.headers && req.headers.range); }

/* ============================================================
 * 谷歌云盘：每个账号用自己的谷歌账号授权，文件传到他自己的云盘（站长的云盘不参与）。
 * 只申请 drive.file：应用只能看到、改动它自己创建的文件（也就是那个「文件库」文件夹），碰不到云盘里别的东西。
 * 站长只需要在 Google Cloud 建一个 OAuth 网页客户端（config.json：GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET，
 * 或单独的 GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET），并把 https://你的域名/api/wenjian/gdrive/callback 加进「已获授权的重定向 URI」。
 * 同步范围：「当前页面」里的文件（缓存 7 天后会删，不同步）。在本站删文件不会删云盘里那一份。
 * ============================================================ */
const GD_SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata openid email profile';   // drive.appdata：存聊天记录的隐藏应用目录（云盘里看不到，只有本站能读写）
const GD_DEFAULT_FOLDER = 'Baili 文件库';
const GD_TOK = new Map(), GD_RUNNING = new Set(), GD_TIMERS = new Map();
const GD_BACKOFF = new Map();   // owner -> { until, delay }：谷歌 403/429 后指数退避（1 分钟起、封顶 1 小时），不再逐个文件连环撞
const gdBackoffMs = (owner) => { const b = GD_BACKOFF.get(String(owner)); return b && b.until > Date.now() ? b.until - Date.now() : 0; };
function gdNoteThrottled(owner) {
  const prev = GD_BACKOFF.get(String(owner));
  const delay = Math.min(3600000, prev && prev.until > Date.now() - 3600000 ? Math.max(60000, prev.delay * 2) : 60000);
  GD_BACKOFF.set(String(owner), { until: Date.now() + delay, delay });
  D.log('[文件库] 谷歌云盘限流/拒绝（403/429），' + Math.round(delay / 1000) + ' 秒后自动再同步');
  gdSchedule(owner, delay + 1000);
}
const gdOn = () => !!(D.gdClientId && D.gdClientSecret && D.http);
const dropLocal = () => !!D.driveOnly && gdOn();   // 云盘唯一存储模式是否开着
// 云盘令牌的加密 key：新的按用途派生（core/keys.js）；旧的是直接 sha256(主密钥)，过渡期内仍能解开旧数据，并在下次使用时迁移（见 gdAccess）
const gdKey = () => (D.keys ? D.keys.derived('drive') : gdKeyLegacy(String(D.secret || '')));
const gdKeyLegacy = (secret) => crypto.createHash('sha256').update('wj-gdrive|' + String(secret || '')).digest();
const gdLegacyKeys = () => (D.keys ? D.keys.legacy().map(gdKeyLegacy) : []);
function gdEnc(t) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', gdKey(), iv);
  const b = Buffer.concat([c.update(String(t), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), b].map((x) => x.toString('base64')).join('.');
}
function gdDec(s, info) {
  const [iv, tag, b] = String(s).split('.').map((x) => Buffer.from(x, 'base64'));
  const open = (key) => { const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag); return Buffer.concat([d.update(b), d.final()]).toString('utf8'); };
  try { return open(gdKey()); } catch (e) {
    for (const k of gdLegacyKeys()) { try { const t = open(k); if (info) info.legacy = true; return t; } catch (_) { /* 试下一把 */ } }
    throw e;
  }
}
const { b64u } = require('../core/util');
function gdSign(obj) {
  const data = b64u(JSON.stringify(obj));
  return data + '.' + b64u(crypto.createHmac('sha256', gdKey()).update(data).digest());
}
function gdVerify(tok) {
  const [data, sig] = String(tok || '').split('.');
  if (!data || !sig) return null;
  const keys = [gdKey()].concat(gdLegacyKeys());
  if (!keys.some((k) => { const exp = b64u(crypto.createHmac('sha256', k).update(data).digest()); return sig.length === exp.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp)); })) return null;
  try { const o = JSON.parse(Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); return o && o.e > Date.now() ? o : null; } catch (_) { return null; }
}
const gdErr = (e) => String((e && e.response && e.response.data && (e.response.data.error_description || (e.response.data.error && (e.response.data.error.message || e.response.data.error)))) || (e && e.message) || e).slice(0, 200);
const gdOrigin = (req) => String(D.gdOrigin || '').replace(/\/+$/, '') || ('https://' + String(req.headers.host || 'baili.bond').replace(/:(443|80)$/, ''));
const gdRedirect = (req) => gdOrigin(req) + '/api/wenjian/gdrive/callback';
const gdFolderName = (v) => { const n = cleanName(String(v || '').trim() || GD_DEFAULT_FOLDER); return Array.from(n).slice(0, 40).join(''); };
const htmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function gdConn(p, owner) { const [r] = await p.query(`SELECT * FROM ${T.gd} WHERE owner_key=?`, [owner]); return r[0] || null; }
async function gdAccess(p, conn) {
  const hit = GD_TOK.get(conn.owner_key);
  if (hit && hit.exp > Date.now() + 60000) return hit.t;
  let r;
  const decInfo = {};
  try {
    r = await D.http.post('https://oauth2.googleapis.com/token', new URLSearchParams({ client_id: D.gdClientId, client_secret: D.gdClientSecret, refresh_token: gdDec(conn.refresh_token, decInfo), grant_type: 'refresh_token' }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 });
  } catch (e) {
    const code = e && e.response && e.response.data && e.response.data.error;
    if (code === 'invalid_grant') {   // 用户在谷歌账号里收回了授权 / 令牌过期
      await p.query(`UPDATE ${T.gd} SET broken=1, err=? WHERE owner_key=?`, ['授权已失效，请重新连接', conn.owner_key]);
      throw bad('谷歌云盘授权已失效，请重新连接', 401);
    }
    throw bad('连不上谷歌：' + gdErr(e), 502);
  }
  const t = r.data.access_token;
  GD_TOK.set(conn.owner_key, { t, exp: Date.now() + (Number(r.data.expires_in) || 3000) * 1000 });
  if (decInfo.legacy) { try { await p.query(`UPDATE ${T.gd} SET refresh_token=? WHERE owner_key=? AND refresh_token=?`, [gdEnc(gdDec(conn.refresh_token)), conn.owner_key, conn.refresh_token]); } catch (e) { swallow('wenjian.gdMigrate', e); } }   // 旧密钥加密的令牌：用新密钥重新加密写回（SEC-07 迁移）
  return t;
}
/** 启动后把所有还是旧密钥加密的云盘令牌一次性迁到新密钥（不联网、不调谷歌）。迁完后才能放心轮换 SESSION_SECRET。 */
async function gdMigrateTokens() {
  try {
    if (!D.keys || !D.keys.legacy().length) return 0;
    const p = await pool(); let n = 0;
    const [rows] = await p.query(`SELECT owner_key, refresh_token FROM ${T.gd}`);
    for (const r of rows) {
      const info = {}; let plain;
      try { plain = gdDec(r.refresh_token, info); } catch (_) { continue; }
      if (!info.legacy) continue;
      await p.query(`UPDATE ${T.gd} SET refresh_token=? WHERE owner_key=? AND refresh_token=?`, [gdEnc(plain), r.owner_key, r.refresh_token]); n++;
    }
    if (n) console.log('[wenjian] 已把 ' + n + ' 条云盘令牌迁到按用途派生的新密钥');
    return n;
  } catch (e) { swallow('wenjian.gdMigrateTokens', e); return 0; }
}
const gdAuth = (t) => ({ Authorization: 'Bearer ' + t });
/* 墓碑：记下「本站已删除、云盘里还要删掉」的文件 id。perm = 永久删除（只升不降） */
async function addTombs(p, owner, gids, perm) {
  const now = Date.now();
  for (let i = 0; i < gids.length; i += 200) {
    const part = gids.slice(i, i + 200);
    await p.query(`INSERT IGNORE INTO ${T.tomb} (owner_key,gd_id,at,perm) VALUES ${part.map(() => '(?,?,?,?)').join(',')}`, part.flatMap((g) => [owner, g, now, perm ? 1 : 0]));
    if (perm) await p.query(`UPDATE ${T.tomb} SET perm=1 WHERE owner_key=? AND gd_id IN (${part.map(() => '?').join(',')})`, [owner].concat(part));
  }
}
async function addGone(p, owner, shas) {
  const now = Date.now();
  for (let i = 0; i < shas.length; i += 200) {
    const part = shas.slice(i, i + 200);
    await p.query(`INSERT IGNORE INTO ${T.gone} (owner_key,sha,at) VALUES ${part.map(() => '(?,?,?)').join(',')}`, part.flatMap((h) => [owner, h, now]));
  }
}
async function goneShas(p, owner) {
  const [r] = await p.query(`SELECT sha FROM ${T.gone} WHERE owner_key=?`, [owner]);
  return new Set(r.map((x) => x.sha));
}
/* 删掉云盘里墓碑记着的文件：用户亲手删的永久删除（不进回收站），自动清理的移进回收站。
 * 成功（或云盘里本来就没有了）→ 删掉墓碑；失败 → 墓碑留着，每小时兜底 / 下次对账再试，直到成功。返回删成功的个数 */
async function gdTrashMany(p, owner, gids) {
  if (gdTrashMany._noPerm) gids = gids.filter((g) => !(gdTrashMany._noPerm.get(g) > Date.now()));
  if (!gids.length || !gdOn()) return 0;
  const conn = await gdConn(p, owner);
  if (!conn || conn.broken) return 0;   // 没连 / 授权失效：墓碑留着，重新连接后再处理
  const token = await gdAccess(p, conn);
  const [tbs] = await p.query(`SELECT gd_id,perm FROM ${T.tomb} WHERE owner_key=?`, [owner]);
  const perm = new Set(tbs.filter((x) => Number(x.perm)).map((x) => x.gd_id));
  const done = [];
  await eachLimit(gids, 5, async (g) => {
    const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(g);
    try {
      if (perm.has(g)) await D.http.delete(url, { headers: gdAuth(token), timeout: 20000 });
      else await D.http.patch(url, { trashed: true }, { headers: gdAuth(token), timeout: 20000 });
      done.push(g);
    } catch (e) {
      if (e && e.response && e.response.status === 404) done.push(g);   // 云盘里已经找不到了：等于删干净了
      else if (e && e.response && e.response.status === 403) {   // 无删除权限：标记退避 1 小时，不再每分钟重试刷屏
        if (!gdTrashMany._noPerm) gdTrashMany._noPerm = new Map();
        if (!gdTrashMany._noPerm.has(g)) D.log('[文件库] 云盘文件无删除权限，1 小时内不再重试：' + g);
        gdTrashMany._noPerm.set(g, Date.now() + 3600000);
      } else D.log('[文件库] 云盘文件删除失败，稍后重试：' + gdErr(e));
    }
  });
  for (let i = 0; i < done.length; i += 200) {
    const part = done.slice(i, i + 200);
    await p.query(`DELETE FROM ${T.tomb} WHERE owner_key=? AND gd_id IN (${part.map(() => '?').join(',')})`, [owner].concat(part));
  }
  GD_QUOTA.delete(String(owner));
  return done.length;
}
async function eachLimit(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
}
/* 本站在这个账号云盘里建的全部文件（drive.file 权限只看得到本站自己建的） */
async function gdListAll(token) {
  const files = []; let pageToken = '', pages = 0;
  do {
    const r = await D.http.get('https://www.googleapis.com/drive/v3/files', {
      params: { q: "trashed=false and mimeType!='application/vnd.google-apps.folder'", fields: 'nextPageToken,files(id,name,size,mimeType,createdTime,sha256Checksum)', pageSize: 1000, spaces: 'drive', pageToken: pageToken || undefined },
      headers: gdAuth(token), timeout: 30000 });
    (r.data.files || []).forEach((f) => files.push(f));
    pageToken = r.data.nextPageToken || '';
  } while (pageToken && ++pages < 30);
  return { files, complete: !pageToken };
}
/* 用户删除之后清云盘：记录对应的那份 + 内容相同的所有副本（重传、上传中途重启都会留下没记 id 的副本，以前就是它们被对账补回来）。
 * 返回 { pending }：pending = true 表示云盘还没删干净（没连上 / 请求失败），会自动重试 */
async function gdPurgeDeleted(owner) {
  if (!gdOn()) return { pending: false };
  try {
    const p = await pool();
    const conn = await gdConn(p, owner);
    if (!conn) {   // 没连云盘：只有以前往云盘传过（留下墓碑）才算没删干净
      const [t] = await p.query(`SELECT gd_id FROM ${T.tomb} WHERE owner_key=?`, [owner]);
      return { pending: t.length > 0 };
    }
    if (conn.broken) { GD_RECOVERED.delete(owner); return { pending: true }; }
    const token = await gdAccess(p, conn);
    const listing = await gdListAll(token);
    const gone = await goneShas(p, owner);
    await addTombs(p, owner, listing.files.filter((f) => gone.has(String(f.sha256Checksum || '').toLowerCase())).map((f) => f.id), true);
    const [t] = await p.query(`SELECT gd_id FROM ${T.tomb} WHERE owner_key=?`, [owner]);
    const n = await gdTrashMany(p, owner, t.map((x) => x.gd_id));
    return { pending: n < t.length || !listing.complete };
  } catch (e) {
    GD_RECOVERED.delete(owner);   // 下次同步重新对账，把没删掉的副本再清一遍
    D.log('[文件库] 删除云盘文件出错，稍后重试：' + gdErr(e));
    return { pending: true };
  }
}
/* 本地没有本体、但已传到云盘的文件：从用户云盘实时转发给浏览器（带上 Range，视频能拖进度条）。不落盘 */
async function gdServe(req, res, owner, f, hdr) {
  const gone = (code, msg) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: msg })); };
  let r;
  try {
    const p = await pool();
    const conn = await gdConn(p, owner);
    if (!conn || conn.broken) return gone(404, '谷歌云盘还没连接或授权已失效，文件在你的云盘里，重新连接后即可查看');
    if (req.method === 'HEAD') { res.writeHead(200, Object.assign({}, hdr, { 'Accept-Ranges': 'bytes', 'Content-Length': Number(f.size) || 0 })); return res.end(); }
    for (let attempt = 0; ; attempt++) {
      const token = await gdAccess(p, conn);
      const headers = Object.assign({}, gdAuth(token), { 'Accept-Encoding': 'identity' });   // 不要 gzip：压缩后谷歌用分块传输、不带 Content-Length，谷歌浏览器下载就显示「总大小不明」
      if (req.headers.range) headers.Range = req.headers.range;
      try {
        r = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(f.gd_id) + '?alt=media',
          { headers, responseType: 'stream', timeout: 30000, validateStatus: (s) => s === 200 || s === 206 });
        break;
      } catch (e) {
        if (attempt === 0 && e && e.response && e.response.status === 401) { GD_TOK.delete(String(owner)); continue; }   // 令牌刚过期：刷新后重试一次，不直接报错
        throw e;
      }
    }
  } catch (e) {
    const st = e && e.response && e.response.status;
    if (st === 404) return gone(404, '这个文件在你的谷歌云盘里找不到了（可能被你手动删除了）');
    if (st === 416) { res.writeHead(416, { 'Content-Range': 'bytes */' + (Number(f.size) || 0) }); return res.end(); }
    return gone(502, '从谷歌云盘读取失败：' + (e && e.message ? e.message : e));
  }
  const out = Object.assign({}, hdr, { 'Accept-Ranges': 'bytes' });
  const total = Number(f.size) || 0;
  if (r.headers['content-length'] && !r.headers['content-encoding']) out['Content-Length'] = r.headers['content-length'];
  else if (r.status === 200 && total > 0) out['Content-Length'] = total;   // 上游没给长度：用文件库里记的大小，浏览器下载就能显示总大小和进度
  if (r.status === 206 && r.headers['content-range']) {
    out['Content-Range'] = r.headers['content-range'];
    if (!out['Content-Length']) { const m = /bytes (\d+)-(\d+)\//.exec(r.headers['content-range']); if (m) out['Content-Length'] = Number(m[2]) - Number(m[1]) + 1; }
  }
  res.writeHead(r.status, out);
  req.on('close', () => { try { r.data.destroy(); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ } });
  r.data.on('error', () => { try { res.destroy(); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ } });
  r.data.pipe(res);
}
/* 云盘唯一存储模式：回收「已传到云盘、服务器上还留着本体」的文件（升级前同步过的老文件）。逐个向谷歌核对大小一致才删；每小时最多核对 100 个 */
async function reclaimLocal() {
  if (!dropLocal()) return;
  const p = await pool();
  const tokens = new Map();
  let last = '', n = 0, checked = 0;
  for (let guard = 0; guard < 200 && checked < 100; guard++) {
    const [rows] = await p.query(`SELECT id,owner_key,name,gd_id FROM ${T.files} WHERE gd_id<>'' AND id>? ORDER BY id ASC LIMIT 500`, [last]);
    if (!rows.length) break;
    for (const r of rows) {
      last = r.id;
      if (checked >= 100) break;
      const owner = String(r.owner_key), fp = filePathOf(owner, r.id, r.name);
      let st; try { st = fs.statSync(fp); } catch (_) { continue; }   // 本地早就没有了
      checked++;
      try {
        let token = tokens.get(owner);
        if (token === undefined) { const conn = await gdConn(p, owner); token = (conn && !conn.broken) ? await gdAccess(p, conn) : ''; tokens.set(owner, token); }
        if (!token) continue;
        const g = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(r.gd_id) + '?fields=size,trashed', { headers: gdAuth(token), timeout: 20000 });
        if (g.data && !g.data.trashed && Number(g.data.size) === st.size) { fs.unlinkSync(fp); n++; }
      } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); }
    }
  }
  if (n) D.log('[文件库] 云盘唯一存储：已回收 ' + n + ' 个服务器上的本地副本（云盘里核对大小一致才删）');
}
function fmtCap(n) {
  n = Number(n) || 0;
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(1).replace(/\.0$/, '') + 'TB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1).replace(/\.0$/, '') + 'GB';
  return Math.round(n / 1048576) + 'MB';
}
/* 用户自己谷歌云盘的容量：{ used: 整个谷歌账号已用（云盘 + Gmail + 相册共用），limit: 总容量，null = 不限 }。
 * 没连云盘 / 授权失效 / 查询失败 → null（调用方退回站长设的上限）。缓存 60 秒，查询失败时沿用上一次的结果 */
const GD_QUOTA = new Map();
async function gdQuota(owner, maxAgeMs) {
  owner = String(owner);
  const c = GD_QUOTA.get(owner);
  if (c && Date.now() - c.at < (maxAgeMs == null ? 60000 : maxAgeMs)) return c.v;
  try {
    const p = await pool();
    const conn = await gdConn(p, owner);
    if (!conn || conn.broken) { GD_QUOTA.delete(owner); return null; }
    const token = await gdAccess(p, conn);
    const r = await D.http.get('https://www.googleapis.com/drive/v3/about?fields=storageQuota', { headers: gdAuth(token), timeout: 5000 });
    const q = (r.data && r.data.storageQuota) || {};
    const lim = q.limit != null && q.limit !== '' ? Number(q.limit) : null;
    const v = { used: Number(q.usage) || 0, limit: Number.isFinite(lim) && lim > 0 ? lim : null };
    GD_QUOTA.set(owner, { at: Date.now(), v });
    return v;
  } catch (_) { return c ? c.v : null; }
}
/* 在用户云盘里找已有的同名「文件库」文件夹（drive.file 权限下只看得到本站自己建的）。重新连接时复用它，不再每次新建一个 */
async function gdFindFolder(token, name) {
  try {
    const q = "mimeType='application/vnd.google-apps.folder' and trashed=false and name='" + String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
    const r = await D.http.get('https://www.googleapis.com/drive/v3/files', { params: { q, fields: 'files(id,createdTime)', orderBy: 'createdTime', pageSize: 10, spaces: 'drive' }, headers: gdAuth(token), timeout: 20000 });
    const f = r.data && r.data.files && r.data.files[0];
    return f ? f.id : '';
  } catch (_) { return ''; }
}
async function gdFolderFor(token, name) { return (await gdFindFolder(token, name)) || gdMakeFolder(token, name); }
const GD_RECOVERED = new Set();   // 本次服务运行期间已经和云盘对过一遍的账号
/* 重新连接 / 升级后第一次同步：把云盘里本站建的文件和文件库记录对一遍。
 * ① 云盘里有、库里没有记录的（以前断开时记录被清掉了）→ 补回记录；② 库里记着云盘 id、但云盘里已经没有、本地还有本体的 → 清掉 id，重新传。只增补，不删记录、不动云盘里的文件 */
async function gdRecover(p, owner, token) {
  const { files, complete } = await gdListAll(token);
  const inDrive = new Set(files.map((f) => f.id));
  const [rows] = await p.query(`SELECT id,name,gd_id FROM ${T.files} WHERE owner_key=? AND gd_id<>''`, [owner]);
  const [tbs] = await p.query(`SELECT gd_id FROM ${T.tomb} WHERE owner_key=?`, [owner]);
  const tomb = new Set(tbs.map((x) => x.gd_id));
  const gone = await goneShas(p, owner);
  const dead = files.filter((f) => gone.has(String(f.sha256Checksum || '').toLowerCase())).map((f) => f.id);
  if (dead.length) { await addTombs(p, owner, dead, true); dead.forEach((id) => tomb.add(id)); }
  let reset = 0, restored = 0, linked = 0;
  if (complete) {
    const lost = rows.filter((r) => !inDrive.has(r.gd_id) && fs.existsSync(filePathOf(owner, r.id, r.name))).map((r) => r.id);
    for (let i = 0; i < lost.length; i += 500) {
      const part = lost.slice(i, i + 500);
      await p.query(`UPDATE ${T.files} SET gd_id='' WHERE owner_key=? AND id IN (${part.map(() => '?').join(',')})`, [owner].concat(part)); reset += part.length;
    }
  }
  const known = new Set(rows.map((r) => r.gd_id));
  const [pend] = await p.query(`SELECT id,name,size,sha FROM ${T.files} WHERE owner_key=? AND gd_id=''`, [owner]);
  const used = new Set();
  for (const f of files) {
    if (tomb.has(f.id)) continue;   // 墓碑：本站已经删了，不能当成新文件补回来
    if (known.has(f.id) || /^application\/vnd\.google-apps\./.test(String(f.mimeType || ''))) continue;
    const size = Number(f.size) || 0; if (!size) continue;
    const name = cleanName(f.name), sha = /^[0-9a-f]{64}$/i.test(String(f.sha256Checksum || '')) ? String(f.sha256Checksum).toLowerCase() : '';
    if (sha) {   // 对账途中用户刚删掉的：写记录前再查一次
      const [g] = await p.query(`SELECT sha FROM ${T.gone} WHERE owner_key=? AND sha=?`, [owner, sha]);
      if (g.length) { await addTombs(p, owner, [f.id], true); tomb.add(f.id); continue; }
    }
    const cand = pend.find((r) => !used.has(r.id) && (sha ? r.sha === sha : (r.name === name && Number(r.size) === size)));
    try {
      if (cand) {   // 本站这边还留着同一份文件（只是没记云盘 id）：直接接上，不重复建记录
        used.add(cand.id);
        await p.query(`UPDATE ${T.files} SET gd_id=? WHERE id=? AND owner_key=?`, [f.id, cand.id, owner]); linked++;
      } else {
        const t = Date.parse(f.createdTime) || Date.now();
        await p.query(`INSERT INTO ${T.files} (id,owner_key,kind,name,mime,size,sha,source,created_at,tier,tier_at,gd_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [crypto.randomBytes(12).toString('hex'), owner, kindOf(name), name, String(f.mimeType || MIME_BY_EXT[extOf(name)] || '').slice(0, 100), size,
           sha || crypto.createHash('sha256').update('gdrive:' + f.id).digest('hex'), 'drive', t, 'page', Date.now(), f.id]); restored++;
      }
    } catch (e) { if (!(e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062))) throw e; }
  }
  const stale = Array.from(tomb).filter((id) => inDrive.has(id));   // 删过、但云盘里还在的：再删一次
  if (stale.length) await gdTrashMany(p, owner, stale).catch(() => {});
  GD_QUOTA.delete(owner);
  if (restored || linked || reset) D.log('[文件库] 云盘对账：补回 ' + restored + ' 条记录、接上 ' + linked + ' 个、重传 ' + reset + ' 个（账号 ' + String(owner).slice(0, 6) + '…）');
  return { restored, linked, reset, total: files.length };
}
async function gdMakeFolder(token, name) {
  const r = await D.http.post('https://www.googleapis.com/drive/v3/files?fields=id', { name, mimeType: 'application/vnd.google-apps.folder' }, { headers: gdAuth(token), timeout: 20000 });
  return r.data.id;
}
/* 要「重新传一遍」时，只重置服务器本地还留着本体的文件的云盘 id。
 * 云盘唯一存储模式下，本地没有本体的文件只存在于云盘里：绝不能清掉它的 gd_id（清了就既传不上去、也读不出来，对账还会把记录删掉） */
async function gdResetLocalOnes(p, owner) {
  const [rows] = await p.query(`SELECT id,name FROM ${T.files} WHERE owner_key=? AND gd_id<>''`, [owner]);
  const ids = rows.filter((r) => { try { return fs.existsSync(filePathOf(owner, r.id, r.name)); } catch (_) { return false; } }).map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    await p.query(`UPDATE ${T.files} SET gd_id='' WHERE owner_key=? AND id IN (${part.map(() => '?').join(',')})`, [owner].concat(part));
  }
  return ids.length;
}
async function gdEnsureFolder(p, token, conn) {
  if (conn.folder_id) {
    try {
      const r = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(conn.folder_id) + '?fields=id,trashed', { headers: gdAuth(token), timeout: 20000 });
      if (r.data && !r.data.trashed) return conn.folder_id;
    } catch (e) { if (!(e && e.response && e.response.status === 404)) throw e; }
  }
  const id = await gdFolderFor(token, conn.folder_name);   // 文件夹被删了 / 还没建：先找同名的，没有才新建，并让所有文件重新同步
  await p.query(`UPDATE ${T.gd} SET folder_id=? WHERE owner_key=?`, [id, conn.owner_key]);
  await gdResetLocalOnes(p, conn.owner_key);   // 只重传本地还有本体的；只存在云盘里的不动
  return id;
}
async function gdUploadOne(token, folderId, owner, f) {
  const fp = filePathOf(owner, f.id, f.name), st = fs.statSync(fp);
  const mime = String(f.mime || MIME_BY_EXT[extOf(f.name)] || 'application/octet-stream').split(';')[0];
  const init = await D.http.post('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size', { name: f.name, parents: [folderId] },
    { headers: Object.assign(gdAuth(token), { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(st.size) }), timeout: 30000 });
  const loc = init.headers && init.headers.location;
  if (!loc) throw new Error('谷歌没有返回上传地址');
  const CHUNK = 8 * MB;   // 谷歌要求分片是 256KB 的倍数
  let offset = 0, data = null, fails = 0;
  const fh = await fs.promises.open(fp, 'r');
  try {
    while (offset < st.size) {
      const end = Math.min(st.size - 1, offset + CHUNK - 1), len = end - offset + 1;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, offset);
      try {
        const up = await D.http.put(loc, buf, { headers: { 'Content-Type': mime, 'Content-Length': String(len), 'Content-Range': 'bytes ' + offset + '-' + end + '/' + st.size },
          maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 15 * 60 * 1000, validateStatus: (x) => x === 200 || x === 201 || x === 308 });
        if (up.status === 308) { const m = /bytes=0-(\d+)/.exec(String((up.headers && up.headers.range) || '')); offset = m ? Number(m[1]) + 1 : end + 1; }
        else { data = up.data; offset = st.size; }
        fails = 0;
      } catch (e) {
        const code = e && e.response && e.response.status;
        if (code === 401 || code === 403 || code === 429) throw e;   // 上层处理：401 刷令牌 / 403·429 退避
        if (++fails > 5) throw e;
        // 问谷歌已收到多少，从断点续（此前整份 PUT，断一次 100MB 从头再来）
        try {
          const q = await D.http.put(loc, Buffer.alloc(0), { headers: { 'Content-Length': '0', 'Content-Range': 'bytes */' + st.size }, timeout: 30000, validateStatus: (x) => x === 200 || x === 201 || x === 308 });
          if (q.status === 308) { const m = /bytes=0-(\d+)/.exec(String((q.headers && q.headers.range) || '')); if (m) offset = Number(m[1]) + 1; }
          else { data = q.data; offset = st.size; }
        } catch (qe) {
          const qc = qe && qe.response && qe.response.status;
          if (qc === 401 || qc === 403 || qc === 429) throw qe;
          await new Promise((r) => setTimeout(r, fails * 2000));
        }
      }
    }
  } finally { await fh.close().catch(() => {}); }
  return { id: data && data.id, size: Number(data && data.size), local: st.size };
}
/* 把「只在云盘里、服务器本地没有本体」的文件取回服务器本地。
 * 关闭云盘唯一存储（WENJIAN_DRIVE_ONLY=0）后，服务器本地是主存储、云盘只做备份，这里负责把旧版只存云盘的文件搬回来。
 * 逐个流式写临时文件，大小对得上才改名；每次最多取 limit 个，没取完的下一轮同步（每小时一次 / 手动「同步」）继续。 */
async function gdPullBackMissing(p, owner, token, limit) {
  const [rows] = await p.query(`SELECT id,name,size,gd_id FROM ${T.files} WHERE owner_key=? AND gd_id<>'' ORDER BY created_at DESC LIMIT 3000`, [owner]);
  let n = 0, fail = 0, gone = 0;
  for (const f of rows) {
    if (n >= limit || fail >= 5) break;
    const fp = filePathOf(owner, f.id, f.name);
    if (fs.existsSync(fp)) continue;
    const tmp = fp + '.pull-' + crypto.randomBytes(4).toString('hex');
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const r = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(f.gd_id) + '?alt=media',
        { headers: gdAuth(token), responseType: 'stream', maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 0 });
      await new Promise((resolve, reject) => { const w = fs.createWriteStream(tmp); r.data.pipe(w); r.data.on('error', reject); w.on('finish', resolve); w.on('error', reject); });
      const got = fs.statSync(tmp).size, want = Number(f.size) || 0;
      if (want && got !== want) throw new Error('大小不一致 ' + got + '/' + want);
      fs.renameSync(tmp, fp); n++;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); }
      const st = e && e.response && e.response.status;
      if (st === 404) { gone++; continue; }   // 云盘里那份已经没了：跳过，不影响其他文件
      fail++;
      if (st === 403 || st === 429) { gdNoteThrottled(owner); break; }
      if (st === 401) { GD_TOK.delete(owner); break; }
    }
  }
  if (n || gone || fail) D.log('[文件库] 从云盘取回本地：成功 ' + n + ' 个、云盘里找不到 ' + gone + ' 个、失败 ' + fail + ' 个（账号 ' + String(owner).slice(0, 6) + '…）');
  return n;
}
/* 把这个账号「当前页面」里还没传过的文件传到云盘 */
async function gdSync(owner) {
  if (!gdOn() || GD_RUNNING.has(owner)) return;
  if (gdBackoffMs(owner) > 0) { gdSchedule(owner, gdBackoffMs(owner) + 1000); return; }
  GD_RUNNING.add(owner);
  try {
    const p = await pool();
    const conn = await gdConn(p, owner);
    if (!conn || conn.broken) return;
    const token = await gdAccess(p, conn);
    if (!GD_RECOVERED.has(owner)) { try { await gdRecover(p, owner, token); GD_RECOVERED.add(owner); } catch (e) { D.log('[文件库] 云盘对账失败：' + gdErr(e)); } }
    const folderId = await gdEnsureFolder(p, token, conn);
    const [rows] = await p.query(`SELECT id,name,mime FROM ${T.files} WHERE owner_key=? AND tier='page' AND gd_id='' ORDER BY created_at ASC LIMIT 200`, [owner]);
    let lastErr = '', ok = 0, throttled = false;
    for (const f of rows) {
      try {
        const up = await gdUploadOne(token, folderId, owner, f);
        if (up && up.id) {
          const [ur] = await p.query(`UPDATE ${T.files} SET gd_id=? WHERE id=? AND owner_key=?`, [up.id, f.id, owner]);
          if (!ur.affectedRows) {   // 上传的时候用户把这个文件删了：刚传上去的那份也移走，不然对账会把它当成新文件补回来
            await addTombs(p, owner, [up.id]); await gdTrashMany(p, owner, [up.id]).catch(() => {});
            continue;
          }
          ok++;
          if (dropLocal() && up.size === up.local) { try { fs.unlinkSync(filePathOf(owner, f.id, f.name)); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); } }   // 云盘唯一存储：谷歌返回的大小和本地一致才删本地
        }
      } catch (e) {
        lastErr = '「' + f.name + '」没传上去：' + gdErr(e);
        if (e && e.response && (e.response.status === 401 || e.response.status === 403) && /quota|limit|storage/i.test(JSON.stringify(e.response.data || ''))) { lastErr = '谷歌云盘空间不够了'; throttled = true; gdNoteThrottled(owner); break; }
        if (e && e.response && (e.response.status === 403 || e.response.status === 429)) { throttled = true; gdNoteThrottled(owner); break; }
        if (e && e.response && e.response.status === 401) { GD_TOK.delete(owner); break; }
      }
    }
    if (!dropLocal()) { try { await gdPullBackMissing(p, owner, token, 100); } catch (e) { D.log('[文件库] 从云盘取回本地出错：' + gdErr(e)); } }   // 本地为主：把旧版只存云盘的文件搬回服务器
    if (!throttled && !lastErr) GD_BACKOFF.delete(String(owner));
    await p.query(`UPDATE ${T.gd} SET err=? WHERE owner_key=?`, [lastErr.slice(0, 250), owner]);
    GD_QUOTA.delete(owner);   // 刚传了文件，下次重新查云盘用量
    if (ok) D.log('[文件库] 同步到谷歌云盘：' + ok + ' 个（账号 ' + String(owner).slice(0, 6) + '…）');
  } catch (e) { D.log('[文件库] 谷歌云盘同步出错：' + (e && e.message)); }
  finally { GD_RUNNING.delete(owner); }
}
function gdSchedule(owner, delay) {
  if (!gdOn() || !owner || GD_TIMERS.has(owner)) return;
  const wait = Math.max(delay == null ? 3000 : delay, gdBackoffMs(owner) ? gdBackoffMs(owner) + 1000 : 0);
  const t = setTimeout(() => { GD_TIMERS.delete(owner); gdSync(owner).catch(() => {}); }, wait);
  if (t.unref) t.unref();
  GD_TIMERS.set(owner, t);
}
async function gdSweep() {   // 每小时兜底：把所有已连接账号没传完的（上次失败的）再试一遍；没移走的墓碑也再移一次
  if (!gdOn()) return;
  const p = await pool();
  const [tb] = await p.query(`SELECT owner_key, gd_id FROM ${T.tomb} LIMIT 500`);
  const byOwner = {}; tb.forEach((r) => { (byOwner[r.owner_key] = byOwner[r.owner_key] || []).push(r.gd_id); });
  for (const o of Object.keys(byOwner)) await gdTrashMany(p, o, byOwner[o]).catch(() => {});
  const [rows] = await p.query(`SELECT owner_key FROM ${T.gd} WHERE broken=0`);
  rows.forEach((r, i) => gdSchedule(String(r.owner_key), 2000 + i * 1500));
}
async function gdStatus(owner) {
  const p = await pool();
  const conn = await gdConn(p, owner);
  const out = { configured: gdOn(), connected: false };
  if (!conn) return out;
  if (!conn.broken && !GD_RECOVERED.has(owner) && !GD_RUNNING.has(owner)) gdSchedule(owner, 300);   // 还没和云盘对过账：先对一遍，丢了记录的会自动补回
  const [[c]] = await p.query(`SELECT COALESCE(SUM(gd_id<>''),0) AS synced, COALESCE(SUM(gd_id=''),0) AS pending FROM ${T.files} WHERE owner_key=? AND tier='page'`, [owner]);
  return Object.assign(out, { connected: !conn.broken, broken: !!conn.broken, appdata: !!conn.appdata, relogin: !!conn.appdata && !/^email_/.test(String(owner)), email: conn.email, folder: conn.folder_name, synced: Number(c.synced) || 0, pending: Number(c.pending) || 0, running: GD_RUNNING.has(owner), error: conn.err || '' });
}
function gdPage(res, ok, msg) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>谷歌云盘</title>' +
    '<body style="font:16px/1.7 -apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#faf8fd;color:#222"><div style="text-align:center;padding:24px"><div style="font-size:42px">' + (ok ? '✅' : '⚠️') + '</div><p>' + htmlEsc(msg) + '</p><a href="/#gdrive=' + (ok ? 'ok' : 'err') + '" style="color:#a64fd6">返回</a></div>' +
    (ok ? '<script>setTimeout(function(){location.replace("/#gdrive=ok")},1200)</script>' : '') + '</body>');
}
async function gdCallback(req, res, owner, u) {
  try {
    if (!gdOn()) return gdPage(res, false, '站长还没有开通谷歌云盘功能');
    if (u.searchParams.get('error')) return gdPage(res, false, '你取消了授权，没有连接云盘');
    const st = gdVerify(u.searchParams.get('state'));
    if (!st || st.o !== owner) return gdPage(res, false, '授权已过期或不是同一个账号，请回到文件页重新点「连接」');
    const code = String(u.searchParams.get('code') || '');
    if (!code) return gdPage(res, false, '没有收到谷歌的授权码');
    let tk;
    try {
      tk = (await D.http.post('https://oauth2.googleapis.com/token', new URLSearchParams({ code, client_id: D.gdClientId, client_secret: D.gdClientSecret, redirect_uri: gdRedirect(req), grant_type: 'authorization_code' }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 })).data;
    } catch (e) { return gdPage(res, false, '换取授权失败：' + gdErr(e)); }
    if (!tk.refresh_token) return gdPage(res, false, '谷歌没有给出长期授权。请到谷歌账号「第三方应用和服务」里移除本站后再连接一次');
    if (!/drive\.file/.test(String(tk.scope || ''))) return gdPage(res, false, '授权时没有勾选云盘权限，请重新连接并勾选');
    const hasAppdata = /drive\.appdata/.test(String(tk.scope || '')) ? 1 : 0;
    let email = '';
    try { const pl = JSON.parse(Buffer.from(String(tk.id_token || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); email = String(pl.email || ''); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
    const p = await pool();
    const folderName = gdFolderName(st.f);
    let folderId = '';
    try { folderId = await gdFolderFor(tk.access_token, folderName); } catch (e) { return gdPage(res, false, '在你的云盘里建文件夹失败：' + gdErr(e)); }
    await p.query(`INSERT INTO ${T.gd} (owner_key,email,refresh_token,folder_name,folder_id,err,broken,connected_at,appdata) VALUES (?,?,?,?,?,'',0,?,?)
      ON DUPLICATE KEY UPDATE email=VALUES(email), refresh_token=VALUES(refresh_token), folder_name=VALUES(folder_name), folder_id=VALUES(folder_id), err='', broken=0, connected_at=VALUES(connected_at), appdata=VALUES(appdata)`,
      [owner, email.slice(0, 190), gdEnc(tk.refresh_token), folderName, folderId, Date.now(), hasAppdata]);
    if (hasAppdata && D.onGdConnected) { try { await D.onGdConnected(owner); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ } }
    GD_RECOVERED.delete(owner);   // 同步前先和云盘对账：补回记录、校验云盘 id（取代原来的「全部重传」）
    GD_TOK.set(owner, { t: tk.access_token, exp: Date.now() + (Number(tk.expires_in) || 3000) * 1000 });
    gdSchedule(owner, 500);
    return gdPage(res, true, '已连接' + (email ? '（' + email + '）' : '') + '，正在把「当前页面」的文件同步到云盘里的「' + folderName + '」文件夹');
  } catch (e) { return gdPage(res, false, '出错了：' + ((e && e.message) || e)); }
}

/* ---------- 给登录和聊天记录存储用的接口 ---------- */
/* 登录时一次授权：谷歌登录弹窗直接拿到 code，换来的令牌在这里存下并建好「文件库」文件夹，不用再去文件页点连接 */
async function gdConnectFromTokens(owner, tk, email) {
  owner = String(owner);
  if (!gdOn()) throw bad('站长还没有开通谷歌云盘功能', 503);
  const scope = String(tk.scope || '');
  if (!/drive\.file/.test(scope) || !/drive\.appdata/.test(scope)) throw bad('登录时需要勾选「谷歌云盘」权限（用来保存你的聊天记录和文件），请重新登录并勾选', 403);
  const p = await pool();
  const old = await gdConn(p, owner);
  if (!tk.refresh_token && (!old || old.broken)) throw bad('谷歌没有给出长期授权，请重新登录', 400);
  if (tk.refresh_token) {
    if (old) {
      await p.query(`UPDATE ${T.gd} SET email=?, refresh_token=?, err='', broken=0, connected_at=?, appdata=1 WHERE owner_key=?`, [String(email || '').slice(0, 190), gdEnc(tk.refresh_token), Date.now(), owner]);
    } else {
      const folderName = gdFolderName('');
      const folderId = await gdFolderFor(tk.access_token, folderName);
      await p.query(`INSERT INTO ${T.gd} (owner_key,email,refresh_token,folder_name,folder_id,err,broken,connected_at,appdata) VALUES (?,?,?,?,?,'',0,?,1)`, [owner, String(email || '').slice(0, 190), gdEnc(tk.refresh_token), folderName, folderId, Date.now()]);
    }
  } else {
    await p.query(`UPDATE ${T.gd} SET appdata=1, broken=0, err='' WHERE owner_key=?`, [owner]);
  }
  GD_RECOVERED.delete(owner);
  GD_TOK.set(owner, { t: tk.access_token, exp: Date.now() + (Number(tk.expires_in) || 3000) * 1000 });
  gdSchedule(owner, 800);
}
/* 这个账号的云盘状态：on=聊天记录放云盘模式；broken=授权失效 */
async function gdInfo(owner) {
  if (!gdOn()) return { on: false, broken: false };
  const p = await pool();
  const c = await gdConn(p, String(owner));
  return c ? { on: !!c.appdata, broken: !!c.broken, email: c.email } : { on: false, broken: false };
}
async function gdAccessToken(owner, force) {
  if (force) GD_TOK.delete(String(owner));
  const p = await pool();
  const conn = await gdConn(p, String(owner));
  if (!conn) throw bad('还没有授权谷歌云盘，请重新登录并勾选云盘权限', 401);
  if (conn.broken) throw bad('谷歌云盘授权已失效，请重新登录授权', 401);
  return gdAccess(p, conn);
}
/* 注销账号：收回令牌 */
async function gdForget(owner) {
  try {
    const p = await pool(); const conn = await gdConn(p, String(owner));
    if (!conn) return;
    try { await D.http.post('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(gdDec(conn.refresh_token)), null, { timeout: 10000 }); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
    await p.query(`DELETE FROM ${T.gd} WHERE owner_key=?`, [String(owner)]);
    GD_TOK.delete(String(owner));
  } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.query', __e); }
}

/* 注销账号：删掉这个账号在文件库里的全部记录和服务器上的文件本体。
 * 云盘里的文件不动（那是用户自己的云盘、自己的数据，只收回授权，见 gdForget） */
async function purgeOwner(owner) {
  owner = String(owner || '');
  if (!owner) return 0;
  const p = await pool();
  const tm = GD_TIMERS.get(owner); if (tm) { clearTimeout(tm); GD_TIMERS.delete(owner); }
  let n = 0;
  for (let guard = 0; guard < 200; guard++) {
    const [rows] = await p.query(`SELECT id,name FROM ${T.files} WHERE owner_key=? LIMIT 500`, [owner]);
    if (!rows.length) break;
    n += await removeRows(p, owner, rows, { keepDrive: true });
  }
  await p.query(`DELETE FROM ${T.gone} WHERE owner_key=?`, [owner]);
  await p.query(`DELETE FROM ${T.tomb} WHERE owner_key=?`, [owner]);
  try { fs.rmSync(ownerDir(owner), { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.rmSync', __e); }   // 目录里剩下的孤儿文件一起清掉
  GD_QUOTA.delete(owner);
  if (n) D.log('[文件库] 注销账号：清掉 ' + n + ' 个文件记录（账号 ' + owner.slice(0, 6) + '…）');
  return n;
}


/* ---------- 文件预览（聊天里的文件卡片点「查看」）：文本 / 代码 / 表格直接给文字，zip 给内部文件列表 ---------- */
const PEEK_TEXT_MAX = 256 * 1024;
const PEEK_TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'mdx', 'mdtxt', 'mdown', 'adoc', 'diff', 'patch', 'ipynb', 'json', 'jsonl', 'csv', 'tsv', 'log', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'py', 'java', 'kt', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'sh', 'bat', 'ps1', 'sql', 'css', 'scss', 'less', 'html', 'htm', 'svg', 'srt', 'vtt', 'tex', 'rst', 'gradle', 'lock']);
function decodeText(buf) {
  let s = buf.toString('utf8');
  if (s.indexOf('\uFFFD') >= 0 && (s.match(/\uFFFD/g) || []).length > 3) { try { s = new TextDecoder('gbk').decode(buf); } catch (_) { /* 没有 gbk 解码器就保留 utf8 */ } }
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
function decodeZipName(buf, utf8Flag) {
  if (utf8Flag) return buf.toString('utf8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (_) { /* 不是 utf8 */ }
  try { return new TextDecoder('gbk').decode(buf); } catch (_) { return buf.toString('latin1'); }
}
/* 只读 zip 的「中央目录」（文件末尾），不解压、不进内存整个文件；zip64 / 损坏返回 null */
function zipList(fp, maxEntries) {
  const fd = fs.openSync(fp, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) return null;
    const tailLen = Math.min(size, 65557), tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) return null;
    const total = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff || cdSize > 32 * 1024 * 1024 || cdOff + cdSize > size) return null;
    const cd = Buffer.alloc(cdSize); fs.readSync(fd, cd, 0, cdSize, cdOff);
    const entries = []; let pos = 0, encrypted = false;
    while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
      const flags = cd.readUInt16LE(pos + 8), cs = cd.readUInt32LE(pos + 20), us = cd.readUInt32LE(pos + 24);
      const nl = cd.readUInt16LE(pos + 28), xl = cd.readUInt16LE(pos + 30), cl = cd.readUInt16LE(pos + 32);
      const name = decodeZipName(cd.subarray(pos + 46, pos + 46 + nl), !!(flags & 0x800));
      if (flags & 1) encrypted = true;
      if (entries.length < maxEntries) entries.push({ n: name, s: us, c: cs, d: name.endsWith('/') ? 1 : 0 });
      pos += 46 + nl + xl + cl;
    }
    return { total, entries, encrypted };
  } finally { fs.closeSync(fd); }
}
async function peekFile(owner, id) {
  const p = await pool();
  const [r] = await p.query(`SELECT id,kind,name,size FROM ${T.files} WHERE id=? AND owner_key=?`, [String(id || ''), String(owner)]);
  if (!r.length) return { error: '文件不存在', code: 404 };
  const f = r[0], fp = filePathOf(owner, f.id, f.name), ext = extOf(f.name);
  let st; try { st = fs.statSync(fp); } catch (_) { st = null; }
  const base = { name: f.name, size: Number(f.size) || (st ? st.size : 0), kind: f.kind, ext };
  if (!st) return Object.assign(base, { mode: 'none', note: '这个文件只在云端备份里，暂时不能在这里预览，请点下载。' });
  if (f.kind === 'zip' && ext === 'zip') {
    let z = null; try { z = zipList(fp, 3000); } catch (_) { z = null; }
    if (!z) return Object.assign(base, { mode: 'none', note: '没能读取这个压缩包的目录（可能是超大 zip64 或已损坏），请直接下载。' });
    return Object.assign(base, { mode: 'zip', total: z.total, shown: z.entries.length, encrypted: z.encrypted, entries: z.entries });
  }
  if (f.kind === 'zip' || f.kind === 'apk') return Object.assign(base, { mode: 'none', note: (ext === 'apk' ? 'APK 安装包' : ext.toUpperCase() + ' 压缩包') + '不能在线看内部结构，请下载后查看。' });
  if (f.kind === 'image' || f.kind === 'video') return Object.assign(base, { mode: 'media' });
  // 文本：已知文本扩展名，或没有扩展名 / 未知扩展名但内容看起来是文本（开头 4KB 没有 NUL 字节）
  const fd = fs.openSync(fp, 'r');
  try {
    const n = Math.min(st.size, PEEK_TEXT_MAX), buf = Buffer.alloc(n);
    if (n) fs.readSync(fd, buf, 0, n, 0);
    const head = buf.subarray(0, Math.min(n, 4096));
    if (!PEEK_TEXT_EXTS.has(ext) && head.indexOf(0) >= 0) return Object.assign(base, { mode: 'none', note: '这是二进制文件，不能直接看文字，请下载。' });
    if (PEEK_TEXT_EXTS.has(ext) && head.indexOf(0) >= 0) return Object.assign(base, { mode: 'none', note: '文件里有二进制内容，不能直接看文字，请下载。' });
    return Object.assign(base, { mode: 'text', text: decodeText(buf), truncated: st.size > PEEK_TEXT_MAX, lines: undefined });
  } finally { fs.closeSync(fd); }
}

/* ---------- 接口 ---------- */
async function handle(req, res, sess) {
  const owner = String(sess.sub);
  const u = new URL(req.url, 'http://x'), route = u.pathname.replace(/^\/api\/wenjian/, '') || '/';
  const send = (obj, code) => { res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

  if (route === '/gdrive/status' && req.method === 'GET') return send(await gdStatus(owner));
  if (route === '/gdrive/callback' && req.method === 'GET') return gdCallback(req, res, owner, u);
  if (route === '/gdrive/start' && req.method === 'POST') {
    if (!gdOn()) throw bad('站长还没有开通谷歌云盘功能（config.json 需要 GOOGLE_CLIENT_ID 和 GOOGLE_CLIENT_SECRET）', 503);
    const body = await D.readBody(req);
    const state = gdSign({ o: owner, f: gdFolderName(body && body.folder), e: Date.now() + 10 * 60 * 1000, n: crypto.randomBytes(6).toString('hex') });
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: D.gdClientId, redirect_uri: gdRedirect(req), response_type: 'code', scope: GD_SCOPE, access_type: 'offline', prompt: 'consent select_account', state }).toString();
    return send({ ok: true, url });
  }
  if (route === '/gdrive/sync' && req.method === 'POST') { GD_RECOVERED.delete(owner); GD_BACKOFF.delete(owner); gdSchedule(owner, 100); return send({ ok: true }); }   // 用户手动点同步：不等退避，立刻试   // 手动同步 = 先和云盘对账一遍
  if (route === '/gdrive/disconnect' && req.method === 'POST') {
    const p = await pool();
    const conn = await gdConn(p, owner);
    const relogin = !!(conn && conn.appdata) && !/^email_/.test(owner);
    if (conn) {
      if (conn.appdata && D.beforeGdDisconnect) { try { await D.beforeGdDisconnect(owner); } catch (e) { throw bad('断开前把聊天记录取回本站失败：' + ((e && e.message) || e) + '。没有断开，请稍后再试', 502); } }   // 聊天记录在云盘里：先取回本站，免得断开后读不到
      try { await D.http.post('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(gdDec(conn.refresh_token)), null, { timeout: 10000 }); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
      await p.query(`DELETE FROM ${T.gd} WHERE owner_key=?`, [owner]);
      // 文件记录和云盘 id 都原样保留：只存在云盘里的文件，断开期间列表里照常显示（点开会提示「重新连接后查看」），
      // 重新连接后自动对账、立刻恢复。以前这里会把这些记录删光，重连后列表就是空的
      const tm = GD_TIMERS.get(owner); if (tm) { clearTimeout(tm); GD_TIMERS.delete(owner); }
      GD_TOK.delete(owner); GD_QUOTA.delete(owner); GD_RECOVERED.delete(owner); GD_BACKOFF.delete(owner);
    }
    return send({ ok: true, relogin });
  }

  if (req.method === 'GET' && route === '/list') {
    const p = await pool();
    const [[rows], pg, st] = await Promise.all([
      p.query(`SELECT id,kind,name,size,source,created_at,tier,tier_at,sort_pos,(gd_id<>'') AS gd FROM ${T.files} WHERE owner_key=? ORDER BY created_at DESC${Number.isFinite(LIST_MAX) ? ' LIMIT ' + LIST_MAX : ''}`, [owner]),
      usage(p, owner, 'page'), usage(p, owner, 'stash')]);
    let drive = null;   // 连了云盘：前端显示用户自己云盘的容量，不显示站长设的 100MB
    if (gdOn()) {   // 云盘容量：只用缓存，缺失/过期都后台刷新，列表永不等谷歌（2026-12-14：重启后首开曾等满 2.5 秒）
      try {
        const c = GD_QUOTA.get(String(owner));
        if (c && c.v) drive = { used: c.v.used, limit: c.v.limit };
        if (!c || Date.now() - c.at >= 60000) gdQuota(owner).catch(() => {});
      } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
    }
    return send({
      stats: { count: pg.count, bytes: pg.bytes, drive, quota: (drive || D.isDevSub(owner)) ? null : quotaBytes(), stash: { count: st.count, bytes: st.bytes, cap: stashCap(), days: Math.round(stashMs() / DAY) } },
      items: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, size: Number(r.size), source: r.source, t: Number(r.created_at), tier: r.tier === 'stash' ? 'stash' : 'page', at: Number(r.tier_at) || 0, pos: Number(r.sort_pos) || 0, gd: !!Number(r.gd), dur: r.kind === 'video' ? posterDur(r.id) : 0, meta: r.kind === 'video' ? metaOf(r.id) : null })),
      now: Date.now(),
    });
  }

  if (req.method === 'GET' && route === '/peek') {
    const r = await peekFile(owner, u.searchParams.get('id'));
    return send(r.error ? { error: r.error } : Object.assign({ ok: true }, r), r.code || 200);
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && route === '/file') {
    const p = await pool();
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE id=? AND owner_key=?`, [String(u.searchParams.get('id') || ''), owner]);
    if (!r.length) { res.writeHead(404); return res.end(); }
    const f = r[0], fp = filePathOf(owner, f.id, f.name);
    let st; try { st = fs.statSync(fp); } catch (_) { st = null; }
    if (!st && !f.gd_id) { res.writeHead(404); return res.end(); }   // 本地没有但云盘有（旧版只存云盘的文件）：照样从云盘转发，不受 WENJIAN_DRIVE_ONLY 影响
    const ext = extOf(f.name), asDl = u.searchParams.get('dl') === '1';
    const inlineMime = MIME_BY_EXT[ext];
    const cd = (asDl || !inlineMime ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(f.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());   // 文件名里有 ' ( ) * 时 encodeURIComponent 不转义，会让下载文件名错乱
    const hdr = {
      'Content-Type': asDl || !inlineMime ? 'application/octet-stream' : inlineMime,
      'Content-Disposition': cd, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': fileCacheControl(f.kind),
      ETag: '"' + f.id + '-' + (st ? st.size : Number(f.size) || 0) + '"',
      // 网页是 AI 写的、不可信：沙箱里跑（没有 allow-same-origin = 拿不到本站登录态，也调不了本站接口）
      'Content-Security-Policy': f.kind === 'html' ? 'sandbox allow-scripts allow-popups allow-forms allow-modals' : "default-src 'none'; sandbox",
    };
    if (st && req.method === 'GET' && f.kind === 'video' && u.searchParams.get('play') === '1' && !asDl) {   // 三档：q=l/m/s（sm=s兼容）；档未就绪给已有最高档，都没有给原文件
      const q0 = u.searchParams.get('q') || 'l';
      const q = q0 === 'sm' ? 's' : (TIERS[q0] ? q0 : 'l');
      const ready = ensureTiers(f.id, fp);
      const pp2 = ready[q] || ready.l || ready.m || ready.s;   // M/S 存量仅应急请求时给，不再新生成
      if (pp2) { const ps2 = fs.statSync(pp2); return sendFileRanged(req, res, pp2, ps2.size, Object.assign({}, hdr, { 'Content-Type': 'video/mp4' })); }
    }
    if (st && req.method === 'GET' && f.kind === 'video' && u.searchParams.get('poster') === '1' && !asDl) {   // 视频封面：服务器抽帧小图，长缓存
      ensureTiers(f.id, fp);   // 列表刷封面时顺带备三档（存量视频也覆盖）
      const pp = await makePoster(f.id, fp);
      if (pp) { try { const ps = fs.statSync(pp); return sendFileRanged(req, res, pp, ps.size, Object.assign({}, hdr, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' })); } catch (_) { /* 回退原文件 */ } }
      res.writeHead(404); return res.end();   // 封面生成不了就 404，前端显示占位，绝不回退成下载整个视频
    }
    if (st && req.method === 'GET' && f.kind === 'image' && (u.searchParams.get('thumb') === '1' || u.searchParams.get('view') === '1') && !asDl) {   // thumb=列表小图 view=查看版1080px；生成不了回退原图
      const tp = await makeThumb(f.id, fp, u.searchParams.get('view') === '1');
      if (tp) { try { const ts = fs.statSync(tp); return sendFileRanged(req, res, tp, ts.size, Object.assign({}, hdr, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' })); } catch (_) { /* 回退原图 */ } }
    }
    // HTML 必须每次回源重写媒体签名。这个分支同时覆盖本地文件和只在 Google Drive 的存量文件；
    // 不响应 HTML 的 If-None-Match=304，否则浏览器会继续复用已过期签名的旧文档。
    if (f.kind === 'html' && req.method === 'GET' && !asDl) {
      try {
        // HTML 存档可达 MAX_ARCHIVE；不能只处理 8MB 以下，否则大文件会落入原始流式/云盘转发，绕过换签。
        const htmlCap = Math.max(MAX_ARCHIVE, Number(f.size) || 0, st ? st.size : 0);
        const raw = st ? fs.readFileSync(fp) : await aiLoadBuf(p, owner, f, htmlCap);
        let html = raw.toString('utf8');
        if (D.signMediaHtml) html = D.signMediaHtml(html, owner);
        const out = Buffer.from(require('./pinch-inject').injectPinch(html), 'utf8');
        res.writeHead(200, Object.assign({}, hdr, { 'Content-Length': out.length }));
        return res.end(out);
      } catch (e) {
        const code = Number(e && e.statusCode) || 502;
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ error: 'HTML 页面读取或媒体换签失败：' + String((e && e.message) || e).slice(0, 180) }));
      }
    }
    if (!st) return gdServe(req, res, owner, f, hdr);   // 非 HTML 云盘文件：从用户云盘实时转发
    if (canReturnNotModified(f.kind, req) && String(req.headers['if-none-match'] || '') === hdr.ETag) { res.writeHead(304, { ETag: hdr.ETag, 'Cache-Control': hdr['Cache-Control'] }); return res.end(); }
    return sendFileRanged(req, res, fp, st.size, hdr);
  }

  if (req.method === 'POST' && route === '/upload') {
    const name = cleanName(u.searchParams.get('name') || '');
    if (!u.searchParams.get('name')) throw bad('缺少文件名');
    await pool();
    const buf = await readRaw(req, MAX_UPLOAD);
    const r = await put(owner, { name, buf, mime: String(req.headers['content-type'] || '').split(';')[0], source: (u.searchParams.get('src') === 'chat-zip' && u.searchParams.get('tier') === 'stash') ? 'chat-zip' : 'upload', tier: u.searchParams.get('tier') === 'stash' ? 'stash' : 'page' }, MAX_UPLOAD);   // src=chat-zip：聊天里上传的 zip，进缓存（不同步云盘），AI 仍可读
    return send({ ok: true, id: r.id, dup: !!r.dup, promoted: !!r.promoted, tier: r.tier });
  }

  if (req.method === 'POST' && route === '/move') {
    const body = await D.readBody(req);
    const p = await pool();
    const ids = cleanIds(body.ids), to = body.tier === 'stash' ? 'stash' : 'page';
    if (!ids.length) throw bad('没有选中文件');
    const ph = ids.map(() => '?').join(',');
    const [rows] = await p.query(`SELECT id,size,tier FROM ${T.files} WHERE owner_key=? AND id IN (${ph})`, [owner].concat(ids));
    const todo = rows.filter((r) => r.tier !== to);
    if (!todo.length) return send({ ok: true, moved: 0 });
    if (to === 'page') await checkPageRoom(p, owner, todo.reduce((a, r) => a + (Number(r.size) || 0), 0));
    await p.query(`UPDATE ${T.files} SET tier=?, tier_at=?, sort_pos=0 WHERE owner_key=? AND id IN (${todo.map(() => '?').join(',')})`, [to, Date.now(), owner].concat(todo.map((r) => r.id)));
    if (to === 'page') gdSchedule(owner);
    return send({ ok: true, moved: todo.length });
  }

  if (req.method === 'POST' && route === '/order') {
    const body = await D.readBody(req);
    const p = await pool();
    const ids = cleanIds(body.ids);
    if (!ids.length) throw bad('没有要排序的文件');
    const from = Math.min(1000000, Math.max(0, Math.floor(Number(body.from) || 0)));
    const args = [];
    ids.forEach((id, i) => args.push(id, from + i + 1));
    await p.query(`UPDATE ${T.files} SET sort_pos = CASE id ${ids.map(() => 'WHEN ? THEN ?').join(' ')} ELSE sort_pos END WHERE owner_key=? AND id IN (${ids.map(() => '?').join(',')})`, args.concat([owner], ids));
    return send({ ok: true });
  }

  if (req.method === 'POST' && route === '/delete') {
    const body = await D.readBody(req);
    const p = await pool();
    const ids = cleanIds(body.ids != null ? body.ids : body.id);
    if (!ids.length) throw bad('没有选中文件');
    const [rows] = await p.query(`SELECT id,name FROM ${T.files} WHERE owner_key=? AND id IN (${ids.map(() => '?').join(',')})`, [owner].concat(ids));
    if (!rows.length) return send({ ok: true, deleted: 0 });   // 已经不在了（别的设备删过 / 重复点击）：目的已达成，不再报「删除失败」
    const n = await removeRows(p, owner, rows, { permanent: true });
    // 等云盘也删完再回话；超过 25 秒就先回（后台接着删），告诉前端云盘还没删完
    let timer;
    const drive = await Promise.race([gdPurgeDeleted(owner), new Promise((r) => { timer = setTimeout(() => r({ pending: true }), 25000); })]);
    clearTimeout(timer);
    return send({ ok: true, deleted: n, drivePending: drive.pending });
  }

  return send({ error: '接口不存在' }, 404);
}

/* ============================================================
 * 给 AI 读文件库（Agent / 聊天的 file_library_list、file_library_read 工具用）
 * 只读当前账号自己的文件。AI 看得到两类：
 *   ① 「当前页面」那一层（tier='page'）；
 *   ② 「缓存」里 AI 自己产出的文件（tier='stash' 且 source 在 AI_STASH_SOURCES 里：录屏、转码、编译的 APK、浏览器下载……
 *      它们都是 aiSaveFile 存的，一律先进缓存）。
 * v40.8.15 修正：以前只认 ①，AI 刚录好 / 转好 / 下载好的文件进了缓存，它自己却「找不到」（file_library_list 空、
 *   file_library_send / transcode_video 报 missing），于是去翻源码、往 public/ 塞文件、自己起 http.server 绕了 50 多步。
 *   用户自己上传 / 聊天自动归档的缓存文件仍然不开放。
 * 本体在服务器就读本地，只在谷歌云盘里就实时从云盘取（和浏览器预览同一套逻辑），都不落盘。
 * ============================================================ */
const AI_STASH_SOURCES = ['browser', 'chat-zip'];   // aiSaveFile 写入的 source；AI 能读写自己产出的缓存文件，其他来源的缓存不开放
const AI_HTML_STASH_SOURCES = ['agent', 'chat'];   // 聊天 / 任务里 AI 做过的网页（自动归档进缓存）：只开放 html，新任务 / 新对话才能读回来局部修改，不再只能整页重做
const AI_VISIBLE = "(tier='page' OR (tier='stash' AND source IN (" + AI_STASH_SOURCES.map((x) => "'" + x + "'").join(',') + ")) OR (tier='stash' AND kind='html' AND source IN (" + AI_HTML_STASH_SOURCES.map((x) => "'" + x + "'").join(',') + ')))';
const AI_TEXT_EXT = new Set(['txt', 'md', 'json', 'js', 'mjs', 'ts', 'css', 'csv', 'tsv', 'py', 'html', 'htm', 'xml', 'yml', 'yaml', 'log', 'sh', 'java', 'kt', 'gradle', 'properties', 'ini', 'sql', 'svg']);
const AI_IMG_MAX = 6 * MB;          // 图片给模型看：单张上限
const AI_TEXT_MAX = 8 * MB;         // 文本类文件：最多读进内存这么多
const AI_ZIP_MAX = 150 * MB;        // 压缩包 / APK：只读目录和单个条目，上限同自动归档
const AI_VIDEO_MAX = 150 * MB;

async function aiLoadBuf(p, owner, f, cap) {
  const fp = filePathOf(owner, f.id, f.name);
  let st = null; try { st = fs.statSync(fp); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
  if (st) { if (st.size > cap) throw bad('文件太大（' + Math.round(st.size / MB) + 'MB），超过读取上限 ' + Math.round(cap / MB) + 'MB'); return fs.readFileSync(fp); }
  if (!f.gd_id) throw bad('文件本体已经不在服务器上', 404);
  const conn = await gdConn(p, owner);
  if (!conn || conn.broken) throw bad('谷歌云盘还没连接或授权已失效，文件在用户云盘里，重新连接后才能读', 404);
  const token = await gdAccess(p, conn);
  try {
    const r = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(f.gd_id) + '?alt=media',
      { headers: gdAuth(token), responseType: 'arraybuffer', maxContentLength: cap, maxBodyLength: cap, timeout: 90000 });
    return Buffer.from(r.data);
  } catch (e) {
    if (e && e.response && e.response.status === 404) throw bad('这个文件在用户的谷歌云盘里找不到了', 404);
    throw bad('从谷歌云盘读取失败：' + ((e && e.message) || e), 502);
  }
}

// 列表里的时间：服务器本地时间（以前 toISOString 是 UTC，和用户手机上的时间差 8 小时，AI 按时间找文件会找偏）
function localTime(ms) {
  const d = new Date(ms), z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + ' ' + z(d.getHours()) + ':' + z(d.getMinutes());
}

/* 列表：{ kind?: image|video|html|zip|apk|other, q?: 文件名关键词, limit?: 默认 50，最大 200, scope?: 'page' 只看当前页面 } */
async function aiList(owner, o) {
  o = o || {};
  const p = await pool();
  const kind = ['image', 'video', 'html', 'zip', 'apk', 'other'].includes(o.kind) ? o.kind : '';
  const q = String(o.q || '').trim().slice(0, 60);
  const limit = Math.min(200, Math.max(1, parseInt(o.limit, 10) || 50));
  const args = [String(owner)];
  let where = 'owner_key=? AND ' + (o.scope === 'page' ? "tier='page'" : AI_VISIBLE);   // scope:'page' 只看当前页面；默认连同 AI 自己产出的缓存文件一起列
  if (kind) { where += ' AND kind=?'; args.push(kind); }
  if (q) { where += ' AND name LIKE ?'; args.push('%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'); }
  const [[rows], [cnt], [[sc]]] = await Promise.all([
    p.query(`SELECT id,kind,name,size,source,created_at,tier FROM ${T.files} WHERE ${where} ORDER BY created_at DESC LIMIT ${limit}`, args),
    p.query(`SELECT kind, COUNT(*) AS n FROM ${T.files} WHERE owner_key=? AND tier='page' GROUP BY kind`, [String(owner)]),
    p.query(`SELECT COUNT(*) AS n FROM ${T.files} WHERE owner_key=? AND tier='stash' AND source IN (${AI_STASH_SOURCES.map(() => '?').join(',')})`, [String(owner)].concat(AI_STASH_SOURCES))]);
  return {
    totals: cnt.reduce((a, r) => { a[r.kind] = Number(r.n); return a; }, {}),   // 当前页面各类型数量
    stash_ai: Number(sc.n) || 0,   // 缓存里 AI 自己产出的文件数（录屏 / 转码 / 下载等；7 天后自动删）
    shown: rows.length,
    items: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, size: Number(r.size), time: localTime(Number(r.created_at)), where: r.tier === 'stash' ? '缓存' : '当前页面' })),
  };
}

// ---- 压缩包 / APK：不解压到磁盘，直接读中央目录；要看某个条目才单独解压那一个 ----
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw bad('不是有效的 zip / apk（找不到目录）');
  const n = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < n && off + 46 <= buf.length && buf.readUInt32LE(off) === 0x02014b50; k++) {
    const flags = buf.readUInt16LE(off + 8), method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20), usize = buf.readUInt32LE(off + 24);
    const nl = buf.readUInt16LE(off + 28), el = buf.readUInt16LE(off + 30), cl = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nl).toString('utf8');
    out.push({ name, method, csize, usize, lho, dir: name.endsWith('/') });
    off += 46 + nl + el + cl;
  }
  return out;
}
function zipReadEntry(buf, e, cap) {
  if (e.usize > cap) throw bad('这个条目解压后 ' + Math.round(e.usize / 1024) + 'KB，太大，只读前面一部分请用 offset/limit 以外的方式（先列目录挑小文件）');
  const nl = buf.readUInt16LE(e.lho + 26), el = buf.readUInt16LE(e.lho + 28);
  const data = buf.slice(e.lho + 30 + nl + el, e.lho + 30 + nl + el + e.csize);
  if (e.method === 0) return data;
  if (e.method === 8) return require('zlib').inflateRawSync(data, { maxOutputLength: cap });
  throw bad('不支持的压缩方式（' + e.method + '）');
}

const looksText = (b) => { const n = Math.min(b.length, 4096); for (let i = 0; i < n; i++) { if (b[i] === 0) return false; } return true; };

/* 取压缩包里的全部条目（给工作区导入压缩包用：服务器内部提取文本与资源，不经过模型的输出通道）
   o = { id | name }；返回 { name, files: [{ name, text? , data? , binary }] }。单条目上限 3MB，总量上限 12MB，条目数上限 300 */
async function aiZipFiles(owner, o) {
  o = o || {};
  const p = await pool();
  let f = null;
  if (o.id) { const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE id=? AND owner_key=? AND ${AI_VISIBLE}`, [String(o.id), String(owner)]); f = r[0]; }
  else if (o.name) {
    const nm = String(o.name).trim();
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE owner_key=? AND ${AI_VISIBLE} AND (name=? OR name LIKE ?) ORDER BY (name=?) DESC, created_at DESC LIMIT 2`, [String(owner), nm, '%' + nm.replace(/[\\%_]/g, (c) => '\\' + c) + '%', nm]);
    if (r.length > 1 && r[0].name !== nm) throw bad('名字「' + nm + '」匹配到多个文件，请先 file_library_list 拿到 id');
    f = r[0];
  }
  if (!f) throw bad('文件库里没有这个压缩包（只能用「当前页面」和缓存里 AI 自己产出的文件）', 404);
  if (!['zip', 'apk', 'aab', 'jar'].includes(extOf(f.name))) throw bad('「' + f.name + '」不是 zip，没法导入');
  const buf = await aiLoadBuf(p, owner, f, AI_ZIP_MAX);
  const list = zipEntries(buf).filter((x) => !x.dir);
  const maxFiles = Math.max(1, Number(o.maxFiles) || 300);   // 默认 300（APK 导入）；需要时调用方传更大的值
  const countable = list.filter((x) => !/(^|\/)(__MACOSX|\.git|node_modules|build)\//.test(x.name));   // 这些目录本来就会被跳过，不该算进个数
  if (countable.length > maxFiles) throw bad('压缩包里有 ' + countable.length + ' 个文件，超过 ' + maxFiles + ' 个的上限，没法整包导入');
  const files = []; let total = 0;
  for (const e of list) {
    if (/(^|\/)(__MACOSX|\.git|node_modules|build)\//.test(e.name)) continue;
    let data;
    try { data = zipReadEntry(buf, e, 3 * MB); } catch (err) { files.push({ name: e.name, skipped: String((err && err.message) || err).slice(0, 80) }); continue; }
    total += data.length;
    if (total > 12 * MB) throw bad('压缩包解压后超过 12MB，不适合整包导入');
    if (looksText(data)) files.push({ name: e.name, text: data.toString('utf8'), binary: false });
    else files.push({ name: e.name, data, binary: true });
  }
  return { id: f.id, name: f.name, files };
}

/* 读单个文件：o = { id | name, offset?, limit?, entry? }
   返回 { kind, name, size, ... }：图片带 dataUrl（调用方负责交给模型），文本带 text/next，压缩包带 entries，视频带 meta（有 ffmpeg 还带 sheet = 6 帧拼图 dataUrl） */
async function aiRead(owner, o) {
  o = o || {};
  const p = await pool();
  let f = null;
  if (o.id) { const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE id=? AND owner_key=? AND ${AI_VISIBLE}`, [String(o.id), String(owner)]); f = r[0]; }
  else if (o.name) {
    const nm = String(o.name).trim();
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE owner_key=? AND ${AI_VISIBLE} AND (name=? OR name LIKE ?) ORDER BY (name=?) DESC, created_at DESC LIMIT 2`, [String(owner), nm, '%' + nm.replace(/[\\%_]/g, (c) => '\\' + c) + '%', nm]);
    if (r.length > 1 && r[0].name !== nm) throw bad('名字「' + nm + '」匹配到多个文件，请先 file_library_list 拿到 id 再读');
    f = r[0];
  }
  if (!f) throw bad('文件库里没有这个文件（只能读「当前页面」、缓存里 AI 自己产出的文件和 AI 以前做过的网页；用户上传的缓存不开放）。先 file_library_list 看 id', 404);
  const ext = extOf(f.name), size = Number(f.size) || 0;
  const head = { id: f.id, kind: f.kind, name: f.name, size };

  if (f.kind === 'image') {
    const buf = await aiLoadBuf(p, owner, f, AI_IMG_MAX);
    const mime = MIME_BY_EXT[ext] || 'image/png';
    return Object.assign(head, { dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64') });
  }
  if (f.kind === 'video') {
    const fp = filePathOf(owner, f.id, f.name);
    let tmp = '';
    try {
      let src = fp;
      if (!fs.existsSync(fp)) { const buf = await aiLoadBuf(p, owner, f, AI_VIDEO_MAX); tmp = path.join(require('os').tmpdir(), 'wj-ai-' + f.id + '.' + (ext || 'mp4')); fs.writeFileSync(tmp, buf); src = tmp; }
      const cp = require('child_process');
      const pr = cp.spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_name', '-of', 'json', src], { timeout: 15000 });
      if (pr.error || pr.status !== 0) return Object.assign(head, { note: '服务器没装 ffmpeg/ffprobe，只能给出文件信息，看不了视频画面（apt install -y ffmpeg 后即可抽帧）' });
      const info = JSON.parse(String(pr.stdout || '{}'));
      const dur = Number(info.format && info.format.duration) || 0;
      const vs = (info.streams || []).find((x) => x.width) || {};
      const meta = { duration_s: Math.round(dur * 10) / 10, width: vs.width, height: vs.height, codec: vs.codec_name };
      const out = path.join(require('os').tmpdir(), 'wj-ai-' + f.id + '.jpg');
      const fr = cp.spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', 'fps=6/' + Math.max(1, dur).toFixed(2) + ',scale=480:-2,tile=3x2', '-frames:v', '1', '-q:v', '4', out], { timeout: 60000 });
      let sheet = '';
      if (fr.status === 0 && fs.existsSync(out)) { sheet = 'data:image/jpeg;base64,' + fs.readFileSync(out).toString('base64'); try { fs.unlinkSync(out); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); } }
      return Object.assign(head, { meta, sheet, note: sheet ? '已从视频均匀抽 6 帧拼成一张图（3x2，按时间从左到右、从上到下），只能看画面，听不到声音' : '抽帧失败，只有文件信息' });
    } finally { if (tmp) { try { fs.unlinkSync(tmp); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.unlinkSync', __e); } } }
  }
  if (f.kind === 'zip' || f.kind === 'apk') {
    const buf = await aiLoadBuf(p, owner, f, AI_ZIP_MAX);
    if (!['zip', 'apk', 'aab', 'jar'].includes(ext)) return Object.assign(head, { note: '这种压缩格式（.' + ext + '）只能列出文件信息，不能看里面的内容；zip / apk 可以' });
    const list = zipEntries(buf);
    if (o.entry) {
      const e = list.find((x) => x.name === o.entry) || list.find((x) => x.name.endsWith(String(o.entry)));
      if (!e || e.dir) throw bad('压缩包里没有这个条目：' + o.entry);
      const data = zipReadEntry(buf, e, AI_TEXT_MAX);
      if (!looksText(data)) return Object.assign(head, { entry: e.name, entry_size: e.usize, note: '这个条目是二进制，不能当文字读' });
      const off = Math.max(0, parseInt(o.offset, 10) || 0), lim = Math.min(60000, Math.max(1, parseInt(o.limit, 10) || 20000));
      const txt = data.toString('utf8');
      return Object.assign(head, { entry: e.name, entry_size: e.usize, text: txt.slice(off, off + lim), next: off + lim < txt.length ? off + lim : undefined, total_chars: txt.length });
    }
    return Object.assign(head, { entry_count: list.length, entries: list.slice(0, 400).map((x) => x.name + (x.dir ? '' : '  (' + x.usize + 'B)')), truncated: list.length > 400 || undefined, note: '要看某个文本条目，用 entry 参数指定条目路径' });
  }
  // 网页 / 文本 / 其他
  const buf = await aiLoadBuf(p, owner, f, AI_TEXT_MAX);
  if (!AI_TEXT_EXT.has(ext) && !looksText(buf)) return Object.assign(head, { note: '这是二进制文件（.' + (ext || '无后缀') + '），读不了文字内容' });
  const txt = buf.toString('utf8');
  const off = Math.max(0, parseInt(o.offset, 10) || 0), lim = Math.min(60000, Math.max(1, parseInt(o.limit, 10) || 20000));
  return Object.assign(head, { text: txt.slice(off, off + lim), next: off + lim < txt.length ? off + lim : undefined, total_chars: txt.length });
}

/* 发送：把文件库「当前页面」里的文件整理成可以发进聊天的东西（只读，不改库）。
   o = { ids?: [], names?: [] }，数量由调用方（AI）按用户的话决定，这里只设安全上限。
   返回 { items: [ {type:'image',filename,url(dataUrl)} | {type:'html',filename,content} | {type:'link',kind,filename,open_url} | {error,ref} ], missing:[...] } */
const AI_SEND_MAX_FILES = 60;
async function aiSend(owner, o) {
  o = o || {};
  const p = await pool();
  const ids = (Array.isArray(o.ids) ? o.ids : (o.ids ? [o.ids] : [])).map(String).filter((x) => /^[a-f0-9]{24}$/.test(x));
  const names = (Array.isArray(o.names) ? o.names : (o.names ? [o.names] : [])).map((x) => String(x).trim()).filter(Boolean);
  const rows = [], missing = [], seen = new Set();
  const idHits = await Promise.all(ids.map(async (id) => {
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE id=? AND owner_key=? AND ${AI_VISIBLE}`, [id, String(owner)]);
    return r[0] || null;
  }));
  ids.forEach((id, i) => { const r = idHits[i]; if (r && !seen.has(r.id)) { seen.add(r.id); rows.push(r); } else if (!r) missing.push(id); });
  const nameHits = await Promise.all(names.map(async (nm) => {
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE owner_key=? AND ${AI_VISIBLE} AND (name=? OR name LIKE ?) ORDER BY (name=?) DESC, created_at DESC LIMIT 1`, [String(owner), nm, '%' + nm.replace(/[\\%_]/g, (c) => '\\' + c) + '%', nm]);
    return r[0] || null;
  }));
  names.forEach((nm, i) => { const r = nameHits[i]; if (r && !seen.has(r.id)) { seen.add(r.id); rows.push(r); } else if (!r) missing.push(nm); });
  // random_kind：「随机发一个 xx」一步到位（不用先 list 再 send）。kind 可填 html / image / video / archive / apk / other 等；不填 = 任意
  if (!rows.length && (o.random || o.random_kind)) {
    let k = String(o.random_kind || '').trim().toLowerCase().replace(/^\./, '');
    const KS = { archive: 'zip', zip: 'zip', image: 'image', img: 'image', picture: 'image', video: 'video', html: 'html', web: 'html', webpage: 'html', apk: 'apk', app: 'apk', other: 'other' };
    const TEXT_EXTS = ['txt', 'md', 'markdown', 'mdx', 'mdtxt', 'mdown', 'adoc', 'diff', 'patch', 'ipynb', 'json', 'csv', 'tsv', 'log', 'xml', 'yml', 'yaml', 'ini', 'conf', 'js', 'ts', 'py', 'java', 'c', 'cpp', 'h', 'go', 'rs', 'sh', 'css', 'sql'];
    const extList = k === 'text' || k === 'code' || k === 'doc' ? TEXT_EXTS : (k && !KS[k] && /^[a-z0-9]{1,8}$/.test(k) ? [k] : null);   // txt / pdf / md…：按扩展名找；text = 所有文本类
    const excl = (Array.isArray(o.exclude_names) ? o.exclude_names : []).map(String).filter(Boolean).slice(0, 20);
    const exclSql = excl.length ? ` AND name NOT IN (${excl.map(() => '?').join(',')})` : '';
    const [r] = extList
      ? await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE owner_key=? AND tier='page' AND (${extList.map(() => 'LOWER(name) LIKE ?').join(' OR ')})${exclSql} ORDER BY RAND() LIMIT 1`, [String(owner)].concat(extList.map((e) => '%.' + e), excl))
      : k
      ? await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE owner_key=? AND tier='page' AND kind=?${exclSql} ORDER BY RAND() LIMIT 1`, [String(owner), KS[k] || k].concat(excl))
      : await p.query(`SELECT id,kind,name,size,gd_id FROM ${T.files} WHERE owner_key=? AND tier='page'${exclSql} ORDER BY RAND() LIMIT 1`, [String(owner)].concat(excl));
    if (r[0]) rows.push(r[0]); else missing.push(k || 'random');
  }
  if (rows.length > AI_SEND_MAX_FILES) throw bad('一次最多发 ' + AI_SEND_MAX_FILES + ' 个文件，请分几次');
  const items = [];
  for (const f of rows) {
    const size = Number(f.size) || 0;
    const link = { type: 'link', kind: f.kind, filename: f.name, size, open_url: '/api/wenjian/file?id=' + f.id };
    try {
      if (f.kind === 'image') {
        // 原图直发：给文件库原图地址（Range/缓存），不再 base64 塞进聊天回复——大图此前膨胀 1.33 倍、整条回复一起慢/失败
        items.push({ type: 'image', filename: f.name, size, url: '/api/wenjian/file?id=' + f.id });
      } else if (f.kind === 'html') {
        // 文件库里的网页：原样发（只给地址，不把内容塞进回复）——不走聊天的「网页自检 / 重写」，文件一个字都不会被改；任意大小
        items.push({ type: 'page', filename: f.name, size, url: '/api/wenjian/file?id=' + f.id + '&dl=1', previewUrl: '/api/wenjian/file?id=' + f.id + '&v=html2' });
      } else if (f.kind === 'video') {
        items.push({ type: 'video', filename: f.name, size, url: '/api/wenjian/file?id=' + f.id });   // 聊天里直接播放（走同源登录态 + Range）
      } else {
        // 压缩包 / APK / epub / pdf / 太大的图和网页：作为「文件卡片」发出（任意格式、不限大小，点下载走 Range 流式，不进内存）
        items.push({ type: 'file', kind: f.kind, filename: f.name, size, url: '/api/wenjian/file?id=' + f.id + '&dl=1', open_url: link.open_url });
      }
    } catch (e) { items.push({ error: String((e && e.message) || e).slice(0, 160), ref: f.name }); }
  }
  return { items, missing };
}

/* AI 删文件（file_library_delete）：只按 id 删，范围和 AI 看得到的一样（当前页面 + AI 自己产出的缓存）。
 * 服务器记录和本体删掉；连了云盘的那份移进云盘回收站（还能找回，比用户手动删除保守）。 */
async function aiDelete(owner, o) {
  const raw = o && (Array.isArray(o.ids) ? o.ids : (o.ids ? [o.ids] : [])) || [];
  const ids = [...new Set(raw.map(String))].filter((x) => /^[a-f0-9]{24}$/.test(x));
  if (!ids.length) throw bad('要给出 ids（先用 file_library_list 拿到 id）');
  if (ids.length > 200) throw bad('一次最多删 200 个，请分批');
  const p = await pool();
  const [rows] = await p.query(`SELECT id,name,size FROM ${T.files} WHERE owner_key=? AND id IN (${ids.map(() => '?').join(',')}) AND ${AI_VISIBLE}`, [String(owner)].concat(ids));
  if (rows.length) await removeRows(p, String(owner), rows);
  const found = new Set(rows.map((r) => r.id));
  return { deleted: rows.map((r) => ({ id: r.id, name: r.name, size: Number(r.size) || 0 })), freed_bytes: rows.reduce((a, r) => a + (Number(r.size) || 0), 0), missing: ids.filter((x) => !found.has(x)) };
}

/* 把压缩包 / APK 里的某一个文件单独取出来，作为文件卡片发给用户（用户要的是 zip 里的某个文件本身时）。
   o = { id | ids[0] | name | names[0], entry }；取出的文件存进「缓存」（AI 自己产出，7 天后自动删），返回格式同 aiSend */
const AI_ENTRY_SEND_MAX = 20 * MB;
async function aiSendEntry(owner, o) {
  o = o || {};
  const p = await pool();
  const id = String(o.id || (Array.isArray(o.ids) ? o.ids[0] : '') || '').trim();
  const nm = String(o.name || (Array.isArray(o.names) ? o.names[0] : '') || '').trim();
  const want = String(o.entry || '').trim();
  if (!want) throw bad('缺少 entry（压缩包里的文件路径）');
  let f = null;
  if (id) { const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE id=? AND owner_key=? AND ${AI_VISIBLE}`, [id, String(owner)]); f = r[0]; }
  else if (nm) {
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE owner_key=? AND ${AI_VISIBLE} AND (name=? OR name LIKE ?) ORDER BY (name=?) DESC, created_at DESC LIMIT 2`, [String(owner), nm, '%' + nm.replace(/[\\%_]/g, (c) => '\\' + c) + '%', nm]);
    if (r.length > 1 && r[0].name !== nm) throw bad('名字「' + nm + '」匹配到多个文件，请先 file_library_list 拿到 id 再发');
    f = r[0];
  } else throw bad('请用 ids 或 names 指定是哪个压缩包');
  if (!f) throw bad('文件库里没有这个压缩包（只能用「当前页面」和缓存里 AI 自己产出的文件）', 404);
  if (!['zip', 'apk', 'aab', 'jar'].includes(extOf(f.name))) throw bad('「' + f.name + '」不是 zip / apk，没法取里面的文件');
  const buf = await aiLoadBuf(p, owner, f, AI_ZIP_MAX);
  const list = zipEntries(buf).filter((x) => !x.dir);
  let hits = list.filter((x) => x.name === want);
  if (!hits.length) hits = list.filter((x) => x.name.endsWith('/' + want.replace(/^\/+/, '')) || x.name.endsWith(want));
  if (!hits.length) throw bad('压缩包里没有这个条目：' + want + '（先用 file_library_read 不带 entry 看目录）');
  if (hits.length > 1) throw bad('条目「' + want + '」匹配到多个：' + hits.slice(0, 6).map((x) => x.name).join('、') + '，请写完整路径');
  const e = hits[0];
  const data = zipReadEntry(buf, e, AI_ENTRY_SEND_MAX);
  if (!data.length) throw bad('这个条目是空文件');
  const base = e.name.split('/').pop();
  const r = await put(owner, { name: base, buf: data, source: 'browser', tier: 'stash' }, AI_ENTRY_SEND_MAX);
  return { items: [{ type: 'file', kind: kindOf(base), filename: base, size: data.length, url: '/api/wenjian/file?id=' + r.id + '&dl=1', open_url: '/api/wenjian/file?id=' + r.id, from: f.name + ' → ' + e.name }], missing: [] };
}

/* 原样取文件（任意格式、不限大小）：给浏览器 upload 动作用。
   本体在服务器：直接返回本地路径（不读进内存）；只在谷歌云盘：流式落到临时文件再返回。
   返回 { path, name, size, kind, mime, cleanup() } */
async function aiRawFile(owner, o) {
  o = o || {};
  const p = await pool();
  let f = null;
  if (o.id) { const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE id=? AND owner_key=? AND ${AI_VISIBLE}`, [String(o.id), String(owner)]); f = r[0]; }
  else if (o.name) {
    const nm = String(o.name).trim();
    const [r] = await p.query(`SELECT id,kind,name,size,gd_id,tier FROM ${T.files} WHERE owner_key=? AND ${AI_VISIBLE} AND (name=? OR name LIKE ?) ORDER BY (name=?) DESC, created_at DESC LIMIT 2`, [String(owner), nm, '%' + nm.replace(/[\\%_]/g, (c) => '\\' + c) + '%', nm]);
    if (r.length > 1 && r[0].name !== nm) throw bad('名字「' + nm + '」匹配到多个文件，请先 file_library_list 拿到 id 再用');
    f = r[0];
  }
  if (!f) throw bad('文件库里没有这个文件（只能用「当前页面」和缓存里 AI 自己产出的文件；用户上传 / 自动归档的缓存不开放）', 404);
  const ext = extOf(f.name);
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  const fp = filePathOf(owner, f.id, f.name);
  let st = null; try { st = fs.statSync(fp); } catch (_) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ }
  if (st) return { path: fp, name: f.name, size: st.size, kind: f.kind, mime, cleanup: () => {} };
  if (!f.gd_id) throw bad('文件本体已经不在服务器上', 404);
  const conn = await gdConn(p, owner);
  if (!conn || conn.broken) throw bad('谷歌云盘还没连接或授权已失效，文件在用户云盘里，重新连接后才能用', 404);
  const token = await gdAccess(p, conn);
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wj-raw-'));
  const tmp = path.join(dir, cleanName(f.name));
  try {
    const r = await D.http.get('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(f.gd_id) + '?alt=media',
      { headers: gdAuth(token), responseType: 'stream', maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 0 });
    await new Promise((resolve, reject) => { const w = fs.createWriteStream(tmp); r.data.pipe(w); r.data.on('error', reject); w.on('finish', resolve); w.on('error', reject); });
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.rmSync', __e); }
    if (e && e.response && e.response.status === 404) throw bad('这个文件在用户的谷歌云盘里找不到了', 404);
    throw bad('从谷歌云盘读取失败：' + ((e && e.message) || e), 502);
  }
  return { path: tmp, name: f.name, size: fs.statSync(tmp).size, kind: f.kind, mime, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：files/wenjian 辅助操作失败不影响主流程 */ swallow('wenjian.rmSync', __e); } } };
}

/* 把本地文件存进文件库：聊天 / Agent 任务里产生的文件（下载、转码、编译的 APK、浏览器下载）。
 * 一律先进「缓存」（7 天后自动删）。以前这里写死进「当前页面」，连了谷歌云盘就会被同步到用户云盘里——这就是「聊天产生的文件跑到云盘里去」。
 * 要长期保留的，用户在文件面板里自己「放到当前页面」。返回 { id, dup, tier } */
async function aiSaveFile(owner, name, srcPath) {
  return put(owner, { name, srcPath, source: 'browser', tier: 'stash' }, Infinity);
}

module.exports = { init, gdMigrateTokens, handle, publishSite, sitePage, aiZipFiles, aiSend, aiSendEntry, aiDelete, aiList, aiRead, aiRawFile, aiSaveFile, purgeOwner, gdConnectFromTokens, gdInfo, gdAccessToken, gdForget, archiveBuffer, archiveFile, archiveOne, archiveChatOut, archiveUserImages, archiveArtifacts, purgeExpired, reconcile, _gdRecover: gdRecover, _put: put, _reclaimLocal: reclaimLocal, _kindOf: kindOf, _pool: pool, _usage: usage, _ensureTiers: ensureTiers, _probeMeta: probeMeta, _makePoster: makePoster, _fileCacheControl: fileCacheControl, _canReturnNotModified: canReturnNotModified };
