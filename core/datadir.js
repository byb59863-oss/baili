/* 统一的数据目录：所有运行中产生的数据（登录态、cookies、下载文件、聊天图片、会话密钥……）都放这里，
 * 不放进项目目录。优先级：环境变量 DATA_DIR → config.json 里的 DATA_DIR → 项目根目录同级的 baili-data。
 * 项目要么用 MySQL 存数据，要么写到这个目录；src/ 和项目根目录里不应该再出现任何运行时产生的文件。 */
'use strict';
const fs = require('fs');
const path = require('path');

const { PROJECT_ROOT: ROOT_DIR, CONFIG_FILE } = require('./paths');
function fromConfig() {
  try { const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; return c.DATA_DIR; }
  catch (e) { if (e && e.code !== 'ENOENT') console.warn('[数据目录] config.json 读/解析失败，DATA_DIR 回退默认目录（数据可能看起来像丢了）：' + e.message); return undefined; }
}
const raw = (process.env.DATA_DIR !== undefined && process.env.DATA_DIR !== '') ? process.env.DATA_DIR : fromConfig();
const DATA_DIR = path.resolve(String(raw !== undefined && raw !== '' ? raw : path.join(ROOT_DIR, '..', 'baili-data')));

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const n of fs.readdirSync(src)) copyRecursive(path.join(src, n), path.join(dst, n));
  } else fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
}

/* 把旧版放在项目目录里的文件/目录搬到新位置。只在「旧的存在、新的不存在」时搬；
 * 先 rename（同一磁盘瞬间完成），跨磁盘就复制后再删旧的；失败只打印日志，不影响启动。 */
function migrate(oldPath, newPath) {
  try {
    if (!fs.existsSync(oldPath) || fs.existsSync(newPath)) return false;
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    try { fs.renameSync(oldPath, newPath); }
    catch (_) { copyRecursive(oldPath, newPath); fs.rmSync(oldPath, { recursive: true, force: true }); }
    console.log('[数据目录] 已从项目目录迁出：' + oldPath + ' → ' + newPath);
    return true;
  } catch (e) { console.warn('[数据目录] 迁移失败 ' + oldPath + '：' + e.message); return false; }
}

/* 把旧目录里的所有文件逐个搬进新目录（目标已存在的跳过），搬完旧目录若空了就删掉 */
function migrateDirFiles(oldDir, newDir) {
  try {
    if (!fs.existsSync(oldDir)) return;
    for (const n of fs.readdirSync(oldDir)) migrate(path.join(oldDir, n), path.join(newDir, n));
    if (!fs.readdirSync(oldDir).length) fs.rmdirSync(oldDir);
  } catch (e) { console.warn('[数据目录] 迁移失败 ' + oldDir + '：' + e.message); }
}

module.exports = { ROOT_DIR, DATA_DIR, migrate, migrateDirFiles };
