/* Aegnt 无头浏览器：用真实 Chrome 打开页面，操作、收集报错、截图，用来测 bug / 检查 UI。
 *
 * 依赖（服务器上装一次，没装时工具会返回安装提示，不会影响 Aegnt 其他功能）：
 *   cd /www/wwwroot/baili.bond
 *   PUPPETEER_DOWNLOAD_BASE_URL=https://registry.npmmirror.com/-/binary/chrome-for-testing npm i puppeteer
 *   # 系统库和中文字体（截图里中文不会变方块）：
 *   #   Debian/Ubuntu: apt install -y libnss3 libatk-bridge2.0-0 libgbm1 libasound2 libxkbcommon0 libgtk-3-0 fonts-noto-cjk
 *   #   CentOS/Alma:   yum install -y nss atk at-spi2-atk libXcomposite libXdamage libXrandr mesa-libgbm alsa-lib google-noto-sans-cjk-ttc-fonts
 * 也可以 npm i puppeteer-core 并设置 AEGNT_CHROME_PATH=/usr/bin/google-chrome 指向系统自带的 Chrome。
 *
 * 安全：只允许 http/https；拦截云厂商元数据地址；不带任何登录态；单实例、最多同时 2 个页面、空闲 90 秒自动关闭。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const { ShotStore } = require('./shot-store');   // [P8] 浏览器截图仓库：upload 的 source=screenshot 用
const SHOTS = new ShotStore();
const fs = require('fs');
const path = require('path');
const os = require('os');
let LIVE = null;
try { LIVE = require('./aegnt-live'); } catch (_) { LIVE = null; }
let COOKIES = null;
try { COOKIES = require('./aegnt-cookies'); } catch (_) { COOKIES = null; }   // 用户导入的登录态 Cookie（新开实时浏览器时自动载入）
const CAPTCHA_GUARD = require('./captcha-guard');
const BROWSER_RETRY = require('./browser-retry-policy');
let GESTURE = null;
try { GESTURE = require('./browser-gesture'); } catch (_) { GESTURE = null; }   // 通用手势引擎：gesture / long_press / double_tap / drag / path / pinch / rotate / wheel ...（AI 想做什么手势都行，不写死）
let SMS = null;
try { SMS = require('../files/smsplugin'); } catch (_) { SMS = null; }   // 短信插件：用户自己手机转发来的短信（sms_code 动作取码用）
const liveCount = () => (LIVE ? LIVE.count() : 0);

let pptr = null, loadErr = '';
function loadPptr() {
  if (pptr) return pptr;
  // 先按常规方式找；找不到再从「当前工作目录 / 项目根 / src / AEGNT_NODE_ROOTS」这些位置找（依赖装在别处、进程工作目录不同时也能用上）
  const roots = [process.cwd(), path.join(__dirname, '..'), path.join(__dirname, '..', '..')]
    .concat(String(process.env.AEGNT_NODE_ROOTS || '').split(':').filter(Boolean));
  for (const n of ['puppeteer', 'puppeteer-core']) {
    try { pptr = require(n); loadErr = ''; return pptr; } catch (e) { loadErr = loadErr || String(e.message || e).split('\n')[0]; }
    try { pptr = require(require.resolve(n, { paths: roots })); loadErr = ''; return pptr; } catch (_) { /* 这些位置也没有，继续试下一个包名 */ }
  }
  return null;
}

