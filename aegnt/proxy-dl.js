'use strict';
const swallow = require('../core/swallow');
/* 边下边发的中转下载：点下载的瞬间服务器开始从原网址拉，拉到的数据一边落到临时文件、一边从这个文件里发给用户。
 *
 * 为什么要落一份临时文件（而不是 pipe 直连）：
 *  - 上游（GitHub 等）和用户手机是两条独立的 TCP 连接，直连 pipe 会让两边互相拖慢（手机一卡，上游就停，恢复后还得重新提速）。
 *    临时文件当缓冲：上游全速拉，用户按自己的最快速度读，谁也不拖谁；总时间 ≈ 两段里慢的那一段，不是两段相加。
 *  - 用户不用等「先全部下完」：点下载马上有数据，进度条马上动。
 *  - 同一个文件再下一次（重试 / 断点续传 / 别人也要）直接从临时文件发，不再访问原网址。
 *  临时文件只放在系统临时目录，用户都走完 / 取消后最多留 1 小时，总量有上限，重启时清空。
 *
 * 用户看到的是本站的同源下载地址（/api/rdl?...），点下载和下载「文件库里的文件」一样：
 * 浏览器拿到的就是本站返回的 attachment，不会跳到 GitHub 等原网址，国内打不开原网址的站点也能下。
 *
 * 安全：
 *  - 地址是服务器签名的（HMAC，绑定账号 + 原网址 + 文件名 + 过期时间），只有 send_download_link 工具能生成，
 *    所以这不是开放代理；还必须带登录 Cookie，且 Cookie 账号要和签名里的账号一致。
 *  - 每一跳重定向都重新校验公网地址、用校验过的 lookup 建连（复用 file-fetch.hop，防内网 / DNS rebinding）。
 *  - 上限：单文件 MAX_BYTES、拉取总时长 30 分钟、上游 30 秒没数据就中止、没人在下了 60 秒后中止拉取。 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const FF = require('./file-fetch');

const TTL_MS = 7 * 24 * 3600 * 1000;       // 卡片里的下载地址 7 天有效
const TOTAL_MS = 30 * 60 * 1000;           // 一次拉取最长 30 分钟
const CACHE_KEEP_MS = 60 * 60 * 1000;      // 拉完的临时文件最多留 1 小时
const CACHE_CAP = 3 * 1024 * 1024 * 1024;  // 临时文件总量上限
const IDLE_ABORT_MS = Math.max(50, Number(process.env.RDL_IDLE_ABORT_MS) || 60 * 1000);   // 没有任何人在下了，多久后中止还没拉完的
const DIR = path.join(os.tmpdir(), 'baili-rdl');
let SECRET = '';
function init(secret) { SECRET = String(secret || ''); }

const { b64u } = require('../core/util');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const sigOf = (owner, url, name, exp) => b64u(crypto.createHmac('sha256', SECRET).update(['rdl', owner, url, name, exp].join('|')).digest());

/** 生成同源下载地址。没有 init 过密钥 / 没有账号时返回 ''（调用方改用别的方式）。 */
function signUrl(owner, url, name) {
  owner = String(owner || '');
  if (!SECRET || !owner || owner === 'anon') return '';
  const exp = String(Date.now() + TTL_MS);
  const n = String(name || 'download').slice(0, 120);
  return '/api/rdl?u=' + b64u(url) + '&n=' + encodeURIComponent(n) + '&e=' + exp + '&s=' + sigOf(owner, url, n, exp);
}

/** 校验请求；通过返回 { url, name }，否则 null。 */
function verify(owner, reqUrl) {
  if (!SECRET || !owner) return null;
  const q = new URL(reqUrl, 'http://x').searchParams;
  const u = q.get('u') || '', n = q.get('n') || '', e = q.get('e') || '', s = q.get('s') || '';
  if (!u || !/^\d+$/.test(e) || Number(e) < Date.now()) return null;
  let url; try { url = unb64u(u); } catch (_) { return null; }
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return null;
  const want = sigOf(String(owner), url, n, e);
  if (want.length !== s.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(s))) return null;
  return { url, name: n || 'download' };
}

