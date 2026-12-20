/* Aegnt 实时浏览器：把「浏览器」工具打开的真实 Chrome 页面，用 WebSocket 实时推到聊天里，手指能直接点、滑、打字。
 *
 * 数据流：
 *   Chrome  --Page.startScreencast-->  本模块（只留最新一帧，限速）  --WebSocket 二进制 JPEG-->  聊天里的小窗
 *   小窗的触摸 / 键盘 / 文字  --WebSocket JSON-->  本模块  --Input.dispatchTouchEvent / dispatchKeyEvent / insertText-->  Chrome
 *
 * 会话：每个账号每个「窗口编号」1 个（默认最多 2 个窗口，AEGNT_WINDOWS_PER_OWNER 可调，上限 3），全站最多 MAX_LIVE 个。AI 跑的时候用户只能看；点「接管」AI 暂停，点「交还」AI 接着做。
 *       AI 任务结束后窗口还留着（用户可以继续自己操作），空闲 IDLE_MS 后自动关闭。
 * 安全：WebSocket 握手要登录 cookie，且会话必须属于当前账号；校验 Origin；非开发者不能让页面访问内网/本机地址。
 * 依赖：ws（server.js 已经在用）。没装 ws 时 available() 返回 false，浏览器工具照旧工作，只是没有实时小窗。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const crypto = require('crypto');

let COOKIES = null;
try { COOKIES = require('./aegnt-cookies'); } catch (_) { COOKIES = null; }
let WS = null;
try { WS = require('ws'); } catch (_) { WS = null; }

const MAX_LIVE = parseInt(process.env.AEGNT_LIVE_MAX || '3', 10) || 3;           // 全站同时最多几个实时浏览器（每个几百 MB 内存）
const PER_OWNER_MAX = Math.max(1, Math.min(3, parseInt(process.env.AEGNT_WINDOWS_PER_OWNER || '2', 10) || 2));   // 同一个账号最多同时开几个窗口（2 核 2G 的服务器建议 2）
const normSlot = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 1 ? Math.min(n, PER_OWNER_MAX) : 1; };   // 窗口编号：1 ~ PER_OWNER_MAX，没给 / 不合法就是 1
const IDLE_MS = (parseInt(process.env.AEGNT_LIVE_IDLE_SEC || '1800', 10) || 1800) * 1000;   // AI 不在跑、用户也没操作多久后自动关
const HARD_MS = (parseInt(process.env.AEGNT_LIVE_HARD_SEC || '10800', 10) || 10800) * 1000;   // 单个会话最长存活（默认 3 小时；用环境变量 AEGNT_LIVE_HARD_SEC 调，单位秒）
const TAKEOVER_MAX_MS = 5 * 60 * 1000;
const RETAIN_MS = 30 * 60 * 1000;   // 任务结束后窗口保留 30 分钟不淘汰（用户接着操作 / 看结果）                                             // 用户接管最久等多久，超时自动交还给 AI
const MIN_FRAME_GAP = 70;                                                          // 两帧最小间隔（≈14fps 上限），省流量
const GAPS = [70, 100, 170];                                                       // 画质档位对应的帧间隔（高 / 中 / 低）
const BACKLOG_MAX = 400000;                                                        // 单个浏览器连接里积压超过这么多字节就暂缓发送（等它消化完再补发最新帧）
const STALL_MS = 3000;                                                             // 超过这么久没收到 Chrome 的新帧：主动截一张图补上
const MAX_CLIENTS = 3;
const WS_PATH = '/api/aegnt/live/ws';

const sessions = new Map();   // sid -> Session
let wss = null;

const { sleep } = require('../core/util');

/* 设置视口，并让页面里读到的「屏幕」和视口一致。
 * puppeteer 的 setViewport 只设了视口（innerWidth/innerHeight），没设 screen / availWidth / device-width；
 * 无头 Chrome 没有真实屏幕，这些值会停在 800×600，用 screen.width、device-width 媒体查询算缩放 / 比例的页面就会按错的尺寸排版。
 * 这里在 setViewport 之后，用同一个 CDP 会话（不新开会话：会话一断开，覆盖就会被清掉）补发一次带 screenWidth/screenHeight 的覆盖。 */
let SCREEN_OK = true;   // false = 这个 puppeteer 版本补不了 screen 尺寸，fitPage 就不要再拿 screen 当对齐条件
async function setVp(page, vp) {
  await page.setViewport(vp);
  try {
    const c = typeof page._client === 'function' ? page._client() : page._client;
    if (!c || typeof c.send !== 'function') { if (SCREEN_OK) { SCREEN_OK = false; console.log('[live] 当前 puppeteer 版本拿不到页面内部会话，无法同步 screen 尺寸（保持旧行为）'); } }
    else {
      await c.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor || 1, mobile: !!vp.isMobile,
        screenWidth: vp.width, screenHeight: vp.height, positionX: 0, positionY: 0,
        screenOrientation: vp.width > vp.height ? { angle: 90, type: 'landscapePrimary' } : { angle: 0, type: 'portraitPrimary' },
      });
    }
  } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }   // 老版本拿不到内部会话时，退回只有视口的旧行为，不影响使用
}
const available = () => !!WS;
const count = () => sessions.size;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const num = (v, d) => (Number.isFinite(+v) ? +v : d);

// 非开发者的页面不许碰本机 / 内网（用户能点链接，等于能让服务器去访问内网地址）
const { PRIVATE_HOST, BLOCK_HOSTS, isPrivateHost } = require('../core/net-guard');   // 云服务器元数据地址（BLOCK_HOSTS）任何人都不许访问

// 键名 → CDP 键码（常用的几个；普通字符走 Input.insertText）
const KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Backspace: { code: 'Backspace', vk: 8 }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Delete: { code: 'Delete', vk: 46 }, ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 }, ' ': { code: 'Space', vk: 32, text: ' ' },
};

async function newCdp(page) {
  if (typeof page.createCDPSession === 'function') return page.createCDPSession();
  return page.target().createCDPSession();
}

function pageOpen(p) { try { return !!p && !p.isClosed(); } catch (_) { return false; } }
function pageUrl(p) { try { return String(p.url()).slice(0, 120); } catch (_) { return ''; } }

