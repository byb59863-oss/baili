const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
// 服务器直连下载任意格式文件（epub / pdf / zip / apk …）到临时文件，不进内存、不限格式。
// 安全：每一跳重定向都重新校验公网地址，并用已校验过的 lookup 建连（防内网 / DNS rebinding）；
//       只允许 http / https；单文件默认上限 500MB；连接 / 空闲 / 总时长都有上限。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const H = require('./aegnt-helpers');
const { totalTimeoutForName } = require('../core/download-policy');

const MAX_BYTES = Math.max(1, Number(process.env.AEGNT_FETCH_MAX_MB) || 500) * 1024 * 1024;
const IDLE_MS = 30 * 1000;           // 30 秒没有任何数据 = 卡住
const TOTAL_MS = 10 * 60 * 1000;     // 一个文件最长 10 分钟
const MAX_HOPS = 5;


// 文件名里不能有的字符；保留中文和扩展名
function cleanName(n) {
  n = String(n || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  return n.slice(-120) || '';
}
const EXT_BY_MIME = {
  'application/epub+zip': '.epub', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-zip-compressed': '.zip',
  'application/vnd.android.package-archive': '.apk', 'text/html': '.html', 'text/plain': '.txt', 'application/json': '.json',
  'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'application/x-mobipocket-ebook': '.mobi', 'application/vnd.amazon.ebook': '.azw3',
  'image/png': '.png', 'image/jpeg': '.jpg', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3',
};
function nameFromHeaders(headers, finalUrl, wanted) {
  let n = cleanName(wanted);
  if (!n) {
    const cd = String(headers['content-disposition'] || '');
    let m = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(cd);
    if (m) { try { n = cleanName(decodeURIComponent(m[1].trim())); } catch (_) { /* [P0] 故意忽略：aegnt/file-fetch 辅助操作失败不影响主流程 */ } }
    if (!n && (m = /filename\s*=\s*"?([^";]+)"?/i.exec(cd))) n = cleanName(m[1].trim());
  }
  if (!n) { try { n = cleanName(decodeURIComponent(path.basename(new URL(finalUrl).pathname))); } catch (_) { /* [P0] 故意忽略：aegnt/file-fetch 辅助操作失败不影响主流程 */ } }
  if (!n) n = 'download';
  if (!path.extname(n)) {
    const ct = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    n += EXT_BY_MIME[ct] || '';
  }
  return n;
}

function hop(urlString, redirectsLeft, extraHeaders) {
  return new Promise(async (resolve, reject) => {
    let u;
    try { u = await H.assertPublicUrl(urlString); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', timeout: IDLE_MS,
      lookup: H.safeDnsLookup,   // 实际建连的 IP 就是校验过的那一个
      headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; Baili-FileFetch/1.0)', 'Accept': '*/*', 'Referer': u.origin + '/' }, extraHeaders || {}),
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('跳转次数过多'));
        let next; try { next = new URL(res.headers.location, u).toString(); } catch (_) { return reject(new Error('跳转地址无效')); }
        return resolve(hop(next, redirectsLeft - 1, extraHeaders));
      }
      if (status < 200 || status >= 300) { res.resume(); return reject(new Error('HTTP ' + status)); }
      resolve({ res, req, finalUrl: u.toString() });
    });
    req.on('timeout', () => req.destroy(new Error('连接 / 响应超时')));
    req.on('error', reject);
    req.end();
  });
}

/** 下载 url 到临时文件。返回 { path, name, size, contentType, cleanup() }；失败抛错（临时文件已清理）。 */
async function fetchToTemp(url, wantedName) {
  const { res, req, finalUrl } = await hop(String(url || '').trim(), MAX_HOPS);
  const ct = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const declared = Number(res.headers['content-length']) || 0;
  if (declared > MAX_BYTES) { req.destroy(); throw new Error('文件 ' + Math.round(declared / 1048576) + 'MB，超过 ' + Math.round(MAX_BYTES / 1048576) + 'MB 上限'); }
  const name = nameFromHeaders(res.headers, finalUrl, wantedName);
  // 想要 epub / pdf / zip 等，拿到的却是网页（登录页、验证页、404 页）→ 不要把垃圾存成「文件」
  const wantExt = path.extname(name).toLowerCase();
  if (ct === 'text/html' && wantExt && wantExt !== '.html' && wantExt !== '.htm') { req.destroy(); throw new Error('这个地址返回的是网页而不是 ' + wantExt + ' 文件（可能需要登录 / 点击下载按钮 / 直链失效）。可改用 browser 的 download_file 动作'); }
  const tmp = path.join(os.tmpdir(), 'ff-' + crypto.randomBytes(8).toString('hex') + '-' + name.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-60));
  const cleanup = () => { try { fs.unlinkSync(tmp); } catch (__e) { /* [P0] 故意忽略：aegnt/file-fetch 辅助操作失败不影响主流程 */ swallow('file-fetch.unlinkSync', __e); } };
  try {
    const size = await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      let bytes = 0, done = false;
      const fail = (e) => { if (done) return; done = true; try { req.destroy(); } catch (_) { /* [P0] 故意忽略：aegnt/file-fetch 辅助操作失败不影响主流程 */ } out.destroy(); reject(e); };
      const totalLimit = totalTimeoutForName(name);
      const total = setTimeout(() => fail(new Error('下载超过 ' + totalLimit / 60000 + ' 分钟，已中止')), totalLimit);
      let idle = setTimeout(() => fail(new Error('下载卡住（' + IDLE_MS / 1000 + ' 秒没有数据）')), IDLE_MS);
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > MAX_BYTES) return fail(new Error('文件超过 ' + Math.round(MAX_BYTES / 1048576) + 'MB 上限，已中止'));
        clearTimeout(idle); idle = setTimeout(() => fail(new Error('下载卡住（' + IDLE_MS / 1000 + ' 秒没有数据）')), IDLE_MS);
      });
      res.on('error', fail); out.on('error', fail);
      res.pipe(out);
      out.on('finish', () => { if (done) return; done = true; clearTimeout(total); clearTimeout(idle); resolve(bytes); });
    });
    if (!size) throw new Error('下载到的文件是空的');
    return { path: tmp, name, size, contentType: ct, cleanup };
  } catch (e) { cleanup(); throw e; }
}


