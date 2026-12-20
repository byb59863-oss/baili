/* 热插拔钩子：完全模式下 AI 写的「长期生效的新规则」。存数据库（没有数据库时在 DATA_DIR/admin/hooks/），保存即生效，重启后自动加载。
 * 格式：module.exports = {
 *   request: async ({ req, sub, isDeveloper }) => {},   // 每个 HTTP 请求
 *   model:   async ({ config, sub }) => {},             // 每次调模型之前
 *   tool:    async ({ name, sub, isDeveloper }) => {},  // 每次 AI 调工具之前
 * };
 * 返回 { block: '提示文字' } 表示拦下。钩子自己出错只记日志并放行，免得一个 bug 让全站瘫痪。 */
'use strict';
const store = require('./store');
const path = require('path');
const Module = require('module');

let dir = '';
let context = {};   // 钩子里能用的服务器内部对象
const loaded = new Map();

function compile(name, code) {
  const m = new Module(path.join(dir, name + '.js'), module);
  m.filename = path.join(dir, name + '.js');
  m.paths = module.paths;
  m._compile('module.exports = {}; const server = global.__bailiAdmin;\n' + code, m.filename);
  return m.exports;
}
function load() {
  loaded.clear();
  for (const k of store.keys('hook:')) {
    const name = k.slice(5);
    try { loaded.set(name, compile(name, store.get(k))); }
    catch (e) { console.warn('[admin] 钩子 ' + name + ' 加载失败：' + e.message); }
  }
}
function init(dataDir, ctx) {
  dir = path.join(dataDir, 'admin', 'hooks');
  context = ctx || {};
  global.__bailiAdmin = context;
  load();
}
function checkName(name) { if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(name))) throw new Error('钩子名只能用字母、数字、_ 和 -'); }
function save(name, code) {
  checkName(name);
  const mod = compile(name, String(code));   // 语法错误在这里抛出，不会覆盖旧的
  store.set('hook:' + name, String(code));
  loaded.set(name, mod);
}
function remove(name) {
  checkName(name);
  if (!loaded.delete(name) && store.get('hook:' + name) === undefined) throw new Error('没有这个钩子：' + name);
  store.remove('hook:' + name);
}
const list = () => [...loaded.keys()].map((name) => ({ name, code: store.get('hook:' + name) }));
async function run(point, arg) {
  for (const [name, mod] of loaded) {
    if (typeof mod[point] !== 'function') continue;
    let out;
    try { out = await mod[point](arg); }
    catch (e) { console.warn('[admin] 钩子 ' + name + ' 出错（已放行）：' + e.message); continue; }
    if (out && out.block) throw Object.assign(new Error(String(out.block)), { statusCode: 403, policy: true });
  }
}
module.exports = { init, load, save, remove, list, run };
