// Aegnt 工具函数：联网抓取、币安行情、HTML 验收、计划规整等（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。
const http = require('http');
const https = require('https');
const axios = require('axios');
const dns = require('dns');
const net = require('net');
const { generatedToolList } = require('../core/db-helpers');

// 自主任务规划 + 工具注册表 + Tool Forge + 自动修复。初始工具只是能力起点；不提供未经授权的系统级任意执行。
const BINANCE_FAPI = (process.env.BINANCE_FAPI_URL || 'https://fapi.binance.com').replace(/\/+$/, '');

const AEGNT_DATASETS = new Map();

const AEGNT_SUPPORTED_INTERVALS = ['1m','3m','5m','15m','30m','1h','2h','4h','6h','8h','12h','1d'];

const AEGNT_MAX_TASKS = 100;

const AEGNT_TOOLS = [
  {
    name: 'download_binance_klines', title: '下载币安K线数据',
    description: '按任务指定的周期与时间范围下载 Binance USD-M Futures USDT 永续K线，并计算基础行情特征。',
    file: 'download_binance_klines.js', version: 3,
    capabilities: ['market_data','candles','volatility_scan','volume_analysis','breakout_scan'],
    supportedIntervals: AEGNT_SUPPORTED_INTERVALS, inputs: ['interval','hours','symbols']
  },
  {
    name: 'quick_backtest', title: '快速历史回测',
    description: '读取任务要求的历史数据并进行参数化历史模拟。',
    file: 'quick_backtest.js', version: 3,
    capabilities: ['backtest','historical_simulation'],
    supportedIntervals: AEGNT_SUPPORTED_INTERVALS,
    inputs: ['interval','hours','lookbackBars','volumeMultiplier','stopPct','targetPct','maxHoldBars']
  }
];

function safeAegntToolName(name) {
  const n = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_\-]/g, '_').replace(/_+/g, '_').slice(0, 60);
  if (!n || !/^[a-z][a-z0-9_\-]*$/.test(n)) throw new Error('生成工具名称无效');
  return n;
}

function loadGeneratedAegntTools() {
  // 自造工具存在数据库（运行时为内存视图），项目目录里不放任何生成物
  return generatedToolList().map((meta) => Object.assign({ version: 1, status: 'generated', successCount: 0, failCount: 0, verified: false, lastError: '' }, meta, { generated: true }));
}

function allAegntToolMeta() { return AEGNT_TOOLS.concat(loadGeneratedAegntTools()); }

/**
 * 每个工具名一把互斥锁，串行化"生成/修复/改写同一个工具文件"的操作。
 * 解决：两个任务同时触发同一个工具的 Tool Forge / 自动修复时，写文件互相踩踏的竞态问题。
 * 内置工具（download_binance_klines 等）不会被生成/修复流程改写，用不到锁；只对 generated 工具生效。
 */
const AEGNT_TOOL_LOCKS = new Map();

async function withAegntToolLock(name, fn) {
  const prev = AEGNT_TOOL_LOCKS.get(name) || Promise.resolve();
  let release;
  const gate = new Promise((res) => { release = res; });
  const queued = prev.then(() => gate);
  AEGNT_TOOL_LOCKS.set(name, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (AEGNT_TOOL_LOCKS.get(name) === queued) AEGNT_TOOL_LOCKS.delete(name);
  }
}

function normalizeAegntInterval(value) {
  const raw = String(value || '').trim().toLowerCase();
  const map = {
    '1m':'1m','1分钟':'1m','1分':'1m', '3m':'3m','3分钟':'3m','3分':'3m',
    '5m':'5m','5分钟':'5m','5分':'5m', '15m':'15m','15分钟':'15m','15分':'15m',
    '30m':'30m','30分钟':'30m','30分':'30m', '1h':'1h','1小时':'1h',
    '2h':'2h','2小时':'2h','4h':'4h','4小时':'4h','6h':'6h','6小时':'6h',
    '8h':'8h','8小时':'8h','12h':'12h','12小时':'12h','1d':'1d','1天':'1d','日线':'1d'
  };
  const normalized = map[raw] || raw;
  if (!AEGNT_SUPPORTED_INTERVALS.includes(normalized)) throw new Error(`不支持的K线周期：${value}。可用周期：${AEGNT_SUPPORTED_INTERVALS.join('、')}`);
  return normalized;
}