// 浏览器会直接显示（而不是下载）的类型：没有 attachment 头时，用隐藏 iframe 下载没用，要开新标签页
const INLINE_RE = /^(text\/|image\/|video\/|audio\/|application\/(pdf|json|xml|xhtml\+xml|javascript))/i;
function pickMode(url, contentType, attach) {
  return /^https:/i.test(String(url)) && (attach || !INLINE_RE.test(String(contentType || ''))) ? 'frame' : 'tab';
}
/** 只探测直链（不下载文件）：走和下载一样的公网校验 + 重定向，读到响应头就断开。
 *  返回 { name, size, contentType, mode, host }；不是文件（网页 / 报错 / 需要登录）就抛错。
 *  mode：frame = 点了在当前页直接下载（attachment / 二进制文件，https）；tab = 要开新标签页（会被浏览器直接显示的类型，或 http 链接）。 */
async function probeFile(url, wantedName) {
  const { res, finalUrl } = await hop(String(url || ''), MAX_HOPS);
  try { res.destroy(); } catch (_) { /* 只要响应头，不要正文 */ }
  const h = res.headers || {};
  const ct = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
  const attach = /attachment/i.test(String(h['content-disposition'] || ''));
  if (!attach && (ct === 'text/html' || ct === 'application/xhtml+xml')) throw new Error('这个地址是网页，不是文件直链');
  const name = nameFromHeaders(h, finalUrl, wantedName);
  const size = Number(h['content-length']) || 0;
  const mode = pickMode(url, ct, attach);
  let host = ''; try { host = new URL(String(url)).hostname; } catch (_) { /* 地址已经通过校验 */ }
  return { name, size, contentType: ct, mode, host };
}


/** 安全下载到内存（SSRF 防护同 hop：每跳校验公网+已校验 lookup）。返回 { data:Buffer, headers, finalUrl } */
async function fetchBuffer(url, maxBytes, headers) {
  const limit = Math.max(1, Number(maxBytes) || 10 * 1024 * 1024);
  const { res, finalUrl } = await hop(String(url || '').trim(), MAX_HOPS, headers);
  const chunks = []; let n = 0;
  for await (const c of res) { n += c.length; if (n > limit) { res.destroy(); throw new Error('文件太大（超过 ' + Math.round(limit / 1048576) + 'MB）'); } chunks.push(c); }
  return { data: Buffer.concat(chunks), headers: res.headers, finalUrl };
}
module.exports = { fetchToTemp, fetchBuffer, probeFile, pickMode, hop, MAX_BYTES };