class Session {
  constructor(o) {
    this.id = crypto.randomBytes(12).toString('hex');
    this.owner = String(o.owner);
    this.slot = normSlot(o.slot);   // 同一账号下的窗口编号（1、2…），互相独立：各有各的无痕上下文和页面
    this.developer = !!o.developer;
    this.page = o.page; this.ctx = o.ctx || null;
    this.vw = o.vw; this.vh = o.vh; this.touch = !!o.touch;
    this.vp = null; this.ua = '';   // 这个窗口的「标准」视口 / UA：任何页面被切进来之前都要对齐到它，否则画面、截图裁剪、点击坐标会和页面实际尺寸对不上（扭曲）
    this.clients = new Set();
    this.aiRunning = false; this.taken = false; this.ask = '';
    this.createdAt = Date.now(); this.lastActive = Date.now(); this.retainUntil = 0; this.hardAt = this.createdAt + HARD_MS;   // retainUntil：任务结束保留期（期内不淘汰）；hardAt：滑动硬寿命（有活动就往后滑）
    this.frame = null; this.frameSeq = 0; this.sentSeq = 0; this.lastSend = 0; this.pumpTimer = null;
    this.cdp = null; this.casting = false; this.closed = false;
    this.q = 1; this.auto = true;   // 画质档位 0 高 / 1 中 / 2 低；默认「自动」从「中」起步，网络好了再升
    this.st = { sent: 0, drop: 0 }; this.chromeFrames = 0; this.lastChromeAt = Date.now(); this.blocked = false;
    this.watchTimer = null; this.snapBusy = false; this.lastSnap = null; this.lastSnapAt = 0; this.snapEvery = STALL_MS;
    this.bad = 0; this.good = 0; this.upNeed = 8; this.lastUp = 0; this.restarts = 0;
    this.seen = new WeakSet(); this.ctxHandler = null;   // 已经接管过的页面（弹窗 / 新标签页）
    this.tabs = [this.page];                              // 这个窗口里的所有标签页（第一个是主页面，不能关）
    this.url = ''; this.focusJson = ''; this.focusTimer = null;
    this.mdown = false; this.drag = null;       // 非触摸（桌面）模式下手指拖动 → 滚轮
    this.waiters = [];
    this.back = [];     // 弹窗打开前的页面（弹窗关闭后切回去）
    this.onClose = null;
    this.bind = Object.assign({}, o.bind || {});   // 这个窗口「网站 → 登录账号」的绑定（Cookie 回写只写进自己绑定的账号，两个窗口可以同时登两个号）
    this.seenHosts = new Set();                     // 这个窗口访问过的网址（登录后自动建档时用来判断是哪个网站）
  }
  // ---------- 状态 ----------
  status() { return { t: 'status', aiRunning: this.aiRunning, taken: this.taken, ask: this.ask, url: this.url, w: this.vw, h: this.vh, mode: this.touch ? 'mobile' : 'desktop', canInput: this.canInput() }; }
  canInput() { return !this.closed && (!this.aiRunning || this.taken); }
  broadcast(obj) { const s = JSON.stringify(obj); for (const ws of this.clients) { try { if (ws.readyState === 1) ws.send(s); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } } }
  pushStatus() { this.broadcast(this.status()); }
  touchActive() { this.lastActive = Date.now(); this.hardAt = Math.max(this.hardAt || 0, this.lastActive + HARD_MS); }   // 硬寿命滑动：还在用就不按创建时间杀
  retain(ms) { this.retainUntil = Math.max(this.retainUntil || 0, Date.now() + (Number(ms) || RETAIN_MS)); this.touchActive(); }
  isProtected(now) { const t = now || Date.now(); return !this.closed && (this.aiRunning || this.clients.size > 0 || t < (this.retainUntil || 0)); }   // 正在跑 / 有人看 / 保留期内：不淘汰