function aegntIntervalLabel(interval) {
  const map = {'1m':'1分钟','3m':'3分钟','5m':'5分钟','15m':'15分钟','30m':'30分钟','1h':'1小时','2h':'2小时','4h':'4小时','6h':'6小时','8h':'8小时','12h':'12小时','1d':'1天'};
  return map[interval] || interval;
}

/**
 * 真正的沙箱执行层（取代过去"regex 黑名单 + require() 进主进程"的假隔离）。
 *
 * 原理：
 * 1. vm.createContext 建一个全新的 V8 上下文，里面只放我们手动塞进去的白名单全局对象，
 *    完全没有 require/process/global/__dirname/Buffer 等宿主能力。
 * 2. codeGeneration.strings=false 禁止上下文内一切"从字符串生成代码"的路径——
 *    这直接封死了 eval() 和 new Function('...')，包括常见的
 *    `(()=>{}).constructor('return process')()` 这类逃逸手法（它本质就是拿字符串再生成函数）。
 * 3. ctx（binanceGet/webSearch/fetchPublicPage 等）作为普通函数引用传进沙箱——
 *    跨 realm 调用宿主函数是安全的，函数本身在宿主 realm 执行，沙箱代码拿不到它的内部状态。
 * 4. 执行加超时（Promise.race），避免死循环/挂起的生成代码耗死进程。
 *
 * 诚实说明：vm 模块不是 100% 的安全边界（文档本身也提示，配合 Error/Promise 微任务链在个别
 * V8 版本上曾有逃逸报告），比起 isolated-vm 或独立子进程仍弱一档。但相比之前"字符串里没出现
 * require 这几个词就放行"的做法，这是质的提升，且不需要额外装包（当前环境无法联网 npm install）。
 * 如果之后能装包，建议直接换成 isolated-vm 或者"独立子进程 + --no-network + seccomp"。
 */
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message || '执行超时')), ms); });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

/** 安全拉取公开网页文本（仅 HTML/文本，限大小；不做视频/二进制下载） */
/**
 * SSRF 防护：光检查 URL 里的字符串主机名不够——
 * 1) 攻击者可以用一个"看起来正常"的域名，DNS 解析到内网 IP（或者先解析到公网、通过后再切回内网做 rebinding）；
 * 2) 之前用 axios 内置的 maxRedirects 自动跟跳转，跳转目标完全没有再过一遍我们的内网检查。
 * 这里改成：自己实现请求 + 手动跟跳转（每一跳都重新校验），并且把 DNS 解析结果的 IP（而不是原始字符串）
 * 拿去做私网判断，同时把这个已校验过的 lookup 函数交给 http(s).request，
 * 保证"检查的 IP"和"真正连接的 IP"是同一个，堵住 TOCTOU / DNS rebinding。
 */
const { isDisallowedIp } = require('../core/net-guard');   // 内网 / 本机 / 元数据地址判断全站只有一份实现（core/net-guard.js）

function safeDnsLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err);

    // Node 不同版本/不同调用方式下，addresses 可能是
    // [{ address, family }, ...]，也可能出现单个字符串/不完整对象。
    // 之前直接读取 a.address，遇到字符串时会得到 undefined，最终触发：
    // "Invalid IP address: undefined"。
    const rawList = Array.isArray(addresses) ? addresses : [addresses];
    const list = rawList.map((a) => {
      if (typeof a === 'string') return { address: a, family: net.isIP(a) };
      if (a && typeof a === 'object') {
        const address = String(a.address || '').trim();
        const family = Number(a.family) || net.isIP(address);
        return { address, family };
      }
      return { address: '', family: 0 };
    }).filter((a) => a.address && (a.family === 4 || a.family === 6) && net.isIP(a.address));

    if (!list.length) return callback(new Error('DNS 解析失败：未获得有效 IP：' + hostname));

    for (const a of list) {
      if (isDisallowedIp(a.address)) {
        return callback(new Error('目标解析到内网/本机地址，已拒绝：' + a.address));
      }
    }

    // Node 20+ 建连（autoSelectFamily）会以 options.all === true 调用 lookup，
    // 此时 callback 必须收到「数组」；旧写法永远返回单个地址，正是 "Invalid IP address: undefined" 的根因。
    if (options && options.all) return callback(null, list.map((a) => ({ address: a.address, family: a.family })));
    const selected = list[0];
    callback(null, selected.address, selected.family);
  });
}

