/* 抖音登录态：用一个带持久档案目录的独立 Chrome（data/douyin-profile）登录一次，之后一直保留。
 * 登录方式：管理员打开 /api/douyin/login，页面显示服务器浏览器里的登录二维码（实时刷新），用手机抖音 App 扫码/刷脸确认即可。
 * 登录成功后：档案目录保存 cookies + 本地存储；同时导出一份给 yt-dlp 用的 cookies 文件。
 * 注意：登录后，所有有下载权限的人用「下载视频」时都会用这个抖音账号去请求；建议用专门的小号。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const path = require('path');
const BR = require('./aegnt-browser');

const { DATA_DIR, ROOT_DIR, migrate } = require('../core/datadir');
const DATA = path.join(DATA_DIR, 'aegnt');          // 登录态/账号/cookies 都放项目目录之外
// 旧版放在 <项目根>/data/ 里：启动时搬过来（档案目录、账号、cookies 文件）
for (const n of ['douyin-profile', 'douyin-login.json', 'douyin-account.json', 'ytdlp-cookies.txt']) migrate(path.join(ROOT_DIR, 'data', n), path.join(DATA, n));
const PROFILE = path.join(DATA, 'douyin-profile');
const FLAG = path.join(DATA, 'douyin-login.json');
const COOKIE_FILE = process.env.AEGNT_YTDLP_COOKIES || path.join(DATA, 'ytdlp-cookies.txt');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const LOGIN_MS = 8 * 60 * 1000;
const ACCOUNT_FILE = path.join(DATA, 'douyin-account.json');   // 账号密码只存服务器本地（0600），不进代码、不进日志

function getAccount() {
  let a = null; try { a = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8')); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
  const phone = (a && a.phone) || process.env.DOUYIN_PHONE || '';
  const password = (a && a.password) || process.env.DOUYIN_PASSWORD || '';
  return phone && password ? { phone: String(phone).replace(/^\+?86/, '').replace(/\D/g, ''), password: String(password) } : null;
}
function setAccount(phone, password) {
  phone = String(phone || '').trim(); password = String(password || '');
  if (!phone || !password) throw new Error('账号和密码都要填');
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(ACCOUNT_FILE, JSON.stringify({ phone, password, at: Date.now() }), { mode: 0o600 });
}
function clearAccount() { try { fs.rmSync(ACCOUNT_FILE, { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ swallow('aegnt-douyin.rmSync', __e); } }
function accountMasked() { const a = getAccount(); return a ? a.phone.replace(/^(\d{3})\d+(\d{4})$/, '$1****$2') : ''; }
const { sleep } = require('../core/util');

/* 在登录弹窗里自动：切到「密码登录」→ 选 +86 → 填手机号和密码 → 点登录。每次调用只推进一步，返回当前步骤 */
async function mouseClickText(page, srcRe, belowInput, verify) {
  const pt = await page.evaluate((src, below) => {
    const rx = new RegExp(src, 'i');
    const vis = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight && r.left >= 0 && r.right <= innerWidth + 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.05; };
    let cands = [...document.querySelectorAll('button,div,span,a,p,li,label')].filter((x) => vis(x) && rx.test((x.innerText || '').trim()) && (x.innerText || '').trim().length < 14);
    cands = cands.filter((x) => ![...x.children].some((c) => rx.test((c.innerText || '').trim())));
    if (below) { const pw = document.querySelector('input[type="password"]'); if (pw) { const pb = pw.getBoundingClientRect().bottom; cands = cands.filter((x) => x.getBoundingClientRect().top >= pb - 4).sort((m, n) => m.getBoundingClientRect().top - n.getBoundingClientRect().top); } }
    else cands = cands.filter((x) => { const r = x.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return h && (x === h || x.contains(h) || h.contains(x)); });   // 没被遮罩盖住
    const el = cands[0]; if (!el) return null;
    el.setAttribute('data-aegnt-hit', '1');
    const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, t: (el.innerText || '').trim(), cls: String(el.className || '').slice(0, 40), tag: el.tagName };
  }, srcRe.source, !!belowInput).catch(() => null);
  if (!pt) return false;
  await page.mouse.move(pt.x - 3, pt.y - 2); await sleep(60);
  await page.mouse.move(pt.x, pt.y, { steps: 3 }); await sleep(80);
  await page.mouse.down(); await sleep(70); await page.mouse.up();
  me_dbg(`点击「${pt.t}」<${pt.tag} ${pt.cls}> @${Math.round(pt.x)},${Math.round(pt.y)}`);
  if (verify) {
    await sleep(900);
    if (!(await verify())) {   // 真点击没起作用：对这个元素和它的 4 层父元素依次 JS 点击
      await page.evaluate(() => { let el = document.querySelector('[data-aegnt-hit]'); for (let i = 0; el && i < 5; i++, el = el.parentElement) { for (const ty of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(ty, { bubbles: true, cancelable: true, view: window })); } }).catch(() => {});
      me_dbg('真点击无效，改用事件派发');
    }
  }
  await page.evaluate(() => document.querySelectorAll('[data-aegnt-hit]').forEach((e) => e.removeAttribute('data-aegnt-hit'))).catch(() => {});
  return pt.t;
}
let _dbgTarget = null;
function me_dbg(m) { if (_dbgTarget) _dbgTarget.dbg = m; }
let lastAreaNote = '';   // 最近一次切区号的结果说明（显示在登录页的调试行里）
async function setArea86(page) {
  lastAreaNote = '';
  // 1) 原生 select：直接赋值
  const native = await page.evaluate(() => {
    const sel = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => /(^|\D)86(\D|$)/.test(o.text + ' ' + o.value)));
    if (!sel) return false;
    const opt = [...sel.options].find((o) => /\+?86(\D|$)/.test(o.text + ' ' + o.value));
    if (!opt) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }).catch(() => false);
  if (native) { lastAreaNote = '原生下拉，已直接切到 +86'; return true; }

  const readCode = async () => page.evaluate(() => {
    const phone = [...document.querySelectorAll('input[placeholder*="手机"],input[type="tel"]')].find((e) => e.offsetParent && e.getBoundingClientRect().width > 4);
    if (!phone) return '';
    let p = phone;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      const t = (p.innerText || '').match(/\+\s?\d{1,3}/);
      if (t) return t[0].replace(/\s/g, '');
    }
    return '';
  }).catch(() => '');
  if (await readCode() === '+86') return true;

  // 2) 自绘下拉。以前的写法每次都先点一下区号框再找选项：下拉已经开着时这一下会把它点关，
  //    而且选项在下拉自己的滚动区域里没滚出来时点到的是别的东西，所以反复失败。现在：
  //    先看选项在不在 → 不在且下拉没开才点区号框 → 还没有就在下拉列表里一屏一屏滚着找 → 找到先滚到中间再点。
  const findOpt = () => page.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 2 && r.height > 2 && c.display !== 'none' && c.visibility !== 'hidden' && +c.opacity > 0.05; };
    const txt = (e) => (e.innerText || e.textContent || '').trim();
    const hit = (e) => { const t = txt(e); return t.length > 0 && t.length < 24 && /(^|[^\d])[+＋]\s?86(?!\d)|中国大陆/.test(t); };
    const els = [...document.querySelectorAll('[role="option"],li,button,div,span,p,a')].filter((e) => vis(e) && hit(e) && ![...e.children].some(hit));
    els.sort((m, n) => (/中国大陆/.test(txt(n)) ? 1 : 0) - (/中国大陆/.test(txt(m)) ? 1 : 0));
    const el = els[0]; if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    el.setAttribute('data-aegnt-hit', '1');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, t: txt(el).slice(0, 20) };
  }).catch(() => null);
  const codeLeafs = `[...document.querySelectorAll('li,div,span,p,a')].filter((e) => e.children.length === 0 && e.getBoundingClientRect().width > 2 && e.getBoundingClientRect().height > 2 && (e.innerText || '').trim().length < 24 && /(^|\\s)[+＋]\\s?\\d{1,4}$/.test((e.innerText || '').trim()))`;
  const listInfo = () => page.evaluate(`(() => { const l = ${codeLeafs}; return { n: l.length, sample: l.slice(0, 6).map((e) => (e.innerText || '').trim()) }; })()`).catch(() => ({ n: 0, sample: [] }));
  const scrollList = (reset) => page.evaluate(`((reset) => {
    const l = ${codeLeafs}; const el = l[1] || l[0]; if (!el) return 'none';
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) { const cs = getComputedStyle(p); if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 8) break; p = p.parentElement; }
    if (!p || p === document.body || p === document.documentElement) return 'noscroll';
    if (reset) { p.scrollTop = 0; return 'moved'; }
    const before = p.scrollTop; p.scrollTop = before + Math.max(100, p.clientHeight * 0.8);
    return p.scrollTop === before ? 'end' : 'moved';
  })(${!!reset})`).catch(() => 'none');
  const clickTrigger = async () => {
    const pt = await page.evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
      const phone = [...document.querySelectorAll('input[placeholder*="手机"],input[type="tel"]')].find((e) => e.offsetParent && e.getBoundingClientRect().width > 4);
      if (!phone) return null;
      let root = phone.parentElement, leaf = null;
      for (let i = 0; i < 6 && root && !leaf; i++, root = root.parentElement) leaf = [...root.querySelectorAll('div,span,p,a')].find((e) => e.children.length === 0 && vis(e) && /^[+＋]\s?\d{1,4}$/.test((e.innerText || '').trim())) || null;
      if (leaf) {
        let el = leaf;
        for (let i = 0; i < 3 && el.parentElement; i++) { const par = el.parentElement; if (par.contains(phone) || par.getBoundingClientRect().width >= 160) break; el = par; }
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      const box = (phone.parentElement || phone).getBoundingClientRect();    // 找不到区号文字：点输入框所在那一行的最左边
      return { x: box.left + Math.min(35, box.width * 0.18), y: box.top + box.height / 2 };
    }).catch(() => null);
    if (!pt) return false;
    await page.mouse.move(pt.x, pt.y, { steps: 3 }); await sleep(80); await page.mouse.down(); await sleep(70); await page.mouse.up();
    return true;
  };

  let opt = await findOpt(), clicked = false;
  if (!opt) {
    if ((await listInfo()).n < 3) { clicked = await clickTrigger(); await sleep(700); }   // 下拉没开才点
    opt = await findOpt();
    if (!opt && (await scrollList(true)) === 'moved') {                                   // 长列表/按需渲染：从头往下滚着找
      for (let i = 0; i < 40 && !opt; i++) {
        await sleep(150); opt = await findOpt(); if (opt) break;
        if ((await scrollList(false)) !== 'moved') break;
      }
    }
  }
  if (!opt) {
    const info = await listInfo();
    lastAreaNote = '没在下拉里找到 +86/中国大陆（' + (clicked ? '已点区号框' : '下拉本来就开着') + '，可见区号项 ' + info.n + ' 个：' + info.sample.join(' | ') + '）';
    return false;
  }
  await page.mouse.move(opt.x, opt.y, { steps: 3 }); await sleep(80); await page.mouse.down(); await sleep(70); await page.mouse.up(); await sleep(500);
  if ((await readCode()) !== '+86') {   // 真点击没起作用：对这个元素和它的 4 层父元素依次派发点击事件
    await page.evaluate(() => { let el = document.querySelector('[data-aegnt-hit]'); for (let i = 0; el && i < 5; i++, el = el.parentElement) for (const ty of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(ty, { bubbles: true, cancelable: true, view: window })); }).catch(() => {});
    await sleep(400);
  }
  await page.evaluate(() => document.querySelectorAll('[data-aegnt-hit]').forEach((e) => e.removeAttribute('data-aegnt-hit'))).catch(() => {});
  const now = await readCode();
  lastAreaNote = now === '+86' ? '已点「' + opt.t + '」，区号切到 +86' : '点了「' + opt.t + '」但区号还是 ' + (now || '?');
  return now === '+86';
}
async function autoFill(page, acc, me) {
  _dbgTarget = me;
  const pwHandle = await page.$('input[type="password"]');
  if (!pwHandle) {
    const dlg = await page.evaluate(() => [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].some((e) => e.offsetParent)).catch(() => false);
    if (!dlg) { const t = await mouseClickText(page, /^登录$/); me.step = t ? '点击了页面上的登录按钮' : '没找到登录按钮'; return 'wait'; }
    const t = await mouseClickText(page, /^(密码登录|Use Password)$/, false, async () => !!(await page.$('input[type="password"]')));
    me.step = t ? '切换到密码登录' : '没找到「密码登录」标签'; await sleep(1000); return 'wait';
  }
  // 区号：必须是 +86 才继续；没切成功就重试，你也可以直接点画面里的 +1 手动选，选好后自动接着填
  const readCode = () => page.evaluate(() => {
    const phone = [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].find(e => e.offsetParent && e.getBoundingClientRect().width > 4);
    if (!phone) return '';
    let p = phone;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      const m = (p.innerText || '').match(/\+\s?\d{1,3}/);
      if (m) return m[0].replace(/\s/g, '');
    }
    return '';
  }).catch(() => '');
  const code = await readCode();
  if (code && code !== '+86') {
    me.areaTries = (me.areaTries || 0) + 1;
    if (await setArea86(page)) { me.step = '区号已切到 +86'; me.dbg = ''; await sleep(500); return 'wait'; }
    me.step = me.areaTries > 14 ? ('区号还是 ' + code + '，请手动点画面里的区号选 +86，选好后会自动继续') : ('正在切区号，第 ' + me.areaTries + ' 次');
    me.dbg = lastAreaNote;
    return 'wait';
  }
  const phoneH = (await page.evaluateHandle(() => [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].find((e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && e.offsetParent; }) || null)).asElement();
  if (!phoneH) { me.step = '没找到手机号输入框'; return 'wait'; }
  const fillInput = async (h, val) => {
    await h.click({ clickCount: 3 }); await sleep(120);
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace'); await sleep(80);
    await page.keyboard.type(val, { delay: 70 });
  };
  await page.bringToFront().catch(() => {});
  await fillInput(phoneH, acc.phone);
  await fillInput(pwHandle, acc.password);
  const valsOk = () => page.evaluate((ph, pw) => { const a = [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].find((e) => e.offsetParent && e.getBoundingClientRect().width > 4), b = document.querySelector('input[type="password"]'); return !!a && !!b && a.value.replace(/\D/g, '').endsWith(ph) && b.value.length === pw.length; }, acc.phone, acc.password).catch(() => false);
  if (!(await valsOk())) {   // 键盘输入没进去：直接给输入框赋值并触发 React 能识别的事件
    await page.evaluate((ph, pw) => {
      const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); el.focus(); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      const a = [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].find((e) => e.offsetParent && e.getBoundingClientRect().width > 4), b = document.querySelector('input[type="password"]');
      if (a) set(a, ph); if (b) set(b, pw);
    }, acc.phone, acc.password).catch(() => {});
    await sleep(300); me.dbg = '键盘输入无效，已改用直接赋值';
  }
  const okVals = await page.evaluate((ph, pw) => { const a = [...document.querySelectorAll('input[placeholder*="手机"], input[type="tel"]')].find((e) => e.offsetParent && e.getBoundingClientRect().width > 4), b = document.querySelector('input[type="password"]'); return !!a && !!b && a.value.replace(/\D/g, '').endsWith(ph) && b.value.length === pw.length; }, acc.phone, acc.password).catch(() => false);
  if (!okVals) { me.step = '输入框没填进去，重试'; return 'wait'; }
  await page.evaluate(() => { const cb = document.querySelector('input[type="checkbox"]'); if (cb && !cb.checked) cb.click(); }).catch(() => {});
  await sleep(600);
  const ok = await mouseClickText(page, /^(登录|Log ?in)$/, true);
  if (!ok) await page.keyboard.press('Enter');
  me.step = '已填写并点击登录';
  return 'submitted';
}