const encName = (n) => encodeURIComponent(n).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// ---------- 拉取任务：同一个原网址只拉一次，所有人 / 所有 Range 请求共用 ----------
const jobs = new Map();   // sha1(url) → job
let sweeper = null;

function rmFile(p) { try { fs.unlinkSync(p); } catch (e) { swallow('proxy-dl.unlink', e); } }   // 文件本来就不在（ENOENT）不记，其他错误留痕
function dropJob(job) { if (jobs.get(job.key) === job) jobs.delete(job.key); rmFile(job.path); }
function wake(job) { const w = job.waiters; job.waiters = []; w.forEach((r) => r()); }
function fail(job, err) {
  if (job.done || job.error) return;
  job.error = err instanceof Error ? err : new Error(String(err));
  try { job.ureq && job.ureq.destroy(); } catch (_) { /* 上游已断 */ }
  try { job.ws && job.ws.destroy(); } catch (_) { /* 文件已关 */ }
  wake(job);
  if (job.clients <= 0) dropJob(job);   // 有人在下就让他们读到错误后再清理（见 serve 的 finally）
}

function startSweeper() {
  if (sweeper) return;
  try { fs.mkdirSync(DIR, { recursive: true }); fs.readdirSync(DIR).forEach((f) => rmFile(path.join(DIR, f))); } catch (_) { /* 目录不可用时 start 里会报错 */ }   // 重启后上次留下的临时文件没人认领，清掉
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const job of jobs.values()) {
      if (job.clients > 0) continue;
      if (job.error || (job.done && now - job.last > CACHE_KEEP_MS)) dropJob(job);
    }
  }, 5 * 60 * 1000);
  if (sweeper.unref) sweeper.unref();
}

function evictFor(extra) {   // 总量超上限：先删最久没人用的、已经拉完的
  let sum = 0; for (const j of jobs.values()) sum += j.size || j.written || 0;
  if (sum + extra <= CACHE_CAP) return;
  const idle = [...jobs.values()].filter((j) => j.done && j.clients <= 0).sort((a, b) => a.last - b.last);
  for (const j of idle) { if (sum + extra <= CACHE_CAP) break; sum -= j.size || 0; dropJob(j); }
}

function startJob(key, url, name) {
  startSweeper();
  const job = {
    key, url, name, path: path.join(DIR, key + '.bin'), size: 0, written: 0, done: false, error: null,
    clients: 0, waiters: [], last: Date.now(), ureq: null, ws: null, ready: null, abortTimer: null,
  };
  jobs.set(key, job);
  job.ready = (async () => {
    const { res: ur, req: ureq } = await FF.hop(url, 5);
    job.ureq = ureq;
    const ct = String(ur.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const declared = Number(ur.headers['content-length']) || 0;
    if (declared > FF.MAX_BYTES) { ureq.destroy(); throw new Error('文件 ' + Math.round(declared / 1048576) + 'MB，超过大小上限'); }
    if (ct === 'text/html' && /\.(apk|zip|pdf|epub|exe|7z|rar|mp4|mp3)$/i.test(name)) { ureq.destroy(); throw new Error('原地址返回的是网页，不是文件'); }
    evictFor(declared);
    job.size = declared;
    fs.mkdirSync(DIR, { recursive: true });
    const ws = fs.createWriteStream(job.path);
    job.ws = ws;
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });   // 文件真的建好了，读的人才能打开它
    const total = setTimeout(() => fail(job, new Error('拉取超过 ' + TOTAL_MS / 60000 + ' 分钟，已中止')), TOTAL_MS); if (total.unref) total.unref();
    const tick = setInterval(() => { job.written = ws.bytesWritten; wake(job); }, 100); if (tick.unref) tick.unref();   // 已真正写进文件的字节数；读的人按这个数来读
    const stop = () => { clearTimeout(total); clearInterval(tick); };
    let got = 0;
    ur.on('data', (c) => { got += c.length; if (got > FF.MAX_BYTES) fail(job, new Error('文件超过大小上限，已中止')); });
    ur.on('error', (e) => { stop(); fail(job, e); });
    ur.on('close', () => { if (!ur.complete) { stop(); fail(job, new Error('原网址中断了连接')); } });
    ws.on('error', (e) => { stop(); fail(job, e); });
    ws.on('finish', () => {
      stop();
      if (job.error) return;
      if (declared && ws.bytesWritten < declared) return fail(job, new Error('下载不完整'));
      job.written = ws.bytesWritten; if (!job.size) job.size = job.written;
      job.done = true; wake(job);
    });
    ur.pipe(ws);
  })().catch((e) => { fail(job, e); throw job.error; });
  job.ready.catch(() => { /* 错误由 serve 里 await ready 的人处理；这里只防「未处理的拒绝」 */ });
  return job;
}