/** 把网页字节按真实编码解码：先看响应头 charset，再看 <meta charset> / http-equiv，最后试 utf8，utf8 解出一堆乱码就按 gb18030 再解（中文老站常见 GBK / GB2312 / Big5） */
function decodeHtmlBody(buf, headers) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf == null ? '' : String(buf), 'utf8');
  const dec = (cs) => { try { return new TextDecoder(cs, { fatal: false }).decode(buf); } catch (_) { return null; } };
  const norm = (c) => { c = String(c || '').trim().toLowerCase().replace(/['"]/g, ''); return /^(gb2312|gbk|gb_2312-80|x-gbk|cp936|gb18030)$/.test(c) ? 'gb18030' : c; };
  const ct = String((headers && (headers['content-type'] || headers['Content-Type'])) || '');
  let cs = (/charset\s*=\s*([^;\s]+)/i.exec(ct) || [])[1];
  if (!cs) {
    const head = buf.slice(0, 4096).toString('latin1');
    cs = (/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head) || [])[1];
  }
  cs = norm(cs);
  if (cs && cs !== 'utf-8' && cs !== 'utf8') { const t = dec(cs); if (t != null) return t; }
  const u = buf.toString('utf8');
  if (!cs && (u.match(/\uFFFD/g) || []).length > 3) { const g = dec('gb18030'); if (g != null && (g.match(/\uFFFD/g) || []).length < (u.match(/\uFFFD/g) || []).length) return g; }
  return u;
}

function fetchOneHop(urlString, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlString); } catch (_) { return reject(new Error('URL 无效')); }
    if (!/^https?:$/i.test(u.protocol)) return reject(new Error('只允许 http/https'));
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return reject(new Error('不允许访问内网或本机地址'));
    }
    // IP 字面量不会经过 dns.lookup（lookup 钩子不会被调用），必须在这里直接判断
    if (net.isIP(host) && isDisallowedIp(host)) {
      return reject(new Error('目标是内网/本机/元数据地址，已拒绝：' + host));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', timeout: timeoutMs,
      lookup: safeDnsLookup, // 保证真正建立连接用的 IP 就是被校验过的那一个
      headers: {
        'User-Agent': 'Baili-Aegnt/1.0 (+public-page-analyzer)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5'
      }
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return resolve({ redirect: new URL(res.headers.location, u).toString() });
      }
      if (status < 200 || status >= 400) { res.resume(); return reject(new Error('HTTP ' + status)); }
      const chunks = []; let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > maxBytes) { req.destroy(new Error('响应过大，已中止')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status, headers: res.headers, body: decodeHtmlBody(Buffer.concat(chunks), res.headers), finalUrl: u.toString() }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

function blockedErr(msg) { return Object.assign(new Error(msg), { blocked: true }); }
/** 发请求前校验：协议、主机名、IP 字面量、DNS 解析结果全部必须是公网地址。每一跳重定向都要调用。 */
async function assertPublicUrl(urlString) {
  let u;
  try { u = new URL(urlString); } catch (_) { throw blockedErr('URL 无效'); }
  if (!/^https?:$/i.test(u.protocol)) throw blockedErr('只允许 http/https');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw blockedErr('不允许访问内网或本机地址');
  }
  if (net.isIP(host)) {
    if (isDisallowedIp(host)) throw blockedErr('目标是内网/本机/元数据地址，已拒绝：' + host);
    return u;
  }
  let addrs;
  try { addrs = await dns.promises.lookup(host, { all: true, verbatim: true }); }
  catch (_) { return u; }   // 解析失败交给后面的请求/备用通道处理（保留原有 www 互换逻辑）
  if (!addrs.length || addrs.some((a) => isDisallowedIp(a.address))) {
    throw blockedErr('目标解析到内网/本机地址，已拒绝：' + host);
  }
  return u;
}

