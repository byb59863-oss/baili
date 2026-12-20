/* 统一的路径常量。项目拆成子目录后，不能再用「__dirname 的上一级」这类相对写法，全部从这里取。
 *   SRC_DIR       src/ 目录（server.js、config.json、aegnt-tools/ 所在）
 *   PROJECT_ROOT  项目根目录（src 的上一级，放 live2d、avatar.jpg 等）
 *   DEFAULT_DATA_DIR  没配 DATA_DIR 时的默认数据目录 = 项目根目录同级的 baili-data（和拆分前完全一致）
 * 另外提供「按文件名找源码」：Agent 的读/改源码工具和量化数据包只认文件名（lianghua-xxx.js），不关心它在哪个子目录。 */
'use strict';
const fs = require('fs');
const path = require('path');

const SRC_DIR = path.join(__dirname, '..');
const PROJECT_ROOT = path.join(SRC_DIR, '..');
const PUBLIC_DIR = path.join(SRC_DIR, 'public');       // 浏览器端文件：index.html 和所有 *-ui.js / aegnt.js / chat-agent.js
const LIANGHUA_DIR = path.join(SRC_DIR, 'lianghua');   // 量化后端（lianghua-pz-algo.js 同时也发给浏览器）

// 「按文件名找源码」的搜索目录（顺序即优先级；文件名在这些目录里互不重名）
const SOURCE_DIRS = ['lianghua', 'public', 'scripts', 'docs'].map((d) => path.join(SRC_DIR, d));

function findSourceFile(base) {
  base = path.basename(String(base || ''));
  for (const d of SOURCE_DIRS) { const f = path.join(d, base); try { if (fs.statSync(f).isFile()) return f; } catch (_) { /* [P0] 故意忽略：core/paths 辅助操作失败不影响主流程 */ } }
  return null;
}
function listSourceFiles(filter) {
  const seen = new Map();
  for (const d of SOURCE_DIRS) {
    let names = []; try { names = fs.readdirSync(d); } catch (_) { /* [P0] 故意忽略：core/paths 辅助操作失败不影响主流程 */ }
    for (const n of names) if (!seen.has(n) && (!filter || filter(n))) { const f = path.join(d, n); try { if (fs.statSync(f).isFile()) seen.set(n, f); } catch (_) { /* [P0] 故意忽略：core/paths 辅助操作失败不影响主流程 */ } }
  }
  return [...seen.entries()].map(([name, file]) => ({ name, file })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
// 新建源码文件时放哪：界面脚本进 public/，其余进 lianghua/
function newSourceFilePath(base) {
  base = path.basename(String(base || ''));
  return path.join(/-ui\.js$/.test(base) ? PUBLIC_DIR : LIANGHUA_DIR, base);
}

module.exports = {
  SRC_DIR, PROJECT_ROOT, PUBLIC_DIR, LIANGHUA_DIR,
  CONFIG_FILE: path.join(SRC_DIR, 'config.json'),
  DEFAULT_DATA_DIR: path.join(PROJECT_ROOT, '..', 'baili-data'),
  SOURCE_DIRS, findSourceFile, listSourceFiles, newSourceFilePath,
};