function findChrome(p) {
  const env = process.env.AEGNT_CHROME_PATH || process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (env && fs.existsSync(env)) return env;
  const fixed = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser'];
  for (const f of fixed) if (fs.existsSync(f)) return f;
  try { const ep = p && typeof p.executablePath === 'function' ? p.executablePath() : ''; if (ep && fs.existsSync(ep)) return ep; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  // puppeteer 自己下载的 Chrome：~/.cache/puppeteer/chrome/*/chrome-linux64/chrome
  const homes = [os.homedir(), '/root', '/www/server/nodejs', process.cwd()];
  for (const h of homes) {
    for (const sub of ['.cache/puppeteer/chrome', '.cache/puppeteer/chrome-headless-shell', 'chrome']) {
      const base = path.join(h, sub);
      let vers; try { vers = fs.readdirSync(base).sort().reverse(); } catch (_) { continue; }
      for (const v of vers) {
        for (const rel of ['chrome-linux64/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/chrome']) {
          const c = path.join(base, v, rel); if (fs.existsSync(c)) return c;
        }
      }
    }
  }
  return '';
}

const INSTALL_HINT = '服务器还没装无头浏览器。在项目目录执行：PUPPETEER_DOWNLOAD_BASE_URL=https://registry.npmmirror.com/-/binary/chrome-for-testing npm i puppeteer ；再装系统库和中文字体（见 aegnt-browser.js 顶部注释），然后 pm2 restart 即可。';
function status() {
  const p = loadPptr();
  if (!p) return { installed: false, reason: '没有安装 puppeteer / puppeteer-core（当前进程 ' + (process.getuid ? 'uid=' + process.getuid() : '') + ' cwd=' + process.cwd() + '，错误：' + (loadErr || '无') + '）', hint: INSTALL_HINT };
  const chrome = findChrome(p);
  if (!chrome) return { installed: false, reason: '没找到 Chrome 可执行文件', hint: INSTALL_HINT };
  return { installed: true, chrome };
}

// ---------- 单例浏览器 ----------
let browserP = null, idleTimer = null, active = 0;
// 空闲多久才关浏览器：默认 240 秒（原来 90 秒，隔一会儿再用就要重新冷启动 Chrome，约 1～3 秒，小内存服务器更久）。
// 内存紧张可以调小：AEGNT_BROWSER_IDLE_SEC=90。AEGNT_BROWSER_PREWARM=1 时服务启动后提前开好一个 Chrome（多占约 100～200MB 内存）。
const BROWSER_IDLE_MS = Math.max(30, Number(process.env.AEGNT_BROWSER_IDLE_SEC) || 240) * 1000;
// 热启动（默认开）：浏览器常驻后台，不再因为空闲被关掉；崩溃 / 被心跳重启 / 出错重置之后会自动重新拉起。
// 内存实在紧张时可设 AEGNT_BROWSER_KEEPALIVE=0 恢复「空闲 AEGNT_BROWSER_IDLE_SEC 秒后关闭」。
const BROWSER_KEEPALIVE = process.env.AEGNT_BROWSER_KEEPALIVE !== '0';
let rewarmTimer = null;
function rewarmSoon(ms) {
  if (!BROWSER_KEEPALIVE || rewarmTimer) return;
  rewarmTimer = setTimeout(() => { rewarmTimer = null; try { warm(); } catch (_) { /* [P0] 故意忽略：预热失败不影响主流程 */ } }, ms || 1500);
  if (rewarmTimer.unref) rewarmTimer.unref();
}
// 只加不影响页面渲染结果的启动参数：关扩展 / 后台联网 / 同步 / 组件更新 / 后台降频，减少 Chrome 自己的杂活
const SPEED_ARGS = ['--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-default-apps', '--disable-component-update', '--disable-domain-reliability', '--metrics-recording-only', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-features=Translate,MediaRouter,OptimizationHints'];
const waiters = [];
function armIdle() {
  clearTimeout(idleTimer);
  if (BROWSER_KEEPALIVE) return;   // 热启动：常驻，不设空闲关闭
  idleTimer = setTimeout(async () => { if (active === 0 && liveCount() === 0) await closeBrowser(); else armIdle(); }, BROWSER_IDLE_MS);
}
// AI 做的登录动作：login / 填手机号 / 收短信验证码，或者往输入框里打了一串 4~8 位纯数字（验证码）
function isLoginAction(atype, act) {
  if (/^(login|phone_fill|sms_code)$/.test(atype)) return true;
  if (atype === 'type' || atype === 'fill') { const t = String((act && (act.text != null ? act.text : act.value)) || '').trim(); return /^\d{4,8}$/.test(t); }
  return false;
}
async function closeBrowser() {
  clearTimeout(idleTimer);
  const bp = browserP; browserP = null;
  if (bp) { try { const b = await bp; await b.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
  rewarmSoon(1500);   // 热启动：关掉之后马上在后台再开一个新的，下次用不用等冷启动
}
// 有界面模式需要 X 显示器：服务是 setsid 拉起的、没有 DISPLAY，AEGNT_HEADFUL=1 以前一直被
// headlessFor 降级成无头（2026-12-18 实测：无头 x.com/claude/chatgpt 全 403、抖音验证码页，
// 有界面同一 IP 全部 200 正常打开）。这里在启动 Chrome 前自动把 Xvfb 拉起来并设好 DISPLAY，
// 之后每次重启都自己恢复，不用改启动方式。
let xvfbP = null;
async function ensureDisplay() {
  if (process.env.DISPLAY) return true;
  const sock = '/tmp/.X11-unix/X99';
  if (!fs.existsSync(sock)) {
    const bin = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((f) => fs.existsSync(f));
    if (!bin) { console.log('[browser] 没装 Xvfb，有界面模式开不起来，退回无头'); return false; }
    try {
      const { spawn } = require('child_process');
      xvfbP = spawn(bin, [':99', '-screen', '0', '1366x900x24', '-nolisten', 'tcp'], { detached: true, stdio: 'ignore' });
      xvfbP.unref();
    } catch (e) { console.log('[browser] Xvfb 拉起失败：' + e.message); return false; }
    for (let i = 0; i < 30 && !fs.existsSync(sock); i++) await sleep(100);
    if (!fs.existsSync(sock)) { console.log('[browser] Xvfb 3 秒内没就绪，退回无头'); return false; }
    console.log('[browser] Xvfb 已拉起（:99），Chrome 将以有界面模式运行');
  }
  process.env.DISPLAY = ':99';
  return true;
}
// 主浏览器用持久档案目录：缓存、站点参与度、设备信任都留得住，不再每次冷启动都是「全新陌生访客」
//（全新档案更容易被风控拦）。任务之间仍用独立无痕上下文隔离 cookie，不串账号。
// 不想要：.env 写 AEGNT_BROWSER_PROFILE=0；想换位置：AEGNT_BROWSER_PROFILE=/path
function profileDir() {
  const v = String(process.env.AEGNT_BROWSER_PROFILE || '').trim();
  if (/^(0|off|false)$/i.test(v)) return '';
  if (v) return v;
  try { return path.join(require('../core/datadir').DATA_DIR, 'browser-profile'); } catch (_) { return ''; }
}
const LAUNCH_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--lang=zh-CN', '--font-render-hinting=none', '--disable-blink-features=AutomationControlled', '--window-size=1366,900'].concat(SPEED_ARGS);
async function getBrowser() {
  if (browserP) {
    try { const b = await browserP; if (b.isConnected()) return b; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    browserP = null;
  }
  const st = status();
  if (!st.installed) throw Object.assign(new Error(st.reason + '。' + st.hint), { notInstalled: true });
  const p = loadPptr();
  if (process.env.AEGNT_HEADFUL === '1') await ensureDisplay();
  const headless = headlessFor(st);
  const dir = profileDir();
  const launch = (withProfile) => p.launch({
    executablePath: st.chrome, headless, timeout: 30000, ignoreDefaultArgs: ['--enable-automation'],
    ...(withProfile && dir ? { userDataDir: dir } : {}),
    args: LAUNCH_ARGS,
  });
  if (dir) { try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* 建不了就让 launch 自己报错走兜底 */ } }
  let usedProfile = !!dir;
  browserP = launch(true)
    .catch((e) => { usedProfile = false; console.log('[browser] 带持久档案启动失败（' + String(e.message || e).slice(0, 120) + '），退回临时档案'); return launch(false); })
    .then((b) => { b.on('disconnected', () => { if (browserP) { browserP = null; rewarmSoon(2500); } }); console.log('[browser] Chrome 已启动：' + (headless ? '无头' : '有界面(Xvfb)') + (usedProfile ? ' + 持久档案' : ' + 临时档案')); return b; })
    .catch((e) => { browserP = null; throw e; });
  return browserP;
}
// 带持久档案目录的独立 Chrome（cookies、本地存储都留在 dir 里）；由调用方自己管理开关
async function launchWithProfile(dir) {
  const st = status();
  if (!st.installed) throw Object.assign(new Error(st.reason + '。' + st.hint), { notInstalled: true });
  fs.mkdirSync(dir, { recursive: true });
  if (process.env.AEGNT_HEADFUL === '1') await ensureDisplay();
  return loadPptr().launch({
    executablePath: st.chrome, headless: headlessFor(st), timeout: 30000, userDataDir: dir, ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars', '--mute-audio', '--no-first-run', '--lang=zh-CN', '--font-render-hinting=none', '--disable-blink-features=AutomationControlled'].concat(SPEED_ARGS),
  });
}
// 有界面模式：环境变量 AEGNT_HEADFUL=1 且装的是完整 Chrome（不是 chrome-headless-shell）时才开；服务器上要配 xvfb-run 启动。
// 抖音这类网站会识别无头浏览器，有界面模式更不容易被拦。默认仍是无头，没设变量时行为不变。
function headlessFor(st) {
  if (process.env.AEGNT_HEADFUL !== '1') return true;
  if (/headless-shell/i.test(String(st.chrome || ''))) { console.log('[browser] AEGNT_HEADFUL=1 但装的是 chrome-headless-shell，只能无头运行；请安装完整 Chrome'); return true; }
  if (!process.env.DISPLAY) { console.log('[browser] AEGNT_HEADFUL=1 但 Xvfb 没拉起来，先按无头运行'); return true; }
  return false;
}
const BROWSER_CONC = Math.max(1, Math.min(3, Number(process.env.AEGNT_BROWSER_CONC) || (((require('os').cpus() || []).length >= 4) ? 3 : 2)));   // 同时最多几个页面在跑（2 核 2G 建议 2）
// 排队等浏览器的最长时间。以前写死 30 秒：两个任务抢一个浏览器时，验收还没轮到就报「浏览器正忙」，整页没验收就交付了。
const BROWSER_QUEUE_MS = Math.max(5000, Number(process.env.AEGNT_BROWSER_QUEUE_MS) || 240000);
async function acquire(maxMs) {
  if (active >= BROWSER_CONC) {
    const capMs = maxMs ? Math.max(1000, Math.min(BROWSER_QUEUE_MS, Number(maxMs))) : BROWSER_QUEUE_MS;
    await new Promise((res, rej) => {
      const w = () => { clearTimeout(t); res(); };
      const t = setTimeout(() => {
        const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1);   // 超时的等待者必须摘掉，否则下一次 release 会唤醒一个已经放弃的人，真正排队的反而没被叫到
        rej(new Error('浏览器正忙（已有 ' + BROWSER_CONC + ' 个页面在跑），排队超过 ' + Math.round(capMs / 1000) + ' 秒，稍后再试'));
      }, capMs);
      waiters.push(w);
    });
    return;   // 名额由 release() 直接移交，active 已经算着你
  }
  active++;
}
// 每次任务用独立的无痕上下文：cookie / localStorage 不会在不同任务、不同用户之间串（以前共用默认上下文，上一次登录会让下一次找不到登录按钮）
async function openIsolatedPage(browser) {
  let ctx = null;
  try {
    if (typeof browser.createBrowserContext === 'function') ctx = await browser.createBrowserContext();
    else if (typeof browser.createIncognitoBrowserContext === 'function') ctx = await browser.createIncognitoBrowserContext();
  } catch (_) { ctx = null; }
  const page = ctx ? await ctx.newPage() : await browser.newPage();
  if (!ctx) { try { const c = await page.createCDPSession(); await c.send('Network.clearBrowserCookies'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
  return { page, ctx };
}
/* 【修复 5.2.1】统一 evaluate 重试包装器：所有 page.evaluate 调用经过此函数，自动处理上下文销毁和页面跳转 */
async function safeEvaluate(page, fn, retries) {
  retries = retries || 3;
  for (let i = 0; i < retries; i++) {
    try {
      return await page.evaluate(fn);
    } catch (e) {
      const msg = String(e.message || e);
      if (msg.includes('Execution context was destroyed') || msg.includes('Target closed') || msg.includes('Session closed')) {
        if (i < retries - 1) { await sleep(300 * (i + 1)); continue; }
      }
      throw e;
    }
  }
}

/* 【修复 5.2.1】页面崩溃监听与自动重建标记 */
const _crashedPages = new WeakSet();
function installCrashGuard(page) {
  page.on('pageerror', (err) => {
    console.warn('[browser] page error:', String(err.message || err).slice(0, 100));
  });
  page.on('close', () => {
    _crashedPages.add(page);
  });
  page.on('error', (err) => {
    console.error('[browser] page crash:', String(err.message || err).slice(0, 100));
    _crashedPages.add(page);
  });
}
function isPageCrashed(page) { return _crashedPages.has(page); }

async function closeIsolated(h) {
  if (!h) return;
  /* 【修复 5.2.3】关闭页面前显式清理 CDP 下载会话，避免竞态条件 */
  if (h.page) {
    try {
      const dlSess = DL_SESS.get(h.page);
      if (dlSess && dlSess.sess) {
        try { await dlSess.sess.detach(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
        DL_SESS.delete(h.page);
      }
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  }
  try { if (h.page) await h.page.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  try { if (h.ctx) await h.ctx.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
}
function release() { const w = waiters.shift(); if (w) w(); else active = Math.max(0, active - 1); armIdle(); }   // 有人排队就把名额直接交给他（active 不减不加），不留「先减后加」的空窗让新来的插队、使 active 超限（审计 BR-01）

// ---------- 安全：只允许 http(s)，拦截元数据地址 ----------
// 第三方广告 / 统计域名：只拦这些（抖音自己的埋点不拦，拦了可能触发风控）
const AD_HOSTS = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|hm\.baidu\.com|cnzz\.com|umeng\.com|51\.la|clarity\.ms)$/i;
// 视频 / 音频流：后台任务（没有实时窗口）默认不加载，省内存和带宽；实时窗口里用户要看视频，所以不拦（改用「不自动播放」）。AEGNT_BROWSER_BLOCK_MEDIA=1 强制拦 / =0 强制不拦
const blockMediaFor = (liveOpt) => (process.env.AEGNT_BROWSER_BLOCK_MEDIA === '1') || (process.env.AEGNT_BROWSER_BLOCK_MEDIA !== '0' && !liveOpt);
const { BLOCK_HOSTS } = require('../core/net-guard');
function checkUrl(u) {
  let x; try { x = new URL(String(u || '').trim()); } catch (_) { throw new Error('URL 不合法：' + u); }
  if (!/^https?:$/.test(x.protocol)) throw new Error('只允许 http/https 地址（data: / file: / javascript: 不支持；想测一段 HTML 或某个 CDN 能不能加载，别用 data: 地址绕，直接把要测的 https 地址作为 url）');
  if (BLOCK_HOSTS.test(x.hostname)) throw new Error('该地址不允许访问');
  return x.toString();
}

const LIVE_DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1 };   // 实时窗口默认 PC 页面（16:10）
let DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
let DESKTOP_META = null;   // 与 DESKTOP_UA 配套的 Client Hints（sec-ch-ua 等），跟着真实 Chrome 大版本走
// 伪装环境一致性：UA 的 Chrome 版本号、Client Hints、navigator.platform 都跟真实浏览器内核对齐；时区用 AEGNT_TZ（如 Asia/Tokyo）对齐出口 IP
async function syncDesktopUa(browser) {
  try {
    const m = /Chrome\/(\d+)\./.exec(String(await browser.version()));
    if (!m) return;
    const mj = m[1];
    DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + mj + '.0.0.0 Safari/537.36';
    DESKTOP_META = { brands: [{ brand: 'Chromium', version: mj }, { brand: 'Google Chrome', version: mj }, { brand: 'Not-A.Brand', version: '99' }], fullVersionList: [{ brand: 'Chromium', version: mj + '.0.0.0' }, { brand: 'Google Chrome', version: mj + '.0.0.0' }, { brand: 'Not-A.Brand', version: '99.0.0.0' }], fullVersion: mj + '.0.0.0', platform: 'Windows', platformVersion: '10.0.0', architecture: 'x86', bitness: '64', model: '', mobile: false };
  } catch (_) { /* 取不到版本就沿用旧 UA */ }
}
const UA_SESS = new WeakMap();   // page -> 保持连着的 CDP 会话（断开后 UA 覆盖会失效）
async function setDesktopUa(page) {
  // 用 CDP 的 Emulation.setUserAgentOverride 一次性设置 UA + platform + 语言 + Client Hints（主线程）；
  // Web Worker / Service Worker 是独立的执行环境，不吃页面的 platform 覆盖：要在 worker 刚创建、还停在调试器等待状态时，
  // 对它单独设置 UA/语言，并把 WorkerNavigator.platform 改成 Win32，再放行（本地真 Chromium 实测 worker 里 platform/language/languages 都与主线程一致）
  // acceptLanguage 只能写 'zh-CN,zh,en'（不带 q 值）：带 q 值会被当成 languages 数组元素；请求头里的 q 值 Chrome 自己补
  try {
    let c = UA_SESS.get(page);
    if (!c) {
      c = typeof page.createCDPSession === 'function' ? await page.createCDPSession() : await page.target().createCDPSession();
      UA_SESS.set(page, c);
      c.on('Target.attachedToTarget', async (ev) => {
        let child = null;
        try {
          child = c.connection().session(ev.sessionId);
          const o = { userAgent: DESKTOP_UA, acceptLanguage: 'zh-CN,zh,en', platform: 'Win32' };
          if (DESKTOP_META) o.userAgentMetadata = DESKTOP_META;
          if (child) await child.send('Emulation.setUserAgentOverride', o).catch(() => {});
          if (child && /worker/i.test(String((ev.targetInfo && ev.targetInfo.type) || ''))) {
            await child.send('Runtime.evaluate', { expression: "try{Object.defineProperty(WorkerNavigator.prototype,'platform',{get:function(){return 'Win32'},configurable:true})}catch(e){}" }).catch(() => {});
          }
        } catch (_) { /* 忽略：不能因为这里出错让 worker 卡住，下面一定放行 */ }
        try { if (child && ev.waitingForDebugger) await child.send('Runtime.runIfWaitingForDebugger'); } catch (_) { /* 忽略 */ }
      });
      await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    }
    const o = { userAgent: DESKTOP_UA, acceptLanguage: 'zh-CN,zh,en', platform: 'Win32' };
    if (DESKTOP_META) o.userAgentMetadata = DESKTOP_META;
    await c.send('Emulation.setUserAgentOverride', o);
    return;
  } catch (_) { /* 退回旧做法 */ }
  try { await page.setUserAgent(DESKTOP_UA, DESKTOP_META || undefined); } catch (__) { try { await page.setUserAgent(DESKTOP_UA); } catch (___) { /* 忽略 */ } }
  try { await page.evaluateOnNewDocument(() => { try { Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Win32', configurable: true }); } catch (_) { /* 忽略 */ } }); } catch (_) { /* 忽略 */ }
}
async function applyTz(page) {
  const tz = String(process.env.AEGNT_TZ || '').trim();
  if (!tz) return;
  try { await page.emulateTimezone(tz); } catch (_) { /* 时区名不对或页面已关：忽略 */ }
}
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1366, height: 800, deviceScaleFactor: 1 };
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const { clip, sleep } = require('../core/util');

/* 设置视口，并让页面里读到的「屏幕」和视口一致。
 * puppeteer 的 setViewport 只设了视口（innerWidth/innerHeight），没设 screen / availWidth / device-width；
 * 无头 Chrome 没有真实屏幕，这些值会停在 800×600，用 screen.width、device-width 媒体查询算缩放 / 比例的页面就会按错的尺寸排版。
 * 这里在 setViewport 之后，用同一个 CDP 会话（不新开会话：会话一断开，覆盖就会被清掉）补发一次带 screenWidth/screenHeight 的覆盖。 */
async function setVp(page, vp) {
  await page.setViewport(vp);
  try {
    const c = typeof page._client === 'function' ? page._client() : page._client;
    if (c && typeof c.send === 'function') {
      await c.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor || 1, mobile: !!vp.isMobile,
        screenWidth: vp.width, screenHeight: vp.height, positionX: 0, positionY: 0,
        screenOrientation: vp.width > vp.height ? { angle: 90, type: 'landscapePrimary' } : { angle: 0, type: 'portraitPrimary' },
      });
    }
  } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }   // 老版本拿不到内部会话时，退回只有视口的旧行为，不影响使用
}

/* ---------- 自适应等待：代替写死的 sleep ----------
 * 以前点一下固定等 300ms、打开页面最多再等 4 秒网络空闲：接口比 300ms 慢时读到的是旧页面（结果不对），
 * 页面有轮询 / 心跳时每次都白等满 4 秒。现在：
 *   ① 还有请求没回来、或页面还在变 → 继续等（上限 max）；
 *   ② 看到「动作之后页面确实变化过，并且已经安静」这个正面证据 → 立刻往下走（比固定等待快）；
 *   ③ 没看到任何变化 → 仍然等满原来的固定时间 floor 才往下走（和旧版一样，防止漏掉定时器 / 动画触发的延迟更新）。
 * 所以结果不会比旧版差：快的时候更快，慢的时候等得更准。后台长连接（>2.5 秒没结束的请求）不算「忙」。
 * 想完全回到旧的固定等待：AEGNT_BROWSER_LEGACY_WAITS=1。 */
const LEGACY_WAITS = process.env.AEGNT_BROWSER_LEGACY_WAITS === '1';
const BG_REQ_MS = 1200;   // 默认：超过 1.2 秒还没结束的请求当作后台长连接 / 流式响应（比如聊天的流式回复），不再等它
function makePending() {
  const m = new Map(); let last = Date.now();
  return {
    add(r) { let t = ''; try { t = r.resourceType(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } if (t === 'websocket' || t === 'eventsource' || t === 'media' || t === 'ping') return; m.set(r, { t0: Date.now(), type: t, got: false }); last = Date.now(); },
    got(r) { const e = m.get(r); if (e) e.got = true; last = Date.now(); },   // 响应头已到
    del(r) { m.delete(r); last = Date.now(); },
    // aware：动作后的等待里，已经开始返回数据的 fetch / XHR（流式回复、长轮询）不再算「忙」；页面加载阶段的图片 / 脚本 / 样式要等完整下载
    busy(bgMs, aware) { const now = Date.now(); let n = 0; for (const e of m.values()) { if (now - e.t0 >= (bgMs || BG_REQ_MS)) continue; if (aware && e.got && (e.type === 'fetch' || e.type === 'xhr')) continue; n++; } return n; },
    quietMs() { return Date.now() - last; },
  };
}
// o: { since 动作开始时刻(ms), floor 没看到变化时的保底等待(=旧版固定值), min 看到变化后的最短等待, quiet 页面安静多久算稳,
//      max 等请求回来的上限, domMax 只是页面一直在动（计时器 / 动画）时，超过 floor 后最多再等多久（默认 0：不会比旧版固定等待更慢）,
//      bg 多久没结束的请求算后台, aware 是否忽略已开始返回数据的 fetch/XHR（默认 true；页面加载阶段传 false） }
async function settle(page, pend, o) {
  o = o || {};
  const floor = o.floor == null ? 300 : o.floor;
  if (LEGACY_WAITS) { if (floor) await sleep(floor); return; }
  const since = o.since || Date.now();
  const min = o.min == null ? 60 : o.min, quiet = o.quiet || 120;
  const aware = o.aware !== false;
  const maxNet = Math.max(floor, min, o.max || 3000), maxDom = Math.min(maxNet, Math.max(floor, min) + (o.domMax == null ? 0 : o.domMax));
  const t0 = Date.now();
  await sleep(Math.min(min, maxNet));
  for (;;) {
    const el = Date.now() - t0;
    if (el >= maxNet) return;
    if (pend && (pend.busy(o.bg, aware) > 0 || pend.quietMs() < 100)) { await sleep(30); continue; }   // 还有请求没回来 / 刚有请求结束：等
    let r = null;
    try { r = await page.evaluate((s0) => { const b = window.__bm || 0; return { q: Date.now() - b, m: b >= s0 }; }, since); } catch (_) { r = null; }   // 页面正在跳转：上下文没了，稍等再看
    if (r === null) { await sleep(120); continue; }
    if (r.q >= quiet && (r.m || el >= floor)) return;   // 变化过且已安静 → 马上走；没变化 → 等满旧版固定时间
    if (el >= maxDom) return;                            // 页面一直在动（计时器 / 动画）：不无限等
    await sleep(Math.min(40, Math.max(15, quiet - Math.max(0, r.q))));
  }
}

/* ---------- 登录状态判断：读页面元素 + Cookie，不靠看图 ----------
 * 以前「有没有登录」全靠模型看截图：头像还没画出来、截图被压得很小、或模型被自动换成看不了图的，都会被说成「没登录」。
 * 现在浏览器自己判断，结果放在返回值 login_state 里，模型以它为准。目前认识：抖音。 */
const LOGIN_SITES = [
  { site: 'douyin', name: '抖音', host: /(^|\.)douyin\.com$/i, cookieUrl: 'https://www.douyin.com/', cookieName: /^sessionid(_ss)?$/, cookieDom: /douyin\.com$/i },
];
function loginSiteOf(u) { try { const h = new URL(u).hostname; return LOGIN_SITES.find((s) => s.host.test(h)) || null; } catch (_) { return null; } }
// 在页面里跑：顶部有没有「登录」按钮 / 登录弹窗，右上角有没有头像
function loginProbeInPage() {
  const W = window.innerWidth;
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const top = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < 130; };
  let loginBtn = false;
  if (document.body) {
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n, k = 0;
    while ((n = tw.nextNode()) && k++ < 6000) {
      const v = n.nodeValue; if (!v || v.length > 8) continue;
      const t = v.trim();
      if (t === '登录' || t === '登录/注册') { const el = n.parentElement; if (vis(el) && top(el)) { loginBtn = true; break; } }
      else if (t === '扫码登录' || t === '验证码登录' || t === '密码登录') { if (vis(n.parentElement)) { loginBtn = true; break; } }
    }
  }
  let avatar = false;
  for (const im of document.images) {
    if (!vis(im) || !top(im)) continue;
    const r = im.getBoundingClientRect();
    if (r.left < W * 0.45 || r.width < 20 || r.width > 90 || Math.abs(r.width - r.height) > 8) continue;   // 头像：右上角、接近正方形
    const host = im.closest('[data-e2e]');
    const hint = (im.currentSrc || im.src || '') + ' ' + (im.getAttribute('data-e2e') || '') + ' ' + (host ? host.getAttribute('data-e2e') : '');
    if (/avatar/i.test(hint)) { avatar = true; break; }
  }
  return { loginBtn, avatar, ready: !!document.body && document.readyState !== 'loading' && document.body.innerText.length > 20 };
}
// Muse 的登录页 / 地区限制不像抖音那样有固定 sessionid 名称，直接检查可见 UI，不猜 Cookie 名。
function cookiePreflight(owner, targetUrl, bind) {
  if (!owner || !COOKIES || typeof COOKIES.list !== 'function') return null;
  try {
    const host = new URL(String(targetUrl || '')).hostname.toLowerCase();
    if (!host || !host.includes('.')) return null;
    const group = COOKIES.groupOf(host);
    const row = COOKIES.list(owner).find((x) => x.group === group) || null;
    const accounts = row ? (row.accounts || []).map((x) => ({ label: String(x.label || '账号'), count: Number(x.count) || 0, needLogin: !!x.needLogin, stale: !!x.stale, expiresDays: x.expiresDays == null ? null : Number(x.expiresDays), isDefault: !!x.isDefault })) : [];
    const selectedId = bind && bind[group] ? String(bind[group]) : '';
    const selected = (row && row.accounts || []).find((x) => selectedId && x.id === selectedId) || (row && row.accounts || []).find((x) => x.isDefault) || null;
    return { host, group, saved: accounts.length, accounts, selected: selected ? { label: String(selected.label || '账号'), needLogin: !!selected.needLogin, stale: !!selected.stale, count: Number(selected.count) || 0 } : null, note: selected ? '已在首次导航前选择并注入默认 / 绑定 Cookie；还需用页面 UI 验证是否真正登录。' : '没有可用的已保存 Cookie 档案；将进入网站自身的登录流程。' };
  } catch (_) { return null; }
}

function museLoginProbeInPage() {
  const text = (document.body && document.body.innerText || '').slice(0, 12000);
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 3 && r.height > 3 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
  const inputs = [...document.querySelectorAll('input')].filter(vis).map((x) => ({ type: (x.type || '').toLowerCase(), placeholder: x.placeholder || '', aria: x.getAttribute('aria-label') || '' }));
  const loginForm = /Log in or create an account|Mobile number or email|登录或创建账号|手机号或邮箱/i.test(text) || inputs.some((x) => /email|phone|mobile/i.test(x.type + ' ' + x.placeholder + ' ' + x.aria));
  const restricted = /Muse (?:isn't|is not) available in your country or region|not available in your country or region|尚未在你的国家或地区开放|暂未在你所在的国家或地区开放|加入等候名单|join the waitlist|waitlist/i.test(text);
  const logout = /\b(log ?out|sign ?out)\b|退出登录/i.test(text);
  const chatComposer = [...document.querySelectorAll('textarea,[contenteditable="true"],input')].some(vis);
  const chatSignal = /New chat|Ask Muse|Message Muse|What can I help|Start a conversation|新对话|给 Muse 发消息/i.test(text);
  return { loginForm, restricted, logout, chatComposer, chatSignal, title: document.title || '', text: text.slice(0, 1800), inputs: inputs.slice(0, 8) };
}
// 浏览器里这个网站的登录 Cookie（读失败返回 null，表示「不知道」而不是「没有」）
async function siteCookies(page, site) {
  let list = null;
  try {
    const cdp = typeof page.createCDPSession === 'function' ? await page.createCDPSession() : await page.target().createCDPSession();
    try { const r = await cdp.send('Network.getCookies', { urls: [site.cookieUrl] }); list = (r && r.cookies) || []; } finally { try { await cdp.detach(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
  } catch (_) { try { list = await page.cookies(site.cookieUrl); } catch (__) { list = null; } }
  if (list === null) return { known: false };
  const hit = list.filter((c) => site.cookieName.test(c.name) && c.value);
  const exps = hit.map((c) => c.expires).filter((e) => e > 0);
  return { known: true, has: hit.length > 0, days: exps.length ? Math.max(0, Math.round((Math.min(...exps) - Date.now() / 1000) / 86400)) : null };
}
function decideLogin(site, cookie, p, timedOut) {
  const base = { site: site.site, name: site.name };
  const ev = [];
  if (cookie.known && !cookie.has) return Object.assign(base, { loggedIn: false, evidence: ['浏览器里没有' + site.name + '的 sessionid Cookie'] });
  if (cookie.known) ev.push('有 sessionid Cookie' + (cookie.days != null ? '（约 ' + cookie.days + ' 天后过期）' : ''));
  if (p && p.loginBtn) { ev.push('页面上有「登录」按钮或登录弹窗'); return Object.assign(base, { loggedIn: false, evidence: ev }); }
  if (p && p.avatar) { ev.push('右上角有用户头像'); return Object.assign(base, { loggedIn: true, evidence: ev }); }
  if (timedOut && p && p.ready && cookie.known) { ev.push('页面没有「登录」按钮（没找到头像元素，可能是页面版式不同）'); return Object.assign(base, { loggedIn: true, confidence: 'low', evidence: ev }); }
  return Object.assign(base, { loggedIn: null, evidence: ev.concat(['页面还没画完，暂时判断不了']) });
}
function loginNotes(st, cookie, saved) {
  if (st.loggedIn === true) {
    st.note = '已登录。以此为准：不要因为截图里没看到头像、页面慢，就说没登录。';
    if (cookie && cookie.days != null && cookie.days <= 3) st.cookieHint = st.name + '登录 Cookie 约 ' + cookie.days + ' 天后过期，到期前请让用户重新导入。';
  } else if (st.loggedIn === false) {
    st.note = '未登录。';
    if (saved && saved.saved === false) st.cookieHint = '服务器里没有这个账号可用的' + st.name + ' Cookie（没导入或已过期）：请用户在手机/电脑浏览器登录' + st.name + '网页版后，用 Cookie-Editor 导出 Cookie 重新导入。';
    else if (saved && saved.saved && cookie && cookie.known && !cookie.has) st.cookieHint = 'Cookie 已保存但没有写进浏览器，请用户重新导入。';
    else if (saved && saved.saved) st.cookieHint = 'Cookie 已写入浏览器，但' + st.name + '不认：多半是已被下线或过期，也可能换了 IP / 环境被风控；请用户重新登录网页版后再导出、导入。';
    else if (!saved) st.cookieHint = '这个浏览器没有载入已导入的 Cookie（只有聊天里的实时浏览器才会载入）。';
  } else {
    st.note = '暂时无法确定（页面还没画完）。不要凭截图猜：请再调用一次 browser（url 和 actions 留空）重新取状态。';
  }
  return st;
}
// 等到「登录按钮或头像」这类关键元素出现再下结论（最多 maxMs），页面慢也不会误判
async function awaitLoginState(page, site, maxMs, saved) {
  const cookie = await siteCookies(page, site);
  const t0 = Date.now();
  for (;;) {
    let p = null;
    try { p = await page.evaluate(loginProbeInPage); } catch (_) { p = null; }
    const el = Date.now() - t0, timedOut = el >= maxMs;
    const st = decideLogin(site, cookie, p, timedOut);
    if (st.loggedIn !== null || timedOut) { st.waitedMs = el; return loginNotes(st, cookie, saved); }
    await sleep(300);
  }
}

// 在页面里跑的诊断：文本、可交互元素、布局问题
function diagnoseInPage(intendedW) {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const sel = (el) => {
    if (el.id) return '#' + el.id;
    const tid = el.getAttribute('data-testid'); if (tid) return '[data-testid="' + tid + '"]';
    const part = (e) => {
      let s = e.tagName.toLowerCase();
      if (e.className && typeof e.className === 'string' && e.className.trim()) s += '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.');
      else if (e.parentElement) { const same = [...e.parentElement.children].filter((c) => c.tagName === e.tagName); if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(e) + 1) + ')'; }
      return s;
    };
    let cur = el; const parts = [part(el)];
    for (let k = 0; k < 3 && cur.parentElement && cur.parentElement !== document.body; k++) { cur = cur.parentElement; if (cur.id) { parts.unshift('#' + cur.id); break; } parts.unshift(part(cur)); }
    return parts.join(' > ');
  };
  // 手机模拟下页面被撑宽时 innerWidth 会跟着变大，所以用「本来应有的宽度」判断溢出
  const vw = intendedW || window.innerWidth;
  const inter = [...document.querySelectorAll('button,a[href],input,select,textarea,[role=button],[onclick]')].filter(vis).slice(0, 40).map((el) => ({
    sel: sel(el), tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 30), disabled: el.disabled || undefined,
  }));
  const overflowX = document.documentElement.scrollWidth > vw + 1;
  const wide = overflowX ? [...document.querySelectorAll('body *')].filter((el) => vis(el) && el.getBoundingClientRect().right > vw + 2).slice(0, 6).map((el) => sel(el) + '（右边缘 ' + Math.round(el.getBoundingClientRect().right) + 'px）') : [];
  const smallTap = [...document.querySelectorAll('button,a[href],input,select,[role=button]')].filter((el) => { if (!vis(el)) return false; const r = el.getBoundingClientRect(); return r.width < 28 || r.height < 28; }).slice(0, 6).map((el) => sel(el) + ' ' + Math.round(el.getBoundingClientRect().width) + '×' + Math.round(el.getBoundingClientRect().height));
  const brokenImgs = [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && i.src).slice(0, 6).map((i) => i.src.slice(0, 120));
  const noLabelInputs = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter((el) => vis(el) && !el.id && !el.getAttribute('aria-label') && !el.placeholder && !el.closest('label')).length;
  return {
    title: document.title, url: location.href, viewport: vw + '×' + window.innerHeight, layoutViewport: window.innerWidth !== vw ? window.innerWidth + '（被内容撑宽）' : undefined,
    text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 2500),
    // 3D 页面「渲染循环已经画出第一帧」的标志（KIT 打的）；和只看得见的文字（排除 opacity:0 / 隐藏元素：innerText 会把 opacity:0 的文字算进去）
    ready: !!(document.body && document.body.getAttribute('data-ready') === '1'),
    visibleText: (() => {
      try {
        if (!document.body) return '';
        const out = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n, cnt = 0;
        while ((n = w.nextNode()) && cnt++ < 3000) {
          const t = (n.nodeValue || '').trim(); if (!t) continue;
          let e = n.parentElement, ok = true;
          for (let k = 0; e && k < 12; k++, e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) { ok = false; break; } }
          if (ok) out.push(t);
        }
        return out.join('\n').slice(0, 2500);
      } catch (_) { return null; }
    })(),
    counts: { buttons: document.querySelectorAll('button').length, links: document.querySelectorAll('a[href]').length, inputs: document.querySelectorAll('input,select,textarea').length, images: document.images.length, scripts: document.scripts.length },
    viewportMeta: !!document.querySelector('meta[name=viewport]'),
    layout: { horizontalOverflow: overflowX, overflowingElements: wide, tinyTapTargets: smallTap, brokenImages: brokenImgs, unlabeledInputs: noLabelInputs || undefined },
    interactive: inter,
  };
}

async function findByText(page, text) {
  // 先找主页面，再找各个 iframe（很多网站的登录框、区号下拉都在 iframe 里）
  const frames = [page.mainFrame ? page.mainFrame() : page].concat((page.frames ? page.frames() : []).filter((f) => f !== (page.mainFrame && page.mainFrame())));
  for (const fr of frames) {
    try {
      const h = await fr.evaluateHandle((t) => {
        const cand = [...document.querySelectorAll('button,a,[role=button],[role=option],input[type=button],input[type=submit],label,li,summary,span,div,p,h1,h2,h3,td')]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && ((e.innerText || e.value || '').trim().includes(t)); })
          .sort((a, b) => (a.innerText || a.value || '').length - (b.innerText || b.value || '').length);
        return cand[0] || null;
      }, text);
      const el = h.asElement();
      if (el) return el;
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  }
  throw new Error('页面上找不到文字「' + text + '」（主页面和 iframe 都找过了）');
}
// 按 selector 找输入框：主页面找不到就去各个 iframe 里找，返回第一个看得见的
/* 【修复 5.2.2】增强 iframe 操作可靠性：检查 frame.isDetached()、跨域静默失败处理 */
async function findInFrames(page, sel, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const mainFrame = page.mainFrame ? page.mainFrame() : page;
    const allFrames = [mainFrame].concat((page.frames ? page.frames() : []).filter((f) => f !== mainFrame));
    for (const fr of allFrames) {
      /* 【修复 5.2.2】跳过已分离的 iframe */
      try { if (typeof fr.isDetached === 'function' && fr.isDetached()) continue; } catch (_) { continue; }
      try {
        const els = await fr.$$(sel);
        for (const el of els) {
          try {
            const b = await el.boundingBox();
            if (b && b.width > 0 && b.height > 0) return el;
          } catch (_) { /* 元素可能在跨域 iframe 中不可访问，静默跳过 */ }
        }
      } catch (e) {
        /* 【修复 5.2.2】跨域 iframe evaluateHandle 会静默失败，记录但不中断 */
        const msg = String(e.message || e);
        if (!msg.includes('cross-origin') && !msg.includes('detached')) {
          // 非预期错误也不中断搜索
        }
      }
    }
    await sleep(250);
  }
  throw new Error('找不到 ' + sel + '（主页面和 iframe 都找过了）。登录框在 iframe 里时，先按坐标点一下输入框，再用 type 不带 selector 直接打字');
}


/* 测试账号：只放在 config.json（或环境变量）里，不写进代码。
 * 模型只会看到占位符 {{TEST_EMAIL}} / {{TEST_PASSWORD}}，真实值只在这里替换、只发给浏览器，
 * 返回结果和日志里会被抹掉，不会进入模型上下文。 */
function readCfg() { try { return JSON.parse(fs.readFileSync(require('../core/paths').CONFIG_FILE, 'utf8')) || {}; } catch (_) { return {}; } }
function testAccount() {
  const f = readCfg();
  const email = process.env.AEGNT_TEST_EMAIL || f.AEGNT_TEST_EMAIL || '';
  const password = process.env.AEGNT_TEST_PASSWORD || f.AEGNT_TEST_PASSWORD || '';
  return { email, password, ok: !!(email && password) };
}
// 开发者的谷歌账号（config.json 的 AEGNT_GOOGLE_EMAIL / AEGNT_GOOGLE_PASSWORD）：给 AI 登录谷歌 / 「用谷歌登录」用
function googleAccount() {
  const f = readCfg();
  const email = process.env.AEGNT_GOOGLE_EMAIL || f.AEGNT_GOOGLE_EMAIL || '';
  const password = process.env.AEGNT_GOOGLE_PASSWORD || f.AEGNT_GOOGLE_PASSWORD || '';
  return { email, password, ok: !!(email && password) };
}
// 开发者的手机号（config.json 的 AEGNT_PHONE）：手机装了短信转发 APK，收到的验证码会自动转到服务器，AI 用 {{PHONE}} 填手机号、用 sms_code 动作取验证码
function phoneNumber() {
  const f = readCfg();
  const n = String(process.env.AEGNT_PHONE || f.AEGNT_PHONE || '').replace(/[^\d+]/g, '');
  return { number: n, ok: !!n };
}
const SECRET_RE = /\{\{\s*((TEST|GOOGLE)_(EMAIL|PASSWORD)|PHONE)\s*\}\}/;
// 占位符只对开发者账号生效：普通用户的任务里出现这些占位符，直接报错，真实账号密码不会被替换、更不会被输入到任何页面
function fillSecrets(v, dev) {
  const t = String(v == null ? '' : v);
  if (!SECRET_RE.test(t)) return t;
  if (!dev) throw new Error('测试账号 / 谷歌账号是开发者专用的，普通用户不能使用。需要登录请告诉用户用「接管」自己在窗口里登录，不要索要密码。');
  const tst = testAccount(), g = googleAccount();
  const ph = phoneNumber();
  if (/\{\{\s*PHONE\s*\}\}/.test(t) && !ph.ok) throw new Error('服务器没配手机号（config.json 的 AEGNT_PHONE）');
  if (/GOOGLE_/.test(t) && !g.ok) throw new Error('服务器没配谷歌账号（config.json 的 AEGNT_GOOGLE_EMAIL / AEGNT_GOOGLE_PASSWORD）');
  return t.replace(/\{\{\s*TEST_EMAIL\s*\}\}/g, tst.email).replace(/\{\{\s*TEST_PASSWORD\s*\}\}/g, tst.password)
    .replace(/\{\{\s*GOOGLE_EMAIL\s*\}\}/g, g.email).replace(/\{\{\s*GOOGLE_PASSWORD\s*\}\}/g, g.password)
    .replace(/\{\{\s*PHONE\s*\}\}/g, ph.number);
}
function scrubSecrets(v) {
  const acc = testAccount(), g = googleAccount();
  let s = String(v == null ? '' : v);
  if (acc.password) s = s.split(acc.password).join('{{TEST_PASSWORD}}');
  if (acc.email) s = s.split(acc.email).join('{{TEST_EMAIL}}');
  if (g.password) s = s.split(g.password).join('{{GOOGLE_PASSWORD}}');
  if (g.email) s = s.split(g.email).join('{{GOOGLE_EMAIL}}');
  const ph = phoneNumber(); if (ph.number && ph.number.length >= 8) s = s.split(ph.number).join('{{PHONE}}');
  return require('../core/redact').redact(s);   // 卡号/安全码/有效期等支付信息不进工具结果与日志
}


/* ---------- 坐标 / 滑动 / 容器滚动 / 换画面 / 页面状态核对 ---------- */
const clampN = (n, a, b) => Math.max(a, Math.min(b, n));
async function withCdp(page, fn) {
  const c = typeof page.createCDPSession === 'function' ? await page.createCDPSession() : await page.target().createCDPSession();
  try { return await fn(c); } finally { try { await c.detach(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
}
// 千问 3 / 3.5 这类模型回答的坐标是「截图的 0~1000 比例」（左上 (0,0)、右下 (1000,1000)），不是像素：
// opts.relCoords 打开时，动作里的 x/y、x1/y1、x2/y2 先按视口换算成像素（x、y 都 ≤ 1 的当作 0~1 比例，原样保留）
function relToPx(page, a) {
  const vp = page.viewport() || { width: 390, height: 844 };
  const b = Object.assign({}, a);
  [['x', 'y'], ['x1', 'y1'], ['x2', 'y2']].forEach(([kx, ky]) => {
    if (b[kx] == null || b[ky] == null) return;
    const x = Number(b[kx]), y = Number(b[ky]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x <= 1 && y <= 1)) return;
    b[kx] = Math.round(Math.min(1000, x) / 1000 * vp.width * 10) / 10;
    b[ky] = Math.round(Math.min(1000, y) / 1000 * vp.height * 10) / 10;
  });
  if (GESTURE && GESTURE.isGestureType(String(b.type || b.action || ''))) {   // 手势里嵌套的坐标（pointers[].points、steps、from / to、points 等）一并换算
    return GESTURE.mapCoords(b, (x, y) => ((!Number.isFinite(x) || !Number.isFinite(y) || (x <= 1 && y <= 1)) ? [x, y] : [Math.round(Math.min(1000, x) / 1000 * vp.width * 10) / 10, Math.round(Math.min(1000, y) / 1000 * vp.height * 10) / 10]));
  }
  return b;
}
// 坐标：默认是视口里的 CSS 像素；x、y 都在 0~1 之间时按视口比例换算
function toPoint(page, x, y) {
  const vp = page.viewport() || { width: 390, height: 844 };
  x = Number(x); y = Number(y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('坐标必须是数字（x、y）');
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) { x *= vp.width; y *= vp.height; }
  if (x < 0 || y < 0 || x > vp.width || y > vp.height) throw new Error('坐标 (' + Math.round(x) + ',' + Math.round(y) + ') 超出页面视口 ' + vp.width + '×' + vp.height);
  return { x, y };
}
async function elemAt(page, x, y) {
  try {
    return await page.evaluate((px, py) => {
      const e = document.elementFromPoint(px, py); if (!e) return '该位置没有元素';
      return e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0].slice(0, 24) : '') + (String(e.innerText || e.getAttribute('aria-label') || '').trim() ? '「' + String(e.innerText || e.getAttribute('aria-label')).trim().replace(/\s+/g, ' ').slice(0, 16) + '」' : '');
    }, x, y);
  } catch (_) { return '?'; }
}
// 按坐标点一下：触摸视口（手机画面）发触摸点按，电脑画面发真鼠标点击
async function tapAt(page, x, y) {
  const vp = page.viewport() || {};
  const target = await elemAt(page, x, y);
  if (vp.hasTouch) {
    await withCdp(page, async (c) => {
      await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await sleep(60);
      await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    });
  } else {
    await page.mouse.move(x, y); await sleep(40);
    await page.mouse.down(); await sleep(60); await page.mouse.up();
  }
  return target;
}
// 滑动。direction 是「手指」的滑动方向：up = 手指向上滑（页面内容往下走）。也可以给起止坐标 x1,y1,x2,y2。
// 手机画面：真触摸（touchStart → 多次 touchMove → touchEnd，和用户在小窗里用手指滑一样）；电脑画面：给方向 = 滚轮，给起止坐标 = 按住鼠标拖动
async function swipeAction(page, a) {
  const vp = page.viewport() || { width: 390, height: 844 };
  const W = vp.width, H = vp.height;
  const hasPts = a.x1 != null && a.y1 != null && a.x2 != null && a.y2 != null;
  let x1, y1, x2, y2;
  if (hasPts) {
    const p1 = toPoint(page, a.x1, a.y1), p2 = toPoint(page, a.x2, a.y2);
    x1 = p1.x; y1 = p1.y; x2 = p2.x; y2 = p2.y;
  } else {
    const dir = String(a.direction || 'up').toLowerCase();
    if (!/^(up|down|left|right)$/.test(dir)) throw new Error('swipe 的 direction 只能是 up/down/left/right（手指滑动的方向），或者给 x1,y1,x2,y2');
    const c = (a.x != null && a.y != null) ? toPoint(page, a.x, a.y) : { x: W / 2, y: H / 2 };
    let dist = a.distance != null ? Math.abs(Number(a.distance)) : 0;
    if (!Number.isFinite(dist) || dist <= 0) dist = (dir === 'left' || dir === 'right') ? W * 0.6 : H * 0.5;
    else if (dist <= 1) dist *= (dir === 'left' || dir === 'right') ? W : H;   // 0~1 当比例
    const dx = dir === 'left' ? -dist : dir === 'right' ? dist : 0, dy = dir === 'up' ? -dist : dir === 'down' ? dist : 0;
    x1 = c.x - dx / 2; y1 = c.y - dy / 2; x2 = c.x + dx / 2; y2 = c.y + dy / 2;
  }
  x1 = clampN(x1, 1, W - 1); x2 = clampN(x2, 1, W - 1); y1 = clampN(y1, 1, H - 1); y2 = clampN(y2, 1, H - 1);
  const dur = clampN(Number(a.duration) || 450, 120, 2500), steps = 14;
  const ease = (t) => 1 - Math.pow(1 - t, 2);
  let scrollBefore = null;
  try { scrollBefore = await page.evaluate(() => Math.round(window.scrollY)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  let how;
  if (vp.hasTouch) {
    how = '触摸';
    await withCdp(page, async (c) => {
      await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1, id: 1 }] });
      for (let k = 1; k <= steps; k++) {
        const t = ease(k / steps);
        await c.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t, id: 1 }] });
        await sleep(dur / steps);
      }
      await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    });
  } else if (hasPts) {
    how = '鼠标拖动';
    await page.mouse.move(x1, y1); await page.mouse.down();
    for (let k = 1; k <= steps; k++) { const t = ease(k / steps); await page.mouse.move(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t); await sleep(dur / steps); }
    await page.mouse.up();
  } else {
    how = '滚轮';
    // 手指向上滑 = 内容往下走 = 滚轮 deltaY 为正
    await withCdp(page, async (c) => { await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: (x1 + x2) / 2, y: (y1 + y2) / 2, deltaX: x1 - x2, deltaY: y1 - y2 }); });
  }
  let scrollAfter = null;
  try { await sleep(120); scrollAfter = await page.evaluate(() => Math.round(window.scrollY)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  const moved = (scrollBefore != null && scrollAfter != null) ? (scrollBefore === scrollAfter ? '；页面滚动位置没变（可能已到头，或滑动发生在页面内的某个区域里）' : '；页面滚动位置 ' + scrollBefore + ' → ' + scrollAfter) : '';
  return 'swiped（' + how + '）(' + Math.round(x1) + ',' + Math.round(y1) + ')→(' + Math.round(x2) + ',' + Math.round(y2) + ')' + moved;
}
// 滚动页面里的某个区域：selector 指定元素，或 at:{x,y} 指定该点下面的区域；自动向上找到最近的可滚动容器。dy/dx 是相对滚动量，to 是 top/bottom
async function scrollInside(page, a) {
  const o = { sel: a.selector ? String(a.selector) : '', px: null, py: null, dx: Number(a.dx) || 0, dy: Number(a.dy) || 0, to: a.to ? String(a.to) : '' };
  if (a.at && a.at.x != null && a.at.y != null) { const p = toPoint(page, a.at.x, a.at.y); o.px = p.x; o.py = p.y; }
  const r = await page.evaluate((o) => {
    let el = null;
    if (o.sel) el = document.querySelector(o.sel); else if (o.px != null) el = document.elementFromPoint(o.px, o.py);
    if ((o.sel || o.px != null) && !el) return { err: '找不到要滚动的元素' };
    const can = (e) => { const cs = getComputedStyle(e); return (/(auto|scroll|overlay)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1) || (/(auto|scroll|overlay)/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 1); };
    let t = el; while (t && t !== document.body && t !== document.documentElement && !can(t)) t = t.parentElement;
    if (!t || t === document.body || t === document.documentElement) t = document.scrollingElement || document.documentElement;
    const b = { top: Math.round(t.scrollTop), left: Math.round(t.scrollLeft) };
    if (o.to === 'top') t.scrollTop = 0; else if (o.to === 'bottom') t.scrollTop = t.scrollHeight; else t.scrollBy({ top: o.dy, left: o.dx, behavior: 'instant' });
    return { tag: t.tagName.toLowerCase() + (t.id ? '#' + t.id : ''), before: b, after: { top: Math.round(t.scrollTop), left: Math.round(t.scrollLeft) }, max: Math.round(t.scrollHeight - t.clientHeight) };
  }, o);
  if (r.err) throw new Error(r.err);
  const same = r.before.top === r.after.top && r.before.left === r.after.left;
  return 'scrolled ' + r.tag + ' 纵向 ' + r.before.top + ' → ' + r.after.top + '（最大 ' + r.max + '）' + (same ? '；位置没变，已经到头或这里不能滚动' : '');
}
// 换手机 / 电脑画面：保留当前网页（网址、登录态不变），只换视口尺寸和 UA。puppeteer 在手机 / 触摸标志变化时会自己重新加载页面，让网站按新尺寸重新排版
function parseViewMode(m) {
  m = String(m == null ? '' : m).toLowerCase();
  if (/mobile|phone|手机|移动|android|ios|iphone/.test(m)) return 'mobile';
  if (/desktop|pc|电脑|桌面|computer|laptop/.test(m)) return 'desktop';
  throw new Error('viewport 动作需要 mode：\"mobile\"（手机画面）或 \"desktop\"（电脑画面）');
}
async function applyView(page, mode, LS, view, wait) {
  const m = parseViewMode(mode), toMobile = m === 'mobile';
  let vp;
  if (toMobile) {
    const w = Math.round(clampN(Number(view && view.w) >= 300 && Number(view && view.w) <= 820 ? Number(view.w) : MOBILE.width, 320, 480));
    vp = Object.assign({}, MOBILE, { width: w, height: Math.round(clampN(w * 1.9, 560, 900)) });
  } else vp = LS ? LIVE_DESKTOP : DESKTOP;
  const cur = page.viewport() || {};
  if (cur.width === vp.width && cur.height === vp.height && !!cur.isMobile === !!vp.isMobile && !!cur.hasTouch === !!vp.hasTouch) return '已经是' + (toMobile ? '手机' : '电脑') + '画面，没有改动';
  const t0 = Date.now();
  // 手机 / 触摸标志变化时 puppeteer 会重新加载页面；页面卡在加载（视频、慢请求）时这一步可能一直不返回，把整次调用拖到超时。
  // 给它 12 秒上限，超过就如实报错，让模型改用 browser 的 viewport 参数重新打开（那条路径是新页面直接用目标尺寸，不会卡）。
  const cap = (pr, what) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error(what + '超过 12 秒没有返回，页面可能卡在加载。请改用 browser 的 viewport 参数（mobile / desktop）带 url 重新打开页面，不要再用 viewport 动作。')), 12000))]);
  /* 【修复 5.2.4】UA 和 viewport 变更并行执行，总等待从 24s 降至 12s */
  await Promise.all([
    cap((toMobile ? page.setUserAgent(MOBILE_UA) : setDesktopUa(page)), '切换 UA '),
    cap(setVp(page, vp), '切换视口'),
  ]);
  if (LS) await cap(LS.setView(vp, toMobile ? MOBILE_UA : DESKTOP_UA), '同步小窗视口');
  await wait({ since: t0, floor: 400, min: 200, quiet: 200, max: 4000, aware: false });
  return '已切换为' + (toMobile ? '手机' : '电脑') + '画面 ' + vp.width + '×' + vp.height + '（网页保持不变：' + clip(page.url(), 80) + '）';
}
// 页面状态快照（给「点了之后到底有没有变化」核对用，比只看截图可靠：弹窗 / 浮层 / 网址 / 文字 / 滚动位置）
function pageStateInPage() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0'; };
  const txt = (document.body ? document.body.innerText : '') || '';
  let h = 0; const t = txt.slice(0, 6000); for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
  const dl = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[class*=modal],[class*=popup],[class*=dialog],[class*=toast],[class*=overlay],[id*=modal],[id*=popup],[id*=dialog],[id*=toast]')]
    .filter((e) => e !== document.body && e !== document.documentElement && vis(e) && (e.innerText || '').trim())
    .slice(0, 6).map((e) => (e.id ? '#' + e.id : e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '')) + '「' + (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) + '」');
  const a = document.activeElement;
  return { url: location.href, title: document.title, textLen: txt.length, textHash: h, scrollY: Math.round(window.scrollY), dialogs: dl, active: a && a !== document.body ? a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') : '' };
}
async function pageState(page) {
  for (let k = 0; k < 2; k++) { try { return await page.evaluate(pageStateInPage); } catch (_) { await sleep(200); } }   // 正在跳转：上下文没了，稍等再取一次
  return null;
}