async function fetchPublicTextPage(rawUrl) {
  let current = String(rawUrl || '').trim();
  try { new URL(current); } catch (_) { throw new Error('URL 无效'); }
  const proxy = axiosProxyConf();
  if (proxy.proxy) {
    // 走代理时：每一跳都先做公网地址检查，不再让 axios 自动跟随重定向（原实现没有任何检查）
    let pCur = current, pHops = 0;
    try {
      while (true) {
        await assertPublicUrl(pCur);
        const r = await axios.get(pCur, {
          timeout: 20000,
          maxRedirects: 0,
          maxContentLength: 1.5 * 1024 * 1024,
          headers: { 'User-Agent': 'Baili-Aegnt/1.0 (+public-page-analyzer)', 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5' },
          ...proxy,
          validateStatus: (n) => n >= 200 && n < 400,
          responseType: 'arraybuffer',   // 先拿原始字节，再按网页真实编码解码（GBK 老站不再乱码）
        });
        if (r.status >= 300 && r.headers && r.headers.location) {
          if (++pHops > 5) throw new Error('跳转次数过多');
          pCur = new URL(r.headers.location, pCur).toString();
          continue;
        }
        return parseFetchedPage(pCur, r.status, r.headers || {}, decodeHtmlBody(Buffer.from(r.data), r.headers || {}));
      }
    } catch (e) {
      if (e && e.blocked) throw e;
      // 代理失败再走直连 + 备用通道
    }
  }
  let hop, redirects = 0, wwwSwapped = false;
  while (true) {
    await assertPublicUrl(current);   // 每一跳都校验（含 www 互换后的地址）；被拒绝的地址不会进入备用通道
    try {
      hop = await fetchOneHop(current, { maxBytes: 1.5 * 1024 * 1024, timeoutMs: 20000 });
    } catch (e) {
      if (!wwwSwapped && /ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS 解析失败/i.test(e.message || '')) {
        wwwSwapped = true;
        try {
          const swapped = new URL(current);
          swapped.hostname = swapped.hostname.startsWith('www.') ? swapped.hostname.slice(4) : 'www.' + swapped.hostname;
          current = swapped.toString();
          continue;
        } catch (_) { /* fall through */ }
      }
      // 备用通道：r.jina.ai 把网页转成可读文本（国内/目标站拦爬虫时常用）
      if (process.env.BAILI_JINA_FALLBACK === '1' && !/r\.jina\.ai/i.test(current)) {   // 默认关：不把目标 URL 交给第三方抓取
        try {
          const jinaUrl = 'https://r.jina.ai/' + current;
          const via = await fetchOneHop(jinaUrl, { maxBytes: 1.5 * 1024 * 1024, timeoutMs: 25000 });
          if (!via.redirect) {
            const parsed = parseFetchedPage(current, via.status, via.headers, via.body);
            parsed.note = (parsed.note ? parsed.note + '；' : '') + '经备用通道抓取';
            return parsed;
          }
        } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-helpers 辅助操作失败不影响主流程 */ }
      }
      throw e;
    }
    if (hop.redirect) {
      if (++redirects > 5) throw new Error('跳转次数过多');
      current = hop.redirect;
      continue;
    }
    break;
  }
  return parseFetchedPage(hop.finalUrl, hop.status, hop.headers, hop.body);
}

function parseFetchedPage(finalUrl, status, headers, body) {
  const u = new URL(finalUrl);
  const ct = String((headers && (headers['content-type'] || headers['Content-Type'])) || '').toLowerCase();
  if (ct && /video\/|audio\/|image\/(?!svg)|application\/(zip|pdf|octet-stream)/i.test(ct)) {
    throw new Error('不支持拉取该内容类型：' + ct + '（仅支持公开网页文本/HTML 分析）');
  }
  let text = String(body == null ? '' : body);
  if (text.length > 400000) text = text.slice(0, 400000);
  const titleM = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descM = text.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || text.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const ogTitle = text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
  const ogDesc = text.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i);
  const strip = text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    url: u.toString(),
    status: status,
    contentType: ct,
    title: String((titleM && titleM[1]) || (ogTitle && ogTitle[1]) || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    description: String((descM && descM[1]) || (ogDesc && ogDesc[1]) || '').replace(/\s+/g, ' ').trim().slice(0, 800),
    textSample: strip.slice(0, 12000),
    htmlSample: text.slice(0, 20000),
    bytes: Buffer.byteLength(text, 'utf8'),
    note: /<div id=["']root["']|id=["']app["']|__NEXT_DATA__|window\.__/i.test(text)
      ? '页面可能是前端动态渲染（SPA），静态 HTML 信息有限'
      : ''
  };
}

const AEGNT_CODE_HOST_METHODS = ['binanceGet', 'webSearch', 'fetchPublicPage', 'klines', 'klineSymbols', 'sleep'];