let browserP = null, idleTimer = null, users = 0;
let login = null;   // { state: waiting|done|failed|expired, shot, shotAt, msg, startedAt }

function armIdle() { clearTimeout(idleTimer); idleTimer = setTimeout(() => { if (users === 0 && !(login && login.state === 'waiting')) close(); else armIdle(); }, 90000); }
async function close() { clearTimeout(idleTimer); const bp = browserP; browserP = null; if (bp) { try { await (await bp).close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ } } }
async function getBrowser() {
  if (browserP) { try { const b = await browserP; if (b.isConnected()) return b; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ } browserP = null; }
  browserP = Promise.resolve(BR.launchWithProfile(PROFILE)).then((b) => { b.on('disconnected', () => { browserP = null; }); return b; }).catch((e) => { browserP = null; throw e; });
  return browserP;
}

function isLoggedIn() { try { return JSON.parse(fs.readFileSync(FLAG, 'utf8')).ok === true; } catch (_) { return false; } }
function info() { let flag = {}; try { flag = JSON.parse(fs.readFileSync(FLAG, 'utf8')) || {}; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ } return { account: accountMasked(), loggedIn: flag.ok === true, loggedInAt: flag.at || 0, login: login ? { shotAt: login.shotAt || 0, state: login.state, msg: login.msg || '', hasShot: !!login.shot, elapsed_s: Math.round((Date.now() - login.startedAt) / 1000) } : null }; }

function toNetscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c || !c.name) continue;
    const dom = String(c.domain || '');
    lines.push([(c.httpOnly ? '#HttpOnly_' : '') + dom, dom.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', c.expires && c.expires > 0 ? Math.floor(c.expires) : 0, c.name, String(c.value || '').replace(/[\r\n\t]/g, '')].join('\t'));
  }
  return lines.join('\n') + '\n';
}
const hasSession = (cookies) => cookies.some((c) => /^sessionid(_ss)?$/.test(c.name) && c.value && /douyin/.test(c.domain || ''));

async function startLogin() {
  if (login && login.state === 'waiting') return info();
  login = { state: 'waiting', shot: null, shotAt: 0, msg: '正在打开抖音登录页', startedAt: Date.now() };
  const me = login;
  (async () => {
    users++;
    let page;
    try {
      const b = await getBrowser();
      page = await b.newPage();
      await page.setViewport({ width: 1100, height: 820, deviceScaleFactor: 1 });
      await page.setUserAgent(UA);
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'zh-CN,zh;q=0.9' }).catch(() => {});
      me.page = page;
      try { await page.bringToFront(); const c0 = await page.target().createCDPSession(); await c0.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
      try {   // 屏幕录播：页面一变化就推一帧，比定时截图延迟低得多
        const cdp = await page.target().createCDPSession(); me.cdp = cdp;
        cdp.on('Page.screencastFrame', (f) => { me.shot = Buffer.from(f.data, 'base64'); me.shotAt = Date.now(); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1100, maxHeight: 820, everyNthFrame: 1 });
      } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
      await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await new Promise((r) => setTimeout(r, 4000));
      let clicked = false, fillTries = 0, submitted = false;
      const acc = getAccount();
      while (Date.now() - me.startedAt < LOGIN_MS && me.state === 'waiting') {
        const cookies = await page.cookies().catch(() => []);
        if (hasSession(cookies)) {
          me.msg = '登录成功，正在保存';
          await new Promise((r) => setTimeout(r, 4000));
          const all = await page.cookies().catch(() => cookies);
          try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(COOKIE_FILE, toNetscape(all), { mode: 0o600 }); fs.writeFileSync(FLAG, JSON.stringify({ ok: true, at: Date.now() }), { mode: 0o600 }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ swallow('aegnt-douyin.writeFileSync', __e, { level: 'error' }); }
          me.state = 'done'; me.msg = '登录成功，已保存。以后下载抖音会自动使用这个登录状态。';
          break;
        }
        if (!clicked && Date.now() - me.startedAt > 8000) {   // 没有自动弹出登录框时，点一下页面上的「登录」
          clicked = true;
          await page.evaluate(() => { const el = [...document.querySelectorAll('button,div,span,a')].find((x) => x.children.length === 0 && (x.textContent || '').trim() === '登录'); if (el) el.click(); }).catch(() => {});
        }
        if (acc && !submitted && !(me.manualUntil && Date.now() < me.manualUntil) && fillTries < 200 && Date.now() - me.startedAt > 7000) {
          fillTries++;
          try { const r = await autoFill(page, acc, me); if (r === 'submitted') { submitted = true; me.msg = '已自动填入账号密码并点击登录，等待验证…'; me.submittedAt = Date.now(); me.submits = (me.submits || 0) + 1; } } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
        }
        if (submitted && (me.submits || 0) < 3 && Date.now() - me.submittedAt > 15000) {   // 提交后 15 秒表单还在、也没有验证弹窗，当作没成功，重来一次
          const still = await page.$('input[type="password"]').then((h) => !!h).catch(() => false);
          if (still) { submitted = false; me.step = '登录没通过，重新填写（第 ' + ((me.submits || 0) + 1) + ' 次）'; }
        }
        try {
          if (Date.now() - (me.shotAt || 0) > 2000) { me.shot = await page.screenshot({ type: 'jpeg', quality: 70 }); me.shotAt = Date.now(); }   // screencast 在推帧就别再每 700ms 截一张，白占 CPU 还拖慢登录页
          if (!submitted) me.msg = acc ? ('自动登录中：' + (me.step || '准备中') + '（可直接点下面的画面操作）' + (me.dbg ? ' ｜ ' + String(me.dbg).slice(0, 90) : '')) : '请用抖音 App 扫描二维码并确认'; else if (Date.now() - me.submittedAt > 6000) me.msg = '如果下面出现验证（刷脸二维码/短信/滑块），请按提示完成；可直接点图片操作' + (me.dbg ? ' ｜ ' + String(me.dbg).slice(0, 90) : '');
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
        await new Promise((r) => setTimeout(r, 700));
      }
      if (me.state === 'waiting') { me.state = 'expired'; me.msg = '8 分钟内没有完成登录，已超时，请重新开始'; }
    } catch (e) { me.state = 'failed'; me.msg = '打开抖音失败：' + String(e.message || e).slice(0, 160); }
    finally {
      me.page = null; try { if (me.cdp) await me.cdp.detach(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
      try { if (page) await page.close(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
      users--;
      if (me.state === 'done') await close();   // 关闭浏览器，档案才会完整写盘
      armIdle();
    }
  })();
  return info();
}

async function snap() {
  const pg = login && login.page; if (!pg) return;
  await sleep(120);
  try { login.shot = await pg.screenshot({ type: 'jpeg', quality: 70 }); login.shotAt = Date.now(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ }
}
async function pageKey(k, n) {
  const pg = login && login.page; if (!pg) throw new Error('当前没有在登录（先点「重新开始」）');
  login.manualUntil = Date.now() + 45000;   // 你手动操作时，自动填写暂停 45 秒
  if (k === 'Area86') { const ok = await setArea86(pg); login.dbg = ok ? '区号：已切到 +86' : ('区号没切成功：' + lastAreaNote); }
  else if (k === 'ClearAll') { await pg.keyboard.down('Control'); await pg.keyboard.press('KeyA'); await pg.keyboard.up('Control'); await pg.keyboard.press('Backspace'); }
  else if (k === 'ScrollUp' || k === 'ScrollDown') await pg.mouse.wheel({ deltaY: k === 'ScrollUp' ? -400 : 400 });
  else if (['Enter', 'Backspace', 'Tab', 'Escape'].includes(k)) { for (let i = 0; i < Math.max(1, Math.min(80, n | 0 || 1)); i++) await pg.keyboard.press(k); }
  else throw new Error('不支持的按键');
  await snap();
}
async function pageClick(fx, fy) {
  const pg = login && login.page; if (!pg) throw new Error('当前没有在登录（先点「重新开始」）');
  login.manualUntil = Date.now() + 45000;   // 你手动操作时，自动填写暂停 45 秒
  const vp = pg.viewport() || { width: 1100, height: 820 };
  const x = Math.round(Math.max(0, Math.min(1, fx)) * vp.width), y = Math.round(Math.max(0, Math.min(1, fy)) * vp.height);
  const hit = await pg.evaluate((x, y) => { const e = document.elementFromPoint(x, y); return e ? (e.tagName + ' ' + String(e.className || '').slice(0, 30) + ' "' + (e.innerText || '').trim().slice(0, 12) + '"') : '空'; }, x, y).catch(() => '?');
  await pg.mouse.move(x - 2, y - 2); await sleep(50); await pg.mouse.move(x, y, { steps: 2 }); await sleep(60);
  await pg.mouse.down(); await sleep(60); await pg.mouse.up();
  login.dbg = `手动点击 @${x},${y} → ${hit}`.slice(0, 90);
  await snap();
  return hit;
}
async function pageType(text, enter) {
  const pg = login && login.page; if (!pg) throw new Error('当前没有在登录');
  login.manualUntil = Date.now() + 45000;   // 你手动操作时，自动填写暂停 45 秒
  await pg.keyboard.type(String(text).slice(0, 64), { delay: 40 });
  if (enter) await pg.keyboard.press('Enter');
  await snap();
}
async function waitFrame(since, ms) {
  const end = Date.now() + (ms || 15000);
  while (Date.now() < end) { if (login && login.shot && login.shotAt > since) return { img: login.shot, at: login.shotAt }; await sleep(30); }
  return login && login.shot ? { img: login.shot, at: login.shotAt, same: true } : null;
}
function loginShot() { return login && login.shot ? login.shot : null; }

async function logout() {
  login = null;
  await close();
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ swallow('aegnt-douyin.rmSync', __e); }
  try { fs.rmSync(FLAG, { force: true }); fs.rmSync(COOKIE_FILE, { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ swallow('aegnt-douyin.rmSync', __e); }
}

/* 用登录态的浏览器解析视频页（给 aegnt-video 用） */


// 用户在「Cookie」里导入的抖音登录态 → 同步给下载用的登录态（yt-dlp cookies 文件 + 浏览器档案 + 登录标记）
async function importCookies(cookies) {
  const cks = (cookies || []).filter((c) => c && c.name && /douyin/.test(c.domain || ''));
  if (!hasSession(cks)) return { ok: false, reason: '没有 sessionid / sessionid_ss' };
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(COOKIE_FILE, toNetscape(cks), { mode: 0o600 });
    fs.writeFileSync(FLAG, JSON.stringify({ ok: true, at: Date.now(), via: 'import' }), { mode: 0o600 });
  } catch (e) { return { ok: false, reason: '写入失败：' + String((e && e.message) || e).slice(0, 80) }; }
  let n = 0;
  users++;
  try {
    const b = await getBrowser();
    const pg = await b.newPage();
    try { for (const c of cks) { try { await pg.setCookie(c); n++; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ } } } finally { await pg.close().catch(() => {}); }
  } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-douyin 辅助操作失败不影响主流程 */ } finally { users--; armIdle(); }
  return { ok: true, files: cks.length, browser: n };
}

/* ===== Agent 工具：douyin_login ===== */
const VERIFY_RE = /(身份验证|安全验证|刷脸|人脸|扫脸|拖动滑块|拖动下方滑块|请完成验证|向右滑动|选择验证方式|短信验证|验证码已发送|验证你的身份|账号安全)/;
async function pageText() {
  const pg = login && login.page; if (!pg) return '';
  return pg.evaluate(() => (document.body && document.body.innerText || '').slice(0, 4000)).catch(() => '');
}
async function agentRun(args) {
  args = args || {};
  const act = String(args.action || 'start');
  const shotOut = () => (login && login.shot ? 'data:image/jpeg;base64,' + login.shot.toString('base64') : null);
  const brief = async () => {
    const txt = await pageText();
    const need = !isLoggedIn() && login && login.state === 'waiting' && !!login.submittedAt && VERIFY_RE.test(txt);
    return { ok: login ? login.state !== 'failed' : true, logged_in: isLoggedIn(), state: login ? login.state : 'idle', step: login ? (login.step || '') : '', msg: login ? String(login.msg || '').slice(0, 200) : '', need_verification: need, screenshot: shotOut() };
  };
  const waitUntil = async (sec) => {
    const end = Date.now() + sec * 1000; let settled = 0;
    while (Date.now() < end) {
      if (isLoggedIn() || !login || login.state !== 'waiting') break;
      if (login.submittedAt && Date.now() - login.submittedAt > 4000 && VERIFY_RE.test(await pageText())) { if (++settled >= 2) break; } else settled = 0;
      await sleep(1000);
    }
  };
  if (act === 'start') {
    if (isLoggedIn()) return { ok: true, logged_in: true, msg: '已经是登录状态，不用再登录。' };
    if (!getAccount()) return { ok: false, error: '服务器上还没保存抖音账号密码：请让用户打开 /api/douyin/login，在「设置/更换账号密码」里保存一次。你不要向用户索要密码。' };
    await startLogin();
    await waitUntil(Math.min(90, Math.max(10, +args.wait_s || 50)));
    return await brief();
  }
  if (act === 'status') { await waitUntil(Math.min(60, Math.max(0, +args.wait_s || 5))); return await brief(); }
  if (!login || !login.page) return { ok: false, error: '当前没有进行中的登录，先用 action=start。' };
  if (act === 'click_text') { const t = await mouseClickText(login.page, new RegExp(String(args.text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); login.manualUntil = Date.now() + 45000; if (!t) return Object.assign({ ok: false, error: '没找到这个文字：' + args.text }, await brief()); await sleep(900); return await brief(); }
  if (act === 'type') { await pageType(String(args.text || ''), !!args.enter); await sleep(600); return await brief(); }
  if (act === 'key') { await pageKey(String(args.key || ''), +args.n || 1); await sleep(600); return await brief(); }
  if (act === 'area86') { const ok = await setArea86(login.page); await sleep(500); return Object.assign({ area86: ok }, await brief()); }
  return { ok: false, error: '不支持的 action：' + act };
}
const AGENT_TOOL = {
  type: 'function',
  function: {
    name: 'douyin_login',
    description: '登录抖音（服务器上的抖音登录态，供下载抖音视频用）。系统已保存账号密码，你不要向用户索要。action=start：自动打开抖音登录页→切到密码登录→选 +86→填账号密码→点登录，最长等 wait_s 秒；如果出现验证（刷脸二维码/短信/滑块），返回 need_verification=true 并自动把当前画面截图发给用户。用户看到画面后会去扫脸或告诉你短信验证码。action=status：查看当前进度并截图（用户说「我扫好了」后用它确认是否登录成功）。action=type（text，可带 enter）输入文字如短信验证码；action=click_text（text）点击页面上的某个文字按钮，如「短信验证」「获取验证码」；action=key（key=Enter/Backspace/ClearAll）；action=area86 手动把区号切到 +86。只有开发者账号能用。登录成功后（logged_in=true）告诉用户可以重新发视频链接下载了。你自己不能扫脸，不要假装能；让用户用另一台手机扫截图里的二维码，只有一台手机就长按保存图片后在抖音「扫一扫」从相册选。',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'status', 'type', 'click_text', 'key', 'area86'] }, text: { type: 'string' }, enter: { type: 'boolean' }, key: { type: 'string' }, n: { type: 'number' }, wait_s: { type: 'number' } }, required: ['action'] },
  },
};

module.exports = { AGENT_TOOL, agentRun, waitFrame, pageKey, setAccount, clearAccount, pageClick, pageType, isLoggedIn, info, startLogin, loginShot, logout, importCookies };