// 收集主页面和可访问 iframe 中可见的人机验证信号；只判断是否需要用户接管，不解析答案。
async function detectHumanVerification(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  const readSignals = () => {
    const vis = (el) => {
      try {
        const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
        return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.05;
      } catch (_) { return false; }
    };
    const nodes = Array.from(document.querySelectorAll('iframe,[id],[class],[data-testid],[aria-label]')).filter(vis).slice(0, 220);
    const attributes = nodes.map((el) => [el.tagName, el.id, typeof el.className === 'string' ? el.className : '', el.getAttribute('title') || '', el.getAttribute('aria-label') || '', el.getAttribute('data-testid') || '', el.getAttribute('src') || ''].join(' '));
    return { text: document.body ? String(document.body.innerText || '').slice(0, 14000) : '', attributes };
  };
  const texts = [], attributes = [];
  try {
    const main = await page.evaluate(readSignals);
    if (main) { texts.push(main.text || ''); attributes.push(...(main.attributes || [])); }
  } catch (_) { /* 页面跳转时主文档可能暂时不可访问 */ }
  try {
    const frames = typeof page.frames === 'function' ? page.frames().slice(0, 12) : [];
    for (const frame of frames) {
      try {
        const data = await frame.evaluate(readSignals);
        if (data) { texts.push(data.text || ''); attributes.push(...(data.attributes || [])); }
      } catch (_) { /* 跨域 / 已卸载 frame 跳过；不影响主页面判断 */ }
    }
  } catch (_) { /* 某些浏览器版本无法列出 frame */ }
  return CAPTCHA_GUARD.detectHumanVerification({ texts, attributes });
}
function stateVerify(b, a) {
  if (!a) return { note: '动作之后读不到页面状态（页面可能正在跳转或已关闭）' };
  const ch = [];
  if (b) {
    if (b.url !== a.url) ch.push('网址变了：' + clip(b.url, 80) + ' → ' + clip(a.url, 80));
    if (b.title !== a.title) ch.push('标题变了');
    if (b.textHash !== a.textHash) ch.push('页面文字变了');
    if (b.scrollY !== a.scrollY) ch.push('滚动位置 ' + b.scrollY + ' → ' + a.scrollY);
    if (JSON.stringify(b.dialogs) !== JSON.stringify(a.dialogs)) ch.push('弹窗 / 浮层变了');
  }
  return { changed: ch.length > 0, changes: ch, popupsNow: a.dialogs, url: a.url, title: a.title, focus: a.active || undefined, hint: ch.length ? undefined : '动作之后页面没有任何变化：点击可能没生效，或者点歪了；用 eval 读目标元素状态，或换 selector / 坐标再试，不要凭截图断言成功' };
}
/* ---------- 页面还在生成吗？----------
 * 聊天类网站（Grok / ChatGPT / Gemini…）发出问题后，回复是流式、联网搜索、思考中，十几秒甚至更久才出完。
 * 以前动作做完、页面「看起来安静」就返回，AI 看到半截内容就下结论说「没有输出」。
 * 现在：读页面里的真实信号——有没有「停止」按钮、aria-busy、「Searching the web / 思考中」这类状态文字并且 DOM 还在变——
 * 判断它是不是还在忙；还在忙就多等，等不完就明确告诉 AI「没出完，不是没输出」。 */