/** 把智能体的执行记录整理成前端能显示的 results：带上工具真实返回（result）或报错（error），去掉 final_answer 这种空卡片 */
function aegntResultsForClient(steps) {
  return (steps || []).filter((s) => s.tool !== 'final_answer').map((s) => {
    const r = { tool: s.tool, ok: !!s.ok, args: s.args };
    const raw = String(s.preview || '');
    if (!s.ok) { r.error = raw.replace(/^工具执行失败：/, '').slice(0, 800) || '执行失败'; return r; }
    try {
      const v = JSON.parse(raw);
      r.result = (v && typeof v === 'object' && !Array.isArray(v)) ? v : { data: v };
    } catch (_) {
      r.result = { text: raw };
    }
    return r;
  });
}

function aegntHeaders() { return { 'User-Agent': 'Baili-Aegnt/1.0' }; }

// 币安请求高可用：多域名轮询 + 自动重试 + 代理支持（国内服务器直连 fapi.binance.com 基本必挂）
const BINANCE_FAPI_HOSTS = (process.env.BINANCE_FAPI_URLS || process.env.BINANCE_FAPI_URL || 'https://fapi.binance.com').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

function axiosProxyConf() {
  // 支持 HTTP_PROXY / HTTPS_PROXY 环境变量（如走自己的 VPN 节点：HTTPS_PROXY=http://127.0.0.1:7890）
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!p) return {};
  try { const u = new URL(p); return { proxy: { protocol: u.protocol.replace(':', ''), host: u.hostname, port: Number(u.port) || 7890 } }; }
  catch (_) { return {}; }
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length); let next = 0;
  async function worker() { while (true) { const i = next++; if (i >= list.length) return; try { out[i] = await fn(list[i], i); } catch (e) { out[i] = { symbol: list[i], error: e.message }; } } }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker)); return out;
}

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function pct(a, b) { return b ? (a / b - 1) * 100 : 0; }

function avg(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }

function median(a) { if (!a.length) return 0; const b = [...a].sort((x,y)=>x-y); const m = Math.floor(b.length/2); return b.length%2 ? b[m] : (b[m-1]+b[m])/2; }

function klineRows(raw) { return (Array.isArray(raw) ? raw : []).map(k => ({ t:num(k[0]), o:num(k[1]), h:num(k[2]), l:num(k[3]), c:num(k[4]), v:num(k[5]), q:num(k[7]), n:num(k[8]) })); }

function summarizeKlines(symbol, rows, interval='15m') {
  if (!rows.length) return null;
  const labels={'1m':'1分钟','3m':'3分钟','5m':'5分钟','15m':'15分钟','30m':'30分钟','1h':'1小时','2h':'2小时','4h':'4小时','6h':'6小时','8h':'8小时','12h':'12小时','1d':'1天'};
  const first=rows[0],last=rows[rows.length-1],changes=[],ranges=[],vols=rows.map(x=>x.v);
  let maxUp=-Infinity,maxDown=Infinity,maxVolRatio=0,breakoutUp=0,breakoutDown=0;
  for(let i=1;i<rows.length;i++){
    const ch=pct(rows[i].c,rows[i-1].c);changes.push(ch);ranges.push(rows[i-1].c?(rows[i].h-rows[i].l)/rows[i-1].c*100:0);maxUp=Math.max(maxUp,ch);maxDown=Math.min(maxDown,ch);
    const base=avg(vols.slice(Math.max(0,i-20),i)),vr=base?rows[i].v/base:0;maxVolRatio=Math.max(maxVolRatio,vr);
    const highs=rows.slice(Math.max(0,i-20),i).map(x=>x.h),lows=rows.slice(Math.max(0,i-20),i).map(x=>x.l);
    if(highs.length&&rows[i].c>Math.max(...highs))breakoutUp++;if(lows.length&&rows[i].c<Math.min(...lows))breakoutDown++;
  }
  const abs=changes.map(Math.abs),volBase=avg(vols.slice(0,Math.max(1,Math.min(20,vols.length)))),ret=+pct(last.c,first.o).toFixed(4);
  const maxBar=+maxUp.toFixed(4),minBar=+maxDown.toFixed(4),maxAbsBar=+Math.max(Math.abs(maxUp),Math.abs(maxDown)).toFixed(4);
  return {symbol,bars:rows.length,interval,intervalLabel:labels[interval]||interval,returnPeriod:ret,maxBar,minBar,maxAbsBar,volatilityBar:+median(abs).toFixed(4),rangeMedian:+median(ranges).toFixed(4),volumeRatio:+(maxVolRatio||(volBase?last.v/volBase:0)).toFixed(2),volumeLastRatio:+(volBase?last.v/volBase:0).toFixed(2),breakoutUp,breakoutDown,firstTime:first.t,lastTime:last.t};
}

