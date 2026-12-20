/* 右侧按钮公共框架（浏览器里运行）——必须在 index.html 里最先加载。
 * 这里放：
 *   1. 共享状态：me（登录信息）/ access（授权）/ curConvId / curConvTitle
 *   2. 弹窗框架：openMini（登录类小弹窗）、openRailModal / closeRailModal（右侧功能弹窗）、updatePageTitle
 *   3. 已经有独立模块的按钮入口：Agent(aegnt.js) / 量化(lianghua-ui.js)
 * 每个按钮对应的文件：
 *   记录 jilu-ui.js ｜ 文档 wendan-ui.js ｜ 文件 wenjian-ui.js ｜ 管理 guanli-ui.js ｜ 账号/登录 zhanghao-ui.js
 * 新增一个右侧按钮：index.html 加 <button id="rXxx">，RAIL_IDS 里加上 id，再新建自己的 xxx-ui.js 用 openRailModal('rXxx', false, 构建函数) 打开。 */

let me = null;        // 登录后的 {sub,email,name,picture}，没登录是 null
let access = { developer: false, permissions: { quant: true, agent: true }, requested: {} };
let curConvId = null; // 当前对话存在服务器上的 id；没登录或还没存过时是 null
let curConvTitle = '主聊天'; // 只有一个主聊天，标题固定

// #miniModal 是登录弹窗和"记录/文档/音色"这几个功能弹窗共用的容器，但两类交互不同：
// - 登录/账号弹窗（openMini）：保留右上角 × 和点弹窗外背景关闭，尺寸也明显更小（.compact）。
// - 记录/文档/音色（openRailModal）：没有 ×，点弹窗外也不会关闭，只有再点一次当前高亮的
//   按钮才会关闭；点其他几个按钮会直接把弹窗内容切成对应功能，不需要先关掉再打开，这样就不会因为
//   误触背景或 × 而把弹窗关掉。
const RAIL_IDS = ['rHistory', 'rFiles'];
let activeRail = null;

function setRailButtonsState(id) {
  RAIL_IDS.forEach((bid) => { const b = $(bid); if (b) b.classList.toggle('on', bid === id); });
}
function setModalBackdropClose(handler) {
  $('miniModal').querySelector('.mbg').onclick = handler || null;
}
// 弹窗开着的时候，给底部输入框（含右下角 + / 发送按钮）也加模糊、禁用点击，
// 视觉上和背景的蒙层一致，避免误触发送。
function setModalOpenState(open) { document.body.classList.toggle('modalOpen', !!open); }
// 顶部标题：文档弹窗显示"文档"，其余时候显示当前对话的标题（还没有的话就是"新对话"）
function updatePageTitle() {
  if (!$('pageTitle')) return;
  if (activeRail && $('miniModal').classList.contains('docsOpen')) { $('pageTitle').textContent = '文档'; return; }
  $('pageTitle').textContent = curConvTitle || '主聊天';
}

// ---- 登录/账号弹窗：小尺寸，允许 × 和点外部关闭 ----
function openMini(html, opts) {
  opts = opts || {};
  activeRail = null;
  setRailButtonsState(null);
  $('miniModal').classList.remove('docsOpen');
  $('mBox').className = 'mbox' + (opts.compact ? ' compact' : '');
  $('mBox').innerHTML = '<button type="button" class="close" id="mClose" aria-label="关闭">×</button>' + html;
  $('miniModal').hidden = false;
  $('mClose').onclick = closeMini;
  setModalBackdropClose(closeMini);
  setModalOpenState(true);
  updatePageTitle();
}
function closeMini() {
  $('miniModal').hidden = true;
  $('miniModal').classList.remove('docsOpen');
  $('mBox').className = 'mbox';
  setModalOpenState(false);
  updatePageTitle();
}

// ---- 记录/文档/音色：大尺寸功能弹窗，点其他按钮直接切内容，再点同一个按钮才关闭 ----
function closeRailModal() {
  $('miniModal').hidden = true;
  $('miniModal').classList.remove('docsOpen');
  $('mBox').className = 'mbox';
  $('mBox').innerHTML = '';
  setRailButtonsState(null);
  setModalOpenState(false);
  activeRail = null;
  updatePageTitle();
}
function openRailModal(id, isDocs, buildFn) {
  if (activeRail === id) { closeRailModal(); return; } // 再点一次当前按钮：关闭
  activeRail = id;
  setRailButtonsState(id);
  setModalBackdropClose(closeRailModal); // 点击弹窗外任意位置关闭功能弹窗
  setModalOpenState(true);
  $('miniModal').classList.toggle('docsOpen', !!isDocs);
  $('mBox').className = 'mbox railModal' + (isDocs ? ' docsModal' : '');
  updatePageTitle();
  $('miniModal').hidden = false;
  buildFn();
}

// ---- 量化：和底部"量化"药丸是同一个开关，点哪个都一样 ----

// ---- 需要登录的功能弹窗（文件等）：未登录先提示登录；模块由各自的 xxx-ui.js 提供 open() ----