function busyProbeInPage() {
  const vis = (el) => { try { const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0'; } catch (_) { return false; } };
  const why = [];
  const STOP = /(^|\W)(stop|interrupt)(\W|$)|停止|中止|终止|暂停生成/i, NOT_STOP = /(sharing|following|watching|screen|record|camera|mic|call|video|audio|music|playing|auto|live|stream(ing)? (on|to)|session)/i;
  let n = 0;
  for (const el of document.querySelectorAll('button,[role="button"],[data-testid]')) {
    if (++n > 1500) break;
    if (!vis(el)) continue;
    const lab = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
    const tid = String(el.getAttribute('data-testid') || '');
    if ((lab && lab.length <= 40 && STOP.test(lab) && !NOT_STOP.test(lab)) || (/(^|[-_])(stop|interrupt)([-_]|$)/i.test(tid) && !NOT_STOP.test(tid))) { why.push('有「停止」按钮：' + (lab || tid)); break; }
  }
  try { for (const el of document.querySelectorAll('[aria-busy="true"]')) { if (vis(el)) { why.push('有区域 aria-busy=true'); break; } } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  const quiet = Date.now() - (window.__bm || 0);
  if (document.body && (window.__bm || 0) && quiet < 2500) {   // 状态文字只在页面最近还在变化时才算（页面里静态写着这几个词不算）
    const RE = /^(searching( the)? web|searching|thinking|reasoning|generating|working|正在(搜索|思考|生成|回答|查找)|搜索中|思考中|生成中|回答中|联网搜索中)[….。\s]*$/i;
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let k = 0, t;
    while ((t = tw.nextNode()) && k++ < 5000) {
      const v = t.nodeValue; if (!v || v.length > 40) continue;
      if (RE.test(v.trim()) && t.parentElement && vis(t.parentElement)) { why.push('页面上有状态文字「' + v.trim().slice(0, 24) + '」且还在变化'); break; }
    }
  }
  return { busy: why.length > 0, why, quietMs: window.__bm ? quiet : null };
}
async function probeBusy(page) { try { return await page.evaluate(busyProbeInPage); } catch (_) { return { busy: false, why: [], quietMs: null }; } }
// 等到页面不再生成：没有「停止」之类的忙信号、并且 DOM 安静了 quietMs（流式输出还在往页面里写字就一直算没完）。返回 { done, waited, last }
async function waitDone(page, o) {
  o = o || {};
  const timeout = Math.max(1000, Math.min(80000, Number(o.timeout) || 40000)), quietNeed = Math.max(800, Math.min(10000, Number(o.quietMs) || 2500));
  const t0 = Date.now(); let calmSince = 0, last = { busy: false, why: [], quietMs: null };
  await sleep(Math.min(1200, timeout));   // 刚点完发送：给页面一点时间把「停止」按钮 / 状态文字画出来
  for (;;) {
    last = await probeBusy(page);
    const quiet = last.quietMs == null ? quietNeed : last.quietMs;
    if (!last.busy) { if (!calmSince) calmSince = Date.now(); if (quiet >= quietNeed || Date.now() - calmSince >= 8000) return { done: true, waited: Date.now() - t0, last }; }
    else calmSince = 0;
    if (Date.now() - t0 >= timeout) return { done: false, waited: Date.now() - t0, last };
    await sleep(400);
  }
}
/* ---------- 读页面里已有的回复原文 ----------
 * 以前页面文字只截 2500 字、eval 结果只留 1500 字，用户说「把它的回复一字不动发给我」时 AI 读不全，只好重新去问一遍。
 * read_reply：不点任何东西，直接把页面上「最新一条回复」的完整文字读出来（最多 20000 字）。 */
function readReplyInPage(selHint) {
  const vis = (el) => { try { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 4 && r.height > 4 && cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; } };
  const txt = (el) => String(el.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  const SELS = (selHint ? [selHint] : []).concat([
    '[data-message-author-role="assistant"]', '[data-testid="message-content"]', 'message-content', '.model-response-text', '.response-content-markdown',
    '[class*="response-content"]', '[class*="message-bubble"]', '[class*="markdown"]', '.prose', '[data-testid*="assistant"]', '[class*="assistant"]', 'article',
  ]);
  for (const sel of SELS) {
    let list = []; try { list = [...document.querySelectorAll(sel)]; } catch (_) { continue; }
    list = list.filter((el) => vis(el) && txt(el).length >= 20);   // 可见、文字够长的候选；取最后一个 = 最新一条回复
    if (!list.length) continue;
    const last = list[list.length - 1];
    return { source: sel, text: txt(last), count: list.length };
  }
  const main = document.querySelector('main') || document.body;
  return { source: main === document.body ? 'body' : 'main', text: txt(main), count: 1 };
}
async function readReply(page, sel) {
  const r = await page.evaluate(readReplyInPage, sel ? String(sel) : '');
  const full = String(r.text || '');
  return { source: r.source, count: r.count, length: full.length, truncated: full.length > 20000, text: full.slice(0, 20000) };
}

// ---------- download_image：把页面里的图取回来，作为图片附件发给用户 ----------
// 取图顺序：1) 页面内 fetch 原图（blob: / data: / 带登录态的 http 都行）→ 2) 画到 canvas 再导出 → 3) 对这个元素截图（兜底，分辨率 = 页面里显示的大小）
// act：selector（可选，指定哪张图 / canvas；不写就取页面上最大的可见图，会看所有 iframe 和 open shadow DOM）、index（可选，第几张，从 1 开始，按面积从大到小）、min_size（可选，忽略小于这个边长的图，默认 120）
const DL_MAX_BYTES = 8 * 1024 * 1024;
const DL_PICK_ATTR = 'data-aegnt-pick';
async function inPageGrab(sel, minSide, index, attr) {
  const roots = [document];
  const walk = (n) => { n.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) { roots.push(e.shadowRoot); walk(e.shadowRoot); } }); };
  try { walk(document); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  document.querySelectorAll('[' + attr + ']').forEach((e) => e.removeAttribute(attr));
  const els = [];
  roots.forEach((r) => { try { r.querySelectorAll(sel || 'img,canvas').forEach((e) => els.push(e)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } });
  const cand = [];
  for (const e of els) {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    const tag = e.tagName;
    let nw = 0, nh = 0;
    if (tag === 'IMG') { nw = e.naturalWidth; nh = e.naturalHeight; if (!e.complete || !nw) continue; }
    else if (tag === 'CANVAS') { nw = e.width; nh = e.height; }
    else { nw = Math.round(r.width); nh = Math.round(r.height); }
    if (Math.min(nw, nh) < minSide || r.width < 40 || r.height < 40) continue;
    cand.push({ e, tag, nw, nh, area: r.width * r.height });
  }
  cand.sort((a, b) => b.area - a.area);
  const pick = cand[Math.max(0, (index || 1) - 1)];
  if (!pick) return { ok: false, error: '页面上没有找到符合条件的图片（img/canvas）' + (sel ? '：' + sel : '') + '。先 screenshot 看看图在不在、再用 eval 查它的选择器' };
  const e = pick.e;
  e.setAttribute(attr, '1');
  try { e.scrollIntoView({ block: 'center' }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  const out = { ok: true, tag: pick.tag, w: pick.nw, h: pick.nh, total: cand.length };
  const toDataUrl = (blob) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(new Error('read blob')); fr.readAsDataURL(blob); });
  if (pick.tag === 'IMG') {
    const src = e.currentSrc || e.src || '';
    out.src = src.slice(0, 200);
    if (/^data:image\//i.test(src)) { out.dataUrl = src; out.via = 'data-url'; return out; }
    // 微软 AI 生图（Copilot / Bing Image Creator）页面里显示的是带 ?w=270 之类参数的缩略图，去掉参数才是 1024 原图
    try {
      const u = new URL(src, location.href); let full = '';
      if (/(^|\.)(bing\.com|bing\.net|bing\.cn)$/i.test(u.hostname)) {
        if (/\/th\/id\//i.test(u.pathname)) full = u.origin + u.pathname;
        else if (u.searchParams.get('id')) full = u.origin + u.pathname + '?id=' + encodeURIComponent(u.searchParams.get('id'));
      }
      if (full && full !== src) {
        const r0 = await fetch(full, { credentials: 'omit' });
        if (r0.ok) {
          const b0 = await r0.blob();
          if (/^image\//i.test(b0.type) && b0.size > 5000 && b0.size <= 8 * 1024 * 1024) { out.dataUrl = await toDataUrl(b0); out.via = 'fetch-bing-fullsize'; out.w = out.w; return out; }
        }
      }
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    try {
      const resp = await fetch(src, { credentials: 'include' });
      if (resp.ok) {
        const blob = await resp.blob();
        if (/^image\//i.test(blob.type) && blob.size > 500 && blob.size <= 8 * 1024 * 1024) { out.dataUrl = await toDataUrl(blob); out.via = 'fetch'; return out; }
        out.fetchNote = 'fetch 回来的不是图片或太大：' + blob.type + ' ' + blob.size;
      } else out.fetchNote = 'fetch HTTP ' + resp.status;
    } catch (err) { out.fetchNote = 'fetch 失败：' + String(err && err.message || err).slice(0, 80); }
  }
  try {
    let cv;
    if (pick.tag === 'CANVAS') cv = e;
    else if (pick.tag === 'IMG') { cv = document.createElement('canvas'); cv.width = pick.nw; cv.height = pick.nh; cv.getContext('2d').drawImage(e, 0, 0); }
    if (cv) { const d = cv.toDataURL('image/png'); if (d && d.length > 1000) { out.dataUrl = d; out.via = 'canvas'; return out; } }
  } catch (err) { out.canvasNote = String(err && err.message || err).slice(0, 80); }
  return out;   // 没取到 dataUrl：外层用元素截图兜底
}
async function grabImage(page, act) {
  const sel = act.selector ? String(act.selector) : '';
  const minSide = Number(act.min_size) > 0 ? Number(act.min_size) : 120;
  const index = Math.max(1, parseInt(act.index, 10) || 1);
  // 先在主页面找，再依次找各个 iframe；取第一个找到图的
  const frames = [page.mainFrame ? page.mainFrame() : page].concat((page.frames ? page.frames() : []).filter((f) => f !== (page.mainFrame && page.mainFrame())));
  let r = null, fr = null, lastErr = '';
  for (const f of frames) {
    try {
      const x = await f.evaluate(inPageGrab, sel, minSide, index, DL_PICK_ATTR);
      if (x && x.ok) { r = x; fr = f; break; }
      if (x && x.error) lastErr = x.error;
    } catch (e) { lastErr = String(e.message || e).slice(0, 100); }
  }
  if (!r) throw new Error('download_image：' + (lastErr || '没找到图片'));
  if (!r.dataUrl) {
    // 兜底：对选中的元素截图
    try {
      const h = await fr.$('[' + DL_PICK_ATTR + '="1"]') || await page.$('pierce/[' + DL_PICK_ATTR + '="1"]');
      if (h) { const buf = await h.screenshot({ type: 'png' }); r.dataUrl = 'data:image/png;base64,' + Buffer.from(buf).toString('base64'); r.via = 'element-screenshot（分辨率 = 页面里显示的大小，不是原图）'; }
    } catch (e) { r.shotNote = String(e.message || e).slice(0, 80); }
  }
  if (!r.dataUrl) throw new Error('download_image：找到了图（' + r.tag + ' ' + r.w + '×' + r.h + '）但取不下来。' + [r.fetchNote, r.canvasNote, r.shotNote].filter(Boolean).join('；') + '。可以让用户 handoff 接管后自己长按保存');
  const m = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(r.dataUrl);
  if (!m) throw new Error('download_image：取到的不是图片数据');
  const bytes = Math.floor((r.dataUrl.length - m[0].length) * 0.75);
  if (bytes > DL_MAX_BYTES) throw new Error('download_image：图片 ' + Math.round(bytes / 1048576) + 'MB，超过 8MB 上限');
  const ext = /jpe?g/.test(m[1]) ? 'jpg' : /webp/.test(m[1]) ? 'webp' : /gif/.test(m[1]) ? 'gif' : 'png';
  return { dataUrl: r.dataUrl, ext, bytes, w: r.w, h: r.h, via: r.via, total: r.total, src: r.src || '' };
}
const CLOSE_RE = /^(close|quit|exit|close_browser)$/i;
const CLOSE_PAGE_RE = /^(close_page|close_site|blank|clear_page)$/i;   // 只关网站页面、保留浏览器窗口
const VIEW_RE = /^(viewport|set_view|switch_view|set_viewport)$/i;
const INTERACT_RE = new RegExp('^(click|tap|press|swipe|select' + (GESTURE ? '|' + GESTURE.TYPE_SRC : '') + ')$', 'i');   // 手势动作也要做「动作前后页面状态对比」

let CUR_OWNER = 'anon';
const PHONE_FILL_TRIED = new Map();   // host -> 最近一次 phone_fill 时间：handoff 守卫用

/* phone_fill：手机号验证码登录的固定流程（代码做，不靠模型在小截图上盲点）。
 * 在主页面和所有 iframe 里找：手机号输入框 → 区号下拉（不是 +86 就点开选「+86 / 中国大陆」并回查确认）→ 填手机号 → 可选点「获取验证码」。
 * 服务器在海外时网站常把区号默认成 +852 / +1，所以必须先改区号。返回里不带真实号码。 */
function _allFrames(page) {
  const main = page.mainFrame ? page.mainFrame() : page;
  return [main].concat((page.frames ? page.frames() : []).filter((f) => f !== main));
}
async function _findPhoneInput(page) {
  for (const fr of _allFrames(page)) {
    try {
      const h = await fr.evaluateHandle(() => {
        const vis = (e) => { const r = e.getBoundingClientRect(); const st = getComputedStyle(e); return r.width > 20 && r.height > 10 && st.visibility !== 'hidden' && st.display !== 'none'; };
        const ins = [...document.querySelectorAll('input')].filter((e) => vis(e) && !/^(password|checkbox|radio|hidden|submit|button)$/i.test(e.type));
        const key = (e) => [e.placeholder, e.name, e.id, e.getAttribute('aria-label'), e.autocomplete].join(' ');
        return ins.find((e) => e.type === 'tel') || ins.find((e) => /手机|电话|phone|mobile|tel/i.test(key(e))) || null;
      });
      const el = h.asElement && h.asElement();
      if (el) return { el, fr };
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  }
  return null;
}
async function _areaTriggerText(fr) {
  return await fr.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const c = [...document.querySelectorAll('*')].filter((e) => vis(e) && e.children.length <= 3 && /^\+\d{1,4}(\s|$)/.test((e.innerText || '').trim()) && (e.innerText || '').trim().length <= 10);
    c.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    return c[0] ? c[0].innerText.trim() : '';
  });
}
async function _clickAreaTrigger(fr) {
  const h = await fr.evaluateHandle(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const c = [...document.querySelectorAll('*')].filter((e) => vis(e) && e.children.length <= 3 && /^\+\d{1,4}(\s|$)/.test((e.innerText || '').trim()) && (e.innerText || '').trim().length <= 10);
    c.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    return c[0] || null;
  });
  const el = h.asElement && h.asElement();
  if (!el) return false;
  await el.click(); return true;
}
async function _clickCn86(page) {
  for (const fr of _allFrames(page)) {
    try {
      const h = await fr.evaluateHandle(() => {
        const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const c = [...document.querySelectorAll('*')].filter((e) => vis(e) && e.children.length <= 3 && e.tagName !== 'INPUT' && e.tagName !== 'SCRIPT' && e.tagName !== 'STYLE'
          && /(\+\s?86(?!\d)|(?<!\d)0086|中国大陆|中国内地)/.test((e.innerText || '').trim()) && (e.innerText || '').trim().length <= 24);
        c.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
        return c[0] || null;
      });
      const el = h.asElement && h.asElement();
      if (el) { await el.click(); return true; }
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  }
  return false;
}
async function phoneFill(page, a, dev) {
  if (!dev) throw new Error('phone_fill 是开发者专用动作');
  const ph = phoneNumber();
  if (!ph.ok) throw new Error('服务器没配手机号（config.json 的 AEGNT_PHONE）');
  const found = await _findPhoneInput(page);
  if (!found) throw new Error('phone_fill：页面（含 iframe）里没找到手机号输入框。先切到「短信登录 / 手机号登录」那一栏，再重试');
  const { el, fr } = found;
  const notes = [];
  // 区号如果是原生下拉框（<select>）：直接设值，不点
  const selDone = await fr.evaluate(() => {
    for (const n of document.querySelectorAll('select')) {
      const r = n.getBoundingClientRect(); if (r.width < 5 || r.height < 5) continue;
      const i = [...n.options].findIndex((o) => /(^|[^\d])\+?86($|[^\d])|中国大陆|中国内地/.test(o.text));
      if (i < 0) continue;
      if (/(^|[^\d])\+?86($|[^\d])|中国大陆|中国内地/.test(n.options[n.selectedIndex] ? n.options[n.selectedIndex].text : '')) return 'already';
      n.selectedIndex = i; n.dispatchEvent(new Event('input', { bubbles: true })); n.dispatchEvent(new Event('change', { bubbles: true })); return 'set';
    }
    return '';
  }).catch(() => '');
  let area = selDone ? '+86' : await _areaTriggerText(fr).catch(() => '');
  if (selDone) { await sleep(300); }
  if (!selDone && area && !/^\+86(\s|$)/.test(area)) {
    for (let k = 0; k < 2; k++) {
      await _clickAreaTrigger(fr); await sleep(600);
      const ok = await _clickCn86(page); await sleep(600);
      area = await _areaTriggerText(fr).catch(() => '');
      if (/^\+86(\s|$)/.test(area)) break;
      if (!ok) await page.keyboard.press('Escape').catch(() => {});
    }
    if (!/^\+86(\s|$)/.test(area)) throw new Error('phone_fill：区号还是 ' + (area || '未知') + '，没能切到 +86。用 click 的 text 点区号，再点下拉里的「中国大陆」，或 handoff');
    notes.push('区号已切到 +86');
  } else notes.push(selDone === 'set' ? '区号下拉框已切到 +86' : (area ? '区号本来就是 +86' : '页面没有区号选择'));
  await el.click({ clickCount: 3 }).catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.type(ph.number.replace(/^\+?86/, ''), { delay: 40 });
  const got = String(await fr.evaluate((e) => e.value, el)).replace(/\D/g, '');
  if (!got || !ph.number.replace(/\D/g, '').endsWith(got)) throw new Error('phone_fill：手机号没有进到输入框里（框里现在是 ' + got.length + ' 位）。先点一下输入框再重试');
  notes.push('手机号已填入（' + got.length + ' 位）');
  if (a.send) {
    let clicked = '';
    for (const t of ['获取验证码', '发送验证码', '获取短信验证码', '获取动态码', 'Get code', 'Send code']) {
      try { const b = await findByText(page, t); await b.click(); clicked = t; break; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    }
    notes.push(clicked ? '已点击「' + clicked + '」' : '没找到「获取验证码」按钮，请自己点');
  }
  return 'phone_fill: ' + notes.join('；') + '。接下来：sms_code 取码 → 点登录';
}


/* elements：把页面（含所有 iframe、open shadow DOM 之外的普通 DOM）里看得见的可操作元素列成文字清单，每个带编号 ref。
 * 模型不用在缩小的截图上猜坐标：看清单 → click / type / hover 用 {"ref":编号} 精确操作，主页面和 iframe 里的元素一视同仁。
 * 页面变了编号会失效，重新 elements 即可。 */
async function listElements(page, a) {
  const frames = _allFrames(page); const lines = []; let n = Number(a && a.start) || 0; const q = String((a && (a.query || a.text)) || '').toLowerCase();
  let fi = 0;
  for (const fr of frames) {
    const isMain = fi++ === 0;
    let rows = [];
    try {
      rows = await fr.evaluate(({ start }) => {
        document.querySelectorAll('[data-aref]').forEach((e) => e.removeAttribute('data-aref'));
        const vh = window.innerHeight, vw = window.innerWidth;
        const tags = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'LABEL']);
        const all = [...document.querySelectorAll('*')].filter((e) => {
          const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return false;
          if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return false;
          const st = getComputedStyle(e); if (st.visibility === 'hidden' || st.display === 'none' || st.pointerEvents === 'none') return false;
          if (e.tagName === 'INPUT' && /^(hidden)$/i.test(e.type)) return false;
          const role = e.getAttribute('role') || '';
          const text = (e.innerText || '').trim();
          if (tags.has(e.tagName) || /button|option|tab|menuitem|link|checkbox|radio|combobox|switch/.test(role) || e.hasAttribute('onclick') || e.isContentEditable) return true;
          return st.cursor === 'pointer' && text.length > 0 && text.length <= 40 && e.children.length <= 3;
        });
        // 去重：外层元素和它里面的候选文字一样时，只留最里面那个
        const set = new Set(all);
        const keep = all.filter((e) => !(e.children.length && [...e.querySelectorAll('*')].some((c) => set.has(c) && (c.innerText || '').trim() === (e.innerText || '').trim() && (e.innerText || '').trim())));
        return keep.slice(0, 120).map((e, i) => {
          const id = start + i + 1; e.setAttribute('data-aref', String(id));
          const r = e.getBoundingClientRect();
          const isSel = e.tagName === 'SELECT'; return { id, tag: e.tagName.toLowerCase(), type: e.type || '', sel: isSel ? ((e.selectedOptions[0] && e.selectedOptions[0].text) || '').trim().slice(0, 30) : '', nopt: isSel ? e.options.length : 0, text: isSel ? '' : (e.innerText || e.value || '').trim().replace(/\s+/g, ' ').slice(0, 40), ph: e.placeholder || '', val: (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') && !/password/i.test(e.type) ? String(e.value || '').slice(0, 30) : '', aria: e.getAttribute('aria-label') || '', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        });
      }, { start: n });
    } catch (_) { continue; }
    n += rows.length;
    for (const r of rows) {
      const line = '[' + r.id + '] ' + r.tag + (r.type && r.tag === 'input' ? '(' + r.type + ')' : '') + (r.text ? ' "' + r.text + '"' : '') + (r.tag === 'select' ? ' 下拉框 当前选中="' + r.sel + '" 共' + r.nopt + '项（用 {"type":"select","ref":' + r.id + ',"label":"选项文字"} 选择；{"type":"elements","ref":' + r.id + '} 看全部选项）' : '') + (r.ph ? ' placeholder="' + r.ph + '"' : '') + (r.aria ? ' aria="' + r.aria + '"' : '') + (r.val ? ' value="' + r.val + '"' : '') + ' @(' + r.x + ',' + r.y + ')' + (isMain ? '' : ' [iframe]');
      if (!q || line.toLowerCase().includes(q)) lines.push(line);
    }
  }
  return lines.length ? '页面上看得见的可操作元素（用 {"ref":编号} 去 click / type / hover；页面变了要重新 elements）：\n' + lines.join('\n') : '没找到可操作元素' + (q ? '（过滤词「' + q + '」没匹配到，去掉 query 再看全部）' : '');
}
async function elByRef(page, ref) {
  for (const fr of _allFrames(page)) {
    try { const el = await fr.$('[data-aref="' + String(ref).replace(/\D/g, '') + '"]'); if (el) return el; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  }
  throw new Error('ref ' + ref + ' 找不到（页面变了，先重新 {"type":"elements"} 拿新编号）');
}


/* 原生下拉框（<select>）：浏览器自己画的弹出列表，鼠标点不到、截图里也点不中，必须直接设值并触发 input/change 事件。主页面和 iframe 都行。 */
async function selectOption(page, a) {
  const want = String(a.label != null ? a.label : (a.text != null ? a.text : (a.value != null ? a.value : ''))).trim();
  if (!want) throw new Error('select 需要 label（选项文字，如 "中国大陆" 或 "+86"）');
  const el = a.ref != null ? await elByRef(page, a.ref) : await findInFrames(page, String(a.selector || 'select'), 5000);
  const r = await el.evaluate((node, w) => {
    if (!node || node.tagName !== 'SELECT') return { err: '这个元素不是下拉框（<select>）；如果是网页自己画的下拉，用 click 点开再点选项' };
    const opts = [...node.options];
    const lw = w.toLowerCase();
    const idx = (() => {
      let i = opts.findIndex((o) => o.value === w || o.text.trim() === w);
      if (i < 0) i = opts.findIndex((o) => o.text.trim().toLowerCase().startsWith(lw));
      if (i < 0) i = opts.findIndex((o) => new RegExp('(^|[^\\d])' + lw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\d])').test(o.text.toLowerCase()));
      if (i < 0) i = opts.findIndex((o) => o.text.toLowerCase().includes(lw));
      return i;
    })();
    if (idx < 0) return { err: '下拉框里没有「' + w + '」，前 15 项：' + opts.slice(0, 15).map((o) => o.text.trim()).join(' | ') };
    node.selectedIndex = idx;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, now: node.options[node.selectedIndex].text.trim() };
  }, want);
  await page.keyboard.press('Escape').catch(() => {});
  if (r.err) throw new Error('select：' + r.err);
  return 'select: 已选中「' + r.now + '」（请再 elements 或看截图核对页面上的值真的变了）';
}
async function listOptions(page, ref) {
  const el = await elByRef(page, ref);
  const t = await el.evaluate((n) => n.tagName === 'SELECT' ? [...n.options].map((o, i) => (i === n.selectedIndex ? '*' : '') + o.text.trim()).slice(0, 400) : null);
  if (!t) return 'ref ' + ref + ' 不是下拉框';
  return '下拉框选项（* 是当前选中）：' + t.join(' | ');
}

// 【稳健选择器】币安等站点的 id / 类名每次渲染都会变：#unitAmount-982、css-1fymml5、gap-[8px]、nth-of-type 长路径都很脆。
// 原选择器找不到时，依次自动尝试：① #name-123 → [id^="name-"]；② 只留组合选择器的最后一段；③ 再去掉哈希类 / 带方括号的类 / nth-of-type。
function selVariants(sel) {
  const out = [sel];
  const push = (s) => { s = String(s || '').trim(); if (s && !out.includes(s)) out.push(s); };
  const dyn = sel.replace(/#([A-Za-z][\w]*?)-\d+(?![\w-])/g, '[id^="$1-"]');
  push(dyn);
  const segs = dyn.split(/\s*>\s*/);
  const last = segs[segs.length - 1];
  if (segs.length > 1) push(last);
  push(last.replace(/\.css-[\w-]+/g, '').replace(/\.[^\s.#\[>:]*\[[^\]]*\]/g, '').replace(/:nth-of-type\(\d+\)/g, ''));
  return out;
}
const SEL_FAIL_HINT = '；已自动尝试备用选择器仍失败。这个站点的 id/类名会变，别原样重试：改用 {"type":"click","text":"按钮上的字"}、input[id^="id前缀"]，或先用 elements 列出真实元素，再不行用 tap 坐标。若截图里盖着「需要身份验证 / 请登录 / 验证码」之类的弹窗（Copilot 常见），说明是登录墙挡住了输入框：不要再点输入框，直接用 {"type":"handoff","message":"请在浏览器窗口里点「继续」并登录微软账号，完成后点交还"} 让用户接管';


// ================= 发送账本（防重复发送：评论 / 回复 / 私信）=================
// 根因（见 2026-10-30 执行日志）：AI 输入文案并点了「发送」，工具只返回「clicked ✓」；它去通知页核实，而通知页根本不显示自己发出的回复，
// 于是误判成「没发出去」，换一段文案又发了一遍。现在由代码记账：谁、对哪条、发了什么、什么时候——同一目标 6 小时内不许再发，
// 换任务 / 点「重试」也一样（账本按账号保存在服务器内存里，不跟着某一轮任务走）。
const { AsyncLocalStorage } = require('async_hooks');
const SEND_ALS = new AsyncLocalStorage();
const SEND_TTL_MS = 6 * 3600 * 1000;
const SEND_OWNERS = new Map();   // owner -> { entries:[{k,ph,ctx,text,url,at,navAfter}], pending:{...}|null }
const SEND_CLICK_RE = /(发送|发布|提交|回复|评论|send|submit|post|reply|publish|comment)/i;
const SEND_NOT_RE = /(登录|登陆|注册|log\s?in|sign\s?in|取消|cancel)/i;
const COMMENTISH_RE = /(comment|reply|评论|回复|说点什么|留下你的想法|写评论|chat-input|message)/i;
function sendState(owner) {
  const o = String(owner || 'anon');
  let st = SEND_OWNERS.get(o);
  if (!st) { st = { entries: [], pending: null }; SEND_OWNERS.set(o, st); }
  const now = Date.now();
  st.entries = st.entries.filter((e) => now - e.at < SEND_TTL_MS);
  if (st.pending && now - st.pending.at > 30 * 60000) st.pending = null;
  if (SEND_OWNERS.size > 500) { for (const [k, v] of SEND_OWNERS) if (!v.entries.length && !v.pending) SEND_OWNERS.delete(k); }
  return st;
}
function curSend() {
  const c = SEND_ALS.getStore();
  return c ? sendState(c.owner) : { entries: [], pending: null };
}
// 读输入框「是对谁 / 哪一条」的指纹：占位符（如「回复 走路带风」）+ 所在卡片文字的开头
async function sendTargetOf(page, el) {
  try {
    let h = el;
    if (!h) h = await page.evaluateHandle(() => document.activeElement);
    return await h.evaluate((e) => {
      if (!e) return { ph: '', ctx: '', cls: '', multi: false };
      const ph = String(e.getAttribute('placeholder') || e.getAttribute('data-placeholder') || e.getAttribute('aria-label') || '').trim().slice(0, 60);
      const multi = e.tagName === 'TEXTAREA' || e.isContentEditable === true || e.getAttribute('contenteditable') === 'true';
      const cls = String((e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className) || '') + ' ' + String(e.id || '');
      let p = e, ctx = '';
      for (let i = 0; i < 10 && p && p.parentElement; i++) {
        p = p.parentElement;
        const t = String(p.innerText || '').replace(/\s+/g, ' ').trim();
        if (t.length >= 40 && t.length <= 1500) { ctx = t.slice(0, 50); break; }
      }
      return { ph, ctx, cls, multi };
    });
  } catch (_) { return { ph: '', ctx: '', cls: '', multi: false }; }
}
function sendKeyOf(t) { return (t.ph || '') + '|' + (t.ctx || ''); }
// 输入前检查。目标有明确标识（输入框提示语是「回复 某某」这类）且 6 小时内已对它发过 → 拦下；
// 目标认不准（共用的输入框、没有提示语）→ 绝不拦，只把事实告诉模型，由它自己判断（拦错了会让它变笨，比重复一条更糟）。
// 返回要附在 type 结果里的提示文字。
function sendGuard(a, t) {
  const st = curSend(); const k = sendKeyOf(t);
  const strong = !!t.ph && COMMENTISH_RE.test(t.ph);
  const hit = st.entries.find((e) => e.k === k);
  let note = t.ph ? '（输入框提示语：「' + t.ph + '」）' : '';
  if (!hit) return note;
  const mins = Math.max(1, Math.round((Date.now() - hit.at) / 60000));
  if (strong && !(a && a.force_resend === true && hit.navAfter)) {
    throw new Error('已拦截重复发送：' + mins + ' 分钟前已经向「' + (hit.ph || '这条') + '」发送过一次（文案：' + String(hit.text).slice(0, 40) + '…）。'
      + '很多网站（小红书通知页等）不会显示你自己发出的回复，页面上看不到≠没发出去。'
      + (hit.navAfter ? '你已经离开过那个页面；去详情页确认过真的没有这条回复，才在这个 type 动作里加 "force_resend":true 重发。'
        : '要核实：先打开该笔记的详情页看评论区；确认过真的没有，再来重发（那时 force_resend 才可用）。'));
  }
  if (!strong) note += '（提示：这个输入框 ' + mins + ' 分钟前发过「' + String(hit.text).slice(0, 30) + '…」；它可能是整页共用的输入框，不一定是同一个目标，请确认你现在要回复的是谁）';
  return note;
}

// 聊天发言节奏闸（chat-pacer.js）：聊天输入框里「现在该不该说话」由代码判断——限频、没人接话就停、单条限长。
// 读不出聊天布局时只做限频 / 限长，不瞎拦。返回要附在 type 结果里的提示；该拦就抛错。
const PACER = require('./chat-pacer');
const PACER_MEMO = new Map();   // owner|页面|输入框提示语 -> { streakSince }
async function pacerGate(page, a, t, txt) {
  try {
    if (!(t && (t.multi || PACER.CHAT_PH_RE.test(t.ph || '')))) return '';
    const sense = await page.evaluate(PACER.senseChatInPage).catch(() => null);
    if (!PACER.isChatInput(t, sense)) return '';
    let where = ''; try { const u = new URL(page.url()); where = u.origin + u.pathname; } catch (_) { /* 取不到地址就只按提示语区分 */ }
    const c = SEND_ALS.getStore(), owner = String((c && c.owner) || 'anon');
    const memoKey = owner + '|' + where + '|' + (t.ph || '');
    if (PACER_MEMO.size > 500) PACER_MEMO.clear();
    const memo = PACER_MEMO.get(memoKey) || {}; PACER_MEMO.set(memoKey, memo);
    const sends = sendState(owner).entries.filter((e) => (e.ph || '') === (t.ph || '') && String(e.url || '').split('?')[0].replace(/#.*/, '') === where).map((e) => ({ at: e.at, text: e.text }));
    const d = PACER.decide({ now: Date.now(), sends, sense, memo });
    if (!d.ok) throw new Error(d.message);
    return d.note || '';
  } catch (e) { if (/^聊天节奏拦截/.test(String((e && e.message) || ''))) throw e; return ''; }   // 闸门自己出错不挡发送
}

// 发出之后：到页面上找刚发的那段文字，如实告诉模型它现在显示在哪（是对谁的回复 / 还是一条顶层评论）。只陈述事实，不下规则。
async function sendLanding(page, text) {
  try {
    await sleep(1500);
    const snip = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 14);
    if (snip.length < 4) return '';
    const r = await page.evaluate((snip) => {
      const norm = (x) => String(x || '').replace(/\s+/g, ' ');
      let best = null;
      for (const el of document.querySelectorAll('p,span,div,li,section')) {
        if (el.children.length > 6) continue;
        const t = norm(el.innerText);
        if (t.includes(snip) && (!best || t.length < best.t.length)) best = { el, t };
      }
      if (!best) return null;
      let p = best.el, whole = best.t;
      for (let i = 0; i < 4 && p.parentElement; i++) { p = p.parentElement; const t = norm(p.innerText); if (t.length > 400) break; whole = t; }
      const idx = whole.indexOf(snip);
      const before = whole.slice(Math.max(0, idx - 40), idx);
      const m = /回复\s*([^\s:：]{1,20})\s*[:：]\s*$/.exec(before);
      return { replyTo: m ? m[1] : '', head: whole.slice(0, 60) };
    }, snip);
    if (!r) return '（发出后在页面上没找到这段文字：可能没发出去，也可能列表没刷新——去详情页看一眼再判断）';
    return r.replyTo ? '（发出后页面上显示：这是对「' + r.replyTo + '」的回复）' : '（发出后页面上显示：这段文字前面没有「回复 某某」，看起来是一条顶层评论，不是对某条评论的回复——如果你本来想回复某个人，这一条发错位置了）';
  } catch (_) { return ''; }
}
// 输入完成后挂起一条「待发送」，等后面的发送点击把它转正
function sendMarkTyped(a, t, txt) {
  if (!(t.multi || COMMENTISH_RE.test((t.ph || '') + ' ' + (t.cls || '')))) return;
  curSend().pending = { k: sendKeyOf(t), ph: t.ph, ctx: t.ctx, text: String(txt || ''), at: Date.now() };
}
// 点击 / 回车之后：如果刚输入过文字、点的又是发送类按钮 → 记账
function sendMarkClicked(label, url, viaEnter) {
  const st = curSend(); const pd = st.pending;
  if (!pd) return '';
  if (!viaEnter && (!SEND_CLICK_RE.test(label || '') || SEND_NOT_RE.test(label || ''))) return '';
  st.entries.push({ k: pd.k, ph: pd.ph, ctx: pd.ctx, text: pd.text, url: String(url || ''), at: Date.now(), navAfter: false });
  st.pending = null;
  return '（已记账：向「' + (pd.ph || '该输入框') + '」发送了 1 条。注意：很多网站的通知 / 消息列表页不显示你自己刚发的内容，页面上看不到≠没发出去，不要因此重发；要核实就去笔记 / 帖子详情页的评论区看。）';
}
function sendMarkNav() { const st = curSend(); st.entries.forEach((e) => { e.navAfter = true; }); st.pending = null; }
/** 给聊天 / Agent 的系统提示用：这个账号最近 6 小时已经发出去的评论 / 回复 */
function sentLedgerSection(owner) {
  const st = sendState(owner);
  if (!st.entries.length) return '';
  const L = st.entries.slice(-12).map((e) => '- ' + new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) + ' 向「' + (e.ph || '?') + '」发送：' + String(e.text).replace(/\s+/g, ' ').slice(0, 50));
  return '\n\n【已发送记录（服务器记的账，6 小时内有效）】下面这些评论 / 回复已经真的发出去了，不要再对同一条重发（代码也会拦）；通知页看不到自己的回复是正常的，核实请去笔记详情页：\n' + L.join('\n');
}

const GESTURE_DEPS = { elByRef: (p, r) => elByRef(p, r), findInFrames: (p, sel, ms) => findInFrames(p, sel, ms), findByText: (p, t) => findByText(p, t), elemAt: (p, x, y) => elemAt(p, x, y) };
let IMG_RESOLVER = null;   // run() 每次调用时设置：upload 动作用它拿到要上传的图片（生成的 / 用户上传的 / 文件库的 / 网址）
// 账号保险库：记下「往哪种输入框打了什么」（只在内存里随这次调用的 actionLog 数组带回，agent 层存进加密保险库后就删掉）
async function captureTyped(page, el, txt, outEvents) {
  try {
    if (!outEvents || !txt) return;
    const desc = (e) => ({ type: String(e.type || '').toLowerCase(), name: e.name || '', id: e.id || '', ph: e.placeholder || '', ac: e.autocomplete || '', al: (e.getAttribute && e.getAttribute('aria-label')) || '', lb: (e.labels && e.labels[0] && e.labels[0].innerText) || '' });
    let d = null;
    if (el) d = await el.evaluate(desc).catch(() => null);
    else {
      for (const fr of page.frames()) {   // 点进 iframe 里的输入框再打字（没有 ref）：到各个 frame 里找当前聚焦的输入框
        d = await fr.evaluate(() => { const e = document.activeElement; return e && /^(INPUT|TEXTAREA)$/.test(e.tagName) ? { type: String(e.type || '').toLowerCase(), name: e.name || '', id: e.id || '', ph: e.placeholder || '', ac: e.autocomplete || '', al: (e.getAttribute && e.getAttribute('aria-label')) || '', lb: (e.labels && e.labels[0] && e.labels[0].innerText) || '' } : null; }).catch(() => null);
        if (d) break;
      }
    }
    const list = outEvents.typed || (outEvents.typed = []);
    if (list.length < 30) list.push({ text: String(txt).slice(0, 200), url: page.url(), d });
  } catch (_) { /* 记录失败不影响打字本身 */ }
}

/* 轻量页面状态（纯填表等快路径用，不做整页 diagnosis）：网址/标题 + 页面上可见的校验/错误提示 + 表单字段填写概况。
 * 这是「页面有没有报校验失败」的结构化证据，结果真实性校验靠它，不靠模型猜。 */
function lightStateInPage() {
  const vis = (el) => { try { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; } };
  const msgs = [];
  const sel = '[role="alert"],[aria-invalid="true"],.error,.errors,.invalid-feedback,[class*="error" i],[class*="invalid" i],[data-error]';
  for (const el of document.querySelectorAll(sel)) {
    if (msgs.length >= 8) break;
    const t = String(el.innerText || el.getAttribute('data-error') || el.validationMessage || '').replace(/\s+/g, ' ').trim();
    if (t && t.length <= 200 && vis(el) && !msgs.includes(t)) msgs.push(t);
  }
  const successMessages = [];
  for (const el of document.querySelectorAll('[role=status],.success,.confirmation,[class*=success i],[data-status=success]')) {
    if (successMessages.length >= 8) break;
    const t = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (t && t.length <= 200 && vis(el) && !successMessages.includes(t)) successMessages.push(t);
  }
  const fields = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(vis);
  const invalid = fields.filter((e) => e.getAttribute('aria-invalid') === 'true' || (e.validity && !e.validity.valid && e.value));
  const invalidFieldDetails = invalid.slice(0, 12).map((e) => ({
    type: String(e.type || e.tagName || '').slice(0, 24),
    name: String(e.name || '').slice(0, 80),
    id: String(e.id || '').slice(0, 80),
    autocomplete: String(e.autocomplete || e.getAttribute('autocomplete') || '').slice(0, 80),
    label: String(e.getAttribute('aria-label') || (e.labels && [...e.labels].map((x) => x.innerText || '').join(' ')) || '').replace(/\s+/g, ' ').trim().slice(0, 100),
    message: String(e.validationMessage || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  }));
  return {
    url: location.href, title: document.title, validationMessages: msgs, successMessages,
    invalidFields: invalid.length, invalidFieldDetails,
    filledFields: fields.filter((e) => String(e.value || '').length > 0).length, totalFields: fields.length,
  };
}
async function lightPageState(page) {
  try { return await page.evaluate(lightStateInPage); } catch (_) { return null; }
}

/* form_fill：一次填多个字段（label/autocomplete/name/placeholder 匹配，含 iframe）。
 * fields: [{label|name|autocomplete|selector, value}] 或 {标签: 值}。回每字段状态，绝不回显值本身（只报长度）。 */
function formFillInPage(fields) {
  const vis = (el) => { try { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && !el.disabled; } catch (_) { return false; } };
  const norm = (x) => String(x || '').toLowerCase().replace(/[\s_\-*:：]/g, '');
  const labelOf = (el) => {
    const parts = [el.getAttribute('aria-label'), el.placeholder, el.name, el.id, el.autocomplete];
    try { if (el.labels) for (const l of el.labels) parts.push(l.innerText); } catch (_) {}
    const wrap = el.closest('label'); if (wrap) parts.push(wrap.innerText);
    return parts.filter(Boolean).join(' ');
  };
  const cands = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea,[contenteditable="true"]')].filter(vis);
  const used = new Set();
  const setVal = (el, value) => {
    el.focus();
    if (el.tagName === 'SELECT') {
      const opt = [...el.options].find((o) => o.value === value || o.text.trim() === value) || [...el.options].find((o) => o.text.trim().toLowerCase().includes(String(value).toLowerCase()));
      if (!opt) return false;
      el.value = opt.value;
    } else if (el.type === 'checkbox' || el.type === 'radio') {
      el.checked = value === true || /^(true|1|yes|on|是)$/i.test(String(value));
    } else if (el.isContentEditable) {
      el.innerText = String(value);
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, String(value)); else el.value = String(value);
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    return true;
  };
  return fields.map((f) => {
    const want = norm(f.autocomplete || f.label || f.name || '');
    let best = null, bestScore = 0, via = '';
    for (const el of cands) {
      if (used.has(el)) continue;
      let score = 0, how = '';
      if (f.selector) { try { if (el.matches(f.selector)) { score = 100; how = 'selector'; } } catch (_) {} }
      if (!score && f.autocomplete && norm(el.autocomplete) === norm(f.autocomplete)) { score = 90; how = 'autocomplete'; }
      if (!score && want) {
        const lab = norm(labelOf(el));
        if (lab && lab === want) { score = 80; how = 'label'; }
        else if (lab && (lab.includes(want) || want.includes(lab))) { score = 60; how = 'label~'; }
        else if (norm(el.name) === want || norm(el.id) === want) { score = 70; how = 'name'; }
      }
      if (score > bestScore) { best = el; bestScore = score; via = how; }
    }
    const label = String(f.label || f.autocomplete || f.name || f.selector || '');
    if (!best) return { label, matched: false };
    used.add(best);
    const okSet = setVal(best, f.value);
    const nowVal = best.isContentEditable ? best.innerText : best.value;
    return {
      label, matched: true, via, filled: okSet && String(nowVal == null ? '' : nowVal).length > 0,
      valueLen: String(nowVal == null ? '' : nowVal).length,
      valid: best.validity ? !!best.validity.valid : true,
      validationMessage: best.validationMessage ? String(best.validationMessage).slice(0, 120) : '',
      fieldLabel: labelOf(best).replace(/\s+/g, ' ').trim().slice(0, 60),
    };
  });
}
async function formFill(page, a, outEvents, dev) {
  let fields = a.fields || a.values || a.data || [];
  if (fields && !Array.isArray(fields) && typeof fields === 'object') fields = Object.entries(fields).map(([label, value]) => ({ label, value }));
  if (!Array.isArray(fields) || !fields.length) throw new Error('form_fill 需要 fields: [{label:"卡号",value:"…"},…]（也可用 autocomplete/name/selector 定位）');
  fields = fields.slice(0, 30).map((f) => Object.assign({}, f, { value: fillSecrets(f.value == null ? f.text || '' : f.value, dev) }));
  const frames = page.frames ? page.frames() : [page.mainFrame()];
  const results = fields.map((f) => ({ label: String(f.label || f.autocomplete || f.name || f.selector || ''), matched: false }));
  for (const fr of frames) {
    const pendingIdx = results.map((r, i) => (r.matched ? -1 : i)).filter((i) => i >= 0);
    if (!pendingIdx.length) break;
    let got = null;
    try { got = await fr.evaluate(formFillInPage, pendingIdx.map((i) => fields[i])); } catch (_) { got = null; }
    if (!got) continue;
    let host = ''; try { host = new URL(fr.url()).hostname; } catch (_) {}
    got.forEach((r, k) => { if (r && r.matched) results[pendingIdx[k]] = Object.assign({}, r, { frame: host }); });
  }
  if (outEvents) (outEvents.formFields = outEvents.formFields || []).push(...results);
  const done = results.filter((r) => r.matched && r.filled).length;
  return 'form_fill：填好 ' + done + '/' + results.length + ' 个字段 ' + JSON.stringify(results);
}

async function doAction(page, a, outEvents, shots, wait, dev) {
  wait = wait || ((o) => sleep((o && o.floor) || 300));
  let type = String(a.type || a.action || '').toLowerCase();
  // 别名：模型常把执行页面脚本写成 {"code":"..."} 或 type:"code"/"js"/"evaluate"，统一当成 eval（不再报「不支持的动作」）
  if (!type && typeof a.code === 'string') type = 'eval';
  if (['code', 'js', 'javascript', 'evaluate', 'run_js'].includes(type)) type = 'eval';
  const sel = a.selector ? String(a.selector) : '';
  const to = Math.min(8000, Number(a.timeout) || 5000);
  if (type === 'hover' && a.ref == null && !sel && a.x != null && a.y != null) type = 'mouse_move';   // hover 给坐标：鼠标移到那里悬停
  if (GESTURE && GESTURE.isGestureType(type)) {   // 通用手势：gesture / long_press / double_tap / drag / path / pinch / rotate / wheel / pointer_down ...
    const gdeps = Object.assign({}, GESTURE_DEPS, { snap: async (p, label) => { shots.push({ label, dataUrl: await takeShot(p, false, label, true) }); } });   // snap_at：手势进行中截图，挂在 shots 上，run 循环取走
    const gmsg = await GESTURE.perform(page, a, type, gdeps);
    await wait({ since: Date.now() - 250, floor: 400, max: 3000 });
    return gmsg;
  }
  if (type === 'click') {
    let t0 = Date.now(); let usedNote = '';
    if (a.ref != null) { const el = await elByRef(page, a.ref); try { a = Object.assign({}, a, { _label: await el.evaluate((e) => String(e.innerText || e.value || e.getAttribute('aria-label') || '').slice(0, 30)) }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } await el.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => {}); t0 = Date.now(); await el.click(); }
    else if (sel) {
      const vs = selVariants(sel); let lastErr = null, hit = '';
      for (let k = 0; k < vs.length && !hit; k++) {
        try { await page.waitForSelector(vs[k], { timeout: k === 0 ? to : Math.min(to, 2500), visible: true }); t0 = Date.now(); await page.click(vs[k]); hit = vs[k]; } catch (e) { lastErr = e; }
      }
      if (!hit) throw new Error(String((lastErr && lastErr.message) || lastErr) + SEL_FAIL_HINT);
      if (hit !== sel) usedNote = '（原选择器失效，已改用 ' + hit + '）';
    }
    else if (a.text) { const el = await findByText(page, String(a.text)); t0 = Date.now(); await el.click(); }
    else if (a.x != null && a.y != null) {   // 按坐标点击
      const pt = toPoint(page, a.x, a.y); t0 = Date.now();
      const target = await tapAt(page, pt.x, pt.y);
      if (Number(a.wait_after) > 0) await sleep(Number(a.wait_after)); else await wait({ since: t0, floor: 300, max: 3000 });
      return 'clicked at (' + Math.round(pt.x) + ',' + Math.round(pt.y) + ') → ' + target;
    }
    else throw new Error('click 需要 selector、text，或者坐标 x、y');
    if (Number(a.wait_after) > 0) await sleep(Number(a.wait_after)); else await wait({ since: t0, floor: 300, max: 3000 });
    let _sendNote = '';
    try { const _pd = curSend().pending; _sendNote = sendMarkClicked(String(sel || '') + ' ' + String(a.text || '') + ' ' + String(a._label || ''), page.url(), false); if (_sendNote && _pd) _sendNote += await sendLanding(page, _pd.text); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    return 'clicked ' + (a.ref != null ? 'ref ' + a.ref : (sel || a.text)) + usedNote + _sendNote;
  }
  if (type === 'tap') {   // 按坐标点一下（手机画面是触摸点按，电脑画面是鼠标点击）
    if (a.x == null || a.y == null) throw new Error('tap 需要坐标 x、y（视口像素，或 0~1 的比例）');
    const pt = toPoint(page, a.x, a.y), t0 = Date.now();
    const target = await tapAt(page, pt.x, pt.y);
    if (Number(a.wait_after) > 0) await sleep(Number(a.wait_after)); else await wait({ since: t0, floor: 300, max: 3000 });
    return 'tapped (' + Math.round(pt.x) + ',' + Math.round(pt.y) + ') → ' + target;
  }
  if (type === 'swipe') { const t0 = Date.now(); const m = await swipeAction(page, a); await wait({ since: t0, floor: 400, max: 3000 }); return m; }
  if (type === 'form_fill' || type === 'fill_form') { return await formFill(page, a, outEvents, dev); }
  if (type === 'type' || type === 'fill') {
    const txt = fillSecrets(a.text == null ? a.value || '' : a.text, dev);
    if (a.ref != null) {
      const el = await elByRef(page, a.ref);
      const _tg = await sendTargetOf(page, el); const _gn = sendGuard(a, _tg) + await pacerGate(page, a, _tg, txt);
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' })).catch(() => {});
      await el.click({ clickCount: 3 }).catch(() => {});
      if (a.clear !== false) await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.type(txt, { delay: 30 });
      await captureTyped(page, el, txt, outEvents);
      sendMarkTyped(a, _tg, txt);
      return 'typed into ref ' + a.ref + '（打完看截图或 elements 确认字真的进了框）' + _gn;
    }
    if (!sel) {   // 不带 selector：打进当前聚焦的输入框（登录框在 iframe 里时用：先按坐标点一下输入框，再这样打字）
      const _tg0 = await sendTargetOf(page, null); const _gn0 = sendGuard(a, _tg0) + await pacerGate(page, a, _tg0, txt);
      if (a.clear !== false) { await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace'); }
      await page.keyboard.type(txt, { delay: 30 });
      await captureTyped(page, null, txt, outEvents);
      sendMarkTyped(a, _tg0, txt);
      return 'typed into focused input（先点一下输入框再打字；打完看截图确认字确实出现在框里）' + _gn0;
    }
    let el = null, lastErr = null;
    { const vs = selVariants(sel); for (let k = 0; k < vs.length && !el; k++) { try { el = await findInFrames(page, vs[k], k === 0 ? to : Math.min(to, 2500)); } catch (e) { lastErr = e; } } }
    if (!el) throw new Error(String((lastErr && lastErr.message) || lastErr) + SEL_FAIL_HINT);
    const _tg2 = await sendTargetOf(page, el); const _gn2 = sendGuard(a, _tg2) + await pacerGate(page, a, _tg2, txt);
    if (a.clear !== false) { await el.click({ clickCount: 3 }).catch(() => {}); await page.keyboard.press('Backspace').catch(() => {}); }
    await el.type(txt, { delay: 5 });
    await captureTyped(page, el, txt, outEvents);
    sendMarkTyped(a, _tg2, txt);
    return 'typed into ' + sel + _gn2;
  }
  if (type === 'press') { const t0 = Date.now(); await page.keyboard.press(String(a.key || 'Enter')); if (Number(a.wait_after) > 0) await sleep(Number(a.wait_after)); else await wait({ since: t0, floor: 400, max: 3000 }); let _pn = ''; try { if (/^enter$/i.test(String(a.key || 'Enter'))) { const _pd = curSend().pending; _pn = sendMarkClicked('', page.url(), true); if (_pn && _pd) _pn += await sendLanding(page, _pd.text); } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } return 'pressed ' + (a.key || 'Enter') + _pn; }
  if (type === 'select') { return await selectOption(page, a); }
  if (type === 'hover') { if (a.ref != null) { await (await elByRef(page, a.ref)).hover(); return 'hovered ref ' + a.ref; } await page.hover(sel); return 'hovered ' + sel; }
  if (type === 'elements') return a.ref != null ? await listOptions(page, a.ref) : await listElements(page, a);
  if (type === 'wait_until') {   // 精确等到某个时刻（北京时间），到点立刻往下做：用于「4 点 15 分准时发送」
    const raw = String(a.time || a.at || ''), m = raw.match(/(\d{1,2})\s*[:：点]\s*(\d{1,2})(?:\s*[:：分]\s*(\d{1,2}))?/);
    if (!m) throw new Error('wait_until 需要 time，例如 "04:15" 或 "04:15:30"（北京时间）');
    const bj = new Date(Date.now() + 8 * 3600000), target = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), +m[1], +m[2], +(m[3] || 0)) - 8 * 3600000, left = target - Date.now();
    if (left <= 0) return 'wait_until：' + raw + ' 已经过了 ' + Math.round(-left / 1000) + ' 秒，不用等，马上做下一个动作';
    if (left > 300000) throw new Error('wait_until：还有 ' + Math.round(left / 1000) + ' 秒，超过 5 分钟，不要在浏览器里干等。这一步先结束，回【稍后继续：' + Math.max(5, Math.round(left / 1000) - 60) + '秒】，系统会提前 1 分钟叫你回来再用 wait_until 精确等');
    await sleep(left); return 'wait_until：已到 ' + raw + '（北京时间），现在立刻做下一个动作';
  }
  if (type === 'wait') {
    if (sel) { await page.waitForSelector(sel, { timeout: Math.min(60000, Number(a.timeout) || 8000) }); return 'found ' + sel; }
    if (a.text) { await page.waitForFunction((t) => document.body && document.body.innerText.includes(t), { timeout: Math.min(60000, Number(a.timeout) || 8000), polling: 250 }, String(a.text)); return 'found text ' + a.text; }
    await sleep(Math.min(60000, Number(a.ms) || 1000)); return 'waited ' + (a.ms || 1000) + 'ms';
  }
  if (type === 'scroll' && (sel || a.at || a.dy != null || a.dx != null || a.to)) { const t0 = Date.now(); const m = await scrollInside(page, a); await wait({ since: t0, floor: 300, max: 2500 }); return m; }   // 滚动页面里的某个区域 / 相对滚动
  if (type === 'scroll') { const t0 = Date.now(); await page.evaluate((y) => window.scrollTo(0, y === 'bottom' ? document.body.scrollHeight : Number(y) || 0), a.y); await wait({ since: t0, floor: 300, max: 2500 }); return 'scrolled ' + a.y; }
  if (type === 'goto') { const t0 = Date.now(); await page.goto(checkUrl(a.url), { waitUntil: 'domcontentloaded', timeout: 25000 }); await wait({ since: t0, floor: 500, quiet: 200, max: 2500 }); return 'goto ' + a.url; }
  if (type === 'eval') {
    const who = (SEND_ALS.getStore() || {}).owner;
    if (who && COOKIES && COOKIES.isBorrowed(who, page.url())) throw new Error('这个网站用的是共享登录态，不允许执行页面脚本；请用点击、输入、截图等操作');
    const code = fillSecrets(a.code || a.text || '', dev);
    if (!code) throw new Error('eval 需要 code');
    const r = await page.evaluate(`(async()=>{${code}})()`);
    let s; try { s = JSON.stringify(r); } catch (_) { s = String(r); }
    return 'eval → ' + clip(scrubSecrets(s), Math.min(800000, Number(a.maxLen) || 1500));   // maxLen：验收读回大块统计数据用（默认 1500，不影响其他调用）
  }
  if (type === 'login') {
    // 一步完成登录（用测试账号占位符），并用页面真实状态判定；失败直接抛错 → actionLog 里是 ✗、out.ok=false
    const state0 = () => page.evaluate(() => {
      const vis = (e) => !!(e && e.offsetParent);
      const p = document.querySelector('#passInput'); const bt = document.querySelector('#acctBtn');
      return { formOpen: vis(p), hasGoLogin: !!document.querySelector('#goLogin'), acctBtn: ((bt && bt.innerText) || '').trim() };
    });
    const looksLoggedOut = (s) => s.formOpen || /^(登录|登陆|login)$/i.test(s.acctBtn);
    // 账号名由代码问站点接口（头像按钮没有文字，只看页面模型拿不准，会一路点菜单去确认）。返回 {name} / {none} / null（接口不可用）
    const whoami = () => page.evaluate(async () => {
      try { const r = await fetch('/api/me', { credentials: 'same-origin' }); const d = await r.json(); return d && d.profile ? { name: String(d.profile.name || '') } : (d && 'profile' in d ? { none: true } : null); } catch (_) { return null; }
    }).catch(() => null);
    const confirmed = (me) => (me && !me.none ? '。已确认登录账号「' + me.name.slice(0, 40) + '」（站点 /api/me）。登录已经完成，不用再点头像、开菜单或 eval 核对；用户只要求登录的话直接回复他' : '');
    let s0 = await state0();
    if (!looksLoggedOut(s0)) {
      const me0 = await whoami();
      if (me0 && me0.none) throw new Error('登录状态矛盾：页面按钮不像未登录，但 /api/me 说没有账号。当前状态 ' + JSON.stringify(s0));
      return 'login: 已经是登录状态（' + JSON.stringify(s0) + '）' + confirmed(me0);
    }
    fillSecrets('{{TEST_EMAIL}}', dev);   // 非开发者在这里直接报错
    if (!testAccount().ok) throw new Error('服务器没配测试账号（config.json 的 AEGNT_TEST_EMAIL / AEGNT_TEST_PASSWORD）');
    if (!s0.formOpen) {
      // 未登录访问时登录弹窗可能已经开着（会盖住 #acctBtn，点它会点到遮罩把弹窗关掉）：#goLogin 已可见就直接点它
      const goVisible = () => page.evaluate(() => { const g = document.querySelector('#goLogin'); return !!(g && g.offsetParent); });
      if (!(await goVisible())) {
        await page.waitForSelector('#acctBtn', { timeout: to, visible: true }); { const t0 = Date.now(); await page.click('#acctBtn'); await wait({ since: t0, floor: 500, max: 1200 }); }
      }
      if (await goVisible()) { const t0 = Date.now(); await page.click('#goLogin'); await wait({ since: t0, floor: 400, max: 1200 }); }
    }
    await page.waitForSelector('#mailInput', { timeout: to, visible: true });
    await page.type('#mailInput', fillSecrets('{{TEST_EMAIL}}', dev), { delay: 5 });
    await page.type('#passInput', fillSecrets('{{TEST_PASSWORD}}', dev), { delay: 5 });
    const tLogin = Date.now();
    await page.click('#mailLogin');
    // 等登录接口回来、页面不再变化再判定（以前固定等 1.8 秒：接口慢于 1.8 秒会误报失败，快的又白等）；仍是未登录态时再宽限一次再下结论
    await wait({ since: tLogin, floor: 1800, min: 200, max: 4500, bg: 4000 });   // 登录接口再慢也要等它回来
    let s1 = await state0();
    if (looksLoggedOut(s1)) { await wait({ since: Date.now(), floor: 0, min: 400, max: 1500, bg: 4000 }); s1 = await state0(); }
    if (looksLoggedOut(s1)) throw new Error('登录失败：点了登录后' + (s1.formOpen ? '表单还开着' : '按钮仍显示「登录」') + '（密码错误或接口报错），当前状态 ' + JSON.stringify(s1));
    const me1 = await whoami();
    if (me1 && me1.none) throw new Error('登录失败：页面看起来已登录，但 /api/me 说没有账号。当前状态 ' + JSON.stringify(s1));
    return 'login: 成功（' + JSON.stringify(s1) + '）' + confirmed(me1);
  }
  if (type === 'phone_fill') { const t0 = Date.now(); try { PHONE_FILL_TRIED.set(new URL(page.url()).host, Date.now()); } catch (_) {} const m = await phoneFill(page, a, dev); await wait({ since: t0, floor: 500, max: 3000 }); return m; }
  if (type === 'sms_code' || type === 'sms_read') {
    // 取手机转发来的短信：sms_code 把验证码填进输入框，并把短信【全文】返回给 AI；sms_read 只返回短信全文、不填任何输入框。
    // 装了短信插件（手机 App 已连接）的用户能用，只取自己号码的短信；每条只能取一次（sms_read 传 consume:false 可重复读）。
    // 用法：先在网页上点「发送验证码」，再 {"type":"sms_code"}；tag 可省（短信里【】里的来源或发件号包含的词，对不上 8 秒后自动忽略 tag）；
    // phone 可省（只要这个号码收到的短信）；input_selector 可省；wait_sec 最多等多少秒，默认 60。
    if (!SMS) throw new Error(type + '：短信模块不可用');
    if (!SMS.has(CUR_OWNER)) throw new Error(type + '：这个账号还没安装短信插件（控制台 → 插件 → 短信）。请用 handoff 请用户自己输入验证码');
    const isRead = type === 'sms_read';
    const waitMs = Math.min(120, Math.max(5, Number(a.wait_sec) || 60)) * 1000;
    const since = Date.now() - 90000;   // 90 秒内到达的都算（AI 每一步可能隔十几秒）
    const tag = String(a.tag || '').slice(0, 20);
    const consume = !(isRead && a.consume === false);
    let got = null; const t0 = Date.now();
    /* 指数退避轮询：初始 800ms，每次翻倍，上限 5s */
    let pollInterval = 800;
    const MAX_POLL_INTERVAL = 5000;
    while (Date.now() - t0 < waitMs) {
      got = SMS.latest(CUR_OWNER, { tag, phone: a.phone || '', sinceMs: since, consume, any: isRead });
      // tag 对不上（比如短信写【深度求索】、AI 写了 DeepSeek）：等 8 秒后忽略 tag 再取一次
      if (!got && tag && Date.now() - t0 > 8000) got = SMS.latest(CUR_OWNER, { tag: '', phone: a.phone || '', sinceMs: since, consume, any: isRead });
      if (got) break;
      await sleep(pollInterval);
      pollInterval = Math.min(pollInterval * 2, MAX_POLL_INTERVAL);
    }
    if (!got) throw new Error(type + '：等了 ' + Math.round((Date.now() - t0) / 1000) + ' 秒没收到' + (tag ? '「' + tag + '」' : '') + '的短信。可能短信还没发出 / 手机上的转发软件没在运行；可以再点一次「发送验证码」后重试，或用 handoff 请用户接管');
    const full = '短信全文（发件 ' + (got.from || '未知号码') + (got.to ? '，收件号码 ' + got.to : '') + '，' + got.ageSec + ' 秒前到达）：' + got.raw;
    if (isRead || !got.code) return type + ': ' + full + (isRead ? '' : '（没抽出验证码，请自己从全文里找）');
    let inp = a.input_selector ? await page.$(a.input_selector) : null;
    if (inp) { await inp.click({ clickCount: 3 }); await inp.type(got.code, { delay: 30 }); }
    else await page.keyboard.type(got.code, { delay: 30 });
    return 'sms_code: ' + full + '。已把验证码 ' + got.code + ' 填入输入框。请点登录 / 提交，再看页面结果';
  }
  if (/^(solve_slider|slide_captcha|solve_slide|solve_captcha)$/i.test(type)) {
    throw new Error('已禁用自动识别、拖动或提交人机验证码。请使用 handoff 把浏览器交给用户，由用户按网站提示亲自完成验证；完成后点击交还，系统再继续后续步骤。');
  }
  if (type === 'upload') {
    // 给网页的「选择文件」上传文件（任意格式、不限大小）：不用点系统文件窗口（浏览器自动化点不了），直接把文件塞给 input[type=file]。
    // a.source：generated（刚生成的图，默认）| upload（用户上传的图）| library（文件库，任意格式，可带 name / id，不带就取最新一张图）| url（a.url 图片网址）| screenshot（浏览器自己截的图，name=截图 label）
    // a.selector：file input 的选择器（不写就取页面上第一个 input[type=file]，隐藏的也行）；
    //   写的是按钮 / 头像框这类会弹出文件选择窗的元素时，会点它并接住弹出的文件选择窗。
    const src = String(a.source || 'generated');
    let r;
    if (src === 'screenshot') {   // [P8] 把浏览器自己截的图交给网页：name 按截图的 label 匹配，不写就取最近一张主动截的图
      const shot = SHOTS.pick(shotOwner(), a.name || '');
      if (!shot) {
        const have = SHOTS.labels(shotOwner());
        throw new Error('upload：没有可用的浏览器截图（source=screenshot' + (a.name ? '，name=' + a.name : '') + '）。' + (have.length ? '现有截图标签：' + have.join('、') + '，name 写其中一个；' : '') + '请先用 {"type":"screenshot","label":"随便起个名字"} 拍一张（或 browser 参数 full_page=true 拍整页），30 分钟内有效，再用 name 指定它。不要编造图片网址。');
      }
      r = { buf: shot.buf, mime: shot.mime, name: shot.label || 'screenshot' };
    } else if (src === 'path') {
      // 服务器上的文件直接上传（开发者）：执行员刚打包/生成的文件不用绕文件库。只允许项目与数据目录，防读系统文件外传。
      if (!dev) throw new Error('upload：source=path 仅开发者可用');
      const p = path.resolve(String(a.path || ''));
      const roots = ['/www/wwwroot/baili.bond', '/www/wwwroot/baili-data', '/tmp'];
      if (!roots.some((r) => p === r || p.startsWith(r + '/'))) throw new Error('upload：path 只允许在项目/数据目录内：' + p);
      if (/\/\.env($|\.)|userkeys\.(json|key)$/.test(p)) throw new Error('upload：密钥文件不许上传');
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error('upload：文件不存在：' + p);
      r = { filePath: p, name: path.basename(p), size: fs.statSync(p).size };
    } else {
      const _resolver = (SEND_ALS.getStore() || {}).resolver || IMG_RESOLVER;
      if (!_resolver) throw new Error('upload：服务器没有开放上传文件功能');
      r = await _resolver({ source: src, name: a.name || '', id: a.id || '', url: a.url || '' });
    }
    const byPath = !!(r && r.filePath);
    if (!r || (!byPath && (!r.buf || !r.buf.length))) throw new Error('upload：没有找到可上传的文件（source=' + src + '）。generated=先 generate_image；upload=用户要先上传图；library=用 name 或 id 指定文件库里的文件；url=要给图片网址；screenshot=浏览器截的图（先用 screenshot 动作拍一张）');
    let tmp = '', tmpDir = '', sizeBytes = 0, shownName = '';
    const sweep = () => { try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); else if (tmp) fs.unlinkSync(tmp); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ swallow('aegnt-browser.unlinkSync', __e); } try { if (r && typeof r.cleanup === 'function') r.cleanup(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } };
    if (byPath) {
      // 原文件：不读进内存、不改后缀。放进一个临时文件夹，用原文件名（硬链接 → 软链接 → 复制），网页看到的就是原名
      sizeBytes = r.size || fs.statSync(r.filePath).size;
      shownName = String(r.name || path.basename(r.filePath));
      const safe = shownName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 180) || 'file';
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegnt-up-'));
      tmp = path.join(tmpDir, safe);
      try { fs.linkSync(r.filePath, tmp); } catch (_) { try { fs.symlinkSync(r.filePath, tmp); } catch (__) { fs.copyFileSync(r.filePath, tmp); } }
      setTimeout(sweep, 15 * 60000).unref();
    } else {
      if (r.buf.length > 8 * 1024 * 1024) throw new Error('upload：图片超过 8MB');
      const ext = /jpe?g/.test(r.mime || '') ? 'jpg' : /webp/.test(r.mime || '') ? 'webp' : /gif/.test(r.mime || '') ? 'gif' : 'png';
      tmp = path.join(os.tmpdir(), 'aegnt-upload-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.' + ext);
      fs.writeFileSync(tmp, r.buf);
      sizeBytes = r.buf.length; shownName = r.name || '';
      setTimeout(sweep, 120000).unref();
    }
    let how = '';
    const isFileInput = async (h) => !!h && await h.evaluate((el) => el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'file');
    let h = sel ? await page.$(sel) : null;
    if (h && await isFileInput(h)) { await h.uploadFile(tmp); how = 'input ' + sel; }
    else if (sel) {
      const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 6000 }), page.click(sel)]);
      await chooser.accept([tmp]); how = '点击 ' + sel + ' 弹出的文件选择窗';
    } else {
      h = await page.$('input[type=file]');
      if (!h) throw new Error('upload：页面上没有 input[type=file]，请用 selector 指定要点哪个按钮 / 头像框来弹出文件选择窗');
      await h.uploadFile(tmp); how = '页面第一个 input[type=file]';
    }
    await sleep(Number(a.wait_after) > 0 ? Math.min(5000, Number(a.wait_after)) : 600);   // 给页面一点时间处理（裁剪 / 预览）
    const sz = sizeBytes >= 1048576 ? (Math.round(sizeBytes / 104857.6) / 10) + 'MB' : Math.round(sizeBytes / 1024) + 'KB';
    // 读回页面上所有文件框里现在装着的文件：这是「文件确实交给了网页」的证据，不用再自己写 eval 去核对
    let seen = [];
    try { seen = await page.evaluate(() => Array.from(document.querySelectorAll('input[type=file]')).flatMap((i) => Array.from(i.files || []).map((f) => ({ n: f.name, s: f.size })))); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    const upName = path.basename(tmp);
    const fmtSz = (n) => (n >= 1048576 ? (Math.round(n / 104857.6) / 10) + 'MB' : Math.round(n / 1024) + 'KB');
    let proof;
    if (seen.some((x) => x.n === upName)) proof = '✓ 已核对：页面文件框里读到了 ' + upName + '（' + fmtSz((seen.find((x) => x.n === upName) || {}).s || 0) + '），文件确实交给了网页';
    else if (seen.length) proof = '页面文件框里现在是：' + seen.slice(0, 3).map((x) => x.n + '（' + fmtSz(x.s) + '）').join('、') + '，不是刚传的这个，请截图核对';
    else proof = '页面文件框里读不到文件（不少网页收下文件后会立刻清空文件框，不代表失败），请用截图看页面上有没有出现附件';
    return 'upload: 已上传 ' + sz + (shownName ? ' ' + shownName : '') + '（来源 ' + src + '）→ ' + how + '。' + proof + '。网页自己不接受的格式会被页面拒收，以页面显示为准';
  }
  if (type === 'screenshot') { shots.push({ label: a.label || '' }); return 'screenshot queued'; }
  throw new Error('不支持的动作：' + type + '（支持 elements/form_fill/phone_fill/sms_code/sms_read/click/tap/swipe/gesture/long_press/double_tap/drag/path/pinch/rotate/wheel/pointer_down/pointer_up/key_down/key_up/mouse_move/right_click/type/press/select/hover/wait/wait_done/read_reply/new_tab/switch_tab/list_tabs/close_tab/scroll/goto/eval/screenshot/download_image/download_file/upload/sms_code/login/handoff/viewport/close_page/close）');
}

// ---------- download_file：把网页上任意格式的文件下载到服务器临时目录（不限大小），由 agent 存进文件库 ----------
const DL_SESS = new WeakMap();
async function armDownloads(page, dir) {
  const old = DL_SESS.get(page);
  if (old) { try { await old.sess.send(old.method, Object.assign({ behavior: 'allow', downloadPath: dir }, old.extra)); return old.method; } catch (_) { DL_SESS.delete(page); } }
  let lastErr = '';
  try {   // 浏览器级设置（对这个无痕上下文生效）
    const br = await getBrowser();
    let bid; try { const bc = page.browserContext && page.browserContext(); bid = bc && bc.id; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    const sess = await br.target().createCDPSession();
    const extra = bid ? { browserContextId: bid } : {};
    await sess.send('Browser.setDownloadBehavior', Object.assign({ behavior: 'allow', downloadPath: dir }, extra));
    DL_SESS.set(page, { sess, method: 'Browser.setDownloadBehavior', extra });
    return 'Browser.setDownloadBehavior';
  } catch (e) { lastErr = String((e && e.message) || e); }
  try {   // 退回页面级设置
    const sess = await page.createCDPSession();
    await sess.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
    DL_SESS.set(page, { sess, method: 'Page.setDownloadBehavior', extra: {} });
    return 'Page.setDownloadBehavior';
  } catch (e) { throw new Error('download_file：没法设置浏览器下载目录（' + lastErr + ' / ' + String((e && e.message) || e) + '）'); }
}
// ---------- download_file 的第二条路：文件根本不是「下载」出来的，而是页面里的媒体元素（video / audio / img / blob 链接） ----------
// 根因（Muse 生成视频任务）：Muse 只把成片放进 <video src="blob:…">，没有任何下载按钮。旧的 download_file 只会「点一下按钮再等浏览器下载」，
// 点 <video> 什么都不会发生，只能等 40 秒超时；而 url 模式又在 checkUrl 里拒绝了 blob:/data:。结果模型明明手里有 9MB 的完整 mp4，
// 却只能把它 hex/base64 一段段塞进 eval 返回值里（几十万 token，仍然拿不到）。
// 现在：定位到媒体元素 → 在页面里 fetch 它的真实地址（blob:/data:/带登录态的 http 都行）→ 分块经 exposeFunction 回传给服务器落盘，
// 落盘后走和普通下载完全相同的出口（out.file_downloads → 文件库 → file_library_send）。不依赖浏览器的下载行为，不限格式。
const MEDIA_SINK = new WeakSet();
const MEDIA_FILES = new Map();   // token -> { fd, bytes }
async function ensureMediaSink(page) {
  if (MEDIA_SINK.has(page)) return;
  try {
    await page.exposeFunction('__aegntSaveChunk', (token, b64) => {
      const f = MEDIA_FILES.get(String(token)); if (!f) return false;
      const buf = Buffer.from(String(b64 || ''), 'base64'); fs.writeSync(f.fd, buf); f.bytes += buf.length; return true;
    });
  } catch (e) { if (!/already exists|已存在/i.test(String((e && e.message) || e))) throw e; }
  MEDIA_SINK.add(page);
}
// 在页面里找要取的媒体：指定 selector 就用它；没指定 → 最大的可见 video，其次 audio。返回真实地址和候选清单
function inPageMediaSource(sel) {
  const roots = [document];
  const walk = (n) => { n.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) { roots.push(e.shadowRoot); walk(e.shadowRoot); } }); };
  try { walk(document); } catch (_) { /* 找不到 shadow DOM 不影响主流程 */ }
  const srcOf = (e) => {
    const t = e.tagName;
    if (t === 'VIDEO' || t === 'AUDIO') return e.currentSrc || e.src || ((e.querySelector('source[src]') || {}).src) || '';
    if (t === 'SOURCE') return e.src || '';
    if (t === 'IMG') return e.currentSrc || e.src || '';
    if (t === 'A') return e.href || '';
    return e.currentSrc || e.src || e.href || '';
  };
  const els = [];
  roots.forEach((r) => { try { r.querySelectorAll(sel || 'video,audio').forEach((e) => els.push(e)); } catch (_) { /* 选择器写错就当没找到 */ } });
  const cand = els.map((e) => { const r = e.getBoundingClientRect(); return { e, src: srcOf(e), tag: e.tagName, area: r.width * r.height, dur: e.duration || 0, w: e.videoWidth || e.naturalWidth || 0, h: e.videoHeight || e.naturalHeight || 0 }; }).filter((c) => c.src);
  const brief = cand.slice(0, 8).map((c) => ({ tag: c.tag, src: c.src.slice(0, 120), dur: Math.round(c.dur * 10) / 10 || undefined, size: c.w && c.h ? c.w + '×' + c.h : undefined }));
  if (!cand.length) return { ok: false, total: els.length, candidates: brief };
  if (!sel) cand.sort((a, b) => ((b.tag === 'VIDEO') - (a.tag === 'VIDEO')) || (b.dur - a.dur) || (b.area - a.area));
  const pick = cand[0];
  return { ok: true, src: pick.src, tag: pick.tag, dur: pick.dur, w: pick.w, h: pick.h, total: cand.length, candidates: brief };
}
// 在页面里取回地址对应的字节，分块交给 __aegntSaveChunk
async function inPageStream(src, token, chunk) {
  let r;
  try { r = await fetch(src, { credentials: 'include' }); } catch (e) { return { ok: false, error: 'fetch 失败：' + String((e && e.message) || e).slice(0, 120) }; }
  if (!r.ok) return { ok: false, error: 'fetch HTTP ' + r.status };
  const b = await r.blob();
  for (let o = 0; o < b.size; o += chunk) {
    const b64 = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(new Error('read blob')); fr.readAsDataURL(b.slice(o, o + chunk)); });
    if (!(await window.__aegntSaveChunk(token, b64))) return { ok: false, error: '服务器端没接住数据' };
  }
  return { ok: true, size: b.size, type: b.type || '' };
}
const MEDIA_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'weba', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf' };
function pageFrames(page) { return [page.mainFrame ? page.mainFrame() : page].concat((page.frames ? page.frames() : []).filter((f) => f !== (page.mainFrame && page.mainFrame()))); }
// 这个 download_file 动作指的是不是「页面里的媒体」：url 是 blob:/data: → 是；selector 命中 video/audio/source/img，或 href 是 blob:/data: 的 a → 是
async function isMediaTarget(page, act) {
  const u = act.url ? String(act.url).trim() : '';
  if (/^(blob|data):/i.test(u)) return true;
  if (!act.selector || u) return false;
  for (const f of pageFrames(page)) {
    try {
      const hit = await f.evaluate((s) => { const e = document.querySelector(s); if (!e) return ''; if (/^(VIDEO|AUDIO|SOURCE|IMG)$/.test(e.tagName)) return 'media'; if (e.tagName === 'A' && /^(blob|data):/i.test(e.href || '')) return 'media'; return 'other'; }, String(act.selector));
      if (hit) return hit === 'media';
    } catch (_) { /* 这个 frame 查不了就看下一个 */ }
  }
  return false;
}
async function grabMediaToFile(page, act, dir) {
  await ensureMediaSink(page);
  const u = act.url ? String(act.url).trim() : '';
  const sel = act.selector ? String(act.selector) : '';
  let src = '', fr = null, info = null, lastInfo = null;
  if (/^(blob|data):/i.test(u)) { src = u; fr = pageFrames(page)[0]; }
  else {
    for (const f of pageFrames(page)) {
      try { const x = await f.evaluate(inPageMediaSource, sel); if (x && x.ok) { src = x.src; fr = f; info = x; break; } if (x && x.candidates && x.candidates.length) lastInfo = x; } catch (_) { /* 看下一个 frame */ }
    }
  }
  if (!src) throw new Error('download_file：页面上没找到带地址的媒体' + (sel ? '（selector：' + clip(sel, 60) + '）' : '') + (lastInfo ? '。候选：' + JSON.stringify(lastInfo.candidates) : '。可以先 screenshot 看视频 / 音频在不在页面上'));
  if (/^data:/i.test(src) === false && !/^(blob:|https?:)/i.test(src)) throw new Error('download_file：媒体地址不是 blob / data / http(s)：' + clip(src, 80));
  const token = 'm' + Date.now() + Math.floor(Math.random() * 1e6);
  const tmp = path.join(dir, '.media-' + token + '.part');
  const fd = fs.openSync(tmp, 'w'); MEDIA_FILES.set(token, { fd, bytes: 0 });
  let r;
  try { r = await fr.evaluate(inPageStream, src, token, 512 * 1024); }
  finally { try { fs.closeSync(fd); } catch (__e) { /* 关不掉也不影响后面删除 */ } }
  const got = (MEDIA_FILES.get(token) || {}).bytes || 0; MEDIA_FILES.delete(token);
  if (!r || !r.ok || !got || got !== r.size) { try { fs.unlinkSync(tmp); } catch (__e) { swallow('aegnt-browser.unlinkSync', __e); } throw new Error('download_file：取媒体字节失败（' + ((r && r.error) || ('收到 ' + got + ' / ' + (r && r.size) + ' 字节')) + '）。' + (/^blob:/i.test(src) && r && /fetch/.test(r.error || '') ? '这个 blob 可能是流媒体（MediaSource）拼出来的，没有完整文件可取，需要找页面的导出 / 下载入口。' : '')); }
  const mime = String(r.type || '').split(';')[0].toLowerCase();
  const urlExt = (/\.([a-z0-9]{2,4})(?:[?#]|$)/i.exec(/^(blob|data):/i.test(src) ? '' : src) || [])[1];
  const ext = MEDIA_EXT[mime] || (urlExt && urlExt.toLowerCase()) || (info && info.tag === 'AUDIO' ? 'mp3' : (info && info.tag === 'IMG' ? 'png' : 'mp4'));
  let base = String(act.filename || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim() || ('media-' + Date.now());
  const name = /\.[a-z0-9]{2,4}$/i.test(base) ? base : base + '.' + ext;
  const fp = path.join(dir, name); fs.renameSync(tmp, fp);
  return { path: fp, name, size: got, mime, dur: info && info.dur, w: info && info.w, h: info && info.h };
}
// download_file 没等到下载时，顺手看看页面上有没有可以直接取的媒体，把现成的调用方式写进报错，模型不用再瞎猜
async function mediaHintFor(page) {
  try {
    for (const f of pageFrames(page)) {
      const x = await f.evaluate(inPageMediaSource, '');
      if (x && x.ok) return '页面上有可直接取的媒体（' + x.tag + ' ' + clip(x.src, 60) + (x.dur ? '，约 ' + Math.round(x.dur) + ' 秒' : '') + '）：用 {"type":"download_file","selector":"video"}（或 audio / img），会直接把它存成文件，不需要点按钮';
    }
  } catch (_) { /* 探测失败就不加提示 */ }
  return '';
}

// 等一个新文件下完：没开始下载最多等 startMs；开始后只要文件还在变大就一直等（不限大小），连续 stallMs 没变化才算卡住
async function waitDownloadDone(dir, before, startMs, stallMs) {
  const t0 = Date.now(); let lastSig = '', lastChange = Date.now(), started = false;
  for (;;) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => !before.has(n)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    const prog = names.filter((n) => /\.crdownload$/i.test(n));
    const done = names.filter((n) => !/\.(crdownload|tmp)$/i.test(n) && !n.startsWith('.'));
    const sig = names.map((n) => { try { return n + ':' + fs.statSync(path.join(dir, n)).size; } catch (_) { return n; } }).join('|');
    if (sig !== lastSig) { lastSig = sig; lastChange = Date.now(); if (names.length) started = true; }
    if (done.length && !prog.length && Date.now() - lastChange >= 800) return done;
    if (!started && Date.now() - t0 > startMs) throw new Error('download_file：等了 ' + Math.round(startMs / 1000) + ' 秒也没有开始下载（按钮没点中、需要先登录 / 验证，或网页不是用下载方式给文件）');
    if (started && Date.now() - lastChange > stallMs) throw new Error('download_file：下载卡住了（' + Math.round(stallMs / 1000) + ' 秒没有任何进展）');
    await sleep(300);
  }
}

// ---------- 微软系网站（Copilot 等）：认出不是 Edge 会把回复里的代码块遮住（「请使用最新版 Microsoft Edge」），打开前先换成 Edge 的 UA ----------
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0';
const EDGE_SITE_RE = /(^|\.)(copilot\.microsoft\.com|copilot\.com|bing\.com|microsoft\.com|office\.com|live\.com)$/i;
const EDGE_META = { brands: [{ brand: 'Chromium', version: '124' }, { brand: 'Microsoft Edge', version: '124' }, { brand: 'Not-A.Brand', version: '99' }], fullVersionList: [{ brand: 'Chromium', version: '124.0.0.0' }, { brand: 'Microsoft Edge', version: '124.0.0.0' }, { brand: 'Not-A.Brand', version: '99.0.0.0' }], fullVersion: '124.0.0.0', platform: 'Windows', platformVersion: '10.0.0', architecture: 'x86', model: '', mobile: false };
async function useEdgeUaFor(page, targetUrl, LS, mobile) {
  try {
    if (mobile) return false;   // 手机画面的 UA 保持原样
    if (!/^(on|1|true)$/i.test(String(process.env.AEGNT_EDGE_UA || ''))) return false;   // 默认不再伪装成 Edge：伪装后 Copilot 会走 Edge 内置账号代理登录（令牌请求带 brk_* 参数，在这里必然 400，出现「需要身份验证」死循环）；确实要用时在 .env 写 AEGNT_EDGE_UA=on
    let host = ''; try { host = new URL(targetUrl).hostname; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    if (!EDGE_SITE_RE.test(host)) return false;
    let cur = ''; try { cur = await page.evaluate(() => navigator.userAgent); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    if (/\sEdg\//.test(cur)) return false;
    try { await page.setUserAgent(EDGE_UA, EDGE_META); } catch (_) { await page.setUserAgent(EDGE_UA); }   // 老版本 puppeteer 不认第二个参数时退回只改 UA
    if (LS) LS.ua = EDGE_UA;   // 实时窗口会把页面 UA 对齐到「标准 UA」，这里同步，免得被改回去
    return true;
  } catch (_) { return false; }
}

// ---------- 微软系网站「需要身份验证」登录墙：服务器存的旧微软登录态被作废后，Copilot 会弹这个框盖住输入框 ----------
// 以前 AI 只看到「输入框点不到」，一遍遍重试，而且每次新开浏览器都会再载入同一批坏 Cookie → 永远这样。
// 现在：识别到这个框 → 把这个账号的微软旧 Cookie 登记为失效（以后不再载入）→ 清掉当前窗口里的微软 Cookie / 本地存储 → 刷新一次，
// 页面会以游客身份重新打开；仍然弹框就让 AI 请用户接管登录（登录成功后新 Cookie 会自动存回服务器）。
// 网址 → 登录账号所属的网站组（x.com / google / microsoft…）；不是普通网站返回空
function acctGroupOf(u) {
  try { if (!COOKIES || !String(u || '').trim()) return ''; const h = COOKIES.siteHost(/^https?:/i.test(String(u).trim()) ? String(u).trim() : 'https://' + String(u).trim()); return h ? COOKIES.groupOf(h) : ''; } catch (_) { return ''; }
}
const AUTH_WALL_SRC = '需要身份验证|需要进行身份验证|Authentication (is )?required|Authentication needed';
async function authWallCheck(page, out, liveOpt, waitMs) {
  try {
    let host = ''; try { host = new URL(page.url()).hostname; } catch (_) { /* 地址解析失败就当没有 */ }
    if (!host || !EDGE_SITE_RE.test(host)) return false;
    const probe = () => page.evaluate((src) => { const t = (document.body && document.body.innerText) || ''; const m = t.match(new RegExp(src, 'i')); return m ? m[0] : ''; }, AUTH_WALL_SRC).catch(() => '');
    let hit = await probe();
    // 这个弹窗是 Copilot 页面加载完、后台换令牌失败之后几秒才冒出来的；刚 domcontentloaded 时查一次几乎必定查不到（于是 AI 看不到弹窗、还汇报"一切正常"）。所以微软系网站上最多轮询 waitMs 毫秒
    for (let t = 0; !hit && t < (waitMs || 0); t += 500) { await sleep(500); hit = await probe(); }
    if (!hit) return false;
    // 第一步：先尝试自动点「继续」。登录 Cookie 还有效的话，微软会静默完成验证并跳回来，登录态原样保留，不用清 Cookie、不用用户接管。
    // 不想要这一步：.env 写 AEGNT_AUTH_CONTINUE=off
    if (!out.auth_continue_tried && !/^(off|0|false)$/i.test(String(process.env.AEGNT_AUTH_CONTINUE || ''))) {
      out.auth_continue_tried = true;
      const origUrl = page.url();
      let clicked = false;
      try {
        clicked = await page.evaluate(() => {
          const re = /^(继续|Continue)$/i;
          const b = [...document.querySelectorAll('button,[role=button]')].find((x) => re.test(String(x.innerText || '').trim()) && x.offsetParent !== null);
          if (b) { b.click(); return true; }
          return false;
        });
      } catch (_) { /* 点不到就走下面的清理流程 */ }
      if (clicked) {
        out.actionLog.push('⚙ 弹出「需要身份验证」：已自动点「继续」，等待微软完成验证');
        for (let t = 0; t < 12000; t += 750) {
          await sleep(750);
          let h2 = ''; try { h2 = new URL(page.url()).hostname; } catch (_) { /* 地址解析失败就继续等 */ }
          if (t >= 2500 && /^login\.(live|microsoftonline)\.com$/i.test(h2)) {   // 点「继续」后跳到了微软登录页：这是正常的登录流程，别再把页面导走、也别清 Cookie，交给用户在窗口里登录
            out.auth_wall = { text: hit, login_page: true, hint: '点「继续」后已经跳到微软登录页（' + h2 + '）。不要重试、不要清 Cookie：立刻用 handoff 请用户在窗口里选「使用密码」并登录微软账号，登录完点交还；交还后新登录态会自动存到服务器。' };
            out.actionLog.push('➡ 已跳转到微软登录页，需要用户在窗口里登录（请 handoff）');
            return true;
          }
          if (t >= 3000 && EDGE_SITE_RE.test(h2) && !/^(login|account)\./i.test(h2) && !(await probe())) {
            out.auth_wall = { text: hit, continued: true, hint: '「需要身份验证」弹窗已自动点「继续」并通过，登录态保留，可以直接继续操作（重新点输入框、输入、发送）。' };
            out.actionLog.push('✓ 身份验证已通过，弹窗消失');
            return true;
          }
        }
        out.actionLog.push('⚠ 点「继续」后 12 秒内没有通过验证，改为清掉旧登录态');
        try { if (page.url() !== origUrl) await page.goto(origUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }); } catch (_) { /* 回不去就让下面的刷新处理 */ }
      }
    }
    const owner = liveOpt && liveOpt.owner;
    const group = COOKIES && typeof COOKIES.groupOf === 'function' ? COOKIES.groupOf(host) : '';
    out.auth_wall = { text: hit, aadsts: (out.badResponses || []).filter((x) => /AADSTS/.test(x)).slice(-2) };
    if (out.auth_recovered) { out.auth_wall.hint = '清掉旧登录态刷新后仍然弹「需要身份验证」：不要再点输入框或重试，立刻用 handoff 请用户在窗口里点「继续」登录微软账号，交还后再继续。'; return true; }
    out.auth_recovered = true;
    let boundSess = null, boundId = '';   // 这个页面所在的窗口、它在这个网站绑定的账号：只处理这一个账号，别的账号不动
    try { boundSess = (LIVE && owner && typeof LIVE.listByOwner === 'function') ? (LIVE.listByOwner(owner).find((x) => x.page === page) || null) : null; boundId = (boundSess && boundSess.bind && boundSess.bind[group]) || ''; if (boundId === 'new') boundId = ''; } catch (_) { /* 找不到窗口就按网站默认账号处理 */ }
    if (owner && COOKIES && group) {
      try { COOKIES.markStale(owner, group, boundId); } catch (_) { /* 登记失败不影响后面清理 */ }
      // 微软已经拒绝了这一整套登录态：直接从服务器里删掉，不再留着「以后也许能用」的旧 Cookie
      // （留着只会每次都载入同一批坏 Cookie 再弹一次窗，还会一直累积；用户重新登录后会存回新的）
      if (group === 'microsoft') {
        try {
          if (boundId) COOKIES.removeProfile(owner, boundId); else COOKIES.remove(owner, 'microsoft.com');
          if (boundSess && boundSess.bind) boundSess.bind[group] = 'new';   // 重新登录后会存成新账号
          out.actionLog.push('🗑 已删除服务器里失效的微软登录态，等重新登录');
        } catch (_) { /* 删除失败就只靠 markStale 跳过 */ }
      }
    }
    let cleared = 0;
    try {
      const cdp = await page.createCDPSession();
      try {
        const r = await cdp.send('Network.getAllCookies');
        for (const c of ((r && r.cookies) || [])) {
          if (group && COOKIES.groupOf(String(c.domain || '').replace(/^\./, '')) !== group) continue;
          await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }).catch(() => {}); cleared++;
        }
      } finally { try { await cdp.detach(); } catch (_) { /* 已断开 */ } }
    } catch (_) { /* 清 Cookie 失败就只刷新 */ }
    try { await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (_) { /* 存储不可用 */ } }); } catch (_) { /* 页面不可执行脚本 */ }
    try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }); await sleep(2500); } catch (_) { /* 刷新失败看下面的复查 */ }
    const still = await probe();
    if (!still) {
      out.auth_wall.recovered = true;
      out.auth_wall.hint = '服务器里存的微软登录态已被微软作废，已清掉（' + cleared + ' 条）并刷新，Copilot 现在以游客身份打开，没有弹窗了。刚才输入的内容没有发出去：请重新点输入框、输入、点发送。不要再点「继续」。想用账号登录就 handoff 请用户接管，登录后新登录态会自动存下来。';
      out.actionLog.push('⚠ 微软旧登录态已失效：已清掉并刷新页面（游客模式），请重新输入后再发送');
    } else {
      out.auth_wall.hint = '旧登录态已清掉并刷新，仍然弹「需要身份验证」：不要再点输入框或重试，立刻用 handoff 请用户在窗口里点「继续」登录微软账号，交还后再继续。';
      out.actionLog.push('⚠ 微软要求身份验证，清掉旧登录态后仍然弹框：需要用户接管登录');
    }
    return true;
  } catch (_) { return false; }
}

/** 被网站风控拦下的页面分类：认出来就明确告诉执行员别换个按钮反复重试（2026-12-18 登录 X：
 * Google 弹「此浏览器或应用可能不安全」、Apple 跳转 403，执行员两条路各重试多次，84 秒烧 38 万 token）。
 * 返回 null = 没被拦。 */
function classifyBlocked(status, title, text) {
  const t = String(title || '') + ' ' + String(text || '');
  if (/此浏览器或应用可能不安全|browser or app may not be secure|couldn'?t sign you in|400\.?\s*出现了错误|服务器无法处理该请求，因为其格式不正确/i.test(t))   // 后者是 Google OAuth 在自动化浏览器里的 400 拒绝页（2026-12-18 X 登录实测：选完账号跳 400，执行员反复重试）
    return { kind: 'google_unsafe_browser', hint: 'Google 拒绝了在这个浏览器里登录（「此浏览器或应用可能不安全」）。不要再点 Google 登录重试、不要换账号重试，结果不会变。改走网站自己的邮箱/手机号登录；没有凭据就用 handoff 请用户在窗口里亲自登录，或直接向用户说明卡在这里。' };
  if (/just a moment|attention required|checking your browser|verify you are human|prove your humanity|人机验证|验证码中间页/i.test(t))
    return { kind: 'bot_check', hint: '网站弹了人机验证/风控拦截页。不要反复刷新或点验证按钮重试；等几秒看一次即可。还过不去就用 handoff 请用户在窗口里亲自过验证，或向用户说明这个站现在拦着。' };
  if (/access (to .{0,40} )?was denied|you don'?t have authorization to view|403 forbidden|访问被拒绝|sorry, you have been blocked|you are unable to access/i.test(t) || (status === 403 && String(text || '').trim().length < 300))
    return { kind: 'http_403', hint: '网站直接拒绝访问（403）。不要换按钮/换登录方式反复重试同一站点的跳转。先回站点首页确认能不能打开；首页也 403 就向用户说明这个站现在拦着服务器出口，稍后再试或换官方 App/镜像入口。' };
  if (status === 202 && String(text || '').trim().length < 50)   // 阿里云 WAF JS 挑战页：202 + 空正文（2026-12-18 platform.deepseek.com 实测），执行员会误以为页面没加载完反复等
    return { kind: 'bot_check', hint: '网站弹了 WAF 人机挑战页（HTTP 202 空页面，如阿里云 WAF）。不要反复刷新重试；等几秒看一次即可。还过不去就用 handoff 请用户在窗口里亲自打开，或向用户说明这个站现在拦着。' };
  if (status === 429 || /too many requests|rate limit|访问过于频繁/i.test(t))
    return { kind: 'rate_limited', hint: '网站限流了（429/访问过于频繁）。停一停，不要连续刷新重试；过几分钟再试一次，或向用户说明。' };
  return null;
}
function shotOwner() { const c = SEND_ALS.getStore(); return String((c && c.owner) || CUR_OWNER || 'anon'); }
function shouldCaptureScreenshot(o) {
  return !!(o && (o.requested || o.failed || o.challenge || (!o.pureFill && o.interacted)));
}
// label / kept：主动截的图（screenshot 动作、full_page）kept=true，会留着给 upload 用；每次调用自动拍的「最终状态」图只占一个位置
async function takeShot(page, fullPage, label, kept) {
  let buf = await page.screenshot({ type: 'jpeg', quality: 60, fullPage: !!fullPage });
  if (buf.length > 380000) buf = await page.screenshot({ type: 'jpeg', quality: 35, fullPage: false });
  const b = Buffer.from(buf);
  try { SHOTS.put(shotOwner(), { buf: b, mime: 'image/jpeg', label: label || '', kept: !!kept }); } catch (e) { swallow('aegnt-browser.shotStore', e); }
  return 'data:image/jpeg;base64,' + b.toString('base64');
}

/* args: { url, viewport:'mobile'|'desktop', actions:[...], screenshot:true|false, full_page:bool, wait_ms }
 * 返回：{ ok, finalUrl, title, status, actionLog[], consoleErrors[], pageErrors[], failedRequests[], badResponses[], dialogs[], diagnosis{}, screenshots:[{label,dataUrl}] } */
const PREOPEN = new Map();   // owner#slot -> 预开中的 promise：执行员随后调用 browser 时等它开完再复用同一窗口，不并发抢同一页面
async function preopenLive(o) {   // 任务派活即预开：先把窗口拉起来并开始加载目标页，执行员模型思考期间画面已经在推了
  // 同站已有存活窗口（任何 slot）：复用它。已在深层页（结账等）且目标是首页 → 只聚焦推画面，绝不 goto 首页丢状态、不开新窗口。
  if (LIVE && o.owner && o.url && typeof LIVE.findSameSite === 'function') {
    const ex = LIVE.findSameSite(String(o.owner), o.url);
    if (ex && !ex.closed) {
      ex.touchActive();
      if (typeof o.emit === 'function') { try { o.emit('live', { sid: ex.id, slot: ex.slot, w: ex.vw, h: ex.vh, reused: true, mode: ex.touch ? 'mobile' : 'desktop' }); } catch (_) { /* 推送失败不影响复用 */ } }
      const cur = LIVE.sessionUrl(ex);
      if (LIVE.shouldSkipGoto(cur, o.url)) return { ok: true, finalUrl: cur, reused: true, slot: ex.slot, live_window_reused: true };
      o = Object.assign({}, o, { slot: ex.slot });   // 同站但要去具体页：在原窗口导航，不开新窗口
    }
  }
  const key = String(o.owner) + '#' + (o.slot || 1);
  if (PREOPEN.has(key)) return PREOPEN.get(key);
  const p = run({ url: o.url, window: o.slot, actions: [] }, { live: { owner: o.owner, developer: !!o.developer, view: o.view || { w: 390, h: 844 }, emit: o.emit }, preopen: true })
    .catch(() => null).finally(() => { if (PREOPEN.get(key) === p) PREOPEN.delete(key); });
  PREOPEN.set(key, p);
  return p;
}
async function run(args, opts) {   // 外壳：把「这个账号」绑到本次调用上（发送账本按账号记；并发的多个任务互不串）
  if (!(opts && opts.preopen) && opts && opts.live && opts.live.owner) {
    const pend = PREOPEN.get(String(opts.live.owner) + '#' + ((args && args.window) || 1));
    if (pend) await Promise.race([pend, sleep(20000)]);   // 等预开完成再复用窗口；等太久就直接走自己的路
  }
  const owner = String((opts && opts.live && opts.live.owner) || (opts && opts.owner) || 'anon');
  return SEND_ALS.run({ owner, resolver: (opts && typeof opts.resolveImage === 'function') ? opts.resolveImage : null, onFile: (opts && typeof opts.onFile === 'function') ? opts.onFile : null }, async () => {   // resolver 跟着这一次调用走：两个窗口同时跑时，各用各的上传图片来源，不会被后启动的覆盖
    const out = await _runInner(args, opts);
    try {   // 离开了原页面（去详情页核实）：这条账才允许 force_resend
      const acts = Array.isArray(args && args.actions) ? args.actions : [];
      const navigated = (String((args && args.url) || '').trim() && out && out.ok !== false) || acts.some((x) => x && /^(goto|new_tab)$/i.test(String(x.type || x.action || '')));
      if (navigated && out && out.ok !== false) sendMarkNav();
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    return out;
  });
}
async function _runInner(args, opts) {
  args = args || {};
  IMG_RESOLVER = (opts && typeof opts.resolveImage === 'function') ? opts.resolveImage : null;
  CUR_OWNER = String((opts && opts.live && opts.live.owner) || 'anon');
  const liveOpt = opts && opts.live && LIVE && LIVE.available() ? opts.live : null;   // { owner, developer, view:{w,h}, emit }
  const ckOwner = liveOpt ? liveOpt.owner : (opts && opts.owner && opts.owner !== 'anon' ? String(opts.owner) : null);   // 后台任务没有实时窗口，但调用方给了 owner：同样把这个用户保存的登录态载入它的无痕上下文（以前只给实时窗口载入，任务浏览器永远没登录态、撞登录墙空转）
  const dev = !!(opts && (opts.developer || (opts.live && opts.live.developer)));   // 只有开发者能用测试账号 / 谷歌账号
  const winGiven = args.window != null && String(args.window).trim() !== '';   // AI 指定了窗口编号（1、2…）：同一个账号可以同时开多个互相独立的窗口
  let slot = LIVE && typeof LIVE.normSlot === 'function' ? LIVE.normSlot(args.window) : 1;
  let LS = liveOpt ? await LIVE.byOwnerAsync(liveOpt.owner, slot) : null;                              // 这个账号已有的实时窗口：接着用（登录态还在）
  const hasUrl = !!String(args.url || '').trim();
  const reqActs = Array.isArray(args.actions) ? args.actions : [];
  const isCloseAct = (x) => CLOSE_RE.test(String((x && (x.type || x.action)) || ''));
  const onlyClose = (args.close === true || reqActs.some(isCloseAct)) && !hasUrl && reqActs.every(isCloseAct);
  if (onlyClose) {   // 只是要关浏览器：不用启动 Chrome、不用截图，直接把实时窗口关掉
    const emit = opts && opts.live && typeof opts.live.emit === 'function' ? opts.live.emit : null;
    // 指定了窗口编号 = 只关这一个（任务只能关自己租约的窗口，window 由租约强制）；没指定默认只关聊天窗口 1，绝不连带关任务窗口
    const targets = !liveOpt ? [] : (LS ? [LS] : []);
    if (!targets.length) return { ok: true, closed: false, actionLog: [], note: '当前没有开着的浏览器窗口，所以没有执行关闭（不要告诉用户「已经关闭」，如实说本来就没有开着的浏览器）。' };
    for (const t of targets) {
      const sid = t.id;
      await t.close('ai');
      if (emit) { try { emit('live_closed', { sid, slot: t.slot }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
    }
    const still = !!(LIVE && LIVE.byOwner(liveOpt.owner, slot));
    return { ok: !still, closed: !still, live_window_closed: !still, actionLog: [still ? '1. ✗ 关闭后窗口仍然存在' : '1. ✓ 已关闭浏览器窗口' + (targets.length > 1 ? '（共 ' + targets.length + ' 个）' : '') + '（页面和登录状态已一起清除，前端窗口已移除）'] };
  }
  if (args.close === true && !reqActs.some(isCloseAct)) args = Object.assign({}, args, { actions: reqActs.concat([{ type: 'close' }]) });   // close:true 等同在动作最后加一个 close
  if (!hasUrl && !LS && liveOpt && !reqActs.length) args = Object.assign({}, args, { url: 'https://www.bing.com/' });   // 聊天里只说「打开浏览器」、没给网址：默认打开搜索引擎首页
  let lostNote = '';
  if (!hasUrl && !LS && liveOpt && reqActs.length && typeof LIVE.takeLost === 'function') {   // 会话在两次调用之间丢了：自动重新打开用户上次停留的网址，不再抛「缺少 url」
    const lost = LIVE.takeLost(liveOpt.owner, slot);
    if (lost && lost.url) {
      args = Object.assign({}, args, { url: lost.url, actions: [] });   // 原来要做的动作是基于已丢失的页面状态写的，不照做（避免在新页面上乱点还报成功）
      lostNote = '浏览器会话在两次调用之间丢失（' + lost.reason + '），已自动重新打开上次的网址 ' + lost.url + '。之前输入 / 点击的页面状态已经丢失，你要求的动作这次没有执行；请看下面的新截图和页面描述，重新规划后再操作。';
    }
  }
  const hasUrl2 = !!String(args.url || '').trim();
  if (!hasUrl2 && !LS) throw new Error('缺少 url（没有可接着用的页面）');
  let url = hasUrl2 ? checkUrl(args.url) : '';
  let reuseNote = '';
  if (url && liveOpt && LIVE && typeof LIVE.findSameSite === 'function') {
    // 跨 slot 同站复用：别的窗口已在同站（尤其深层页如结账）→ 用那个窗口，不在新 slot 重走首页
    const ex = LIVE.findSameSite(liveOpt.owner, url);
    if (ex && ex !== LS && (!LS || LIVE.shouldSkipGoto(LIVE.sessionUrl(ex), url) || !LIVE.sameSite(LIVE.sessionUrl(LS), url))) {
      LS = ex; slot = ex.slot;
      reuseNote = '复用窗口 ' + ex.slot + ' 里已打开的同站页面（' + clip(LIVE.sessionUrl(ex), 100) + '），没有新开窗口';
    }
    if (LS && LIVE.shouldSkipGoto(LIVE.sessionUrl(LS), url)) {
      reuseNote = (reuseNote ? reuseNote + '；' : '') + '当前已在同站深层页，只聚焦不重导航回首页（避免丢结账/表单状态）';
      url = '';
    }
  }
  let mobile = String(args.viewport || (liveOpt ? 'desktop' : 'mobile')).toLowerCase() !== 'desktop';   // 聊天里有实时窗口：默认 PC 页面；AI 明确要 mobile 才用手机尺寸
  await acquire(opts && opts.queueMs);   // 调用方可限制排队时长（默认 AEGNT_BROWSER_QUEUE_MS）
  if (liveOpt && LIVE && (!LS || LS.closed)) {   // 排队期间可能已有并发调用把窗口开好/换掉：重查，别再开一个把已有窗口顶掉
    const again = await LIVE.byOwnerAsync(liveOpt.owner, slot).catch(() => null)
      || (url && typeof LIVE.findSameSite === 'function' ? LIVE.findSameSite(liveOpt.owner, url) : null);
    if (again && !again.closed) { LS = again; slot = again.slot; if (url && LIVE.shouldSkipGoto(LIVE.sessionUrl(LS), url)) url = ''; }
  }
  if (opts && typeof opts.onAcquired === 'function') { try { opts.onAcquired(); } catch (_) { /* 回调出错不影响本次调用 */ } }   // 通知调用方「已经拿到浏览器名额」：它的运行时限从这里才开始算，不把排队时间算进去
  const tRun = Date.now();
  let page, iso, reused = false;
  let deadline = Date.now() + 85000;
  const out = { ok: true, requestedUrl: url || '（接着用当前页面）', viewport: '', actionLog: [], consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: [], dialogs: [], screenshots: [] };
  if (lostNote) { out.session_lost = lostNote; out.actionLog.push('0. ⚠ ' + lostNote); }
  if (reuseNote) out.actionLog.push('0. ✓ ' + reuseNote);
  const offs = [];
  const on = (ev, fn) => { page.on(ev, fn); offs.push([ev, fn]); };
  let keepLive = false;
  let dlDir = '';   // 本次下载文件的临时目录（取消 / 超时时要清理）
  const sig = opts && opts.signal;   // 取消信号：调用方超时后 abort，动作循环立刻停，并清理下载目录
  const isAborted = () => !!(sig && sig.aborted);
  try {
    const browser = await getBrowser();
    if (LS && !LS.closed) { page = LS.page; reused = true; mobile = LS.touch; try { await LS.fitPage(page); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      // 复用实时窗口时，AI 明确要 mobile / desktop 且和窗口当前模式不同：真的把窗口切过去（以前直接沿用窗口模式，
      // viewport:'mobile' 被忽略，eval 仍返回 w:1280，模型以为验证了手机其实没有）。切完用页面真实视口核对，不对就如实报错。
      const wantVp = String(args.viewport || '').toLowerCase();
      if ((wantVp === 'mobile' || wantVp === 'desktop') && (wantVp === 'mobile') !== !!LS.touch) {
        const zh = wantVp === 'mobile' ? '手机' : '电脑';
        try {
          const swMsg = await applyView(page, wantVp, LS, liveOpt && liveOpt.view, async () => { await sleep(500); });
          mobile = wantVp === 'mobile';
          const now = page.viewport() || {};
          if (mobile && !(now.isMobile && now.width <= 820)) throw new Error('视口没有切到手机（当前 ' + now.width + '×' + now.height + '）');
          out.actionLog.push('0. ✓ ' + swMsg);
        } catch (e) {
          throw new Error('切换到' + zh + '画面失败：' + clip(e && e.message, 160) + '。这一次不能当作已在' + zh + '视口验证过，交付时如实说明。');
        }
      }
    }   // 接着用已有窗口前，先确认页面尺寸 / UA 还是窗口的标准值
    else {
      LS = null;
      iso = await openIsolatedPage(browser); page = iso.page;
      // 实时窗口：宽度跟用户手机一致，手指点哪里页面就点哪里；桌面客户端 / 没给尺寸时用默认手机尺寸
      let vp = mobile ? MOBILE : (liveOpt ? LIVE_DESKTOP : DESKTOP);
      const v = liveOpt && liveOpt.view;
      if (mobile && v && Number(v.w) >= 300 && Number(v.w) <= 820) {
        const w = Math.round(Math.min(480, Math.max(320, Number(v.w))));
        vp = Object.assign({}, MOBILE, { width: w, height: Math.round(Math.min(900, Math.max(560, w * 1.9))) });
      }
      await setVp(page, vp);
      await syncDesktopUa(browser);
      if (mobile) await page.setUserAgent(MOBILE_UA); else if (liveOpt) await setDesktopUa(page);
      await applyTz(page);
      // 页面语言：让谷歌 / 验证码等网站按中文显示（--lang 对无头浏览器的 Accept-Language 不一定生效，这里显式设）
      try {
        await page.setExtraHTTPHeaders({ 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.5' });
        await page.evaluateOnNewDocument(() => {
          try { Object.defineProperty(navigator, 'language', { get: () => 'zh-CN' }); Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
        });
        await page.evaluateOnNewDocument(() => {   // 服务器上的无头浏览器没有指纹 / 密钥设备：把 WebAuthn 藏起来，微软才会退回「密码」登录，不会卡在「正在使用通行密钥登录…」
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
        });
        // 记录页面最后一次 DOM 变化的时间（自适应等待用）：只读时间戳，不改页面内容
        await page.evaluateOnNewDocument(() => {
          try { window.__bm = Date.now(); new MutationObserver(() => { window.__bm = Date.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
        });
      } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      page.setDefaultTimeout(8000);
      await page.setRequestInterception(true);
      const blockMedia = blockMediaFor(liveOpt);
      // 非开发者一律不许访问本机 / 内网（不看有没有实时窗口）。系统自己发起的调用（owner=system）和开发者放行
      const blockPrivate = !dev && !(opts && opts.owner === 'system');
      // 服务器给自己生成的网页做验收时会打开本机预览地址：只放行这个预览页同源的资源
      let previewOrigin = '';
      try { const first = new URL(String((args && args.url) || '')); if (first.pathname.startsWith('/preview-page/')) previewOrigin = first.origin; } catch (_) { /* 没有起始网址 */ }
      page.on('request', (req) => {
        try {
          const u = req.url();
          if (/^(data|blob|about):/i.test(u)) return req.continue();
          if (!/^https?:/i.test(u)) return req.abort('blockedbyclient');
          const h = new URL(u).hostname;
          if (BLOCK_HOSTS.test(h) || AD_HOSTS.test(h) || (blockPrivate && LIVE && LIVE.isPrivateHost(h) && new URL(u).origin !== previewOrigin && !/^\/preview-page\//.test(new URL(u).pathname) && !(new URL(u).pathname === '/api/wenjian/file' && /[?&]s=/.test(u)))) return req.abort('blockedbyclient');   // 预览自己生成的网页（令牌地址）放行
          if (blockMedia && req.resourceType() === 'media' && !/\/preview-page\//.test(u)) return req.abort('blockedbyclient');   // 自己生成网页的预览视频要能验收
          req.continue();
        } catch (_) { try { req.abort(); } catch (__) {} }
      });
      let planBind = {};
      if (ckOwner && COOKIES && COOKIES.ready()) {   // 载入这个用户保存的登录账号（只写进这个无痕上下文，不会串到别人）
        try {
          const reqBind = {};   // AI 用 account 指定了这个网站用哪个账号：按它载入；不指定就用该网站的默认账号
          const ag = args.account != null && String(args.account).trim() ? acctGroupOf(args.url) : '';
          if (ag) { try { const id = COOKIES.resolveRef(ckOwner, ag, args.account); if (id) reqBind[ag] = id; } catch (e) { out.account_error = e.message; out.actionLog.push('⚠ ' + e.message); } }
          const ip = await COOKIES.injectPlan(page, ckOwner, reqBind);
          out.cookiesLoaded = ip.count; planBind = ip.bind || {};
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      }
      if (liveOpt) {
        const vpn = page.viewport();
        LS = await LIVE.open({ owner: liveOpt.owner, slot, developer: liveOpt.developer, page, ctx: iso.ctx, vw: vpn.width, vh: vpn.height, touch: !!vpn.hasTouch });
        if (LS && LS.page !== page) {   // 并发下已有同 slot 会话：open 复用了它，新建的页面关掉，改用已有会话的页面
          await closeIsolated(iso); iso = null; page = LS.page; reused = true;
          if (url && LIVE.shouldSkipGoto(LIVE.sessionUrl(LS), url)) url = '';
        } else if (LS) { iso = null; LS.bind = Object.assign({}, planBind); }   // 页面和上下文交给实时会话管（任务结束后不关）；记下每个网站载入的是哪个账号
      }
    }
    out.viewport = (mobile ? 'mobile ' : 'desktop ') + page.viewport().width + '×' + page.viewport().height;
    if (LS) {
      LS.aiBegin(); keepLive = true;
      if (liveOpt && typeof liveOpt.emit === 'function') { try { liveOpt.emit('live', { sid: LS.id, slot: LS.slot, w: LS.vw, h: LS.vh, reused, mode: LS.touch ? 'mobile' : 'desktop' }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
      out.window_slot = LS.slot;
      out.live_window = '（窗口 ' + LS.slot + '）用户已在聊天里看到这个浏览器的实时画面，也可以自己点击、输入。需要用户亲自操作（登录、扫码、支付确认、人机验证）时，用 {"type":"handoff","message":"请登录后点交还"} 动作请用户接管，等他交还后继续；不要索要密码。窗口在本次任务结束后还会保留几分钟，下次调用 browser 时 url 留空即可接着用当前页面（登录态还在）。';
    }
    on('console', (m) => {
      const t = m.type();
      if (t !== 'error' && t !== 'warning') return;
      let loc = ''; try { loc = (m.location() && m.location().url) || ''; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      if (/favicon\.ico/i.test(loc)) return;   // 没配图标的 404 不算问题
      if (out.consoleErrors.length < 25) out.consoleErrors.push(t + ': ' + clip(m.text(), 260) + (loc && /Failed to load resource/i.test(m.text()) ? ' → ' + clip(loc, 140) : ''));
    });
    on('pageerror', (e) => { if (out.pageErrors.length < 15) out.pageErrors.push(clip((e && e.stack) || String(e), 500)); });
    on('requestfailed', (r) => { const f = r.failure(); if (f && /blockedbyclient/.test(f.errorText || '')) return; if (out.failedRequests.length < 20) out.failedRequests.push(clip(r.method() + ' ' + r.url(), 160) + ' → ' + (f ? f.errorText : '')); });
    on('response', (r) => {
      const s = r.status();
      if (s >= 400 && !/\/favicon\.ico/.test(r.url()) && out.badResponses.length < 20) {
        const idx = out.badResponses.push(s + ' ' + clip(r.request().method() + ' ' + r.url(), 160)) - 1;
        // 微软登录接口的 4xx：把 AADSTS 错误码和说明补进记录（只取错误码和说明，不含令牌），否则只看到 400 无从判断原因
        try {
          if (/^https?:\/\/login\.(microsoftonline|live)\.com\//i.test(r.url())) {
            r.text().then((body) => {
              const code = (String(body).match(/AADSTS\d+/) || [''])[0];
              const m = String(body).match(/"error_description"\s*:\s*"([^"]{0,200})/);
              const e = String(body).match(/"error"\s*:\s*"([^"]{0,60})/);
              const note = [e && e[1], code, m && m[1].replace(/\\r\\n.*/, '')].filter(Boolean).join(' | ');
              if (note && out.badResponses[idx]) out.badResponses[idx] += ' ⟹ ' + clip(note, 220);
            }).catch(() => {});
          }
        } catch (_) { /* 诊断失败不影响主流程 */ }
      }
    });
    on('dialog', (d) => { out.dialogs.push(d.type() + ': ' + clip(d.message(), 120)); d.dismiss().catch(() => {}); });
    const pend = makePending();   // 还没回来的请求（自适应等待用）
    on('request', (r) => pend.add(r)); on('response', (res) => { try { pend.got(res.request()); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }); on('requestfinished', (r) => pend.del(r)); on('requestfailed', (r) => pend.del(r));
    const wait = (o) => settle(page, pend, o);
    // 实时窗口跟随了新标签页 / 弹窗（会话里的 page 变了）：AI 后面的动作、等待、截图都改到新页面上
    const followTab = () => {
      try {
        if (!LS || LS.closed || !LS.page || LS.page === page) return;
        for (const [ev, fn] of offs.splice(0)) { try { page.off(ev, fn); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
        page = LS.page;
        out.actionLog.push('↪ 页面切到新标签页：' + clip(page.url(), 120));
      } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    };
    // 认识的网站（抖音）：读页面元素 + Cookie 判断是否已登录，结果放进 login_state，不让模型靠截图猜
    const siteLogin = async (maxMs) => {
      const u = page.url();
      if (/(^|\.)muse\.ai(?::|\/|$)/i.test(new URL(u).hostname)) {
        try {
          const p = await page.evaluate(museLoginProbeInPage);
          const base = { site: 'muse.ai', name: 'Muse', evidence: [] };
          if (p.restricted) out.login_state = Object.assign(base, { loggedIn: false, restricted: true, reason: 'region_restricted', evidence: ['页面明确提示当前国家或地区暂不可用 / 等候名单'] });
          else if (p.loginForm) out.login_state = Object.assign(base, { loggedIn: false, loginRequired: true, evidence: ['页面仍显示邮箱 / 手机登录表单'] });
          else if (p.logout || (p.chatComposer && p.chatSignal)) out.login_state = Object.assign(base, { loggedIn: true, evidence: [p.logout ? '页面出现退出登录入口' : '出现 Muse 对话输入区'] });
          else out.login_state = Object.assign(base, { loggedIn: null, evidence: ['未发现足够明确的已登录 / 未登录 UI 信号'], pageHint: p.text.slice(0, 900) });
        } catch (_) { out.login_state = { site: 'muse.ai', loggedIn: null, evidence: ['页面检查失败，状态未知'] }; }
        return;
      }
      const ls = loginSiteOf(u);
      if (!ls) return;
      const saved = (COOKIES && liveOpt && liveOpt.owner && typeof COOKIES.sessionInfo === 'function') ? COOKIES.sessionInfo(liveOpt.owner, ls.cookieDom, ls.cookieName, LS && LS.bind) : null;
      try { out.login_state = await awaitLoginState(page, ls, maxMs, saved); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    };

    // AI 指定了 account：已开着的窗口里把这个网站切到那个账号（先存好当前的，再清掉旧登录态、载入目标账号），然后再打开网址
    if (reused && LS && !LS.closed && COOKIES && liveOpt && liveOpt.owner && args.account != null && String(args.account).trim()) {
      try {
        const g = acctGroupOf(url || page.url());
        if (g) {
          const id = COOKIES.resolveRef(liveOpt.owner, g, String(args.account).trim());
          if (id && LS.bind[g] !== id) {
            const sw = await COOKIES.switchAccount(page, liveOpt.owner, g, id, { bind: LS.bind, harvestFirst: () => LS.harvestCookies(true) });
            LS.bind[g] = sw.bind;
            out.actionLog.push('0. ✓ ' + g + ' 已切换到账号「' + sw.label + '」' + (sw.bind === 'new' ? '（空白，等登录新账号：用 handoff 请用户登录，登录成功会自动保存）' : ''));
          }
        }
      } catch (e) { out.account_error = e.message; out.actionLog.push('⚠ 切换账号失败：' + e.message); }
    }
    // 在首次导航前核验 Cookie 档案并确认注入目标；只传账号标签 / 状态，不把 Cookie 值写进模型上下文或日志。
    if (COOKIES && ckOwner) out.cookie_preflight = cookiePreflight(ckOwner, url || page.url(), LS && LS.bind);
    const t0 = Date.now();
    if (url) {
      const tNav = Date.now();
      if (await useEdgeUaFor(page, url, LS, mobile)) out.actionLog.push('0. ✓ 微软系网站，已把浏览器标识换成 Edge（避免 Copilot 遮住代码块）');
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });   // 注：本机 puppeteer 版本不支持 waitUntil:'commit'（2026-12-18 实测报错），出画面靠预开并行加载
      out.status = resp ? resp.status() : null;
      out.loadMs = Date.now() - t0;
      if (LEGACY_WAITS) { try { if (typeof page.waitForNetworkIdle === 'function') await page.waitForNetworkIdle({ idleTime: 400, timeout: 4000 }); else await sleep(1500); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
      else await wait({ since: tNav, floor: 0, min: 50, quiet: 200, max: 3000, domMax: 150, aware: false });
      await authWallCheck(page, out, liveOpt, 6000);   // 打开页面就弹「需要身份验证」：旧微软登录态已失效，当场处理
      try {   // 这个网站有多个已保存的账号：告诉 AI 现在用的是哪个、还能切到哪个
        const g = acctGroupOf(page.url());
        const accs = g && COOKIES && ckOwner ? COOKIES.accountsOf(ckOwner, g) : [];
        if (accs.length >= 2) { const cur = LS && LS.bind && LS.bind[g]; out.accounts = { site: g, in_use: (accs.find((a) => a.id === cur) || {}).label || (cur === 'new' ? '（新账号，未登录）' : '默认'), available: accs.map((a) => a.label + (a.isDefault ? '（默认）' : '') + (a.needLogin ? '（需重新登录）' : '')), hint: '要换账号：再次调用 browser，传 account:"账号名"；要登录一个新账号：account:"new" 后用 handoff 请用户登录' }; }
      } catch (_) { /* 提示失败不影响主流程 */ }
      await siteLogin(9000);   // 抖音这类页面一直在变，上面的等待很快就放行；这里改成等登录按钮 / 头像出现（最多 9 秒）   // 页面请求都回来且不再变化就继续；有轮询 / 心跳的页面最多等 3 秒（原来最多 4 秒 + 空闲 0.4 秒）
    }
    const tActions = Date.now();
    if (args.wait_ms) await sleep(Math.min(8000, Number(args.wait_ms) || 0));

    const shots = [];
    const actions = Array.isArray(args.actions) ? args.actions.slice(0, 25) : [];
    const DLF_RE = /^(download_file|save_file|download_any|file_download|fetch_file)$/;
    const ensureDlDir = () => { if (!dlDir) { dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegnt-dl-')); setTimeout(() => { try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ swallow('aegnt-browser.rmSync', __e); } }, 30 * 60000).unref(); } return dlDir; };
    if (actions.some((x) => DLF_RE.test(String((x && (x.type || x.action)) || '').toLowerCase()))) {   // 这次要下载文件：动作开始前就把下载目录设好，前面的 click 触发的下载也会落进来
      try { await armDownloads(page, ensureDlDir()); } catch (e) { out.actionLog.push('0. ⚠ ' + String((e && e.message) || e)); }
    }
    let autoDlArmed = false;
    if (!dlDir && actions.some((x) => /^(click|tap|double_tap)$/i.test(String((x && (x.type || x.action)) || '')))) {   // 点击可能触发下载：先把下载目录设好，没配 download_file 也能把文件接住
      try { await armDownloads(page, ensureDlDir()); autoDlArmed = true; } catch (_) { /* 设不上就按原来的流程，不影响点击本身 */ }
    }
    let closedNow = false, stBefore = null, interacted = false, lastInteractAt = 0;
    const actTypeOf = (x) => String((x && (x.type || x.action)) || '').toLowerCase();
    const pureFill = actions.length > 0 && actions.every((x) => /^(type|fill|form_fill|fill_form)$/.test(actTypeOf(x)));   // 纯填表无提交：走快路径（不 probeBusy/waitDone/整页 diagnosis，截图只在报错或显式要求时）
    let captchaHandoffAttempted = false;
    const ensureHumanVerificationHandled = async (actionType) => {
      const challenge = await detectHumanVerification(page);
      if (!challenge) return true;
      if (CAPTCHA_GUARD.mayOperateDuringHumanVerification(actionType)) return true;
      out.captcha_visible = Object.assign({}, challenge, { hint: '检测到网站人机验证。自动点击、拖动和识别答案已禁用；请在浏览器窗口中按网站提示亲自完成验证。' });
      if (!captchaHandoffAttempted && LS && !LS.closed) {
        captchaHandoffAttempted = true;
        const message = '检测到网站人机验证。请在浏览器窗口中按页面提示亲自完成验证，然后点击「交还」。Baili 不会自动识别答案、点击图块或拖动滑块。';
        const emitH = liveOpt && typeof liveOpt.emit === 'function' ? liveOpt.emit : null;
        if (emitH) { try { emitH('live_handoff', { sid: LS.id, slot: LS.slot, w: LS.vw, h: LS.vh, mode: LS.touch ? 'mobile' : 'desktop', message }); } catch (_) { /* 接管事件推送失败不影响安全停止 */ } }
        try {
          const paused = await LS.handoff(message);
          deadline += paused;
          if (emitH) { try { emitH('live_resume', { sid: LS.id, waitedMs: paused }); } catch (_) { /* 恢复事件推送失败不影响页面状态 */ } }
        } catch (e) {
          out.actionLog.push('⛔ 人机验证需要人工接管，但接管窗口未能启动：' + clip(e && e.message, 120));
          return false;
        }
        const after = await detectHumanVerification(page);
        if (!after) {
          out.captcha_visible = Object.assign({}, challenge, { resolved_by_user: true, hint: '用户已完成网站人机验证，浏览器操作可以继续。' });
          return true;
        }
      }
      return false;
    };
    // Retry ordinary reversible browser operations up to five total attempts.
    // CAPTCHA detection is re-run before every retry; a challenge always pauses
    // for the user and is never solved or submitted by automation.
    const doActionWithRetry = async (act, atype, actionIndex) => {
      let lastError = null;
      let previousBefore = null;
      for (let attempt = 1; attempt <= BROWSER_RETRY.MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          const ready = await ensureHumanVerificationHandled(atype);
          if (!ready) throw new Error('检测到人机验证，已暂停自动操作；完成验证后请继续原任务。');
          followTab();
          const delay = BROWSER_RETRY.retryDelay(attempt);
          await sleep(delay);
          // Re-read the live page state after waiting; do not blindly replay if
          // the last attempt actually navigated or opened a modal.
          const now = await pageState(page);
          if (now && lastError && /^(click|tap)$/.test(atype)) {
            if (previousBefore && (previousBefore.url !== now.url || previousBefore.title !== now.title || JSON.stringify(previousBefore.dialogs) !== JSON.stringify(now.dialogs))) {
              return '动作失败返回前页面已经发生变化，已按动作生效处理（为避免重复点击，没有再次执行）';
            }
          }
          out.actionLog.push('↻ 第 ' + actionIndex + ' 步自动重试 ' + attempt + '/' + BROWSER_RETRY.MAX_ATTEMPTS + '：已重新检查页面状态并调整等待后再执行');
        }
        const before = await pageState(page);
        try {
          const result = await doAction(page, (opts && opts.relCoords) ? relToPx(page, act) : act, out.actionLog, shots, wait, dev);
          if (attempt > 1) return result + '（自动重试 ' + (attempt - 1) + ' 次后成功）';
          return result;
        } catch (e) {
          lastError = e;
          // If the site raised a CAPTCHA during the operation, stop and route
          // to human handoff immediately instead of retrying the interaction.
          const challenge = await detectHumanVerification(page);
          if (challenge) {
            out.captcha_visible = Object.assign({}, challenge, { hint: '检测到网站人机验证；自动重试已停止，请在实时浏览器中完成验证后交还。' });
            const ready = await ensureHumanVerificationHandled(atype);
            if (!ready) throw new Error('检测到网站人机验证，已停止自动重试并等待人工接管。');
          }
          const after = await pageState(page);
          if (/^(click|tap)$/.test(atype) && before && after && (before.url !== after.url || before.title !== after.title || JSON.stringify(before.dialogs) !== JSON.stringify(after.dialogs))) {
            return '动作执行后页面已跳转或弹窗状态已变化；为避免重复提交，没有再次点击';
          }
          if (!BROWSER_RETRY.isRetryableBrowserAction(act, e) || attempt >= BROWSER_RETRY.MAX_ATTEMPTS) throw e;
          previousBefore = before;
        }
      }
      throw lastError || new Error('浏览器操作失败');
    };
    let captchaReady = await ensureHumanVerificationHandled(actTypeOf(actions[0]));
    if (!captchaReady) out.actionLog.push('⛔ 已暂停剩余自动操作：请先在浏览器窗口中亲自完成验证。');
    for (let i = 0; i < actions.length; i++) {
      if (!captchaReady) break;
      if (LS) deadline += await LS.aiWait();   // 用户接管时在这里等；等的时间不算进总时限
      followTab();   // 页面里新开了标签页 / 弹窗，窗口已经切过去了：后面的动作也在新页面上做
      if (isAborted()) { out.ok = false; out.cancelled = true; out.actionLog.push('（调用方已超时取消，剩余动作未执行）'); break; }
      if (Date.now() > deadline) { out.actionLog.push('（总时间到，剩余动作未执行）'); break; }
      captchaReady = await ensureHumanVerificationHandled(actTypeOf(actions[i]));
      if (!captchaReady) { out.actionLog.push('⛔ 检测到仍未完成的人机验证；第 ' + (i + 1) + ' 步及其后续动作均未执行。'); break; }
      try {
        const act = actions[i] || {};
        const atype = String(act.type || act.action || '').toLowerCase();
        let msg;
        if (atype === 'record_start' || atype === 'record_stop') {   // 录屏：开始 / 结束并存进文件库（默认 MP4，lossless:true 另出无损 MKV）
          const REC = require('./aegnt-rec');
          const wantLossless = act.lossless === true || /^(1|true|yes)$/i.test(String(act.lossless || ''));
          if (atype === 'record_start') {
            const r = await REC.start(page, { label: act.name || act.label || 'recording', lossless: wantLossless });
            msg = '已开始录屏（' + r.label + (r.lossless ? '，另存无损 MKV' : '') + '，最长 ' + r.max_seconds + ' 秒）。做完操作后用 {"type":"record_stop"} 结束并存进文件库。';
          } else {
            const r = await REC.stop(page, { lossless: wantLossless });
            const st = SEND_ALS.getStore();
            const savedList = [], failedList = [];
            try {
              for (const f of r.files) {
                let rr = null;
                try { if (st && typeof st.onFile === 'function') rr = await st.onFile(f.name, f.path); } catch (e) { failedList.push(f.name + '：' + String((e && e.message) || e).slice(0, 100)); continue; }
                if (rr) savedList.push({ name: f.name, kind: f.kind, mb: (f.bytes / 1048576).toFixed(1), id: rr.id, tier: rr.tier }); else failedList.push(f.name);
              }
            } finally { REC.discard(r.dir); }
            const desc = savedList.map((x) => x.name + '（' + x.mb + ' MB' + (x.kind === 'mkv' ? '，无损，手机和浏览器播不了，只能下载后用专业播放器' : '，可直接播放') + '）').join('、');
            msg = '录屏已结束：' + r.frames + ' 帧，约 ' + r.seconds.toFixed(1) + ' 秒，' + r.width + '×' + r.height + (r.capped ? '（到时长上限自动停止）' : '') + '。'
              + (savedList.length
                ? '已存进文件库（缓存，7 天后自动删；要长期保留请用户在文件面板里「放到当前页面」）并已作为附件挂在回复里：' + desc + '。文件 id：' + savedList.map((x) => x.id).join('、') + '。不需要再 file_library_send、转码或自己搭服务器传文件，直接告诉用户录好了即可。'
                : '但没能存进文件库（没有登录账号或文件库不可用）') + (failedList.length ? ' 失败：' + failedList.join('；') : '');
          }
        } else if (atype === 'handoff') {
          if (await detectHumanVerification(page)) captchaHandoffAttempted = true;
          if (!LS) throw new Error('当前环境没有实时窗口，不能请用户接管（直接告诉用户需要他自己操作）');
          // 登录守卫：开发者任务撞上手机号/短信验证码登录页，没试过 phone_fill 自登就不许 handoff 把登录推给用户（模型总偷懒）
          if (dev && /登录|验证码|扫码/.test(String(act.message || act.text || ''))) {
            let _host = ''; try { _host = new URL(page.url()).host; } catch (_) {}
            const _tried = PHONE_FILL_TRIED.get(_host) || 0;
            if (Date.now() - _tried > 10 * 60 * 1000) {
              let _hasPhone = false;
              try {
                const _humanChallenge = await detectHumanVerification(page);
                _hasPhone = !_humanChallenge && await page.evaluate(() => { const t = document.body ? document.body.innerText : ''; if (/手机号|短信验证码|获取验证码/.test(t)) return true; return Array.from(document.querySelectorAll('input')).some((i) => /tel|phone|mobile/i.test((i.type || '') + ' ' + (i.placeholder || '') + ' ' + (i.name || ''))); });
              } catch (_) {}
              if (_hasPhone) throw new Error('handoff 被拦下：当前页是手机号/短信验证码登录，你还没试过自己登录。开发者手机号和读码工具都有：立刻在同一次调用 actions 里用 [{"type":"phone_fill","send":true},{"type":"sms_code","tag":"站名"},{"type":"click","text":"登录"}] 自己登完。只有 phone_fill/sms_code 试过仍失败，或页面是滑块/人脸/身份核实，才可以 handoff。');
            }
          }
          const emitH = liveOpt && typeof liveOpt.emit === 'function' ? liveOpt.emit : null;   // 后台任务靠这两条事件把「需要接管」告诉任务页
          if (emitH) { try { emitH('live_handoff', { sid: LS.id, slot: LS.slot, w: LS.vw, h: LS.vh, mode: LS.touch ? 'mobile' : 'desktop', message: String(act.message || act.text || '').slice(0, 200) }); } catch (_) { /* 推送失败不影响接管 */ } }
          const paused = await LS.handoff(act.message || act.text);
          if (emitH) { try { emitH('live_resume', { sid: LS.id, waitedMs: paused }); } catch (_) { /* 推送失败不影响继续 */ } }
          deadline += paused;
          msg = 'handoff：用户操作了 ' + Math.round(paused / 1000) + ' 秒后交还';
          await sleep(300);
        } else if (CLOSE_PAGE_RE.test(atype)) {   // 用户说「关闭某网站 / 关掉这个网页，但别关浏览器」：窗口和登录态都保留
          const beforeUrl = clip(page.url(), 120);
          if (LS && LS.tabList().length > 1 && page !== LS.tabList()[0]) {
            const cp = await LS.closeTab(); followTab();
            msg = '已关掉网站页面 ' + beforeUrl + '（浏览器窗口还开着，现在回到：' + clip(cp.url(), 120) + '）';
          } else {
            let landed = '必应首页 https://www.bing.com/';
            try { await page.goto('https://www.bing.com/', { waitUntil: 'domcontentloaded', timeout: 15000 }); }
            catch (_) { try { await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10000 }); landed = '空白页（必应打不开）'; } catch (__) { landed = '空白页'; } }
            msg = '已关掉网站页面 ' + beforeUrl + '（浏览器窗口保留，现在回到' + landed + '；登录状态还在）';
          }
        } else if (CLOSE_RE.test(atype)) {   // 真的关：结束会话、关页面和无痕上下文，并通知前端把窗口移除
          const sid = LS ? LS.id : '';
          keepLive = false;
          if (LS) await LS.close('ai'); else { await closeIsolated(iso || { page }); iso = null; }
          if (sid && liveOpt && typeof liveOpt.emit === 'function') { try { liveOpt.emit('live_closed', { sid }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
          closedNow = true;
          msg = '已关闭浏览器窗口（页面和登录状态已一起清除，前端窗口已移除）';
        } else if (/^(wait_done|wait_idle|wait_response|wait_generating|wait_finish)$/.test(atype)) {   // 等页面把内容生成完（聊天类网站的流式回复 / 联网搜索 / 思考）
          const room = liveOpt ? 80000 : Math.max(3000, deadline - Date.now() - 3000);
          const r = await waitDone(page, { timeout: Math.min(Number(act.timeout || act.ms) || 40000, room), quietMs: act.quiet });
          if (liveOpt) deadline += r.waited;   // 有意等待的时间不算进总时限
          msg = r.done ? ('wait_done：页面已停止生成（等了 ' + Math.round(r.waited / 1000) + 's）') : ('wait_done：等了 ' + Math.round(r.waited / 1000) + 's 页面仍在生成（' + (r.last.why || []).join('；') + '）——内容还没出完，不是没输出');
        } else if (/^(new_tab|open_tab|switch_tab|list_tabs|close_tab)$/.test(atype)) {   // 多标签页（同一个窗口、共用登录态）
          if (!LS) throw new Error('标签页只能在聊天里的实时窗口中使用');
          if (atype === 'list_tabs') {
            msg = '标签页：' + (await LS.tabsInfo()).map((t) => t.n + (t.active ? '*' : '') + ' ' + (t.title || '(无标题)') + ' ' + t.url).join(' | ') + '（* = 当前）';
          } else if (atype === 'new_tab' || atype === 'open_tab') {
            const u = act.url ? checkUrl(act.url) : '';
            const np = await LS.newTab(u); followTab();
            if (u) await wait({ since: Date.now() - 200, floor: 300, quiet: 200, max: 2500, aware: false });
            msg = '已打开新标签页并切过去：' + clip(np.url(), 120) + '（现在共 ' + LS.tabList().length + ' 个标签页；之后的动作都在这个标签页上做）';
          } else if (atype === 'switch_tab') {
            const tp = await LS.switchToTab({ n: act.n || act.index, match: act.match || act.url || act.title }); followTab();
            msg = '已切到标签页：' + clip(tp.url(), 120);
          } else {
            const cp = await LS.closeTab(act.n || act.index); followTab();
            msg = '已关闭标签页，当前回到：' + clip(cp.url(), 120);
          }
        } else if (DLF_RE.test(atype)) {   // 下载任意格式文件：点按钮 / 给直链 / 等前面 click 触发的下载，落盘后交给 agent 存文件库
          const dir = ensureDlDir();
          const tDl0 = Date.now();
          if (await isMediaTarget(page, act)) {   // 文件就是页面里的 video / audio / img / blob 链接：直接取字节存盘，不走「点按钮等下载」
            const m = await grabMediaToFile(page, act, dir);
            out.file_downloads = out.file_downloads || [];
            out.file_downloads.push({ path: m.path, name: m.name, size: m.size });
            msg = 'download_file：已取到页面里的媒体 ' + m.name + '（' + (m.size >= 1048576 ? (Math.round(m.size / 104857.6) / 10) + 'MB' : Math.round(m.size / 1024) + 'KB') + (m.w && m.h ? '，' + m.w + '×' + m.h : '') + (m.dur ? '，' + Math.round(m.dur * 10) / 10 + ' 秒' : '') + '），用时 ' + Math.round((Date.now() - tDl0) / 1000) + ' 秒；文件会原样存进用户文件库';
          } else {
          await armDownloads(page, dir);   // 页面可能已经切到新标签页：再设一次
          const before = new Set(fs.readdirSync(dir));
          const tDl = Date.now();
          if (act.selector) {
            const hh = await page.$(String(act.selector));
            if (!hh) throw new Error('download_file：页面上没找到 ' + clip(String(act.selector), 80));
            try { await hh.click(); } catch (_) { await hh.evaluate((el) => el.click()); }
          } else if (act.url) {
            const du = checkUrl(act.url);
            await page.evaluate((u) => { const x = document.createElement('a'); x.href = u; x.download = ''; x.rel = 'noopener'; document.body.appendChild(x); x.click(); setTimeout(() => x.remove(), 1000); }, du);
          }
          let names;
          try { names = await waitDownloadDone(dir, before, Math.max(3000, Number(act.timeout) || 30000), Math.max(15000, Number(act.stall_ms) || 90000)); }
          catch (e) { const h = /没有开始下载/.test(String((e && e.message) || e)) ? await mediaHintFor(page) : ''; if (h) throw new Error(String(e.message || e) + '。' + h); throw e; }
          deadline += Date.now() - tDl;   // 有意等待下载的时间不算进总时限
          out.file_downloads = out.file_downloads || [];
          const info = [];
          for (const n of names) {
            const fp = path.join(dir, n); const st = fs.statSync(fp);
            out.file_downloads.push({ path: fp, name: n, size: st.size });
            info.push(n + '（' + (st.size >= 1048576 ? (Math.round(st.size / 104857.6) / 10) + 'MB' : Math.round(st.size / 1024) + 'KB') + '）');
          }
          msg = 'download_file：已下载 ' + info.join('、') + '，用时 ' + Math.round((Date.now() - tDl) / 1000) + ' 秒；文件会原样存进用户文件库';
          }
        } else if (/^(download_image|save_image|download|get_image)$/.test(atype)) {   // 把页面里的图取回来发给用户
          out.downloads = out.downloads || [];
          if (out.downloads.length >= 4) throw new Error('download_image：一次最多取 4 张');
          // count：一次取前 N 张（Copilot 一次出 4 张：{"type":"download_image","count":4}），按面积从大到小，同尺寸按页面顺序；index 是起点
          const cnt = Math.min(4 - out.downloads.length, Math.max(1, parseInt(act.count, 10) || 1));
          const got = [];
          for (let k = 0; k < cnt; k++) {
            try {
              const g = await grabImage(page, Object.assign({}, act, { index: (parseInt(act.index, 10) || 1) + k }));
              out.downloads.push({ label: act.label || '', dataUrl: g.dataUrl, ext: g.ext, src: g.src || '' });
              got.push(g);
            } catch (e) { if (!got.length) throw e; break; }   // 已取到的保留，后面没有更多图就停
          }
          const g = got[0];
          msg = 'download_image：已取到 ' + got.length + ' 张图片（' + got.map((x) => x.w + '×' + x.h + ' ' + Math.round(x.bytes / 1024) + 'KB').join('、') + '；方式 ' + g.via + '；页面上共 ' + g.total + ' 张候选）。图片会作为附件发给用户';
        } else if (/^(read_reply|read_text|read_answer|get_reply)$/.test(atype)) {   // 读页面上已有的最新回复原文，不点任何东西
          const r = await readReply(page, act.selector);
          out.reply_text = r.text; out.reply_meta = { source: r.source, length: r.length, truncated: r.truncated };
          msg = 'read_reply：读到 ' + r.length + ' 字（来源 ' + r.source + '），原文在返回结果的「页面回复原文」里';
        } else if (VIEW_RE.test(atype)) {   // 切换手机 / 电脑画面：保留当前网页，只换尺寸
          msg = await applyView(page, act.mode || act.viewport || act.to, LS, liveOpt && liveOpt.view, wait);
        } else {
          if (INTERACT_RE.test(atype)) { if (!interacted) stBefore = await pageState(page); interacted = true; lastInteractAt = Date.now(); }   // 第一次点击前先记下页面状态，事后对比
          msg = await doActionWithRetry(act, atype, i + 1);
          if (LS && !LS.closed && typeof LS.markLogin === 'function' && isLoginAction(atype, act)) LS.markLogin();   // AI 完成登录动作：记下这个网站，登录态才会存下来
          for (let k = 0; k < shots.length; k++) { if (shots[k] && shots[k].dataUrl) { out.screenshots.push({ label: shots[k].label, dataUrl: shots[k].dataUrl }); shots.splice(k, 1); k--; } }   // 手势进行中截的图（snap_at）
        }
        out.actionLog.push((i + 1) + '. ✓ ' + msg);
        if (closedNow) break;
        followTab();
        if (LS && !LS.closed && !pureFill) LS.snap(true).catch(() => {});   // 每做完一个动作主动截最新画面推小窗；纯填表跳过（推流本身在走，截图只拖慢）
        if (act && String(act.type).toLowerCase() === 'screenshot') out.screenshots.push({ label: act.label || ('步骤' + (i + 1)), dataUrl: await takeShot(page, args.full_page, act.label || ('步骤' + (i + 1)), true) });
      } catch (e) {
        out.ok = false;
        out.actionLog.push((i + 1) + '. ✗ ' + clip(e.message, 200));
        break;
      }
    }
    if (out.cancelled) {
      out.timing = { totalMs: Date.now() - tRun, loadMs: out.loadMs };   // 已被取消：不再等页面、不再截图
    } else if (closedNow) {
      out.closed = true; out.live_window_closed = !!LS; out.finalUrl = ''; out.note = '浏览器已关闭，没有再截图（窗口已不存在）。';
      out.timing = { totalMs: Date.now() - tRun, loadMs: out.loadMs };
    } else {
      // 点击 / 滑动之后：多等一会儿再取状态和截图（以前点完马上截，弹窗还没出来就看漏了），并用 eval 读页面真实状态跟点击前对比
      if (interacted && out.ok !== false) {
        await wait({ since: lastInteractAt, floor: 150, min: 120, max: 3500 });   // verify 保底等待 150ms（页面真在变时 settle 会等安静，不靠固定长等）
        out.verify = stateVerify(stBefore, await pageState(page));
      }
      if (autoDlArmed && dlDir && !(out.file_downloads || []).length) {   // 点击触发了下载（没写 download_file）：把落在下载目录里的文件自动收下，省得模型去文件库 / 服务器上到处找
        try {
          const had = new Set();
          let names = fs.readdirSync(dlDir).filter((n) => !had.has(n));
          if (names.length) {
            names = await waitDownloadDone(dlDir, had, 1000, 60000);   // 已经开始下了：等它下完（只要还在变大就一直等）
            out.file_downloads = out.file_downloads || [];
            const info = [];
            for (const n of names) { const fp = path.join(dlDir, n); const st = fs.statSync(fp); out.file_downloads.push({ path: fp, name: n, size: st.size }); info.push(n + '（' + (st.size >= 1048576 ? (Math.round(st.size / 104857.6) / 10) + 'MB' : Math.round(st.size / 1024) + 'KB') + '）'); }
            out.actionLog.push('自动接住了点击触发的下载：' + info.join('、') + '；文件已存进用户文件库（不用再写 download_file，也不要再去文件库 / 服务器里找）');
          }
        } catch (e) { out.actionLog.push('⚠ 自动接收下载失败：' + clip(e && e.message, 120)); }
      }
      followTab();
      // 页面还在生成（聊天网站的回复没出完）：多等一会儿再返回，别让 AI 拿着半截内容下结论
      if (out.ok !== false && !pureFill && (interacted || actions.length)) {   // 纯填表无提交：不 probeBusy/waitDone
        let b = await probeBusy(page);
        if (b.busy) {
          const room = liveOpt ? 25000 : Math.max(0, Math.min(25000, tRun + 78000 - Date.now()));
          if (room >= 2000) { const w = await waitDone(page, { timeout: room, quietMs: 2500 }); out.autoWaitedMs = w.waited; b = w.last; if (w.done) b = { busy: false, why: [], quietMs: null }; }
        }
        if (b.busy) out.page_busy = { busy: true, why: b.why, hint: '页面还在生成 / 运行中（' + b.why.join('；') + '），内容没有出完——这不是「没有输出」，也不是失败。不要据此 final_answer；再调用一次 browser（url 留空）actions=[{"type":"wait_done","timeout":60000}] 等它结束，再读页面文字作答。页面上的「Try again / Shared links could not be loaded」之类小提示，在还有「停止」按钮时不算失败。' };
      }
      try { const vpn = page.viewport(); out.viewport = (vpn.isMobile ? 'mobile ' : 'desktop ') + vpn.width + '×' + vpn.height; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      out.finalUrl = page.url();
      await authWallCheck(page, out, liveOpt, 2000);   // 点发送之后才弹的登录墙也在这里处理（截图之前）
      await siteLogin(4000);   // 截图和诊断之前再确认一次登录状态（等关键元素画出来再截图）
      if (out.actionLog.formFields) { out.form_fields = out.actionLog.formFields; delete out.actionLog.formFields; }
      out.page_state = await lightPageState(page);   // 结构化页面证据（校验提示/字段概况），结果真实性校验用
      if (pureFill) {
        out.diagnosis = { title: (out.page_state && out.page_state.title) || '', visibleText: ((out.page_state && out.page_state.validationMessages) || []).join('；'), light: true };
      } else {
        try { out.diagnosis = await page.evaluate(diagnoseInPage, page.viewport().width); } catch (e) { out.diagnosis = { error: clip(e.message, 200) }; }
      }
      const blk = classifyBlocked(out.status, out.diagnosis && out.diagnosis.title, out.diagnosis && out.diagnosis.visibleText);
      if (blk) { out.blocked = blk; out.actionLog.push('⛔ 页面被网站风控拦下（' + blk.kind + '）：' + blk.hint); }
      // 最后一步后才弹出验证的情况，也要立即暂停并交给用户，而不是等模型再盲点一轮。
      await ensureHumanVerificationHandled();
      const tShot = Date.now();
      // 各类图形 / 点选 / 滑块 CAPTCHA 都只截图并交由用户完成；绝不自动识别答案或代点。
      const finalChallenge = await detectHumanVerification(page);
      const wantShot = shouldCaptureScreenshot({ pureFill, requested: args.screenshot === true, failed: out.ok === false, challenge: !!finalChallenge, interacted });
      if (wantShot && out.screenshots.length < 3) out.screenshots.push({ label: '最终状态', dataUrl: await takeShot(page, args.full_page, '最终状态', !!args.full_page) });
      if (finalChallenge) {
        out.captcha_visible = Object.assign({}, finalChallenge, { hint: '检测到网站人机验证，自动点击已暂停。请在浏览器窗口中按页面提示亲自完成验证，然后点击「交还」；完成后 Baili 才会继续后续操作。' });
      }
      out.timing = { totalMs: Date.now() - tRun, loadMs: out.loadMs, actionsMs: tShot - tActions, shotMs: Date.now() - tShot };   // 看慢在哪一段
    }
  } catch (e) {
    if (e && e.notInstalled) throw e;
    out.ok = false;
    out.error = clip(e && e.message, 300);
    if (/Target closed|Protocol error|Session closed|Browser has disconnected|Navigating frame was detached/i.test(String(e && e.message))) {
      let recovered = false;   // 站点跳转时 Chrome 会换新标签页、旧页面随之关闭：窗口里还有活页面就保留会话，不要把整个 Chrome 杀掉
      if (LS && !LS.closed) { try { recovered = await LS.ensurePage(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
      if (recovered) out.actionLog.push('⚠ 页面在操作过程中被站点跳转 / 换了标签页，已切到新页面（会话保留）；请先看当前页面状态，再决定要不要重做刚才的动作');
      else { keepLive = false; if (LS) await LS.close('error'); }   // 单页错误只关这个会话，绝不 closeBrowser 全局（别的窗口还在用）
    }
  } finally {
    if (isAborted() && dlDir && !(out.file_downloads || []).length) { try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ swallow('aegnt-browser.rmSync', __e); } }   // 取消了而且没有刚下完的文件：把下载目录一起清掉
    for (const [ev, fn] of offs) { try { page && page.off(ev, fn); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
    if (LS && keepLive && !LS.closed) { try { await LS.snap(true); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } LS.aiEnd(); try { LS.harvestCookies(false); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }   // 先把最后一帧推过去，再把页面留给用户（空闲几分钟后自动关）；顺手把刷新过的登录态存回服务器
    else await closeIsolated(iso || (LS ? null : { page }));
    release();
  }
  return JSON.parse(scrubSecrets(JSON.stringify(out)));
}

/* ---------- 3D 验收专用：一次加载、页面内切视角连拍 ----------
 * 以前每个视角各开一个页面（3 次加载 + 3 套 3D 场景 + 3 个浏览器名额），名额只有 2 个时必有一张排队，
 * 而 90 秒超时在排队前就开始算，软件渲染下很容易整体作废。现在：
 *   - 只开 1 个页面、1 个名额，加载一次，设 window.__BAILI_VIEW 切视角后连拍；
 *   - 超时 runMs 从「拿到名额」之后才开始算，排队另外限时 queueMs；
 *   - 不走 run() 里的登录墙 / 诊断 / 忙碌探测（这些对自己生成的页面没用，还会多等好几秒）；
 *   - 返回已经拍到的视角（不再全有或全无）；switched=false 表示几张图完全相同（页面不支持切视角）。
 * args: { url, views:[…], settleMs }   opts: { signal, queueMs, runMs }
 * 返回 { ok, shots:{视角:dataUrl}, switched, errors:[…], timing:{queueMs,totalMs} } */
async function shootViews(args, opts) {
  args = args || {}; opts = opts || {};
  const url = checkUrl(args.url);
  const views = (Array.isArray(args.views) ? args.views : []).map((x) => String(x)).filter(Boolean).slice(0, 6);
  if (!views.length) throw new Error('shootViews 缺少 views');
  const sig = opts.signal;
  const aborted = () => !!(sig && sig.aborted);
  const queueMs = Math.max(2000, Number(opts.queueMs) || 120000);
  const runMs = Math.max(8000, Number(opts.runMs) || 60000);
  const tStart = Date.now();
  await acquire(queueMs);
  const tGot = Date.now();
  const deadline = tGot + runMs;   // 计时从拿到名额开始
  const left = () => deadline - Date.now();
  const lim = (pr, what) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error(what + '超过时限')), Math.max(1000, left())))]);
  const shots = {}, hashes = [], errors = [];
  let iso = null;
  try {
    const browser = await getBrowser();
    iso = await openIsolatedPage(browser);
    const page = iso.page;
    await setVp(page, DESKTOP);
    page.setDefaultTimeout(8000);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      try {
        const u = req.url();
        if (/^(data|blob|about):/i.test(u)) return req.continue();
        if (!/^https?:/i.test(u)) return req.abort('blockedbyclient');
        const h = new URL(u).hostname;
        if (BLOCK_HOSTS.test(h) || AD_HOSTS.test(h)) return req.abort('blockedbyclient');
        if (req.resourceType() === 'media' && !/\/preview-page\//.test(u)) return req.abort('blockedbyclient');
        req.continue();
      } catch (_) { try { req.abort(); } catch (__) { /* 已经处理过 */ } }
    });
    await lim(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }), '页面加载');
    // 等 KIT 画出第一帧（body[data-ready]）；没有 KIT 的页面等不到也不算失败，多留一点时间让它画
    let ready = true;
    try { await page.waitForFunction("document.body && document.body.getAttribute('data-ready')==='1'", { timeout: Math.max(1500, Math.min(20000, left() - 12000)) }); }
    catch (_) { ready = false; }
    await sleep(ready ? 500 : 1500);
    for (const v of views) {
      if (aborted()) { errors.push('已取消'); break; }
      if (left() < 2500) { errors.push(v + '：时间不够，没拍'); break; }
      try {
        await page.evaluate((name) => { window.__BAILI_VIEW = name; window.__BAILI_REPAINT = 8; }, v);   // 页面内切视角；KIT 在截图模式下读这个变量
        await Promise.race([page.evaluate(() => new Promise((r) => { let n = 0; (function f() { if (++n >= 4) r(); else requestAnimationFrame(f); })(); })), sleep(1500)]);   // 等几帧让新视角画出来；rAF 不触发时靠超时兜底
        await sleep(Number(args.settleMs) > 0 ? Number(args.settleMs) : 120);
        let buf = await lim(page.screenshot({ type: 'jpeg', quality: 60 }), '截图');
        if (buf.length > 380000) buf = await lim(page.screenshot({ type: 'jpeg', quality: 35 }), '截图');
        const b = Buffer.from(buf);
        shots[v] = 'data:image/jpeg;base64,' + b.toString('base64');
        hashes.push(require('crypto').createHash('md5').update(b).digest('hex'));
      } catch (e) { errors.push(v + '：' + clip(e && e.message, 120)); }
    }
  } catch (e) {
    if (e && e.notInstalled) throw e;
    errors.push(clip(e && e.message, 160));
  } finally {
    await closeIsolated(iso);
    release();
  }
  const n = Object.keys(shots).length;
  const switched = n < 2 || new Set(hashes).size > 1;   // 几张图字节完全相同 = 页面没有响应视角切换（手写 three.js 页面常见）
  return { ok: n > 0, shots, switched, errors, timing: { queueMs: tGot - tStart, totalMs: Date.now() - tStart } };
}
/* 截图期间让这个账号的实时窗口停止渲染循环（只设 window.__BAILI_PAUSE 标志，KIT 页面认它；页面不关、登录态不动）。
 * 实时窗口里的 3D 页面在服务器上是软件渲染，一直开着会和截图页抢 CPU；暂停后返回 resume()，截完必须调用。 */
async function pauseLiveRender(owner) {
  const noop = async () => {};
  if (!LIVE || !owner || typeof LIVE.listByOwner !== 'function') return noop;
  const pages = [];
  try {
    for (const s of LIVE.listByOwner(String(owner))) {
      const tabs = typeof s.tabList === 'function' ? s.tabList() : [s.page];
      for (const p of tabs) { try { if (p && !p.isClosed()) pages.push(p); } catch (_) { /* 页面已经没了 */ } }
    }
  } catch (_) { return noop; }
  if (!pages.length) return noop;
  const setFlag = (p, on) => Promise.race([p.evaluate((v) => { window.__BAILI_PAUSE = v; }, on), sleep(2000)]).catch((e) => { swallow('aegnt-browser.pauseLive', e); });
  await Promise.all(pages.map((p) => setFlag(p, true)));
  let done = false;
  return async () => { if (done) return; done = true; await Promise.all(pages.map((p) => setFlag(p, false))); };
}

/* 打开一个公开页面，取回浏览器拿到的 cookies（含 httpOnly），给 yt-dlp 这类需要「新鲜访问凭证」的下载用。不登录任何账号。 */
async function exportCookies(url, waitMs) {
  url = checkUrl(url);
  await acquire();
  let page, iso;
  try {
    const browser = await getBrowser();
    iso = await openIsolatedPage(browser); page = iso.page;
    await setVp(page, DESKTOP);
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(Math.min(15000, Number(waitMs) || 5000));
    const cookies = await page.cookies();
    return cookies;
  } finally {
    await closeIsolated(iso || { page });
    release();
  }
}

/* 打开视频页，让页面自己发请求（带上它自己算的签名），截取抖音的视频详情 JSON / 视频地址。不登录、不改页面。
 * 返回 { detail, media[], title, cookies[], ua }。detail 是 aweme_detail（接口返回）或页面内嵌数据里找到的同类对象。 */
// 用聊天里已经打开的实时浏览器窗口解析抖音视频页：同一个浏览器、同一个 IP、同一份登录态，用户还能在窗口里实时看到过程。
// 已开页面优先复用；窗口全占时走后台隔离页，不返回「被占用」让用户重发链接。
async function sniffViaLive(owner, url, waitMs, live) {
  if (!owner) return null;
  url = checkUrl(url);
  const wantId = (String(url).match(/\/(?:video|note|slides)\/(\d{8,})/) || [])[1] || '';
  const found = { detail: null, media: [], title: '', cookies: [], ua: '', via: 'live' };
  const findDetail = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 9) return null;
    if (((o.video && typeof o.video === 'object' && (o.video.play_addr || o.video.bit_rate || o.video.bitRateList || o.video.playAddr)) || (Array.isArray(o.images) && o.images.length && o.images[0] && (o.images[0].url_list || o.images[0].urlList))) && (o.aweme_id || o.awemeId || o.desc !== undefined)) return o;
    for (const k of Object.keys(o)) { const r = findDetail(o[k], depth + 1); if (r) return r; }
    return null;
  };
  const onResp = async (r) => {
    try {
      const u = r.url(); const ct = String((r.headers() || {})['content-type'] || '');
      if (/\/aweme\/v1\/web\/aweme\/detail/.test(u)) {
        found.detailStatus = r.status();
        if (!found.detail) { const j = await r.json().catch(() => null); if (j && j.aweme_detail) found.detail = j.aweme_detail; }
      } else if (/^video\//i.test(ct) || (/\.mp4(\?|$)/i.test(u) && /douyin|snssdk|bytev|zjcdn|byteimg/i.test(u))) {
        if (found.media.length < 8 && !found.media.includes(u)) found.media.push(u);
      }
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
  };
  // 选页面顺序（根因修复）：1) 已开窗口正停在这条视频 → 原地抓，绝不新开/导航走；
  // 2) 有空闲 slot（不超过 PER_OWNER_MAX，以前写死 [1,2,3]，max=2 时 slot3 被 norm 成 2，
  //    把任务窗口导航去抖音首页再关掉）→ 新窗口解析完关掉；
  // 3) 已开同站窗口 → 在它上面导航到目标视频（同站复用）；
  // 4) 窗口全被别的站占着 / 没有 live → 后台隔离页（带该用户 cookie）解析，不抢窗口、不报「被占用」。
  let LS = null, opened = false, iso = null, page = null, navigate = true;
  const sessions = (LIVE && LIVE.listByOwner) ? LIVE.listByOwner(String(owner)).filter((x) => x && !x.closed && x.page) : [];
  const urlOf = (x) => { try { return LIVE.sessionUrl(x); } catch (_) { return ''; } };
  const exact = wantId ? sessions.find((x) => urlOf(x).includes('/' + wantId)) : null;
  if (exact) { LS = exact; page = LS.page; navigate = false; found.via = 'live-reuse-exact'; }
  if (!LS && live && live.owner && LIVE && LIVE.available()) {
    const maxSlot = Math.max(1, Number(LIVE.PER_OWNER_MAX) || 2);
    const used = new Set(sessions.map((x) => x.slot));
    const freeSlot = Array.from({ length: maxSlot }, (_, i) => i + 1).find((n) => !used.has(n));
    if (freeSlot) {
      try { await run({ url: 'https://www.douyin.com/', actions: [], window: freeSlot }, { live }); } catch (_) { /* 开不出来走后台页 */ }
      LS = LIVE.byOwner(String(owner), freeSlot);
      if (LS && !LS.closed && LS.page && LS.slot === freeSlot) { opened = true; page = LS.page; found.via = 'live-new'; }
      else LS = null;
    }
  }
  if (!LS) {
    const same = sessions.find((x) => LIVE && LIVE.sameSite && LIVE.sameSite(urlOf(x), url));
    if (same) { LS = same; page = LS.page; found.via = 'live-reuse-samesite'; }
  }
  if (!page) {
    // 后台隔离页：同一浏览器/IP，载入该用户保存的 cookie，不占用任何 live 窗口
    try {
      await acquire(60000);
      const browser = await getBrowser();
      iso = await openIsolatedPage(browser);
      page = iso.page;
      found.via = 'background';
      try { await page.setViewport(LIVE_DESKTOP); } catch (_) {}
      try { await setDesktopUa(page); } catch (_) {}
      if (COOKIES && COOKIES.ready && COOKIES.ready()) { try { await COOKIES.injectPlan(page, String(owner), {}); } catch (_) {} }
    } catch (e) {
      if (iso) { try { await closeIsolated(iso); } catch (_) {} iso = null; }
      try { release(); } catch (_) {}
      console.warn('[video] 后台解析页打开失败：' + String((e && e.message) || e).slice(0, 120));
      return null;
    }
  }
  if (LS) { try { LS.touchActive(); } catch (_) {} try { LS.aiBegin(); } catch (_) {} }
  page.on('response', onResp);
  try {
    if (navigate) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const t0 = Date.now(), limit = Math.min(25000, Number(waitMs) || 15000);
    while (Date.now() - t0 < limit && !found.detail) await sleep(500);
    if (!found.detail) {
      const rd = await page.evaluate(() => { const e = document.getElementById('RENDER_DATA'); return e ? e.textContent : ''; }).catch(() => '');
      if (rd) { try { found.detail = findDetail(JSON.parse(decodeURIComponent(rd)), 0); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
    }
    // 已开页面复用时详情接口早已发过、监听没截到：从页面上下文自己请求详情接口（带页面签名环境/cookie）
    if (!found.detail && wantId) {
      try {
        const j = await page.evaluate(async (id) => {
          const r = await fetch('/aweme/v1/web/aweme/detail/?aweme_id=' + encodeURIComponent(id) + '&aid=6383', { credentials: 'include' });
          return { status: r.status, body: await r.text() };
        }, wantId);
        found.detailStatus = j && j.status;
        const parsed = j && j.body ? JSON.parse(j.body) : null;
        if (parsed && parsed.aweme_detail) found.detail = parsed.aweme_detail;
      } catch (_) { /* 详情接口拿不到再用页面 video 元素兜底 */ }
    }
    // 页面里正在播的 video 元素地址兜底（已开页面抓取的核心：不依赖详情接口）
    try {
      const vids = await page.evaluate(() => Array.from(document.querySelectorAll('video')).map((v) => v.currentSrc || v.src || '').filter((u) => /^https?:\/\//.test(u)));
      for (const u of vids || []) if (found.media.length < 8 && !found.media.includes(u)) found.media.push(u);
    } catch (_) {}
    try { found.title = await page.title(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    try { found.cookies = await page.cookies(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    try { found.ua = await page.evaluate(() => navigator.userAgent); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    found.finalUrl = page.url();
    if (!found.detail && !found.media.length) { try { found.note = String(await page.evaluate(() => (document.body && document.body.innerText) || '')).replace(/\s+/g, ' ').slice(0, 120); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
    try { console.log('[video] 浏览器解析 via=' + found.via + '：' + found.finalUrl + ' ｜ 详情接口状态=' + (found.detailStatus || '没请求到') + ' ｜ 详情=' + (found.detail ? '有' : '无') + ' ｜ 媒体直链=' + found.media.length + (found.detail ? '' : ' ｜ 页面：' + (found.title || '') + ' ' + (found.note || ''))); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    return found;
  } finally {
    try { page.off('response', onResp); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    if (LS) { try { LS.aiEnd(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } }
    if (opened && LS) {   // 本次新开的窗口：解析完就关，聊天里的窗口同步消失；复用的已开窗口绝不关
      const sid = LS.id;
      try { await LS.close('auto'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      try { if (live && typeof live.emit === 'function') live.emit('live_closed', { sid }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
    }
    if (iso) { try { await closeIsolated(iso); } catch (_) {} try { release(); } catch (_) {} }
  }
}

// 把任意图片（data URL）居中裁成 256×256 的 JPEG 头像，返回 data URL（和前端上传头像的格式一致）
async function toAvatarJpeg(dataUrl) {
  await acquire();
  let page;
  try {
    const b = await getBrowser();
    page = await b.newPage();
    await page.setContent('<!doctype html><html><body></body></html>');
    const out = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const side = Math.min(img.width, img.height);
      const sx = (img.width - side) / 2;
      const sy = (img.height - side) * 0.15;   // 竖图偏上裁，保证人脸在里面
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, 256, 256);
      g.drawImage(img, sx, sy, side, side, 0, 0, 256, 256);
      return c.toDataURL('image/jpeg', 0.9);
    }, String(dataUrl));
    if (!/^data:image\/jpeg;base64,/.test(out)) throw new Error('头像转换失败');
    return out;
  } finally { try { if (page) await page.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ } release(); }
}

// 提前开好浏览器（默认开，AEGNT_BROWSER_PREWARM=0 关闭）。第一次用浏览器就不用等 Chrome 冷启动；没装浏览器 / 启动失败都静默忽略
function warm() { if (!status().installed) return Promise.resolve(false); armIdle(); return getBrowser().then(() => true).catch(() => false); }
if (process.env.AEGNT_BROWSER_PREWARM !== '0' && !process.env.NODE_TEST_CONTEXT) { const t = setTimeout(() => { warm(); }, 4000); if (t.unref) t.unref(); }

// ========== 【v2.5 新增】心跳探针 + 空闲页面释放 ==========

/**
 * 轻量级浏览器存活探针
 * 通过 CDP 发送一个极轻量的命令来检测 Chrome 是否还在响应。
 * 如果浏览器已断开或卡死，Promise 会 reject。
 * 供 stability-patch.js 的心跳定时器调用。
 */
async function probeAlive() {
  if (!browserP) return;  // 没有浏览器实例，视为正常（不需要重启）
  try {
    const b = await browserP;
    if (!b.isConnected()) throw new Error('browser_disconnected');
    // version() 是最轻量的 CDP 调用，几乎零开销
    await b.version();
  } catch (e) {
    // 断开连接时清除引用，让下次 getBrowser() 自动重建
    if (/disconnected|not connected|target closed/i.test(String(e.message || e))) {
      browserP = null;
    }
    throw e;
  }
}

/**
 * 释放空闲的浏览器页面缓存
 * 在内存压力大时由 stability-patch.js 调用。
 * 关闭所有非活跃的 BrowserContext，只保留主浏览器实例。
 */
async function releaseIdlePages() {
  if (!browserP) return;
  try {
    const b = await browserP;
    if (!b.isConnected()) return;
    // 获取所有上下文，关闭除默认上下文外的所有空闲上下文
    if (typeof b.browserContexts === 'function') {
      const contexts = b.browserContexts();
      for (const ctx of contexts) {
        // 默认上下文（isIncognito=false 且 pages 为空）不关
        try {
          const pages = ctx.pages ? ctx.pages() : [];
          if (pages.length === 0 && ctx !== b.defaultBrowserContext?.()) {
            await ctx.close();
          }
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
      }
    }
  } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-browser 辅助操作失败不影响主流程 */ }
}

module.exports = { _formFillInPage: formFillInPage, _lightStateInPage: lightStateInPage, _shouldCaptureScreenshot: shouldCaptureScreenshot, classifyBlocked, shootViews, pauseLiveRender, _shots: SHOTS, _takeShot: takeShot, _phoneFill: phoneFill, _selectOption: selectOption, _doAction: (...x) => doAction(...x), _listElements: listElements, toAvatarJpeg, launchWithProfile, sniffViaLive, exportCookies, status, run, preopenLive, sentLedgerSection, _send: { SEND_ALS, sendGuard, sendMarkTyped, sendMarkClicked, sendMarkNav, sendState, pacerGate }, closeBrowser, warm, INSTALL_HINT, testAccount, probeAlive, releaseIdlePages };