function aegntRequirements(prompt) {
  const text=String(prompt||''); const req=[];
  // 只用真正“只有加密货币/币安语境”才会出现的强信号词。
  // 「行情/涨跌/周期/分钟/小时/日线/波动」这类词股票、大盘、期货也通用，
  // 之前把它们也算作触发词，会让非加密货币任务被误判成需要币安K线能力，
  // 进而绕开下面第1781行左右的 specializedWrong 安全检查，选错/生成错工具。
  if (/k线|币安|binance|交易对|永续|usdt|合约|加密货币|数字货币/i.test(text)) req.push('market_data','candles');
  if (/回测|历史模拟|策略表现|胜率|收益|止损|止盈/i.test(text)) req.push('backtest');
  if (/成交量|量比|放量/i.test(text)) req.push('volume_analysis');
  if (/爆涨|暴涨|爆跌|暴跌|异常|极端/i.test(text)) req.push('volatility_scan');
  if (/突破|上轨|下轨/i.test(text)) req.push('breakout_scan');
  if (isHtmlContentTask(text)) req.push('html_content','interactive_page');
  if (isUrlAnalyzeTask(text)) req.push('url_fetch','page_analysis');
  // 「自定义信号/组合条件」识别：内置工具只提供两套固定口径
  // （下载K线+统计特征 / 突破放量回测），一旦任务里出现"具体数值门槛 + 自定义信号描述"
  // （比如"3倍均值且未创新高""信号出现后2小时平均涨跌幅"这种自定义定义），
  // 说明这不是内置工具能直接套用的，必须走 Tool Forge 现场写一个新工具，
  // 而不是因为关键词（成交量/异常/突破）跟内置工具的能力标签"看起来对上了"就偷懒复用。
  if (hasCustomQuantLogicSignal(text)) req.push('custom_signal_logic');
  return [...new Set(req)];
}

/** 判断任务是否要求一套内置工具口径覆盖不了的"自定义组合条件"，而不是通用的行情/回测描述。 */
function hasCustomQuantLogicSignal(text) {
  const t = String(text || '');
  const hasThreshold = /\d+(\.\d+)?\s*(倍|x倍|X倍|%)/i.test(t);
  const hasCustomWords = /未创新高|未新高|滞涨|信号出现|信号次数|统计.{0,6}次|命中\d|事件后|随后\d+\s*(根|小时|分钟)|平均涨跌幅|持有\d+\s*(根|小时|分钟)/i.test(t);
  return hasThreshold && hasCustomWords;
}

function toolSupportsRequirements(tool, requirements, taskSpec) {
  const caps=new Set(tool.capabilities||[]);
  const capOk=(requirements||[]).every((r)=>r==='backtest' ? (caps.has('backtest')||caps.has('historical_simulation')) : caps.has(r));
  const intOk=!taskSpec||!taskSpec.interval||!(tool.supportedIntervals||[]).length||tool.supportedIntervals.includes(taskSpec.interval);
  return capOk && intOk && tool.status==='ready';
}

/* ========== 神级 Agent：任务分类 + 直接产物生成 + 质量校验 + 失败重试 ==========
 * 大厂常见模式：Router → Specialist path → Verifier → Retry，而不是永远依赖「通用工具壳」。
 * 对「做 HTML 游戏/页面」这类创造性任务，直接由编排层调用模型写出完整单文件，再做硬性验收。
 */
function isHtmlContentTask(prompt) {
  const t = String(prompt || '');
  return /html|网页|页面|单文件|canvas|五子棋|围棋|象棋|贪吃蛇|跑酷|游戏|小游戏|打砖块|俄罗斯方块|2048|扫雷|消消乐|飞机大战|坦克大战|贪吃|翻牌|连连看|弹球|flappy|gomoku|parkour|runner|snake|tetris|计算器页面|交互页面|可视化页面|落地页|h5/i.test(t)
    && !/k线|币安|binance|回测|交易对|永续/i.test(t);
}