  // ---------- AI 一侧 ----------
  aiBegin() { this.aiRunning = true; this.taken = false; this.ask = ''; this.touchActive(); this.pushStatus(); }
  aiEnd() {
    this.aiRunning = false; this.taken = false; this.ask = ''; this.retain(RETAIN_MS); this.pushStatus();   // 任务结束保留 30 分钟：画面不撤、窗口不被淘汰
    try { const u = String(this.page.url()); if (/^https?:/i.test(u)) this.lastUrl = u; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    this._wake();
  }
  _wake() { const w = this.waiters.splice(0); w.forEach((f) => f()); }
  // 每个动作之前调用：用户接管时在这里等，直到交还（或超时自动交还）。返回暂停了多少毫秒，调用方据此顺延总时限。
  async aiWait() {
    if (!this.taken || this.closed) return 0;
    const t0 = Date.now();
    await new Promise((res) => {
      const t = setTimeout(() => { this.taken = false; this.ask = ''; this.pushStatus(); res(); }, TAKEOVER_MAX_MS);
      this.waiters.push(() => { clearTimeout(t); res(); });
    });
    this.touchActive();
    return Date.now() - t0;
  }
  // 把浏览器里刷新过的登录 Cookie 存回服务器（验证完 / 定时 / 关闭前）。失败不影响别的功能。
  async harvestCookies(force, extra) {
    if (!COOKIES || !COOKIES.ready() || !this.owner || !this.page) return null;
    try { if (this.page.isClosed()) return null; } catch (_) { return null; }
    try { const u = String(this.page.url()); if (/^https?:/i.test(u)) { this.seenHosts.add(u); if (this.seenHosts.size > 20) this.seenHosts.delete(this.seenHosts.values().next().value); } } catch (_) { /* 页面刚关 */ }
    try {
      const r = await COOKIES.harvest(this.page, this.owner, Object.assign({ force: !!force, key: this.id, bind: this.bind, sites: this.loginSites ? [...this.loginSites] : [], hosts: [...this.seenHosts] }, extra || {}));
      if (r && r.created && r.created.length) {   // 第一次在这个网站登录成功：告诉窗口一声（前端不认识的消息类型会忽略）
        for (const c of r.created) this.broadcast({ t: 'note', text: '已自动保存 ' + c.group + ' 的登录态：「' + c.label + '」，下次打开直接是已登录' });
      }
      return r;
    } catch (_) { return null; /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  }
  // AI 在窗口里做了登录动作（输入账号 / 验证码 / 密码）：和用户「交还」一样，把当前网址记成「登录过」的网站，之后才会保存这次登录态
  markLogin() { try { const u = this.page && !this.page.isClosed() ? String(this.page.url()) : ''; if (/^https?:/i.test(u)) (this.loginSites || (this.loginSites = new Set())).add(u); } catch (_) { /* 页面刚关 */ } }
  // 手动「把当前登录存为账号」：不管有没有检测到登录迹象，把当前网站的登录态存下来（label 可选）
  async captureAccount(label) { return this.harvestCookies(true, { capture: true, label: label || '' }); }
  // AI 主动请用户来操作（登录、验证码、支付确认…）：窗口立刻进入接管状态，等用户点「交还」
  async handoff(message) {
    if (this.closed) throw new Error('实时窗口已关闭');
    this.taken = true; this.ask = String(message || '请你来操作一下，完成后点「交还」').slice(0, 200);
    this.touchActive(); this.pushStatus();
    return this.aiWait();
  }
  userTake() { if (!this.aiRunning || this.taken) return; this.taken = true; this.ask = ''; this.touchActive(); this.pushStatus(); }
  userGive() { if (!this.taken) return; this.taken = false; try { const u = this.page && !this.page.isClosed() ? this.page.url() : ''; if (u) (this.loginSites || (this.loginSites = new Set())).add(u); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } this.ask = ''; this.touchActive(); this.pushStatus(); this._wake(); setTimeout(() => { this.harvestCookies(true).catch(() => {}); }, 1500); }   // 用户做完验证交还：马上把新登录态存回服务器

  // ---------- 弹窗（Google / Apple / GitHub 等 OAuth 登录都是 window.open 弹窗）----------
  // 小窗里没有标签页：弹窗出现时把画面和输入切到弹窗，弹窗自己关闭（授权完成）后切回原页面，原页面才能收到登录结果。
  watchPage(p) {
    p.on('framenavigated', (f) => { try { if (f === p.mainFrame()) console.log('[live] 导航 id=' + this.id + (p === this.page ? '' : '（非当前页）') + ' → ' + String(f.url()).slice(0, 120)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } });
    p.on('framenavigated', (f) => { try { if (f === p.mainFrame() && p === this.page) { this.url = f.url(); this.focusJson = ''; this.broadcast({ t: 'nav', url: this.url }); this.scheduleFocusCheck(); this.scheduleFit(p); } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } });
    p.on('popup', (pp) => { this.adoptPopup(pp).catch(() => {}); });
    // 诊断：登录卡住时能看见是哪个请求被拒（403 = 被风控拦）、Google 有没有把结果传回页面
    const note = (msg) => { msg = String(msg).slice(0, 110); console.log('[live] ' + msg); this.broadcast({ t: 'dbg', msg }); };
    const WATCH = /^https?:\/\/([^/]*\.)?(x\.com|twitter\.com|google\.com)\//i;
    p.on('response', (r) => { try { const st = r.status(), u = r.url(); if (st >= 400 && WATCH.test(u)) { const o = new URL(u); note('HTTP ' + st + ' ' + o.host + o.pathname); } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } });
    // 诊断：微软登录接口返回 4xx 时，把 AADSTS 错误码 / 说明、请求的 Origin、页面实际 UA 和 Client Hints 写进服务器日志（不含令牌和 Cookie）
    const MSLOGIN = /^https?:\/\/login\.(microsoftonline|live)\.com\//i;
    p.on('response', (r) => {
      try {
        const st = r.status(), u = r.url();
        if (st < 400 || !MSLOGIN.test(u)) return;
        const o = new URL(u); const rq = r.request(); const h = rq.headers() || {};
        Promise.all([
          r.text().catch(() => ''),
          p.evaluate(() => navigator.userAgent + ' | brands=' + (navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand + '/' + b.version).join(',') : 'none')).catch(() => ''),
        ]).then(([body, ua]) => {
          const code = (String(body).match(/AADSTS\d+/) || [''])[0];
          const d = (String(body).match(/"error_description"\s*:\s*"([^"]{0,200})/) || ['', ''])[1];
          const e = (String(body).match(/"error"\s*:\s*"([^"]{0,60})/) || ['', ''])[1];
          console.log('[auth] HTTP ' + st + ' ' + rq.method() + ' ' + o.host + o.pathname + ' ｜ ' + [e, code, d].filter(Boolean).join(' | ') + ' ｜ origin=' + (h.origin || '（无）') + ' ｜ sec-ch-ua=' + (h['sec-ch-ua'] || '（无）').slice(0, 90) + ' ｜ UA=' + String(ua).slice(0, 200));
        }).catch(() => {});
      } catch (_) { /* [P0] 故意忽略：诊断失败不影响主流程 */ }
    });
    p.on('requestfailed', (r) => { try { const u = r.url(); if (WATCH.test(u)) { const o = new URL(u); note('请求失败 ' + o.host + o.pathname + ' ' + ((r.failure() && r.failure().errorText) || '')); } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } });
    p.on('pageerror', (e) => { note('页面报错：' + String((e && e.message) || e)); });
    p.on('console', (m) => { try { const t = m.text(); if (t.startsWith('__live_msg__')) note('收到 Google 回传：' + t.slice(13)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } });
  }
  // 把一个页面对齐到窗口的标准视口 / UA（站点跳转时 Chrome 新建的标签页是默认尺寸，不校正就会和 vw/vh 对不上）
  async fitPage(p) {
    const want = this.vp; if (!want || !p) return;
    const lim = (pr) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))]);
    let fit = false;
    try {
      if (want.isMobile) { const c = p.viewport() || {}; fit = c.width === want.width && c.height === want.height && !!c.isMobile && !!c.hasTouch; }   // 手机模式页面内宽度会被 meta viewport 改写，只能比对模拟参数
      else { const a = await lim(p.evaluate(() => [window.innerWidth, window.innerHeight, screen.width, screen.height])); fit = !!a && a[0] === want.width && a[1] === want.height && (!SCREEN_OK || (a[2] === want.width && a[3] === want.height)); }   // 连 screen 也要对（页面用 screen / device-width 排版）
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    if (!fit) { try { await lim(setVp(p, want)); console.log('[live] 已把页面对齐到窗口视口 ' + want.width + '×' + want.height + ' ' + pageUrl(p)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
    if (this.ua) { try { if (await lim(p.evaluate(() => navigator.userAgent)) !== this.ua) await lim(p.setUserAgent(this.ua)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
  }
  // 页面跳转（x.com → x.com/home 这类跨站 / 重定向）后，Chrome 可能把页面尺寸重置成默认值，网站就会按窄屏渲染（X 只剩图标侧栏、没有右栏）。
  // 以前只在「复用窗口」和「切换页面」时才对齐，第一次打开后没人校正，要用户再发一次才正常。这里：跳转稳定 1 秒后、再过 3 秒各校正一次（尺寸已对就什么都不做）。
  scheduleFit(p) {
    try { clearTimeout(this._fitT1); clearTimeout(this._fitT2); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    const run = () => { if (!this.closed && this.page === p) this.fitPage(p).catch(() => {}); };
    this._fitT1 = setTimeout(run, 1000);
    this._fitT2 = setTimeout(run, 4000);
    if (this._fitT1.unref) this._fitT1.unref();
    if (this._fitT2.unref) this._fitT2.unref();
  }
  async switchTo(p) {
    if (this.closed || !p || p === this.page) return;
    await this.fitPage(p);
    const had = this.casting || this.clients.size > 0;
    try { if (this.cdp) { await this.cdp.send('Page.stopScreencast').catch(() => {}); await this.cdp.detach().catch(() => {}); } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    this.cdp = null; this.casting = false;
    this.page = p; this.frame = null; this.lastSnap = null; this.mdown = false; this.drag = null; this.focusJson = ''; this.lastChromeAt = Date.now(); this.snapEvery = STALL_MS;
    try { await p.bringToFront(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try { this.url = p.url(); } catch (_) { this.url = ''; }
    this.broadcast({ t: 'nav', url: this.url });
    if (had) { await this.startCast(); this.snap(true).catch(() => {}); }   // 切页后马上补一张最新画面
    this.scheduleFocusCheck(); this.pushStatus();
  }
  // 新标签页（不是 window.open 弹窗：比如 Ctrl+点击、脚本新开的页面）：和弹窗同样处理，画面和输入一起切过去
  adoptTab(p) {
    if (this.closed || !p || p === this.page || this.seen.has(p)) return;
    try { if (p.isClosed()) return; } catch (_) { return; }
    this.adoptPopup(p).catch(() => {});
  }
  async adoptPopup(p) {
    if (this.seen.has(p)) return;
    this.seen.add(p); this.tabs.push(p);
    if (this.closed) { try { await p.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } return; }
    const opener = this.page;
    try { await p.setExtraHTTPHeaders({ 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.5' }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try {   // 页面最后一次 DOM 变化时间（自适应等待、断流检测用），弹窗也要装
      const bm = () => { try { window.__bm = Date.now(); new MutationObserver(() => { window.__bm = Date.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } };
      await p.evaluateOnNewDocument(bm); await p.evaluate(bm).catch(() => {});
      try { await p.evaluateOnNewDocument(() => {   // 服务器上的无头浏览器没有指纹 / 密钥设备：把 WebAuthn 藏起来，微软才会退回「密码」登录，不会卡在「正在使用通行密钥登录…」
          try {
            Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true });
            const cr = navigator.credentials;
            if (cr) {
              const deny = () => Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'));
              const g = cr.get && cr.get.bind(cr), c = cr.create && cr.create.bind(cr);
              if (g) cr.get = (o) => (o && o.publicKey ? deny() : g(o));
              if (c) cr.create = (o) => (o && o.publicKey ? deny() : c(o));
            }
          } catch (_) { /* 藏不了就算了 */ }
        }); } catch (_) { /* 装不上就算了 */ }
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try {   // 弹窗不继承视口 / UA 模拟，手动对齐，否则弹窗按默认尺寸画，和小窗对不上
      const vp = opener.viewport();
      if (vp) await setVp(p, vp);
      const ua = await opener.evaluate(() => navigator.userAgent).catch(() => '');
      if (ua) await p.setUserAgent(ua);
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try {   // 弹窗和主页面一样拦内网 / 元数据地址（否则 window.open 能绕过主页面的拦截）
      await p.setRequestInterception(true);
      p.on('request', (req) => {
        try {
          const u = req.url();
          if (/^(data|blob|about):/i.test(u)) return req.continue();
          if (!/^https?:/i.test(u)) return req.abort('blockedbyclient');
          const h = new URL(u).hostname;
          if (BLOCK_HOSTS.test(h) || (!this.developer && isPrivateHost(h) && !/^\/preview-page\//.test(new URL(u).pathname) && !(new URL(u).pathname === '/api/wenjian/file' && /[?&]s=/.test(u)))) return req.abort('blockedbyclient');   // 自己生成网页的预览地址（令牌）放行
          req.continue();
        } catch (_) { try { req.abort(); } catch (__) {} }
      });
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    this.back.push(opener);
    this.watchPage(p);
    p.once('close', () => { this.popupClosed(p).catch(() => {}); });
    await this.switchTo(p);
    this.broadcast({ t: 'dbg', msg: '已切到弹窗：' + String(this.url || '').slice(0, 80) });
  }
  // ---------- 多标签页：AI 主动开 / 切 / 关 / 列出标签页（比如一个标签页填注册表单，另一个标签页去邮箱里看验证码）----------
  // 所有标签页在同一个无痕上下文里（共用登录态），小窗同一时间显示其中一个，切换标签页时画面和输入一起切过去。
  tabList() {
    this.tabs = this.tabs.filter((p) => { try { return !p.isClosed(); } catch (_) { return false; } });
    return this.tabs;
  }
  async tabsInfo() {
    const list = this.tabList();
    return Promise.all(list.map(async (p, i) => ({ n: i + 1, url: (() => { try { return p.url(); } catch (_) { return ''; } })().slice(0, 140), title: String(await p.title().catch(() => '')).slice(0, 60), active: p === this.page })));
  }
  async newTab(url) {
    if (this.closed) throw new Error('实时窗口已关闭');
    if (this.tabList().length >= 6) throw new Error('标签页已经有 6 个了，先用 close_tab 关掉不用的');
    const p = this.ctx ? await this.ctx.newPage() : await this.page.browser().newPage();
    await this.adoptPopup(p);                       // 对齐视口 / UA / 拦截内网，并把画面切过去
    if (this.page !== p) await this.switchTo(p);     // 万一已被 targetcreated 抢先接管、还没切完
    if (url) await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return p;
  }
  // sel：{ n: 第几个（从 1 开始） } 或 { match: 网址 / 标题里包含的文字 }
  async switchToTab(sel) {
    const list = this.tabList();
    let p = null;
    if (sel && Number(sel.n) >= 1) p = list[Number(sel.n) - 1];
    else if (sel && sel.match) {
      const m = String(sel.match).toLowerCase();
      for (const t of list) { let u = '', ti = ''; try { u = t.url().toLowerCase(); ti = String(await t.title()).toLowerCase(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } if (u.includes(m) || ti.includes(m)) { p = t; break; } }
    }
    if (!p) throw new Error('找不到这个标签页（用 list_tabs 看现有的：n 从 1 开始）');
    await this.switchTo(p);
    return p;
  }
  async closeTab(n) {
    const list = this.tabList();
    const p = Number(n) >= 1 ? list[Number(n) - 1] : this.page;
    if (!p) throw new Error('找不到这个标签页');
    if (p === list[0]) throw new Error('第一个标签页是主页面，不能关（要关整个浏览器用 close）');
    await p.close().catch(() => {});
    await sleep(350);   // popupClosed 会自动切回上一个标签页
    return this.page;
  }
  // 当前显示的页面没了（站点跳转时 Chrome 换了新标签页 / 站点自己 window.close）：窗口里只要还有别的存活页面，会话就不能算结束。
  // 先看已接管的标签页（新的优先），再看这个上下文里 Chrome 当前所有页面（包括还没被接管的）。返回 true = 现在有可用页面。
  async ensurePage() {
    if (this.closed) return false;
    if (pageOpen(this.page)) return true;
    let alt = this.tabList().slice().reverse().find(pageOpen) || null;
    if (!alt && this.ctx && typeof this.ctx.pages === 'function') { try { alt = (await this.ctx.pages()).slice().reverse().find(pageOpen) || null; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
    if (!alt) return false;
    console.log('[live] 当前页面已关闭，切换到仍存活的页面 id=' + this.id + ' → ' + pageUrl(alt));
    try { if (this.seen.has(alt)) await this.switchTo(alt); else await this.adoptPopup(alt); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    if (this.page !== alt && pageOpen(alt)) { this.page = alt; }   // 切换过程出错时也保证指向存活页面
    this.broadcast({ t: 'dbg', msg: '页面已跳转，已切到新页面：' + pageUrl(alt).slice(0, 80) });
    return pageOpen(this.page);
  }
  async popupClosed(p) {
    if (this.closed) return;
    console.log('[live] 标签页关闭 id=' + this.id + ' url=' + pageUrl(p) + (this.page === p ? '（正是当前显示的页面）' : ''));
    this.back = this.back.filter((x) => x !== p);
    if (this.page !== p) return;   // 关掉的不是当前显示的那个
    let prev = null;
    while (this.back.length) { const c = this.back.pop(); if (pageOpen(c)) { prev = c; break; } }
    if (prev) { await this.switchTo(prev); this.broadcast({ t: 'dbg', msg: '弹窗已关闭，回到原页面' }); return; }
    if (await this.ensurePage()) return;
    this.close('page-closed');
  }

  // ---------- 画面 ----------
  async startCast() {
    if (this.casting || this.closed) return;
    this.casting = true; this.lastChromeAt = Date.now();
    try {
      if (!this.cdp) {
        this.cdp = await newCdp(this.page);
        this.cdp.on('Page.screencastFrame', (f) => {
          this.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
          // 上一帧还没发出去（连接积压）就被新帧盖掉 = 丢帧；丢了没关系，pump 会一直补发「最新」那一帧
          if (this.blocked && this.frame && this.behind()) this.st.drop++;
          this.frame = Buffer.from(f.data, 'base64'); this.frameSeq++; this.chromeFrames++; this.lastChromeAt = Date.now(); this.snapEvery = STALL_MS;
          this.pump();
        });
      }
      await this.cdp.send('Page.startScreencast', this.castParams());
      this.startWatch();
    } catch (_) { this.casting = false; }
  }
  // 画质：高 = 页面原始像素宽（桌面 1280）+ JPEG 80；中 / 低依次降宽度和压缩，省流量
  castParams() {
    const k = [1, 0.75, 0.5][this.q] || 1, qual = [80, 60, 42][this.q] || 80;
    const base = Math.min(1600, Math.round(this.vw * (this.touch ? 2 : 1)));
    return { format: 'jpeg', quality: qual, maxWidth: Math.round(base * k), maxHeight: Math.round(base * k * (this.vh / this.vw)) + 2, everyNthFrame: 1 };
  }
  async restartCast() {
    if (!this.casting || !this.cdp || this.closed) return;
    try { await this.cdp.send('Page.stopScreencast').catch(() => {}); await this.cdp.send('Page.startScreencast', this.castParams()); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  }
  async applyQ(v) {
    v = clamp(Math.floor(num(v, 1)), 0, 2);
    if (v === this.q) return;
    this.q = v; this.lastSnap = null;
    await this.restartCast();
    this.pushStat();
  }
  // v = 'auto' → 自动升降；0 / 1 / 2 → 固定档位
  async setQuality(v) {
    if (v === 'auto' || v === -1 || v === 'a') { this.auto = true; this.good = 0; this.bad = 0; this.pushStat(); return; }
    this.auto = false;
    await this.applyQ(v);
    this.pushStat();
  }
  // 换手机 / 电脑画面：页面本身（网址、登录态）不动，只换视口尺寸。调用方已经对 page 做过 setViewport，这里同步会话里的尺寸、重启推流并通知前端
  async setView(vp, ua) {
    if (this.closed) return;
    this.vw = vp.width; this.vh = vp.height; this.touch = !!vp.hasTouch; this.vp = Object.assign({}, vp); if (ua) this.ua = String(ua);
    this.mdown = false; this.drag = null; this.frame = null; this.lastSnap = null;   // 旧尺寸的最后一帧作废
    await this.restartCast();
    this.touchActive(); this.pushStatus();
    this.snap(true).catch(() => {});
  }
  async stopCast() {
    this.stopWatch();
    if (!this.casting) return;
    this.casting = false;
    try { await this.cdp.send('Page.stopScreencast'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  }

  // ---------- 发帧：只发「最新一帧」；某个连接积压太多就先跳过它，之后一直补发，直到它收到最新帧 ----------
  behind() { for (const ws of this.clients) if (ws.readyState === 1 && ws.seq !== this.frameSeq) return true; return false; }
  maxBuffered() { let n = 0; for (const ws of this.clients) if (ws.readyState === 1 && ws.bufferedAmount > n) n = ws.bufferedAmount; return n; }
  pump() {
    if (this.pumpTimer || this.closed || !this.frame || !this.behind()) return;
    const wait = Math.max(0, (GAPS[this.q] || MIN_FRAME_GAP) - (Date.now() - this.lastSend));
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (this.closed || !this.frame) return;
      let sent = false, blocked = false;
      for (const ws of this.clients) {
        if (ws.readyState !== 1 || ws.seq === this.frameSeq) continue;
        if (ws.bufferedAmount >= BACKLOG_MAX) { blocked = true; continue; }
        try { ws.send(this.frame, { binary: true }); ws.seq = this.frameSeq; sent = true; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
      }
      if (sent) { this.lastSend = Date.now(); this.st.sent++; }
      this.blocked = blocked;
      // 还有连接没拿到最新一帧（被积压挡住）：稍后补发。页面之后不动了，也不会永远停在旧画面
      if (this.behind()) this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this.pump(); }, blocked ? 120 : 25);
    }, wait);
  }
  sendFrameTo(ws) { try { if (this.frame && ws.readyState === 1 && ws.seq !== this.frameSeq) { ws.send(this.frame, { binary: true }); ws.seq = this.frameSeq; } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }

  // ---------- 主动截图：AI 每做完一个动作 / 超过 3 秒没有新帧 / 刚连上或重连时，直接截一张最新画面推过去 ----------
  async snap(force) {
    if (this.closed || this.snapBusy || !this.clients.size) return false;
    this.snapBusy = true;
    try {
      const cdp = this.cdp || (this.cdp = await newCdp(this.page));
      const k = [1, 0.75, 0.5][this.q] || 1, qual = [80, 60, 42][this.q] || 80;
      const base = Math.min(1600, Math.round(this.vw * (this.touch ? 2 : 1)));
      const r = await Promise.race([
        cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: qual, clip: { x: 0, y: 0, width: this.vw, height: this.vh, scale: (base * k) / this.vw } }),
        sleep(4000).then(() => null),
      ]);
      if (!r || !r.data || this.closed) return false;
      const buf = Buffer.from(r.data, 'base64');
      this.lastSnapAt = Date.now();
      if (!force && this.frame && this.frame === this.lastSnap && buf.equals(this.lastSnap)) return false;   // 和上次推的一模一样：不重复发
      this.frame = buf; this.lastSnap = buf; this.frameSeq++;
      this.pump();
      return true;
    } catch (_) { return false; }
    finally { this.snapBusy = false; }
  }
  async pageBm() {
    try { return await Promise.race([this.page.evaluate(() => window.__bm || 0), sleep(1500).then(() => 0)]); } catch (_) { return 0; }
  }

  // ---------- 每秒一次：统计 → 广播给前端标题栏 / 自适应画质 / 断流检测 ----------
  startWatch() { if (this.watchTimer || this.closed) return; this.watchTimer = setInterval(() => { this.tick().catch(() => {}); }, 1000); if (this.watchTimer.unref) this.watchTimer.unref(); }
  stopWatch() { clearInterval(this.watchTimer); this.watchTimer = null; }
  statMsg(o) { return Object.assign({ t: 'stat', chrome: 0, sent: 0, drop: 0, backlog: this.maxBuffered(), q: this.q, auto: this.auto, restarts: this.restarts }, o || {}); }
  pushStat() { this.broadcast(this.statMsg()); }
  async tick() {
    if (this.closed) return;
    if (Date.now() - (this.lastHarvestAt || 0) > 60000) { this.lastHarvestAt = Date.now(); this.harvestCookies(false).catch(() => {}); }   // 每分钟存一次，防止服务器崩了丢掉刚验证好的登录态
    const now = Date.now(), backlog = this.maxBuffered();
    const chrome = this.chromeFrames, sent = this.st.sent, drop = this.st.drop;
    this.chromeFrames = 0; this.st.sent = 0; this.st.drop = 0;
    this.broadcast(this.statMsg({ chrome, sent, drop, backlog }));
    if (!this.clients.size) return;
    if (!this.casting) { await this.startCast(); return; }   // 推流没起来 / 被停掉了，但还有人在看：重新开
    // 自适应画质：积压大 / 在丢帧 → 连续 2 秒就降一档；连续一段时间都顺畅 → 升一档（升上去又变差，下次要等更久）
    if (this.auto) {
      if (backlog > 150000 || drop > 0) { this.bad++; this.good = 0; }
      else if (backlog < 30000) { this.good++; this.bad = 0; }
      else { this.good = 0; this.bad = 0; }
      if (this.bad >= 2 && this.q < 2) { if (now - this.lastUp < 15000) this.upNeed = Math.min(64, this.upNeed * 2); this.bad = 0; await this.applyQ(this.q + 1); }
      else if (this.good >= this.upNeed && this.q > 0) { this.good = 0; this.lastUp = now; await this.applyQ(this.q - 1); }
    }
    // 断流检测：超过 3 秒没收到 Chrome 的帧 → 页面可能只是没变化（正常），也可能推流悄悄停了
    if (this.casting && this.cdp && now - this.lastChromeAt > STALL_MS && now - this.lastSnapAt >= this.snapEvery) {
      const pushed = await this.snap(false);
      this.snapEvery = pushed ? STALL_MS : Math.min(10000, this.snapEvery + 3000);   // 页面确实没变：越来越少截，省 CPU
      const bm = await this.pageBm();
      if (bm && bm > this.lastChromeAt + 800) {   // 最后一帧之后页面的 DOM 还在变，Chrome 却没出帧 = 推流停了：重启
        this.restarts++; this.lastChromeAt = now; await this.restartCast();
        this.broadcast({ t: 'dbg', msg: '推流停了，已重启（第 ' + this.restarts + ' 次）' });
      }
    }
  }

  // ---------- 输入（只有 canInput 时才执行）----------
  async input(m) {
    if (!this.canInput()) { this.broadcast({ t: 'dbg', msg: '服务器拒绝输入（AI 在操作或窗口已关）' }); return; }
    if (!m || typeof m !== 'object') return;
    this.touchActive();
    const cdp = this.cdp || (this.cdp = await newCdp(this.page));
    // 单个 CDP 调用最多等 3 秒：页面卡住时不让整个输入队列一起卡死
    const send = (method, p) => new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('cdp timeout')), 3000);
      cdp.send(method, p).then((r) => { clearTimeout(t); res(r); }, (e) => { clearTimeout(t); rej(e); });
    });
    const fx = clamp(num(m.x, 0), 0, 1), fy = clamp(num(m.y, 0), 0, 1);
    const x = fx * this.vw, y = fy * this.vh;
    try {
      if (m.t === 'touch') {
        if (this.touch) {
          if (m.p === 'start') await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
          else if (m.p === 'move') await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
          else if (m.p === 'end') { await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); this.scheduleFocusCheck(); }
          else if (m.p === 'cancel') await send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
        } else if (m.mouse || this.mdown) {   // 「拖动」模式：手指 = 真鼠标（按下 → 移动 → 松开），滑块验证码、拖拽用这个
          if (m.p === 'start') {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
            this.mdown = true;
          } else if (m.p === 'move' && this.mdown) {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
          } else if ((m.p === 'end' || m.p === 'cancel') && this.mdown) {
            this.mdown = false;
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
            this.broadcast({ t: 'dbg', msg: '服务器已松开鼠标 (' + Math.round(x) + ',' + Math.round(y) + ')' });
            this.scheduleFocusCheck();
          }
        } else {   // 桌面视口（没有触摸）：点一下 = 鼠标点击；拖动 = 滚轮
          if (m.p === 'start') this.drag = { x, y, lx: x, ly: y, moved: false };
          else if (m.p === 'move' && this.drag) {
            const dx = this.drag.lx - x, dy = this.drag.ly - y;
            if (Math.hypot(x - this.drag.x, y - this.drag.y) > this.vw * 0.02) this.drag.moved = true;
            if (this.drag.moved && (dx || dy)) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
            this.drag.lx = x; this.drag.ly = y;
          } else if (m.p === 'end' && this.drag) {
            const d = this.drag; this.drag = null;
            if (!d.moved) {
              await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: d.x, y: d.y });
              await sleep(40);
              await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: d.x, y: d.y, button: 'left', clickCount: 1, buttons: 1 });
              await sleep(70);
              await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: d.x, y: d.y, button: 'left', clickCount: 1 });
              this.broadcast({ t: 'dbg', msg: '已点击 (' + Math.round(d.x) + ',' + Math.round(d.y) + ') → ' + await this.probe(d.x, d.y) });
              this.scheduleFocusCheck();
            }
          } else if (m.p === 'cancel') this.drag = null;
        }
      } else if (m.t === 'click') {   // 虚拟鼠标：在光标位置点一下（移动 → 稍等 → 按下 → 稍等 → 松开，像真人）
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await sleep(40);
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await sleep(70);
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        this.scheduleFocusCheck();
        this.broadcast({ t: 'dbg', msg: '已点击 (' + Math.round(x) + ',' + Math.round(y) + ') → ' + await this.probe(x, y) });
      } else if (m.t === 'hover') {
        if (!this.touch && !this.drag) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      } else if (m.t === 'wheel') {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: clamp(num(m.dx, 0), -2, 2) * this.vw, deltaY: clamp(num(m.dy, 0), -2, 2) * this.vw });
      } else if (m.t === 'text') {
        const text = String(m.text == null ? '' : m.text).slice(0, 2000);
        if (text) { await send('Input.insertText', { text }); this.scheduleFocusCheck(); }
      } else if (m.t === 'key') {
        const k = KEYS[String(m.key)];
        if (!k) return;
        const n = clamp(Math.floor(num(m.n, 1)), 1, 200);
        for (let i = 0; i < n; i++) {
          const base = { key: String(m.key), code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
          await send('Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, base, k.text ? { text: k.text } : {}));
          await send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
        }
        this.scheduleFocusCheck();
      } else if (m.t === 'nav') {
        if (m.act === 'back') {
          if (this.back.length && await this.page.evaluate(() => history.length <= 1).catch(() => false)) { await this.page.close().catch(() => {}); return; }
          await this.page.goBack({ timeout: 8000 }).catch(() => {});
        }
        else if (m.act === 'forward') await this.page.goForward({ timeout: 8000 }).catch(() => {});
        else if (m.act === 'reload') await this.page.reload({ timeout: 15000 }).catch(() => {});
      }
    } catch (e) { const em = String((e && e.message) || e).slice(0, 120); console.log('[live] input error:', m.t, m.p || '', em); this.broadcast({ t: 'dbg', msg: '输入失败：' + em }); }
  }
  // 点击后看一眼那个位置下面是什么元素（排查「点了没反应」是点歪了还是页面不理）
  async probe(x, y) {
    try {
      return await Promise.race([
        this.page.evaluate((px, py) => { const e = document.elementFromPoint(px, py); if (!e) return '无元素'; return e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/)[0].slice(0, 24) : '') + ' ' + String(e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 12); }, x, y),
        sleep(1500).then(() => '页面忙，没返回'),
      ]);
    } catch (_) { return '?'; }
  }
  // 手指点完之后看看页面里是不是点进了输入框：是的话通知前端弹出文字输入条（手机上才能打字）
  scheduleFocusCheck() {
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => this.checkFocus(), 250);
  }
  async checkFocus() {
    if (this.closed) return;
    let r = null;
    try {
      r = await this.page.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return { ed: false };
        const ed = a.isContentEditable || a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|file|image|range|color|hidden)$/i.test(a.type || 'text'));
        if (!ed) return { ed: false };
        const pw = a.type === 'password';
        return { ed: true, pw, ph: String(a.placeholder || a.getAttribute('aria-label') || '').slice(0, 30), value: pw ? '' : String(a.value != null ? a.value : a.innerText || '').slice(0, 300) };
      });
    } catch (_) { return; }
    const j = JSON.stringify(r);
    if (j === this.focusJson) return;
    this.focusJson = j;
    this.broadcast(Object.assign({ t: 'focus' }, r));
  }

  // ---------- 关闭 ----------
  async close(reason) {
    if (this.closed) return;
    this.closed = true;
    try {   // 记下关闭时停在哪个网址；异常关闭（标签页没了 / Chrome 断连）时留给下一次 browser 调用自动恢复
      let u = ''; try { u = this.page && this.page.url ? String(this.page.url()) : ''; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
      if (!/^https?:/i.test(u)) u = this.lastUrl || '';
      console.log('[live] 会话关闭 id=' + this.id + ' owner=' + this.owner + ' 原因=' + (reason || '未知') + ' url=' + String(u).slice(0, 120));
      if (/^(dead|error|page-closed)$/.test(String(reason || '')) && /^https?:/i.test(u)) lostSessions.set(lostKey(this.owner, this.slot), { url: u, at: Date.now(), reason: String(reason) });
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    sessions.delete(this.id);
    clearTimeout(this.pumpTimer); clearTimeout(this.focusTimer); this.stopWatch();
    try { if (this.ctx && this.ctxHandler) this.ctx.off('targetcreated', this.ctxHandler); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    this._wake();
    this.broadcast({ t: 'closed', reason: reason || '' });
    for (const ws of this.clients) { try { ws.close(1000, 'closed'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
    this.clients.clear();
    await this.harvestCookies(true);   // 关窗之前最后存一次登录态（页面和上下文还在）
    try { if (this.cdp) await this.cdp.send('Page.stopScreencast').catch(() => {}); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try { if (this.cdp) await this.cdp.detach().catch(() => {}); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    for (const b of this.back.splice(0)) { try { await b.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
    try { if (this.page) await this.page.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    try { if (this.ctx) await this.ctx.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    if (typeof this.onClose === 'function') { try { this.onClose(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }
  }
}

// ---------- 对外：创建 / 查找会话 ----------
// 参数：{ owner, developer, page, ctx, vw, vh, touch }。页面已经 setViewport 好。成功返回 Session，装不了（没 ws / 满了）返回 null。
async function open(o) {
  if (!WS) return null;
  const owner = String(o.owner || '');
  if (!owner) return null;
  const slot = normSlot(o.slot);
  const old = byOwner(owner, slot);
  if (old && !o.replace) return old;   // 默认不关已有同编号窗口：并发打开同一窗口直接复用（关了会把正在结账的页面带走）；只有显式 replace 才替换
  if (old) await old.close('replaced');
  if (sessions.size >= MAX_LIVE) {   // 满了：只淘汰不受保护的（没在跑、没人看、不在保留期）；全受保护就返回 null，不抢
    const idle = [...sessions.values()].filter((s) => !s.isProtected()).sort((a, b) => a.lastActive - b.lastActive)[0];
    if (!idle) return null;
    await idle.close('evicted');
  }
  const s = new Session(Object.assign({}, o, { slot }));
  sessions.set(s.id, s);
  s.url = (() => { try { return s.page.url(); } catch (_) { return ''; } })();
  const page = s.page;
  try { const v = page.viewport(); if (v) s.vp = Object.assign({}, v); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  try { s.ua = String(await Promise.race([page.evaluate(() => navigator.userAgent), new Promise((r) => setTimeout(() => r(''), 3000))]) || ''); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  // <a target=_blank> 链接在当前窗口打开；window.open 弹窗（OAuth 登录）由 Session.adoptPopup 接管
  try {
    await page.evaluateOnNewDocument((blockSrc, privSrc) => {
      const fix = (e) => { const a = e.target && e.target.closest && e.target.closest('a[target]'); if (a && /^_(blank|new)$/i.test(a.target)) a.target = '_self'; };
      document.addEventListener('click', fix, true);
      const wo = window.open;
      window.open = function (u) {
        try {
          if (u) {
            const h = new URL(String(u), location.href).hostname;
            if (new RegExp(blockSrc, 'i').test(h) || (privSrc && new RegExp(privSrc, 'i').test(h))) return null;
          }
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
        return wo.apply(this, arguments);
      };
      window.addEventListener('message', (e) => {
        try {
          const h = new URL(e.origin).hostname;
          if (!/(^|\.)google\.com$/.test(h)) return;
          const d = e.data, shape = d && typeof d === 'object' ? 'keys=' + Object.keys(d).slice(0, 4).join(',') : typeof d + (typeof d === 'string' ? ':' + d.length : '');
          console.debug('__live_msg__ ' + h + ' ' + shape);
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
      }, true);
    }, BLOCK_HOSTS.source, s.developer ? '' : PRIVATE_HOST.source);
  } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  s.watchPage(page);
  s.seen.add(page);
  // 跟随新标签页：这个无痕上下文里出现新页面（Ctrl+点击、脚本新开、AI 点出来的新标签），画面和输入一起切过去。
  // window.open 弹窗由 popup 事件先接管，这里等一下再看，避免同一个页面被接管两次
  if (s.ctx && typeof s.ctx.on === 'function') {
    s.ctxHandler = async (t) => {
      try {
        if (t.type() !== 'page') return;
        const p = await t.page(); if (!p) return;
        await sleep(250);
        s.adoptTab(p);
      } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    };
    s.ctx.on('targetcreated', s.ctxHandler);
  }
  page.on('error', (e) => { console.warn('[live] 页面崩溃 id=' + s.id + ' url=' + (() => { try { return String(page.url()).slice(0, 120); } catch (_) { return ''; } })() + ' ' + String((e && e.message) || e).slice(0, 120)); });
  page.on('close', () => { s.popupClosed(page).catch(() => {}); });   // 主页面被关：窗口里还有别的页面就切过去，一个都没有才关会话
  s.reaper = setInterval(() => {
    if (s.closed) return clearInterval(s.reaper);
    const now = Date.now();
    if (s.isProtected(now)) { s.hardAt = Math.max(s.hardAt || 0, now + 60000); return; }   // 有人看/在跑/保留期：不回收，硬寿命往后滑
    if (now > (s.hardAt || s.createdAt + HARD_MS)) return s.close('timeout');
    if (!s.aiRunning && !s.clients.size && now - s.lastActive > IDLE_MS) return s.close('idle');
  }, 5000);
  s.reaper.unref && s.reaper.unref();
  s.onClose = () => clearInterval(s.reaper);
  return s;
}
// 异常关闭的会话：记下用户停留的网址，10 分钟内下一次 browser 调用可以自动重新打开（页面状态丢了，但不用再靠模型猜 url）
const lostSessions = new Map();
const LOST_TTL_MS = 10 * 60 * 1000;
const lostKey = (owner, slot) => String(owner || '') + '#' + normSlot(slot);
function takeLost(owner, slot) {
  const k = lostKey(owner, slot); const v = lostSessions.get(k);
  lostSessions.delete(k);
  return v && Date.now() - v.at < LOST_TTL_MS ? v : null;
}
// 找这个账号的窗口：给了 slot 就只找这个编号的；不给 slot = 「有没有开着的窗口」，返回编号最小的那个（原来按账号找的调用方行为不变）
function byOwner(owner, slot) {
  owner = String(owner || '');
  const want = slot == null ? 0 : normSlot(slot);
  for (const s of [...sessions.values()].sort((a, b) => a.slot - b.slot)) if (s.owner === owner && !s.closed && (!want || s.slot === want)) {
    if (pageOpen(s.page) || s.tabList().some(pageOpen) || s.ctx) return s;   // 当前页关了但窗口可能还有活页面：交给 byOwnerAsync / ensurePage 确认后再决定，这里不再直接判死
    s.close('dead');
  }
  return null;
}
// browser 工具专用：确认会话里确实还有可用页面；当前页没了就切到别的存活页面，一个都没有才关会话
async function byOwnerAsync(owner, slot) {
  owner = String(owner || '');
  const want = slot == null ? 0 : normSlot(slot);
  for (const s of [...sessions.values()].sort((a, b) => a.slot - b.slot)) if (s.owner === owner && !s.closed && (!want || s.slot === want)) {
    if (await s.ensurePage()) return s;
    await s.close('dead');
  }
  return null;
}
// 这个账号现在所有开着的窗口（按编号排序）
function listByOwner(owner) {
  owner = String(owner || '');
  return [...sessions.values()].filter((s) => s.owner === owner && !s.closed).sort((a, b) => a.slot - b.slot);
}
function get(id) { return sessions.get(String(id)) || null; }
async function closeAll() { await Promise.all([...sessions.values()].map((s) => s.close('shutdown'))); }

// ---------- WebSocket 入口：由 server.js 的 upgrade 事件调用 ----------
// 返回 true = 这个升级请求是实时浏览器的（已处理，成功或拒绝）；false = 不是，交给别的处理。
function handleUpgrade(req, socket, head, deps) {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (_) { return false; }
  if (u.pathname !== WS_PATH) return false;
  const deny = (code, msg) => { try { socket.write('HTTP/1.1 ' + code + ' ' + msg + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } try { socket.destroy(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } return true; };
  if (!WS) return deny(503, 'Service Unavailable');
  // 跨站劫持防护：浏览器发起的握手一定带 Origin，必须和访问的域名一致
  const origin = req.headers.origin;
  if (origin) {
    // 只比较域名、忽略端口：反代常把 Host 写成 $host:$server_port（如 baili.bond:443），而浏览器的 Origin 不带默认端口
    const hn = (h) => String(h || '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    let oh = ''; try { oh = new URL(origin).hostname.toLowerCase(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
    const hosts = [req.headers.host, req.headers['x-forwarded-host'], req.headers['x-host']].filter(Boolean).map(hn);
    if (!oh || !hosts.includes(oh)) return deny(403, 'Forbidden');
  }
  let sess = null;
  try { sess = deps.getSession(req); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ swallow('aegnt-live.getSession', __e); }
  if (!sess || !sess.sub) return deny(401, 'Unauthorized');
  const s = get(u.searchParams.get('sid'));
  if (!s || s.owner !== String(sess.sub)) return deny(404, 'Not Found');   // 别人的会话和不存在的会话一样处理，不泄露存在性
  if (s.clients.size >= MAX_CLIENTS) return deny(429, 'Too Many Requests');
  if (!wss) wss = new WS.Server({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  wss.handleUpgrade(req, socket, head, (ws) => attach(s, ws));
  return true;
}

function attach(s, ws) {
  if (s.closed) { try { ws.close(1000, 'closed'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } return; }
  s.clients.add(ws);
  ws.seq = 0;   // 这个连接已经收到的最新帧序号（积压时用来判断谁落后了，补发给谁）
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; s.touchActive(); });   // 客户端还连着看：刷新活跃，不回收
  const hb = setInterval(() => { if (!ws.isAlive) { try { ws.terminate(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } return; } ws.isAlive = false; try { ws.ping(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } }, 25000);
  try { ws.send(JSON.stringify(Object.assign(s.status(), { t: 'hello' }))); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ }
  // 刚连上 / 重连：先把缓存的最后一帧发过去（马上有画面），再截一张最新的补上（缓存可能是旧的）
  s.sendFrameTo(ws);
  s.startWatch();
  s.startCast().then(async () => { await s.snap(true); s.sendFrameTo(ws); s.checkFocus(); });
  s.touchActive();
  let q = Promise.resolve(), pending = 0;
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m; try { m = JSON.parse(String(data)); } catch (_) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ctl') { if (m.act === 'take') s.userTake(); else if (m.act === 'give') s.userGive(); else if (m.act === 'close') s.close('user'); return; }
    if (m.t === 'q') { s.setQuality(m.v); return; }
    if (m.t === 'ping') { s.touchActive(); try { ws.send('{"t":"pong"}'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-live 辅助操作失败不影响主流程 */ } return; }
    if (pending > 300) return;   // 积压太多（网络卡 / 恶意刷）就丢
    pending++;
    q = q.then(() => s.input(m)).catch(() => {}).then(() => { pending--; });   // 输入必须按顺序执行（touchStart → touchMove → touchEnd）
  });
  ws.on('close', () => {
    clearInterval(hb);
    s.clients.delete(ws);
    if (!s.clients.size) s.stopCast();   // 没人看就不推流，省 CPU 和流量
    s.touchActive();
  });
  ws.on('error', () => {});
}

// ---------- 同站复用 ----------
// 同站 = 同 registrable 域（a.example.com 与 example.com 算同站；不同子域的支付/结账页也算）。
function siteKeyOf(url) {
  try {
    const h = new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '');
    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 2) return h;
    // 二级公共后缀（com.cn 等）保留三段，其余保留两段
    if (/^(com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(parts.slice(-2).join('.'))) return parts.slice(-3).join('.');
    return parts.slice(-2).join('.');
  } catch (_) { return ''; }
}
const sameSite = (a, b) => { const ka = siteKeyOf(a), kb = siteKeyOf(b); return !!ka && ka === kb; };
/** 深层页：路径不是首页（结账/详情/表单等已走进去的页面），重导航回首页会丢状态。 */
function isDeepPage(url) {
  try { const u = new URL(String(url)); return u.pathname.replace(/\/+$/, '').length > 0; } catch (_) { return false; }
}
function sessionUrl(s) {
  try { const u = s && s.page && s.page.url && s.page.url(); if (u && /^https?:/i.test(u)) return u; } catch (_) { /* 页面刚关 */ }
  return (s && s.url) || '';
}
/** 跨 slot 查同 owner 同站存活窗口（优先深层页，其次编号小）。没有返回 null。 */
function findSameSite(owner, url) {
  if (!siteKeyOf(url)) return null;
  const list = listByOwner(owner).filter((s) => sameSite(sessionUrl(s), url));
  if (!list.length) return null;
  return list.sort((a, b) => (isDeepPage(sessionUrl(b)) - isDeepPage(sessionUrl(a))) || (a.slot - b.slot))[0];
}
/** 目标是首页而当前已在同站深层页：只聚焦不重导航。目标本身是具体深层 URL 且与当前不同则应导航。 */
function shouldSkipGoto(currentUrl, targetUrl) {
  if (!sameSite(currentUrl, targetUrl)) return false;
  if (String(currentUrl).split('#')[0] === String(targetUrl).split('#')[0]) return true;
  return isDeepPage(currentUrl) && !isDeepPage(targetUrl);
}

module.exports = { available, open, byOwner, byOwnerAsync, listByOwner, normSlot, PER_OWNER_MAX, takeLost, get, count, closeAll, handleUpgrade, isPrivateHost, WS_PATH, MAX_LIVE, RETAIN_MS, siteKeyOf, sameSite, isDeepPage, findSameSite, shouldSkipGoto, sessionUrl };
