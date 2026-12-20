'use strict';
/* 诊断：Copilot 一直弹「需要身份验证」，到底是「无头浏览器被识别」还是「Cookie 有问题」？
 * 用法（在服务器项目的 src 目录里）：  node scripts/diag-copilot.js [用户id]
 * 它会用同一个 Chrome、同一份已保存的 Cookie，分 5 种条件各开一次 copilot.microsoft.com，
 * 各等 12 秒，记录：是否弹窗 / 是否停在「登录 Copilot」/ 微软登录接口返回了什么错误 / 浏览器发出去的标识。
 * 最后给出结论。不会修改任何已保存的数据。 */
const fs = require('fs');
const path = require('path');
// 读 .env（项目自己没用 dotenv，这里只补缺的变量）
try {
  for (const l of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (_) { /* 没有 .env 也行 */ }
const { DATA_DIR } = require('../core/datadir');
const COOKIES = require('../aegnt/aegnt-cookies');
const BR = require('../aegnt/aegnt-browser');
COOKIES.init(DATA_DIR);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WALL = /需要身份验证|需要进行身份验证|Authentication (is )?required|Authentication needed/i;
const LANDING = /登录 Copilot|Sign in to Copilot/i;

function pickUid() {
  const a = process.argv[2]; if (a) return a;
  try { const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'aegntcookies.json'), 'utf8')); const ks = Object.keys(j.users || {}); if (ks.length === 1) return ks[0]; if (ks.length) { console.log('有多个账号有 Cookie：' + ks.join(', ') + '\n请指定：node scripts/diag-copilot.js <用户id>'); process.exit(1); } } catch (_) { /* 下面统一报 */ }
  console.log('找不到已保存的 Cookie（DATA_DIR=' + DATA_DIR + '）。确认在项目 src 目录运行、DATA_DIR 与服务一致。'); process.exit(1);
}

async function runVariant(p, st, v, uid) {
  const r = { name: v.name, wall: false, landing: false, chatUi: false, errors: [], ua: '', chUa: '', webdriver: null, pages: 0, cookiesLoaded: 0, note: '' };
  const browser = await p.launch({
    executablePath: st.chrome, headless: true, timeout: 30000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--no-first-run', '--lang=zh-CN', '--font-render-hinting=none', '--disable-blink-features=AutomationControlled', '--window-size=1366,900'],
  });
  try {
    const realUa = (await browser.userAgent());
    const major = (realUa.match(/Chrome\/(\d+)/) || [, '124'])[1];
    const full = (realUa.match(/Chrome\/([\d.]+)/) || [, '124.0.0.0'])[1];
    r.realUa = realUa;
    const ctx = v.incognito ? await browser.createBrowserContext() : browser.defaultBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: 1366, height: 800 });
    if (v.ua === 'current') await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    else if (v.ua === 'clean') {
      const ua = realUa.replace('HeadlessChrome', 'Chrome').replace(/\(X11; Linux x86_64\)/, '(Windows NT 10.0; Win64; x64)');
      const meta = { brands: [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not-A.Brand', version: '99' }], fullVersionList: [{ brand: 'Chromium', version: full }, { brand: 'Google Chrome', version: full }, { brand: 'Not-A.Brand', version: '99.0.0.0' }], fullVersion: full, platform: 'Windows', platformVersion: '10.0.0', architecture: 'x86', model: '', mobile: false };
      try { await page.setUserAgent(ua, meta); } catch (_) { await page.setUserAgent(ua); }
    }
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.5' });
    page.on('request', (q) => { const h = q.headers(); if (!r.chUa && /copilot\.(microsoft\.)?com/.test(q.url()) && q.isNavigationRequest()) { r.chUa = h['sec-ch-ua'] || '(无)'; r.ua = h['user-agent'] || ''; } });
    const watch = (pg) => pg.on('response', (res) => {
      const u = res.url(); const s = res.status();
      if (s >= 400 && /login\.(live|microsoftonline)\.com|copilot\.(microsoft\.)?com|account\.microsoft\.com/.test(u) && r.errors.length < 8) {
        const i = r.errors.push(s + ' ' + u.replace(/\?.*/, '').slice(0, 90)) - 1;
        if (/login\./.test(u)) res.text().then((b) => { const c = (String(b).match(/AADSTS\d+/) || [''])[0]; const e = (String(b).match(/"error"\s*:\s*"([^"]{0,40})/) || [, ''])[1]; if (r.errors[i]) r.errors[i] += ' ⟹ ' + [e, c].filter(Boolean).join(' ') + (/brk_/.test(res.request().url() + (res.request().postData() || '')) ? ' (brk_ 代理令牌)' : ''); }).catch(() => {});
      }
    });
    watch(page); ctx.on('targetcreated', async (t) => { try { const pg = await t.page(); if (pg) watch(pg); } catch (_) { /* 非页面目标 */ } });
    if (v.cookies) r.cookiesLoaded = await COOKIES.inject(page, uid);
    await page.goto('https://copilot.microsoft.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => { r.note = '打开失败：' + String(e.message).slice(0, 80); });
    for (let t = 0; t < 12; t++) {
      await sleep(1000);
      const pgs = await ctx.pages();
      r.pages = pgs.length;
      for (const pg of pgs) {
        const txt = await pg.evaluate(() => (document.body && document.body.innerText) || '').catch(() => '');
        if (WALL.test(txt)) r.wall = true;
        if (LANDING.test(txt)) r.landing = true;
        if (/发送消息|Message Copilot|向 Copilot/i.test(txt)) r.chatUi = true;
        const wd = await pg.evaluate(() => navigator.webdriver).catch(() => null); if (wd !== null) r.webdriver = wd;
        r.finalUrl = pg.url();
      }
      if (r.wall) break;
    }
  } catch (e) { r.note = String(e.message || e).slice(0, 100); }
  finally { try { await browser.close(); } catch (_) { /* 已关 */ } }
  return r;
}