const waitFor = (job, ms) => new Promise((resolve) => { job.waiters.push(resolve); const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

/** 把原网址的内容发给 res。支持 Range（断点续传 / 下载管理器）。出错且还没发响应头时回 502。 */
async function stream(req, res, url, name) {
  const key = crypto.createHash('sha1').update(url).digest('hex');
  let job = jobs.get(key);
  if (!job || job.error || (job.done && !fs.existsSync(job.path))) { if (job) dropJob(job); job = startJob(key, url, name); }
  job.clients++; job.last = Date.now();
  if (job.abortTimer) { clearTimeout(job.abortTimer); job.abortTimer = null; }
  let closed = false;
  res.on('close', () => { closed = true; wake(job); });
  let fd = null;
  try {
    try { await job.ready; }
    catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('下载失败：' + String((e && e.message) || e).slice(0, 200));
    }
    const total = job.size;
    let start = 0, end = total ? total - 1 : Infinity, status = 200;
    const rg = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (rg && total && (rg[1] || rg[2])) {
      start = rg[1] ? +rg[1] : Math.max(0, total - +rg[2]);
      end = rg[1] && rg[2] ? Math.min(+rg[2], total - 1) : total - 1;
      if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': 'bytes */' + total }); return res.end(); }
      status = 206;
    }
    const out = {
      'Content-Type': 'application/octet-stream',   // 一律当作下载（不让浏览器内联显示 pdf / html）
      'Content-Disposition': "attachment; filename*=UTF-8''" + encName(name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': total ? 'bytes' : 'none',
    };
    if (total) out['Content-Length'] = String(end - start + 1);   // 有长度浏览器才有进度条
    if (status === 206) out['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
    res.writeHead(status, out);
    if (req.method === 'HEAD') return res.end();

    try { fd = await fs.promises.open(job.path, 'r'); } catch (e) { return res.destroy(); }   // 临时文件被清掉了：断开，浏览器会重试 / 续传
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = start;
    while (!closed && pos <= end) {
      const avail = job.written - pos;
      if (avail <= 0) {
        if (job.error || job.done) break;
        await waitFor(job, 1000);
        continue;
      }
      const n = Math.min(buf.length, avail, end - pos + 1);
      const { bytesRead } = await fd.read(buf, 0, n, pos);
      if (!bytesRead) { await waitFor(job, 100); continue; }
      const ok = res.write(Buffer.from(buf.subarray(0, bytesRead)));   // 拷一份：write 可能还拿着引用，buf 要接着复用
      pos += bytesRead;
      if (!ok) await new Promise((r) => { const f = () => { res.off('drain', f); res.off('close', f); r(); }; res.on('drain', f); res.on('close', f); });
    }
    if (!closed) { if (pos > end || (!total && job.done)) res.end(); else res.destroy(); }
  } finally {
    if (fd) { try { await fd.close(); } catch (_) { /* 已关 */ } }
    job.clients--; job.last = Date.now();
    if (job.clients <= 0) {
      if (job.error) dropJob(job);
      else if (!job.done && !job.abortTimer) {   // 没人在下了、还没拉完：留一会儿（可能是网络闪断后续传），超时就别再浪费流量
        job.abortTimer = setTimeout(() => { if (job.clients <= 0 && !job.done) { fail(job, new Error('没有人在下载，已中止')); dropJob(job); } }, IDLE_ABORT_MS);
        if (job.abortTimer.unref) job.abortTimer.unref();
      }
    }
  }
}

function _reset() { for (const j of [...jobs.values()]) { try { j.ureq && j.ureq.destroy(); } catch (_) { /* 测试清理 */ } dropJob(j); } }

module.exports = { init, signUrl, verify, stream, TTL_MS, _reset, _jobs: jobs };