/**
 * HTML 内容任务里，是否点名了某个"可查证的外部实体"，并且要看的是价格/行情这类
 * 一旦编造就会看着很像真的、又完全没法验证的数字。
 * 之前的坑：direct_html_artifact 只是个纯前端页面生成器，没有联网能力，
 * 任务一旦命中 isHtmlContentTask 就直接走这条管道生成页面——
 * 遇到"贵州茅台股价可视化"这种任务，模型会很自然地"编"一组看起来合理的价格数字填进页面，
 * 而不会告诉你这是假的。这里加一步：识别到这类任务，先尝试联网核实，核实不到就必须让页面自己说清楚。
 */
function htmlTaskNeedsExternalData(prompt) {
  const t = String(prompt || '');
  if (!isHtmlContentTask(t)) return false;
  const hasEntity = /\d{5,6}(\.SH|\.SZ|\.sh|\.sz)?|股票|股价|A股|港股|美股|基金净值|指数|汇率|金价|油价|天气|气温|比分|赛果|排行榜|榜单/.test(t);
  const wantsLiveNumbers = /价格|行情|走势|K线|涨跌|收盘|开盘|成交量|温度|天气|比分|汇率|净值|排名|实时|最新/.test(t);
  return hasEntity && wantsLiveNumbers;
}

function guessHtmlFilename(prompt) {
  const t = String(prompt || '');
  if (/五子棋|gomoku/i.test(t)) return 'gomoku.html';
  if (/跑酷|parkour|重力反转/i.test(t)) return 'parkour.html';
  if (/贪吃蛇|snake/i.test(t)) return 'snake.html';
  if (/俄罗斯方块|tetris/i.test(t)) return 'tetris.html';
  if (/2048/i.test(t)) return '2048.html';
  if (/扫雷/i.test(t)) return 'minesweeper.html';
  if (/计算器/i.test(t)) return 'calculator.html';
  if (/打砖块/i.test(t)) return 'breakout.html';
  return 'interactive_page.html';
}

function extractHtmlFromModel(text) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:html|HTML)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  // 去掉模型偶尔加的解释前缀
  const doc = s.search(/<!DOCTYPE\s+html|<html[\s>]/i);
  if (doc > 0) s = s.slice(doc);
  // 有时只有片段，包一层
  if (!/<\/html>/i.test(s) && /<canvas|<script|requestAnimationFrame/i.test(s)) {
    s = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Game</title><style>html,body{margin:0;height:100%;overflow:hidden;background:#111;color:#eee;font-family:system-ui,sans-serif}</style></head><body>${s}</body></html>`;
  }
  return s.trim();
}

function isWeakGenericHtmlTool(name) {
  return /generate_.*html|interactive_html|html_page|page_generator|generic_html/i.test(String(name || ''));
}

function isWeakVideoFetchTool(name) {
  return /fetch_video|video_page|video_download|url_scrap|scrape_video/i.test(String(name || ''));
}

function extractUrlsFromPrompt(prompt) {
  const raw = String(prompt || '').match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
  const out = [];
  for (const item of raw) {
    // 截掉 URL 后粘连的中文（如 https://a.com/分析这个网站）
    const cut = item.search(/[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F]/);
    let s = (cut >= 0 ? item.slice(0, cut) : item).replace(/[.,;:!?，。；：！？)\]}>]+$/g, '');
    try {
      const u = new URL(s);
      if (!/^https?:$/i.test(u.protocol)) continue;
      out.push(u.toString());
    } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-helpers 辅助操作失败不影响主流程 */ }
  }
  return [...new Set(out)].slice(0, 3);
}

function isUrlAnalyzeTask(prompt) {
  const t = String(prompt || '');
  const urls = extractUrlsFromPrompt(t);
  if (!urls.length) return false;
  // 明确要下载视频的仍不走此管道
  if (/下载视频|下载这个视频|保存视频|抓视频/i.test(t) && /video\/view|\\.mp4|m3u8/i.test(t)) return false;
  // 有链接 + 分析/访问/看看/这是什么站 → 走公开页分析
  if (/分析|访问|打开|看看|这是什么|什么网站|什么站|网站|主页|链接|网址/i.test(t)) return true;
  // 任务几乎只有一个 URL
  if (urls.length && t.replace(urls[0], '').trim().length < 8) return true;
  return urls.some((u) => /baili\.bond/i.test(u));
}

function parseJsonObject(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : raw;
  try { return JSON.parse(candidate); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-helpers 辅助操作失败不影响主流程 */ }
  const m = candidate.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-helpers 辅助操作失败不影响主流程 */ } }
  return null;
}