(async () => {
  const st = BR.status(); if (!st.installed) { console.log('没找到 Chrome：' + st.reason); process.exit(1); }
  const p = require('puppeteer-core');
  const uid = pickUid();
  console.log('Chrome：' + st.chrome + '\nDATA_DIR：' + DATA_DIR + '\n账号：' + String(uid).slice(0, 8) + '…  已保存微软系 Cookie 条数：' + COOKIES.cookiesFor(uid).filter((c) => COOKIES.groupOf(c.domain) === 'microsoft').length + '\n');
  const variants = [
    { name: '1 现状（无痕+旧UA+Cookie）', incognito: true, ua: 'current', cookies: true },
    { name: '2 无痕+干净UA+Cookie', incognito: true, ua: 'clean', cookies: true },
    { name: '3 非无痕+干净UA+Cookie', incognito: false, ua: 'clean', cookies: true },
    { name: '4 非无痕+旧UA+Cookie', incognito: false, ua: 'current', cookies: true },
    { name: '5 无痕+干净UA+不带Cookie', incognito: true, ua: 'clean', cookies: false },
  ];
  const res = [];
  for (const v of variants) { process.stdout.write('测试 ' + v.name + ' …'); const r = await runVariant(p, st, v, uid); res.push(r); console.log(r.wall ? ' 弹「需要身份验证」' : r.landing ? ' 停在「登录 Copilot」' : r.chatUi ? ' 正常进入聊天' : ' 未判定'); }
  console.log('\n====== 详情 ======');
  for (const r of res) {
    console.log('\n[' + r.name + ']');
    console.log('  结果：' + (r.wall ? '❌ 弹窗' : r.landing ? '⚠ 登录页' : r.chatUi ? '✅ 正常' : '？') + '　载入Cookie ' + r.cookiesLoaded + ' 条　页面数 ' + r.pages + '　最终网址 ' + (r.finalUrl || '').slice(0, 60));
    console.log('  navigator.webdriver=' + r.webdriver + '　发出的 sec-ch-ua=' + r.chUa);
    if (r.errors.length) console.log('  错误请求：\n    ' + r.errors.join('\n    '));
    if (r.note) console.log('  备注：' + r.note);
  }
  console.log('\n====== 结论 ======');
  const ok = (i) => res[i].chatUi && !res[i].wall;
  const heads = /Headless/i.test((res[0].realUa || '')) ;
  console.log('浏览器自报：' + (res[0].realUa || '') + (heads ? '  ← 含 HeadlessChrome' : ''));
  if (ok(0)) console.log('现状就能正常进入：这次没复现。多半是 Cookie 间歇性失效，重新导出一次 login.live.com 的 Cookie 再试。');
  else if (ok(1) && !ok(0)) console.log('✅ 是「浏览器标识」问题：旧 UA 没带对应的 sec-ch-ua，被微软识别为无头浏览器；改用「干净 UA + UA 元数据」就通过。→ 需要把 aegnt-browser.js 里 DESKTOP_UA 的设置改成变体 2 的方式。');
  else if (ok(2) || ok(3)) console.log('✅ 是「无痕上下文」问题：无痕默认拦截第三方 Cookie，微软在 iframe 里静默换令牌失败。→ 实时窗口要改用非无痕上下文（需要按账号隔离的话改成每个账号一个 userDataDir）。');
  else if (res[4].chatUi && !res[4].wall) console.log('✅ 不带 Cookie 反而正常：说明是「已保存的微软 Cookie 坏了/过期」。→ 在 Cookie 面板删除 microsoft 相关网站，再到 login.live.com 重新登录并导出 Cookie（或用 handoff 亲手登录一次）。');
  else if (res.every((r) => r.landing || r.wall)) console.log('❌ 5 种条件全都不行：不是 Cookie 也不是无痕/UA 的问题。多半是服务器 IP 被微软限制（数据中心 IP / 国内机房）。→ 给 Chrome 配一个住宅/海外出口代理（--proxy-server），或在国内服务器上改用 bing.com/chat。把上面「错误请求」里的 AADSTS 码发给我可以进一步确认。');
  else console.log('结果不一致，把上面全部输出发给我。');
})();
