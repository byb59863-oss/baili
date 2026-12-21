/* Aegnt 视频下载工具：download_video / video_status，Agent 和 Baili 对话共用。
 *
 * "无损画质" = 直接取站点提供的最高画质原始视频流 + 最高音质原始音频流，只封装（remux）、不重新编码，
 * 所以画质不会因为转码变差。默认封装成 mkv（任何编码都能装）；要 mp4 兼容性可选 mp4（会优先挑 h264/aac，
 * 有些站点最高画质是 vp9/av1，此时 mp4 模式的分辨率可能比 mkv 模式低）。
 *
 * 依赖（服务器装一次）：
 *   apt install -y ffmpeg
 *   curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp
 *   （站点改版后下不动时：yt-dlp -U 更新）
 * 也可以用 AEGNT_YTDLP_PATH 指定 yt-dlp 路径。
 *
 * 边界：只处理用户有权保存的内容（自己的视频、公开授权/允许下载的内容）。有 DRM 加密保护的内容、需要付费/会员才能看的内容
 * 下不了，也不会尝试绕过。只允许 http/https；拦截内网/本机/云元数据地址；同时最多 1 个下载；单文件有大小上限；
 * 下载文件存到 downloads/video，超过保留时间自动清理；下载链接只有登录用户能取。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
let BR = null; try { BR = require('./aegnt-browser'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ }
let DY = null; try { DY = require('./aegnt-douyin'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ }
const { DATA_DIR, ROOT_DIR, migrate } = require('../core/datadir');
const COOKIE_FILE = process.env.AEGNT_YTDLP_COOKIES || path.join(DATA_DIR, 'aegnt', 'ytdlp-cookies.txt');

const NAMES = new Set(['download_video', 'video_status']);
const OUT_DIR = path.join(DATA_DIR, 'downloads', 'video');   // 下载的视频放项目目录之外
migrate(path.join(ROOT_DIR, 'downloads', 'video'), OUT_DIR);
const KEEP_MS = 24 * 3600 * 1000;           // 文件保留 24 小时
const MAX_SIZE = '4G';                       // yt-dlp --max-filesize
const JOB_TIMEOUT_MS = 30 * 60 * 1000;       // 单个下载最长 30 分钟
const MAX_RUNNING = 1;
const jobs = new Map();                      // id -> job

function findBin() {
  const cands = [process.env.AEGNT_YTDLP_PATH, '/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp', path.join(require('../core/paths').PROJECT_ROOT, 'bin', 'yt-dlp')].filter(Boolean);
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ } }
  return '';
}
function hasFfmpeg() { try { return cp.spawnSync('ffmpeg', ['-version'], { timeout: 4000 }).status === 0; } catch (_) { return false; } }
const INSTALL_HINT = 'apt install -y ffmpeg && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp';
function status() {
  const bin = findBin();
  return { installed: !!bin, bin, ffmpeg: hasFfmpeg(), hint: INSTALL_HINT };
}

// ---------- 安全：只放行公网 http/https ----------
const { isDisallowedIp: isPrivateIp } = require('../core/net-guard');   // 内网判断全站一份实现
// 用户常把整段分享文案（「复制此链接，打开Dou音搜索…」）或 链接+中文 直接贴过来，这里只取出真正的链接部分
function cleanUrlInput(raw) {
  const s = String(raw || '').trim();
  if (/^https?:\/\/[\x21-\x7e]+$/.test(s)) return s;                       // 本来就是干净的单个链接
  const m = s.match(/https?:\/\/[\x21-\x7e]+/);                              // 只认 ASCII 可见字符，遇到中文/空格就停
  return m ? m[0].replace(/[)\]"'>,.;:!?]+$/, '') : s;
}
// yt-dlp 不需要站点的数据库口令 / 模型 Key / SESSION_SECRET：只给它运行必需的环境变量（审计 SEC-11）
function ytEnv() {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'SYSTEMROOT', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
  const env = { PYTHONIOENCODING: 'utf-8' };
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
}
async function checkUrl(raw) {
  let u;
  try { u = new URL(cleanUrlInput(raw)); } catch (_) { throw new Error('链接格式不对，需要以 http:// 或 https:// 开头的完整链接'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http/https 链接');
  if (u.username || u.password) throw new Error('链接里不能带账号密码');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|metadata\.google\.internal)$/i.test(host) || /\.(local|internal|localhost)$/i.test(host)) throw new Error('不允许下载内网/本机地址');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('不允许下载内网/本机地址'); }
  else {
    let addrs = [];
    try { addrs = await dns.lookup(host, { all: true }); } catch (_) { throw new Error('域名解析失败：' + host); }
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('该域名指向内网地址，已拦截');
  }
  return u.toString();
}


// ---------- URL 类型校验：download_video 只收明确的视频页/媒体直链 ----------
// 根因（多次复发）：执行员把普通网页（grok.com、speedtest.net、小红书登录页）喂给 yt-dlp，
// 白烧一轮还报 403/Unsupported。结构化解决：工具入口按 URL 形态分类，普通网页直接拒绝并
// 返回结构化错误引导改用浏览器打开，不靠提示词自觉。
const MEDIA_EXT = /\.(mp4|webm|mkv|mov|m4v|avi|flv|ts|m3u8|mpd|mp3|m4a|wav|flac|ogg|opus|aac)$/i;
const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|signup|sign-up|passport|oauth|auth|sso|register)(\/|$)/i;
// 已知视频站：域名 -> 视频页路径特征（首页/频道页不算视频页）
const VIDEO_SITES = [
  [/(^|\.)youtube\.com$/i, /^\/(watch|shorts\/|live\/|embed\/|v\/)/],
  [/^youtu\.be$/i, /^\/.+/],
  [/(^|\.)bilibili\.com$/i, /^\/(video\/|bangumi\/play\/|festival\/)/],
  [/^b23\.tv$/i, /^\/.+/],
  [/^v\.douyin\.com$/i, /^\/.+/],
  [/(^|\.)(douyin|iesdouyin)\.com$/i, /^\/(video\/|note\/)/],
  [/(^|\.)tiktok\.com$/i, /\/video\//],
  [/(^|\.)(x|twitter)\.com$/i, /^\/[^/]+\/status\/\d+/],
  [/(^|\.)instagram\.com$/i, /^\/(reel|reels|p|tv)\//],
  [/(^|\.)facebook\.com$/i, /^\/(watch|reel|videos?\/|[^/]+\/videos\/)/],
  [/^fb\.watch$/i, /^\/.+/],
  [/(^|\.)twitch\.tv$/i, /^\/(videos\/|[^/]+\/clip\/)/],
  [/^clips\.twitch\.tv$/i, /^\/.+/],
  [/(^|\.)vimeo\.com$/i, /^\/\d+/],
  [/(^|\.)xiaohongshu\.com$/i, /^\/(explore\/[0-9a-f]{16,}|discovery\/item\/)/i],
  [/^xhslink\.com$/i, /^\/.+/],
  [/(^|\.)kuaishou\.com$/i, /^\/(short-video\/|fw\/photo\/)/],
  [/(^|\.)weibo\.com$/i, /^\/(tv\/show|[^/]+\/[A-Za-z0-9]{6,})/],
  [/(^|\.)acfun\.cn$/i, /^\/v\//],
  [/(^|\.)nicovideo\.jp$/i, /^\/watch\//],
  [/(^|\.)dailymotion\.com$/i, /^\/video\//],
  [/^dai\.ly$/i, /^\/.+/],
  [/(^|\.)reddit\.com$/i, /\/comments\//],
  [/(^|\.)pornhub\.com$/i, /^\/view_video/],
];
// 通用视频页形态（未知站点也认）：路径里有明确的视频段
const GENERIC_VIDEO_PATH = /\/(video|videos|watch|shorts|reel|reels|clip|clips|play|episode|movie|film)\/[^/]+/i;

function classifyVideoUrl(raw) {
  let u;
  try { u = new URL(cleanUrlInput(raw)); } catch (_) { return { ok: false, kind: 'invalid', reason: '链接格式不对' }; }
  const host = u.hostname.toLowerCase();
  const pathName = u.pathname || '/';
  if (MEDIA_EXT.test(pathName)) return { ok: true, kind: 'media', host };
  if (LOGIN_PATH.test(pathName)) return { ok: false, kind: 'login_page', host, reason: '这是登录页，不是视频页' };
  if (/(^|\/)(search|results|query)(\/|$)/i.test(pathName) || /(^|\.)(bing|google|baidu|sogou|duckduckgo)\./i.test(host)) return { ok: false, kind: 'search_page', host, reason: '这是搜索结果页，不是具体视频页' };
  if (pathName === '/' || pathName === '') return { ok: false, kind: 'homepage', host, reason: '这是站点首页，不是视频页' };
  for (const [hostRe, pathRe] of VIDEO_SITES) {
    if (hostRe.test(host)) {
      return pathRe.test(pathName)
        ? { ok: true, kind: 'video_page', host }
        : { ok: false, kind: 'not_video_page', host, reason: '这是该站点的普通页面，不是具体视频页' };
    }
  }
  if (GENERIC_VIDEO_PATH.test(pathName)) return { ok: true, kind: 'video_page', host };
  return { ok: false, kind: 'web_page', host, reason: '这是普通网页，不是明确的视频页或媒体直链' };
}

function assertVideoUrl(url) {
  const c = classifyVideoUrl(url);
  if (c.ok) return c;
  const e = new Error('download_video 已拒绝：' + c.reason + '（' + c.host + '）。这不是下载任务——要用浏览器打开这个页面（browser 工具导航到该 URL），不要再喂给 download_video。只有明确的视频页链接（YouTube/B站/抖音/X 等的具体视频）或媒体直链（.mp4/.m3u8 等）才能用本工具。');
  e.code = 'not_video_url';
  e.kind = c.kind;
  e.hint = 'use_browser';
  throw e;
}

// ---------- 清理过期文件 ----------
function cleanup() {
  try {
    if (!fs.existsSync(OUT_DIR)) return;
    const now = Date.now();
    for (const d of fs.readdirSync(OUT_DIR)) {
      const p = path.join(OUT_DIR, d);
      try { if (now - fs.statSync(p).mtimeMs > KEEP_MS && !(jobs.get(d) && jobs.get(d).state === 'running')) { fs.rmSync(p, { recursive: true, force: true }); jobs.delete(d); } } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); }
    }
  } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); }
}
setInterval(cleanup, 3600 * 1000).unref();


// 抖音这类站点要求「新鲜 cookies」（不需要登录）：用服务器自带的无头 Chrome 打开它的公开首页取一份，写成 yt-dlp 能读的格式
function toNetscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c || !c.name) continue;
    const dom = String(c.domain || '');
    lines.push([(c.httpOnly ? '#HttpOnly_' : '') + dom, dom.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', c.expires && c.expires > 0 ? Math.floor(c.expires) : 0, c.name, String(c.value || '').replace(/[\r\n\t]/g, '')].join('\t'));
  }
  return lines.join('\n') + '\n';
}
async function refreshCookies(urlStr) {
  if (!BR || !BR.exportCookies) throw new Error('服务器没有无头浏览器，无法自动获取 cookies');
  const host = new URL(urlStr).hostname;
  const home = /douyin|iesdouyin/i.test(host) ? 'https://www.douyin.com/' : null;
  if (!home) throw new Error('这个站点不支持自动获取 cookies');
  const cookies = await BR.exportCookies(home, 6000);
  if (!cookies.length) throw new Error('没有拿到 cookies');
  fs.mkdirSync(path.dirname(COOKIE_FILE), { recursive: true });
  fs.writeFileSync(COOKIE_FILE, toNetscape(cookies), { mode: 0o600 });
  return cookies.length;
}

// ---------- 抖音兜底：yt-dlp 被 403 时，用无头浏览器让页面自己请求，取最高画质的原始视频地址再直接下载 ----------
const isDouyin = (u) => { try { return /(^|\.)(douyin|iesdouyin)\.com$/i.test(new URL(u).hostname); } catch (_) { return false; } };
// App 里分享出来的是短链 v.douyin.com/xxx，会跳到 iesdouyin.com/share/video/<id>（手机分享页）：
// 这种页面没有网页版的详情接口，浏览器兜底拿不到数据，yt-dlp 也经常解析失败。
// 所以先跟着跳转拿到视频编号，统一改成 https://www.douyin.com/video/<id> 再去下载。
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
function douyinId(u) { const m = String(u).match(/\/(video|note|slides)\/(\d{8,})|[?&](?:modal_id|aweme_id)=(\d{8,})/); return m ? { kind: m[1] || 'video', id: m[2] || m[3] } : null; }
async function normalizeDouyin(urlStr) {
  if (!isDouyin(urlStr)) return urlStr;
  const hit0 = douyinId(urlStr);
  if (hit0) return 'https://www.douyin.com/' + (hit0.kind === 'video' ? 'video' : 'note') + '/' + hit0.id;
  // 短链解析：两种 UA 各跟一遍跳转；没有 Location 时读响应体找 aweme_id / meta refresh / JS 跳转
  for (const ua of [MOBILE_UA, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36']) {
    let cur = urlStr;
    for (let hop = 0; hop < 6; hop++) {
      const hit = douyinId(cur);
      if (hit) { const out = 'https://www.douyin.com/' + (hit.kind === 'video' ? 'video' : 'note') + '/' + hit.id; console.log('[video] 抖音短链解析：' + urlStr + ' → ' + out); return out; }
      try { cur = await checkUrl(cur); } catch (_) { break; }
      const r = await new Promise((resolve) => {
        const req = (cur.startsWith('https') ? https : http).get(cur, { headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml' }, timeout: 10000 }, (res) => {
          let body = '';
          res.on('data', (d) => { if (body.length < 262144) body += d.toString('utf8'); });
          res.on('end', () => resolve({ status: res.statusCode, loc: res.headers.location ? new URL(res.headers.location, cur).toString() : '', body }));
        });
        req.on('timeout', () => req.destroy()); req.on('error', () => resolve({ status: 0, loc: '', body: '' }));
      });
      if (r.loc) { cur = r.loc; continue; }
      const inBody = douyinId(r.body) || (() => { const m = String(r.body).match(/aweme_id["']?\s*[:=]\s*["']?(\d{8,})/); return m ? { kind: 'video', id: m[1] } : null; })();
      if (inBody) { const out = 'https://www.douyin.com/' + (inBody.kind === 'video' ? 'video' : 'note') + '/' + inBody.id; console.log('[video] 抖音短链解析（响应体）：' + urlStr + ' → ' + out); return out; }
      const meta = String(r.body).match(/url\s*=\s*["']?(https?:\/\/[^"'\s>]+)/i) || String(r.body).match(/location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
      if (meta) { cur = meta[1].replace(/&amp;/g, '&'); continue; }
      console.log('[video] 抖音短链未解析出编号：' + urlStr + ' status=' + r.status + ' ua=' + (ua === MOBILE_UA ? 'mobile' : 'desktop') + '，改走浏览器打开原短链抓取');
      break;
    }
  }
  return urlStr;      // 没解析出来就用原短链：浏览器兜底打开它会自动跳到视频页再抓，不让用户重发
}
function absUrl(u) { u = String(u || ''); if (u.startsWith('//')) u = 'https:' + u; return u.replace(/\/aweme\/v1\/playwm\//, '/aweme/v1/play/'); }
function pickBest(d) {
  const v = (d && d.video) || {}; const c = [];
  const add = (pa, br, size) => {
    if (!pa) return;
    const list = pa.url_list || (pa.src ? [pa.src] : []) || [];
    const u = list.find((x) => /^(https?:)?\/\//.test(String(x))) || '';
    if (u) c.push({ url: absUrl(u), h: Number(pa.height) || 0, w: Number(pa.width) || 0, br: Number(br) || 0, size: Number(pa.data_size || size) || 0 });
  };
  (v.bit_rate || []).forEach((b) => add(b && b.play_addr, b && b.bit_rate));
  (v.bitRateList || []).forEach((b) => { const pa = b && (b.playApi ? { url_list: [b.playApi], height: b.height, width: b.width } : b.playAddr && (Array.isArray(b.playAddr) ? { src: (b.playAddr[0] || {}).src, height: b.height, width: b.width } : b.playAddr)); add(pa, b && b.bitRate, b && b.dataSize); });
  add(v.play_addr, 0); add(v.play_addr_h264, 0);
  if (v.playAddr) add(Array.isArray(v.playAddr) ? { src: (v.playAddr[0] || {}).src, height: v.height, width: v.width } : v.playAddr, 0);
  c.sort((a, b) => (b.w * b.h) - (a.w * a.h) || b.br - a.br || b.size - a.size);
  try { console.log('[video] 抖音候选流：' + c.map((x) => x.w + 'x' + x.h + ' br=' + x.br + ' size=' + x.size).join(' | ') + ' → 选第 1 个'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ }
  return c[0] || null;
}
function getFollow(urlStr, headers, hops, onResp) {
  return new Promise((resolve, reject) => {
    (async () => {
      let u;
      try { u = await checkUrl(urlStr); } catch (e) { return reject(e); }
      const mod = u.startsWith('https') ? https : http;
      const req = mod.get(u, { headers, timeout: 30000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 6) { res.resume(); return resolve(getFollow(new URL(res.headers.location, u).toString(), headers, hops + 1, onResp)); }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('下载地址返回 HTTP ' + res.statusCode)); }
        onResp(res, resolve, reject);
      });
      req.on('timeout', () => req.destroy(new Error('连接超时')));
      req.on('error', reject);
    })();
  });
}
async function sniffDownload(job, dir, setProgress) {
  if (!BR || !BR.sniffViaLive) throw new Error('服务器没有无头浏览器');
  // 只用聊天里已经打开的浏览器窗口解析（同一个浏览器 / IP / 登录态，窗口里能实时看到过程）
  setProgress('自动打开浏览器解析抖音页面');
  const f = await BR.sniffViaLive(job.owner, job.url, 18000, job.live);   // 已开页面优先复用；窗口全占走后台隔离页
  if (!f) throw new Error('浏览器解析页没打开（浏览器不可用）。原链接已保留，说「继续下载」我会用原链接重试，不用重发。');
  // 详情接口没拿到但页面里有正在播的媒体直链（已开页面复用时常见）：直接下直链
  if (!f.detail && f.media && f.media.length) {
    const mediaUrl = absUrl(f.media.find((u) => /\.mp4(\?|$)/i.test(u)) || f.media[0]);
    const cookie2 = (f.cookies || []).filter((c) => /douyin|bytedance|snssdk|iesdouyin/i.test(c.domain || '')).map((c) => c.name + '=' + c.value).join('; ');
    const headers2 = { 'User-Agent': f.ua, Referer: 'https://www.douyin.com/', Accept: '*/*', 'Accept-Encoding': 'identity' };
    if (cookie2) headers2.Cookie = cookie2;
    const idm = (String(f.finalUrl || job.url).match(/\/video\/(\d{8,})/) || [])[1] || '';
    const file2 = 'douyin' + (idm ? ' [' + idm + ']' : '') + '.mp4';
    setProgress('从已打开页面抓到视频直链，开始下载');
    const target2 = path.join(dir, file2);
    await getFollow(mediaUrl, headers2, 0, (res, resolve, reject) => {
      const ws = fs.createWriteStream(target2);
      res.on('error', (e) => { try { ws.destroy(); } catch (_) {} reject(e); });
      res.pipe(ws); ws.on('finish', () => resolve()); ws.on('error', reject);
    });
    const size2 = fs.statSync(target2).size;
    if (size2 < 300 * 1024) { try { fs.rmSync(target2, { force: true }); } catch (e) { swallow('video.removeInvalidDownload', e); } throw new Error('页面直链下载到的文件只有 ' + human(size2) + '，不像正常视频，已丢弃。原链接已保留，说「继续下载」重试。'); }
    return { file: file2, size: size2, resolution: '', container: 'mp4', title: String(f.title || 'douyin').slice(0, 120) };
  }
  if (!f.detail) throw new Error('没有拿到这条视频的详情数据（可能被验证码/风控拦截）。请看聊天里的浏览器窗口：有验证码就手动完成，没登录就先登录抖音，然后说「继续下载」我用原链接接着下，不用重发链接。页面内容：' + (f.note || f.title || '空'));
  const wantId = (String(f.finalUrl || job.url).match(/\/video\/(\d{8,})/) || [])[1];
  const gotId = String(f.detail.aweme_id || f.detail.awemeId || '');
  if (wantId && gotId && wantId !== gotId) throw new Error('拿到的详情不是这条视频（要 ' + wantId + '，拿到 ' + gotId + '），已放弃');
  const pick = pickBest(f.detail);
  const desc = f.detail.desc || f.title || 'douyin';
  if (!pick) throw new Error('详情里没有可用的视频地址');
  const cookie = (f.cookies || []).filter((c) => /douyin|bytedance|snssdk|iesdouyin/i.test(c.domain || '')).map((c) => c.name + '=' + c.value).join('; ');
  const name = String(desc).replace(/#\S+/g, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'douyin';
  const file = name + (f.detail && f.detail.aweme_id ? ' [' + f.detail.aweme_id + ']' : '') + '.mp4';
  const headers = { 'User-Agent': f.ua, Referer: 'https://www.douyin.com/', Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (cookie) headers.Cookie = cookie;
  setProgress('开始下载原始视频流' + (pick.h ? '（' + pick.h + 'p）' : ''));
  const target = path.join(dir, file);
  const limit = 4 * 1024 * 1024 * 1024;
  await getFollow(pick.url, headers, 0, (res, resolve, reject) => {
    const total = Number(res.headers['content-length']) || 0; let got = 0;
    const ws = fs.createWriteStream(target);
    res.on('data', (b) => { got += b.length; if (got > limit) { res.destroy(new Error('超过大小上限')); } else if (total) setProgress(((got / total) * 100).toFixed(1) + '%（共 ' + human(total) + '）'); });
    res.on('error', (e) => { try { ws.destroy(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ } reject(e); });
    res.pipe(ws);
    ws.on('finish', () => resolve());
    ws.on('error', reject);
  });
  const size = fs.statSync(target).size;
  if (size < 300 * 1024) { try { fs.rmSync(target, { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); } throw new Error('下载到的文件只有 ' + human(size) + '，不像正常视频，已丢弃'); }
  return { file, size, resolution: pick.h ? pick.h + 'p' : '', container: 'mp4', title: String(desc).slice(0, 120) };
}

// ---------- 抖音图文作品：用浏览器拿详情接口里的图片列表，逐张下载原图 ----------
const isDouyinNote = (u) => /douyin\.com\/note\//i.test(String(u));
async function imagesDownload(job, dir, setProgress) {
  if (!BR || !BR.sniffViaLive) throw new Error('服务器没有无头浏览器');
  setProgress('自动打开浏览器解析抖音图文');
  const f = await BR.sniffViaLive(job.owner, job.url, 18000, job.live);
  if (!f) throw new Error('浏览器解析页没打开（浏览器不可用）。原链接已保留，说「继续下载」我会用原链接重试，不用重发。');
  if (!f.detail) throw new Error('没有拿到这条图文的详情数据（可能被验证码/风控拦截）。请看聊天里的浏览器窗口：有验证码就手动完成，没登录就先登录抖音，然后说「继续下载」我用原链接接着下，不用重发链接。页面内容：' + (f.note || f.title || '空'));
  const wantId = (String(f.finalUrl || job.url).match(/\/(?:note|video|slides)\/(\d{8,})/) || [])[1];
  const gotId = String(f.detail.aweme_id || f.detail.awemeId || '');
  if (wantId && gotId && wantId !== gotId) throw new Error('拿到的详情不是这条作品（要 ' + wantId + '，拿到 ' + gotId + '），已放弃');
  const imgs = (f.detail.images || []).map((im) => {
    const list = (im && (im.url_list || im.urlList || im.download_url_list)) || [];
    const ok = list.filter((x) => /^(https?:)?\/\//.test(String(x))).map((x) => absUrl(x));
    return { url: ok.find((x) => /jpe?g/i.test(x)) || ok[0] || '', w: Number(im && im.width) || 0, h: Number(im && im.height) || 0 };
  }).filter((x) => x.url);
  if (!imgs.length) throw new Error('详情里没有图片（这可能是纯视频作品）');
  const desc = f.detail.desc || f.title || 'douyin';
  const cookie = (f.cookies || []).filter((c) => /douyin|bytedance|snssdk|iesdouyin/i.test(c.domain || '')).map((c) => c.name + '=' + c.value).join('; ');
  const headers = { 'User-Agent': f.ua, Referer: 'https://www.douyin.com/', Accept: 'image/*,*/*', 'Accept-Encoding': 'identity' };
  if (cookie) headers.Cookie = cookie;
  const base = String(desc).replace(/#\S+/g, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'douyin';
  const files = []; let total = 0;
  for (let i = 0; i < imgs.length; i++) {
    setProgress('下载第 ' + (i + 1) + ' / ' + imgs.length + ' 张');
    const tmp = path.join(dir, 'tmp_' + i);
    let ext = 'jpg';
    await getFollow(imgs[i].url, headers, 0, (res, resolve, reject) => {
      const ct = String(res.headers['content-type'] || '');
      ext = /webp/i.test(ct) ? 'webp' : /png/i.test(ct) ? 'png' : /heic|heif/i.test(ct) ? 'heic' : /gif/i.test(ct) ? 'gif' : 'jpg';
      const ws = fs.createWriteStream(tmp);
      res.on('error', (e) => { try { ws.destroy(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ } reject(e); });
      res.pipe(ws); ws.on('finish', () => resolve()); ws.on('error', reject);
    });
    const sz = fs.statSync(tmp).size;
    if (sz < 2048) { try { fs.rmSync(tmp, { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); } continue; }
    const name = base + '_' + String(i + 1).padStart(2, '0') + '.' + ext;
    fs.renameSync(tmp, path.join(dir, name));
    files.push(name); total += sz;
  }
  if (!files.length) throw new Error('图片都没下载成功（地址可能已失效或被拦截）');
  return { file: files[0], files, size: total, resolution: '', container: 'images', title: String(desc).slice(0, 120), count: files.length };
}

function runningCount() { let n = 0; for (const j of jobs.values()) if (j.state === 'running') n++; return n; }
function human(n) { n = Number(n) || 0; return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; }
function friendlyError(txt) {
  const t = String(txt || '');
  const lines = t.split('\n').map((x) => x.trim()).filter(Boolean);
  const raw = (lines.filter((x) => /^ERROR/i.test(x)).pop() || lines.pop() || '').replace(/\s+/g, ' ').slice(0, 300);
  let why = '';
  if (/浏览器解析兜底也失败/.test(t)) why = '服务器自动解析抖音视频失败。';
  else if (/fresh cookies/i.test(t)) why = '这个站点（如抖音）要求带它的登录凭证（cookies）才给下载。把你浏览器导出的 cookies.txt 放到服务器 data/ytdlp-cookies.txt 后重试。';
  else if (/drm|widevine/i.test(t)) why = '这个视频有 DRM 加密保护，不能下载（也不会绕过）。';
  else if (/sign in to confirm|log ?in required|members?-only|private video|requires (a )?login|confirm your age|premium/i.test(t)) why = '这个视频需要登录/会员/年龄验证才能看。可以把已登录浏览器导出的 cookies.txt 放到服务器 data/ytdlp-cookies.txt 后重试。';
  else if (/unsupported url/i.test(t)) why = '这个链接不是 yt-dlp 支持的视频页面。';
  else if (/max-filesize|larger than/i.test(t)) why = '视频超过 ' + MAX_SIZE + ' 的大小上限，已放弃。';
  else if (/HTTP Error 4(03|29)/i.test(t)) why = '站点拒绝了请求（可能限流或需要 cookies）。';
  else if (/HTTP Error 404|not exist|removed|unavailable/i.test(t)) why = '视频不存在或已被删除。';
  else if (/extract|parse|json|unable to download webpage/i.test(t)) why = '解析失败，多半是站点改版，在服务器执行 yt-dlp -U 更新后重试。';
  return (why ? why + ' ' : '') + '原始报错：' + (raw || '没有输出');
}

// 浏览器在线播放友好的「流畅版」：原文件是 H.265 / 4K / 60 帧这类浏览器软解很吃力的格式时，另转一份 1080p·30 帧·H.264（原文件原样保留，用于下载和存档）
function probeVideo(file) {
  return new Promise((resolve) => {
    cp.execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,r_frame_rate', '-of', 'json', file], { timeout: 15000 }, (err, out) => {
      if (err) return resolve(null);
      try { const st = (JSON.parse(out).streams || [])[0]; if (!st) return resolve(null); const [a, b] = String(st.r_frame_rate || '0/1').split('/').map(Number); resolve({ codec: st.codec_name, w: +st.width || 0, h: +st.height || 0, fps: b ? a / b : a }); } catch (_) { resolve(null); }
    });
  });
}
async function makePreview(job) {
  if (!job.file || !/\.(mp4|mkv|webm|mov|m4v)$/i.test(job.file)) return;
  const src = path.join(OUT_DIR, job.id, job.file);
  const pr = await probeVideo(src);
  if (!pr) return;
  if (pr.codec === 'h264' && Math.max(pr.w, pr.h) <= 1920 && pr.fps <= 31) return;   // 本来就好播，不用转
  job.progress = '正在转一份流畅版（' + (pr.codec || '?') + ' ' + pr.w + 'x' + pr.h + ' ' + Math.round(pr.fps) + 'fps → 1080p H.264）';
  const out = path.join(OUT_DIR, job.id, 'preview.mp4');
  const vf = "scale='if(gt(iw,ih),-2,min(1080,iw))':'if(gt(iw,ih),min(1080,ih),-2)',fps=30";
  await new Promise((resolve) => {
    const c = cp.spawn('nice', ['-n', '19', 'ffmpeg', '-y', '-v', 'error', '-i', src, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac', '-b:a', '128k', out], { stdio: 'ignore' });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ } }, 5 * 60 * 1000);
    c.on('error', () => { clearTimeout(t); resolve(); });
    c.on('close', () => { clearTimeout(t); resolve(); });
  });
  try { if (fs.existsSync(out) && fs.statSync(out).size > 10 * 1024) job.preview = 'preview.mp4'; else fs.rmSync(out, { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); }
}
async function finishVideo(job) {
  try { await makePreview(job); } catch (e) { console.warn('流畅版转码失败：', e.message); }
  job.state = 'done'; job.progress = '完成';
  await archiveJob(job);   // 等存进文件库拿到 id，聊天卡片才能指向文件库（7 天缓存、1080 档播放）
  settleJob(job);
}
// 下载结束（完成/失败）回调：聊天钩子登记后，后台下完自动往主聊天发卡片，不用用户问进度
const settleWaiters = new Map();   // job_id -> [cb]
function settleJob(job) {
  const list = settleWaiters.get(job.id) || [];
  settleWaiters.delete(job.id);
  list.forEach((cb) => { try { cb(publicJob(job)); } catch (e) { console.warn('下载完成回调出错：', e.message); } });
}
function onSettled(jobId, cb) {
  const j = jobs.get(String(jobId || ''));
  if (!j) return false;
  if (j.state !== 'running') { try { cb(publicJob(j)); } catch (_) {} return true; }
  if (!settleWaiters.has(j.id)) settleWaiters.set(j.id, []);
  settleWaiters.get(j.id).push(cb);
  return true;
}
function failJob(job, error) {
  if (job.state === 'failed') return;
  job.state = 'failed'; if (error) job.error = error;
  settleJob(job);
}

// 下载完成：自动存进「文件 → 视频」的缓存（7 天后自动删除），不用再靠聊天里的链接找视频
async function archiveJob(job) {
  if (!job || job.archived || !job.file || !job.owner || job.owner === 'anon') return;
  job.archived = true;
  try {
    const W = require('../files/wenjian');
    const clean = (t) => String(t || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 60);
    if (job.files && job.files.length) {   // 图文：每张图各存一份，记下文件库 id 给聊天卡片用
      const rs = await Promise.all(job.files.map((f) => W.archiveFile(job.owner, f, path.join(OUT_DIR, job.id, f), 'video', 'stash')));
      job.libraryIds = rs.map((r) => (r && r.id) || '');
      return;
    }
    const ext = path.extname(job.file) || '.mp4';
    const nm = clean(job.title || job.file.replace(/\.[^.]+$/, '')) || '视频';
    const r = await W.archiveFile(job.owner, nm + ext, path.join(OUT_DIR, job.id, job.file), 'video', 'stash');
    if (r && r.id) job.libraryId = r.id;
    if (job.preview) W.archiveFile(job.owner, nm + '（流畅版）.mp4', path.join(OUT_DIR, job.id, job.preview), 'video', 'stash');
  } catch (e) { console.warn('视频存入文件库失败：', e.message); }
}

function publicJob(j) {
  const out = { job_id: j.id, state: j.state, url: j.url, progress: j.progress, elapsed_s: Math.round((Date.now() - j.startedAt) / 1000) };
  if (j.title) out.title = j.title;
  if (j.libraryId) out.library_id = j.libraryId;
  if (j.libraryIds) out.library_ids = j.libraryIds;
  if (j.state === 'done') Object.assign(out, { file: j.file, size: human(j.size), size_bytes: j.size, resolution: j.resolution, container: j.container, download_path: '/api/video/file/' + j.id + '/' + encodeURIComponent(j.file), expires_in_hours: Math.round(KEEP_MS / 3600000), note: '原始音视频流直接封装，未重新编码，画质无损。下载链接需要登录后访问。' });
  if (j.state === 'done' && j.files && j.files.length) { out.kind = 'images'; out.count = j.files.length; out.play_paths = j.files.map((f) => '/api/video/file/' + j.id + '/' + encodeURIComponent(f)); delete out.download_path; out.note = '这是图文作品，已下载 ' + j.files.length + ' 张原图。'; }
  if (j.state === 'failed') out.error = j.error;
  return out;
}

async function start(args, owner, live) {
  assertVideoUrl(args.url);
  const st = status();
  if (!st.installed) throw new Error('服务器还没安装 yt-dlp，不能下载视频。安装命令：' + INSTALL_HINT);
  if (!st.ffmpeg) throw new Error('服务器没有 ffmpeg，无法合并最高画质的音视频。安装：apt install -y ffmpeg');
  const url = await normalizeDouyin(await checkUrl(args.url));
  assertVideoUrl(url);   // 普通网页/首页/登录页在这里被结构化拒绝，不进 yt-dlp
  // 同一个链接 + 同样参数已经在下载/已完成：直接复用
  const mp4 = String(args.container || '').toLowerCase() === 'mp4';
  const audioOnly = !!args.audio_only;
  const key = [url, mp4, audioOnly].join('|');
  for (const j of jobs.values()) if (j.key === key && j.owner === owner && (j.state === 'running' || (j.state === 'done' && fs.existsSync(path.join(OUT_DIR, j.id, j.file))))) return j;
  if (runningCount() >= MAX_RUNNING) throw new Error('已经有一个视频正在下载，等它完成后再下一个（服务器配置小，同时只下一个）。');

  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(OUT_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const job = { id, key, owner, live: live || null, url, state: 'running', progress: '准备中', startedAt: Date.now(), title: '', file: '', size: 0, error: '' };
  jobs.set(id, job);

  if (isDouyinNote(url)) {   // 图文作品：不用 yt-dlp，直接下图片
    const killer0 = setTimeout(() => { job.timedOut = true; job.error = '下载超过 30 分钟，已停止'; }, JOB_TIMEOUT_MS);
    imagesDownload(job, dir, (t) => { job.progress = t; })
      .then(async (r) => { clearTimeout(killer0); Object.assign(job, r, { state: 'done', progress: '完成' }); await archiveJob(job); settleJob(job); })
      .catch((e) => { clearTimeout(killer0); failJob(job, String(e.message || e).slice(0, 400)); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); } });
    return job;
  }

  const a = ['--no-playlist', '--no-warnings', '--newline', '--progress', '--no-mtime', '--restrict-filenames', '--max-filesize', MAX_SIZE,
    '--socket-timeout', '30', '--retries', '5', '--fragment-retries', '5', '--concurrent-fragments', '4',
    '-o', path.join(dir, '%(title).80B [%(id)s].%(ext)s'), '--print', 'after_move:__DONE__%(filepath)s|%(height)s|%(ext)s|%(title)s'];
  if (audioOnly) a.push('-f', 'bestaudio/best', '-x', '--audio-format', 'best');           // 只要音频：取最高音质原始流，不转码
  else if (mp4) a.push('-S', 'res,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4');   // mp4 兼容：优先 h264/aac
  else a.push('-f', 'bestvideo*+bestaudio/best', '--merge-output-format', 'mkv');             // 默认：最高画质原始流，mkv 封装不转码
  a.push('--', url);

  const killer = setTimeout(() => { job.timedOut = true; try { job.child && job.child.kill('SIGKILL'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ } job.error = '下载超过 30 分钟，已停止'; }, JOB_TIMEOUT_MS);
  const attempt = () => {
    const argv = a.slice();
    // 每次尝试都重新带上最新的 cookies 副本
    try { if (fs.existsSync(COOKIE_FILE)) { const tmp = path.join(dir, 'cookies.txt'); fs.copyFileSync(COOKIE_FILE, tmp); if (!argv.includes('--cookies')) argv.splice(argv.length - 2, 0, '--cookies', tmp); } } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.copyFileSync', __e, { level: 'error' }); }
    const child = cp.spawn(st.bin, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: ytEnv() });
    job.child = child;
    let errBuf = '', outBuf = '';
    const onLine = (line) => {
      line = line.trim(); if (!line) return;
      if (line.startsWith('__DONE__')) { const [fp, h, ext, ...t] = line.slice(8).split('|'); job.file = path.basename(fp); job.resolution = h && h !== 'NA' ? h + 'p' : ''; job.container = ext; job.title = t.join('|'); return; }
      const m = line.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+\S+)(?:\s+at\s+(\S+))?(?:\s+ETA\s+(\S+))?/);
      if (m) job.progress = m[1] + '%（共 ' + m[2] + (m[3] ? '，速度 ' + m[3] : '') + (m[4] ? '，剩余 ' + m[4] : '') + '）';
      else if (/\[Merger\]|\[ExtractAudio\]|\[VideoRemuxer\]/.test(line)) job.progress = '正在封装（不重新编码）';
    };
    child.stdout.on('data', (d) => { outBuf += d.toString('utf8'); const ls = outBuf.split(/\r?\n/); outBuf = ls.pop(); ls.forEach(onLine); });
    child.stderr.on('data', (d) => { errBuf = (errBuf + d.toString('utf8')).slice(-4000); });
    child.on('error', (e) => { clearTimeout(killer); failJob(job, '无法启动 yt-dlp：' + e.message); });
    child.on('close', async (code) => {
      if (job.state === 'failed' || job.timedOut) { clearTimeout(killer); failJob(job, job.error || '下载超时，已停止'); return; }
      if (outBuf) onLine(outBuf);
      // 要新鲜 cookies：自动用无头浏览器取一份再试一次（只试一次）
      if (code !== 0 && !job.cookieTried && /fresh cookies/i.test(errBuf)) {
        job.cookieTried = true; job.progress = '站点要求新的访问凭证，正在自动获取';
        try { const n = await refreshCookies(job.url); job.progress = '已获取凭证（' + n + ' 项），重新下载'; return attempt(); }
        catch (e) { errBuf += '\nERROR: 自动获取 cookies 失败：' + String(e.message || e).slice(0, 150); }
      }
      if (code !== 0 && !job.sniffTried && !audioOnly && isDouyin(job.url) && !/drm|widevine|max-filesize|larger than/i.test(errBuf)) {
        job.sniffTried = true;
        try {
          const r = await sniffDownload(job, dir, (t) => { job.progress = t; });
          clearTimeout(killer);
          try { fs.rmSync(path.join(dir, 'cookies.txt'), { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); }
          Object.assign(job, r);
          await finishVideo(job);
          return;
        } catch (e) { errBuf += '\nERROR: 浏览器解析兜底也失败：' + String(e.message || e).slice(0, 200); }
      }
      clearTimeout(killer);
      try { fs.rmSync(path.join(dir, 'cookies.txt'), { force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); }
      let file = job.file;
      if (code === 0 && !file) { const fs2 = fs.readdirSync(dir).filter((f) => f !== 'cookies.txt' && !/\.(part|ytdl|tmp)$/i.test(f)); file = fs2[0] || ''; job.file = file; }
      if (code === 0 && file && fs.existsSync(path.join(dir, file))) { job.size = fs.statSync(path.join(dir, file)).size; await finishVideo(job); }
      else { failJob(job, job.error || (friendlyError(errBuf) + (job.sniffError ? ' 浏览器抓取也试过：' + job.sniffError : '') + ' 原链接已保留，说「继续下载」我用原链接重试，不用重发。')); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-video 辅助操作失败不影响主流程 */ swallow('aegnt-video.rmSync', __e); } }
    });
  };
  // 抖音优先浏览器抓取（已开页面复用/后台隔离页）：yt-dlp 对抖音常 403/要新鲜 cookies，
  // 以前先跑 yt-dlp 失败再兜底，白等一轮还容易报「窗口被占用」。浏览器失败再换 yt-dlp 路径自动重试。
  if (!audioOnly && isDouyin(url) && BR && BR.sniffViaLive) {
    job.sniffTried = true;
    (async () => {
      try {
        const r = await sniffDownload(job, dir, (t) => { job.progress = t; });
        clearTimeout(killer);
        Object.assign(job, r);
        await finishVideo(job);
      } catch (e) {
        console.warn('[video] 抖音浏览器抓取失败，换 yt-dlp 路径：' + String((e && e.message) || e).slice(0, 200));
        job.progress = '浏览器抓取没成，换服务器解析路径重试';
        job.sniffError = String((e && e.message) || e).slice(0, 300);
        if (job.state === 'running' && !job.timedOut) attempt();
      }
    })();
    return job;
  }
  attempt();
  return job;
}

function waitFor(job, ms) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => { if (job.state !== 'running' || Date.now() - t0 >= ms) return resolve(job); setTimeout(tick, 700); };
    tick();
  });
}

/* Agent 调用：name = download_video / video_status，owner = 登录用户 sub（用于限制只有自己能取文件）。
 * 返回 JSON 字符串。download_video 最多等 60 秒，没完成就返回 running + job_id，用 video_status 继续等。 */
async function run(name, args, owner, live) {
  args = args || {};
  owner = String(owner || 'anon');
  if (name === 'video_status') {
    const j = jobs.get(String(args.job_id || ''));
    if (!j) return JSON.stringify({ ok: false, error: '没有这个下载任务（可能已过期被清理）' });
    await waitFor(j, Math.min(60, Math.max(0, Number(args.wait_s) || 40)) * 1000);
    return JSON.stringify(Object.assign({ ok: j.state !== 'failed' }, publicJob(j)));
  }
  try {
    const j = await start(args, owner, live);
    await waitFor(j, 60000);
    return JSON.stringify(Object.assign({ ok: j.state !== 'failed' }, publicJob(j), j.state === 'running' ? { next: '还在下载，用 video_status(job_id) 继续查看，不要重新下载' } : {}));
  } catch (e) { return JSON.stringify({ ok: false, error: String(e.message || e), ...(e.code ? { code: e.code, kind: e.kind, hint: e.hint } : {}) }); }
}

/* HTTP 取文件：返回 { file, name, size } 或 null（调用方负责校验登录） */
function fileFor(id, filename, owner) {
  const j = jobs.get(String(id));
  if (!j || j.state !== 'done') return null;
  if (j.owner !== String(owner || 'anon') && owner !== '__dev__') return null;
  const want = path.basename(String(filename));
  if (want !== j.file && !(j.files && j.files.includes(want))) return null;
  const p = path.join(OUT_DIR, j.id, want);
  if (!fs.existsSync(p)) return null;
  return { file: p, name: want, size: fs.statSync(p).size };
}

/* 在线播放用：有流畅版就给流畅版，没有就给原文件 */
function playFor(id, owner) {
  const j = jobs.get(String(id));
  if (!j || j.state !== 'done') return null;
  if (j.owner !== String(owner || 'anon') && owner !== '__dev__') return null;
  const p = path.join(OUT_DIR, j.id, j.preview || j.file);
  if (!fs.existsSync(p)) return null;
  return { file: p, name: j.preview || j.file, size: fs.statSync(p).size };
}

/* 这个用户最近的一个下载任务（用户问"下好了吗"时用） */
function latest(owner) {
  let best = null;
  for (const j of jobs.values()) if (j.owner === String(owner || 'anon') && (!best || j.startedAt > best.startedAt)) best = j;
  return best ? Object.assign({ ok: best.state !== 'failed' }, publicJob(best)) : null;
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'download_video',
      description: '下载明确的视频页链接（YouTube/B站/X/抖音等的具体视频页）或媒体直链到服务器；普通网页/站点首页/登录页会被直接拒绝（打开网页用浏览器工具，不要用本工具），保存站点提供的最高画质原始流，只封装不转码，画质无损；返回下载链接（需登录访问，保留 24 小时）。只用于用户有权保存的内容；有 DRM、需要会员/登录才能看的视频下不了。最多等 60 秒，没完成会返回 job_id，用 video_status 继续查，不要重复下载。返回里的 download_path 要原样写给用户（拼上网站域名即可点击下载）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '视频页面链接（http/https）' },
          container: { type: 'string', enum: ['mkv', 'mp4'], description: '默认 mkv（任何编码都能装，画质最高）；要手机/剪辑软件兼容选 mp4（优先 h264，部分视频分辨率会低一档）' },
          audio_only: { type: 'boolean', description: '只要音频（最高音质原始流，不转码）' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'video_status',
      description: '查询 download_video 返回的 job_id 的下载进度，最多等 wait_s 秒（默认 40）。完成后返回下载链接。',
      parameters: { type: 'object', properties: { job_id: { type: 'string' }, wait_s: { type: 'integer' } }, required: ['job_id'] },
    },
  },
];

module.exports = { NAMES, TOOLS, status, run, fileFor, playFor, latest, onSettled, INSTALL_HINT, classifyVideoUrl, assertVideoUrl, normalizeDouyin, douyinId };