function normalizeAegntPlan(plan, taskSpec, audit) {
  const valid=new Set(audit.filter(x=>x.status==='ready').map(x=>x.name));
  valid.add('direct_html_artifact'); // 内置编排能力，不在文件工具库里
  valid.add('direct_url_analyze');
  const steps=Array.isArray(plan&&plan.steps)?plan.steps:[]; const out=[];
  for(const step of steps.slice(0,6)){
    if(!step) continue;
    // 过滤历史上常见的「通用 HTML 壳」与「视频页抓取空壳」工具
    if (isWeakGenericHtmlTool(step.tool) || isWeakVideoFetchTool(step.tool)) continue;
    if(!valid.has(step.tool)) continue;
    const args=Object.assign({},step.args||{});
    try{args.interval=normalizeAegntInterval(args.interval||taskSpec.interval);}catch(_){args.interval=taskSpec.interval;}
    args.hours=Math.max(0.25,Math.min(24*365,Number(args.hours||taskSpec.hours||24)));
    out.push({tool:step.tool,reason:String(step.reason||''),args});
  }
  return {mode: plan&&plan.mode==='answer'?'answer':'execute', requirements:Array.isArray(plan&&plan.requirements)?[...new Set(plan.requirements.map(String))]:[],steps:out,summary:String(plan&&plan.summary||''),directHtml:!!(plan&&plan.directHtml),directUrl:!!(plan&&plan.directUrl)};
}

function aegntMissingCapabilities(requirements,audit){
  const ready=audit.filter(x=>x.status==='ready');
  return (requirements||[]).filter((r)=>!ready.some((t)=>{const c=new Set(t.capabilities||[]);return r==='backtest'?(c.has('backtest')||c.has('historical_simulation')):c.has(r);}));
}

function deterministicSummary(compact) {
  return 'Aegnt 已完成工具执行，以下是结果摘要（结论生成失败，展示原始数据）：\n\n' + compact;
}

function looksLikeRawJson(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  return (t[0] === '[' || t[0] === '{') ;
}

const AEGNT_STOP = new Map(); // taskId → 请求暂停的时间

const AEGNT_ACTIVE = new Set(); // 本进程里真正在跑的 taskId；记录是 running 但不在这里 = 服务器重启/崩溃把它杀了

function aegntFixStale(t) {
  if (t && t.status === 'running' && !AEGNT_ACTIVE.has(t.id)) {
    return Object.assign({}, t, { status: 'failed', finishedAt: t.finishedAt || Date.now(), final: (t.final && t.final !== '智能体执行中…' ? t.final + '\n\n' : '') + '【任务被中断：服务器重启或进程退出，这一步没有跑完。已完成的步骤都保留在日志里，再说一句即可接着做。】' });
  }
  return t;
}

module.exports = {
  BINANCE_FAPI,
  AEGNT_DATASETS,
  AEGNT_SUPPORTED_INTERVALS,
  AEGNT_MAX_TASKS,
  AEGNT_TOOLS,
  safeAegntToolName,
  loadGeneratedAegntTools,
  allAegntToolMeta,
  AEGNT_TOOL_LOCKS,
  withAegntToolLock,
  normalizeAegntInterval,
  aegntIntervalLabel,
  withTimeout,
  isDisallowedIp,
  safeDnsLookup,
  assertPublicUrl,
  fetchOneHop,
  fetchPublicTextPage,
  parseFetchedPage,
  AEGNT_CODE_HOST_METHODS,
  aegntResultsForClient,
  aegntHeaders,
  BINANCE_FAPI_HOSTS,
  axiosProxyConf,
  mapLimit,
  num,
  pct,
  avg,
  median,
  klineRows,
  summarizeKlines,
  aegntRequirements,
  hasCustomQuantLogicSignal,
  toolSupportsRequirements,
  isHtmlContentTask,
  htmlTaskNeedsExternalData,
  guessHtmlFilename,
  extractHtmlFromModel,
  isWeakGenericHtmlTool,
  isWeakVideoFetchTool,
  extractUrlsFromPrompt,
  isUrlAnalyzeTask,
  parseJsonObject,
  normalizeAegntPlan,
  aegntMissingCapabilities,
  deterministicSummary,
  looksLikeRawJson,
  AEGNT_STOP,
  AEGNT_ACTIVE,
  aegntFixStale,
};
