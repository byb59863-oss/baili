/* 对话档案（convmem）：一段对话里发生过的一切，原样存在服务器磁盘上，模型可以按需翻阅。
 *
 * 为什么要有它：
 *   以前每一轮的上文只有前端回传的「最近 40 条消息」，而且助手那一侧只剩最终回复的文字。
 *   工具每一步的完整返回、截图、上传的文件内容、生成的网页 / 图片，一轮结束就没了；
 *   用户中途点「停止」或追问时，被打断那一轮做完的事更是整个丢失 —— 模型只好从头再做一遍。
 *
 * 现在：
 *   - 每一轮（用户消息 → 每一步工具调用及完整返回 → 最终回复）追加写入 DATA_DIR/convmem/<账号>/<对话>/ledger.jsonl，
 *     每一步执行完立刻落盘，所以被打断 / 出错 / 服务重启的那一轮，已经做完的部分也在。
 *   - 上传的附件、生成的文件、浏览器截图存进同目录 files/，按文件名可读。
 *   - 每一轮开始时，把「档案目录」（几行摘要）放进系统提示；细节让模型用 recall_conversation 工具按需读取。
 *
 * 安全：按账号哈希分目录；对话编号只允许 [A-Za-z0-9_-]；文件名一律净化，不会跳出对话目录；
 *       只读 / 只写 convmem 目录，模型拿不到任何服务器路径。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const fsp = require('fs').promises; // [P0] 异步化改造：引入 fs.promises 用于异步IO
const path = require('path');
const crypto = require('crypto');

let ROOT = '';
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_OBS = 60000;            // 单步工具返回最多存多少字
const MAX_ARGS = 8000;            // 单步参数最多存多少字
const MAX_USER = 40000;           // 用户消息最多存多少字
const MAX_FINAL = 30000;          // 最终回复最多存多少字
const MAX_FILE_BYTES = 30 * 1024 * 1024;  // 单个文件（与手动上传上限一致；以前 6MB，超过的文件连存都不存）
const MAX_CONV_BYTES = 400 * 1024 * 1024; // 单个对话目录：超过后只停止存文件本体，文字档案（每一步的返回、回复）照常记（以前 80MB 后连文字都被压到 4000 字）
const KEEP_DAYS = 45;             // 超过这么多天没动的对话档案自动清理
const READ_PAGE = 12000;          // recall 一次最多返回多少字

// [P0] 异步化改造：init 改为 async，使用 fsp.mkdir 替代 fs.mkdirSync
let _initPromise = null;
// init 对外保证：多次调用只初始化一次，后来的调用者拿到同一个 promise（能等到 mkdir 真正完成）
function init(dataDir) {
  if (!_initPromise) _initPromise = _init(dataDir);
  return _initPromise;
}
async function _init(dataDir) {
  if (ROOT) return;
  try {
    ROOT = path.join(dataDir || require('../core/datadir').DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'convmem');
    await fsp.mkdir(ROOT, { recursive: true }); // [P0] 异步化改造：避免阻塞事件循环
    setTimeout(() => { gc().catch((e) => { console.error('[convmem] gc error:', String((e && e.message) || e).slice(0, 100)); }); }, 60 * 1000).unref();
    setInterval(() => { gc().catch((e) => { console.error('[convmem] gc error:', String((e && e.message) || e).slice(0, 100)); }); }, 12 * 3600 * 1000).unref();
  } catch (e) { console.warn('[convmem] 初始化失败，对话档案停用：' + String((e && e.message) || e).slice(0, 100)); ROOT = ''; }
}

const ownerDir = (owner) => path.join(ROOT, crypto.createHash('sha1').update(String(owner || '')).digest('hex').slice(0, 16));
const okKey = (k) => typeof k === 'string' && KEY_RE.test(k);
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…（已截断，原文 ' + s.length + ' 字）' : s; };
const one = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
function safeName(name, fallback) {
  let s = String(name || '').replace(/[\\/:*?"<>|\r\n\t\0]/g, '_').replace(/^\.+/, '').trim().slice(0, 80);
  return s || fallback || 'file';
}

// [P0] 异步化改造：dirSize 改为 async，使用 fsp.readdir + fsp.stat
async function dirSize(dir) {
  let n = 0;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true }); // [P0] 异步化改造：避免阻塞事件循环
    for (const f of entries) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { n += await dirSize(p); }
      else { try { const st = await fsp.stat(p); n += st.size; } catch (_) { /* [P0] 故意忽略：单个文件stat失败不影响总量计算 */ } }
    }
  } catch (_) { /* [P0] 故意忽略：目录不可读时返回0，不影响容量检查逻辑 */ }
  return n;
}

// [P0] 异步化改造：rmrf 改为 async
async function rmrf(p) {
  try { await fsp.rm(p, { recursive: true, force: true }); } // [P0] 异步化改造：避免阻塞事件循环
  catch (_) { /* [P0] 故意忽略：清理失败不影响主流程 */ }
}

// [P0] 异步化改造：gc 改为 async
async function gc() {
  if (!ROOT) return;
  const now = Date.now();
  let owners;
  try { owners = await fsp.readdir(ROOT); } // [P0] 异步化改造：避免阻塞事件循环
  catch (_) { return; }
  for (const o of owners) {
    const od = path.join(ROOT, o);
    let st; try { st = await fsp.stat(od); } catch (_) { continue; } // [P0] 异步化改造
    if (!st.isDirectory()) continue;
    let convs;
    try { convs = await fsp.readdir(od); } catch (_) { continue; } // [P0] 异步化改造
    for (const c of convs) {
      const cd = path.join(od, c);
      try {
        const cst = await fsp.stat(cd); // [P0] 异步化改造：避免阻塞事件循环
        if (now - cst.mtimeMs > KEEP_DAYS * 86400e3) await rmrf(cd);
      } catch (_) { /* [P0] 故意忽略：单个对话清理失败不影响其他对话 */ }
    }
  }
}

/** 解析本次请求的对话编号。前端先用临时编号 convKey，对话存到服务器拿到正式 convId 以后两个都会带：把临时档案并入正式编号。 */
// [P0] 异步化改造：resolveKey 改为 async
async function resolveKey(owner, convId, convKey) {
  if (!ROOT || !owner) return '';
  const real = okKey(convId) ? convId : '', tmp = okKey(convKey) ? convKey : '';
  if (real && tmp && real !== tmp) {
    try {
      const a = path.join(ownerDir(owner), tmp), b = path.join(ownerDir(owner), real);
      let aExists;
      try { await fsp.access(a); aExists = true; } catch (_) { aExists = false; } // [P0] 异步化改造
      if (aExists) {
        let bExists;
        try { await fsp.access(b); bExists = true; } catch (_) { bExists = false; } // [P0] 异步化改造
        if (!bExists) {
          await fsp.rename(a, b); // [P0] 异步化改造：避免阻塞事件循环
        } else {
          // 两边都有：把临时的追加到正式的后面（极少见：同一对话中途换了编号）
          try {
            const content = await fsp.readFile(path.join(a, 'ledger.jsonl')); // [P0] 异步化改造
            await fsp.appendFile(path.join(b, 'ledger.jsonl'), content); // [P0] 异步化改造
          } catch (__e) { /* [P0] 故意忽略：合并失败不阻塞，正式档案仍可用 */ swallow('convmem.appendFile', __e, { level: 'error' }); }
          try {
            const files = await fsp.readdir(path.join(a, 'files')); // [P0] 异步化改造
            for (const f of files) {
              try { await fsp.rename(path.join(a, 'files', f), path.join(b, 'files', f)); } // [P0] 异步化改造
              catch (__e) { /* [P0] 故意忽略：单个文件迁移失败不影响整体 */ swallow('convmem.rename', __e, { level: 'error' }); }
            }
          } catch (__e) { /* [P0] 故意忽略：files目录不存在时跳过 */ swallow('convmem.rename', __e, { level: 'error' }); }
          await rmrf(a);
        }
      }
    } catch (e) { console.warn('[convmem] 合并临时档案失败：' + String((e && e.message) || e).slice(0, 80)); }
  }
  return real || tmp;
}

class Conv {
  constructor(owner, key) {
    this.dir = path.join(ownerDir(owner), key);
    this.fdir = path.join(this.dir, 'files');
    this.ledger = path.join(this.dir, 'ledger.jsonl');
    // [P0] 异步化改造：构造函数中不再同步创建目录，改由 _ensureDir 懒初始化
    this._dirReady = false;
    this._dirPromise = null;
    this._recs = null;      // 读缓存：写入时同步更新
    this._over = false;     // 超过容量后不再存大块内容
    this._writeQueue = Promise.resolve(); // [P0] 异步化改造：写入串行队列，保证顺序
  }

  // [P0] 异步化改造：确保目录存在（懒初始化，只执行一次）
  async _ensureDir() {
    if (this._dirReady) return;
    if (!this._dirPromise) {
      this._dirPromise = fsp.mkdir(this.fdir, { recursive: true }).then(() => { this._dirReady = true; }); // [P0] 异步化改造
    }
    await this._dirPromise;
  }

  // [P0] 异步化改造：_load 改为 async
  async _load() {
    if (this._recs) return this._recs;
    const out = [];
    try {
      const data = await fsp.readFile(this.ledger, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      for (const ln of data.split('\n')) {
        if (!ln) continue;
        try { out.push(JSON.parse(ln)); } catch (_) { /* [P0] 故意忽略：单行JSON损坏跳过，不影响其他记录 */ }
      }
    } catch (_) { /* [P0] 故意忽略：ledger文件不存在时返回空数组，新对话正常 */ }
    return (this._recs = out);
  }

  // [P0] 异步化改造：_add 改为 async，使用写入队列保证顺序
  async _add(rec) {
    rec.t = rec.t || Date.now();
    await this._ensureDir(); // [P0] 异步化改造：确保目录存在
    // [P0] 异步化改造：通过写入队列串行化，避免并发appendFile导致数据交错
    this._writeQueue = this._writeQueue.then(async () => {
      try {
        await fsp.appendFile(this.ledger, JSON.stringify(rec) + '\n'); // [P0] 异步化改造：避免阻塞事件循环
      } catch (e) {
        console.error('[convmem] 写入失败：' + String((e && e.message) || e).slice(0, 80));
      }
      try {
        await fsp.utimes(this.dir, new Date(), new Date()); // [P0] 异步化改造：避免阻塞事件循环
      } catch (_) { /* [P0] 故意忽略：更新时间戳失败不影响数据完整性 */ }
    });
    await this._writeQueue;
    // 内存缓存同步更新（_load 可能还没被调用过，此时 _recs 为 null）
    if (this._recs) this._recs.push(rec);
    return rec;
  }

  // [P0] 异步化改造：_turns 改为 async（因为依赖 _load）
  async _turns() {
    const records = await this._load(); // [P0] 异步化改造
    const map = new Map();
    for (const r of records) {
      if (r.k === 'turn') map.set(r.n, { n: r.n, t: r.t, user: r.user || '', uploads: r.uploads || [], steps: [], files: [], status: 'running', final: '', endAt: 0 });
      else if (r.k === 'step' && map.has(r.n)) map.get(r.n).steps.push(r);
      else if (r.k === 'file' && map.has(r.n)) map.get(r.n).files.push(r);
      else if (r.k === 'end' && map.has(r.n)) { const T = map.get(r.n); T.status = r.status || 'done'; T.final = r.final || ''; T.endAt = r.t; }
    }
    return [...map.values()].sort((a, b) => a.n - b.n);
  }

  /** 新开一轮。把上一轮还显示「进行中」的标成被打断（客户端同一时间只会有一轮在跑）。返回轮号。 */
  // [P0] 异步化改造：beginTurn 改为 async
  async beginTurn({ user, uploads }) {
    const size = await dirSize(this.dir); // [P0] 异步化改造
    if (!this._over && size > MAX_CONV_BYTES) this._over = true;
    const turns = await this._turns(); // [P0] 异步化改造
    for (const T of turns) if (T.status === 'running') await this._add({ k: 'end', n: T.n, status: 'interrupted', final: '' }); // [P0] 异步化改造
    const n = (turns.length ? turns[turns.length - 1].n : 0) + 1;
    // 附件块单独存成文件，用户消息里只留一行说明（模型要看内容就 recall file）
    let text = String(user || '');
    // 附件按顺序存档（顺序保证同名文件的 (2) 去重稳定），拿到真实存档名后再替换成说明文字
    // （saveFile 是 async，不能在 String.replace 回调里直接用它的返回值）
    const ATT_RE = /【附件：([^】]*)】([\s\S]*?)【附件结束：[^】]*】/g;
    const atts = [...text.matchAll(ATT_RE)];
    const savedAtts = [];
    for (const m of atts) {
      const fname = 'upload-' + safeName(m[1], 'attach');
      savedAtts.push(await this.saveFile(n, { name: fname, content: m[2], kind: 'upload' }));
    }
    let attIdx = 0;
    text = text.replace(ATT_RE, (all, name, body) => {
      const f = savedAtts[attIdx++];
      const shown = f ? f.name : 'upload-' + safeName(name, 'attach');
      return '【附件：' + name + '（' + String(body).length + ' 字，已存档为 ' + shown + '，用 recall_conversation file 读取）】';
    });
    const ups = [];
    for (const u of (Array.isArray(uploads) ? uploads : []).slice(0, 6)) {
      const s = String(u || '');
      if (/^data:image\//.test(s)) {
        const f = await this.saveFile(n, { name: 'upload-image.jpg', dataUrl: s, kind: 'image' });
        if (f) ups.push(f.name);
      }
      else if (s) ups.push(s.slice(0, 300));
    }
    await this._add({ k: 'turn', n, user: clip(text, MAX_USER), uploads: ups }); // [P0] 异步化改造
    return n;
  }

  // [P0] 异步化改造：stepCount 改为 async
  async stepCount(n) {
    const records = await this._load(); // [P0] 异步化改造
    return records.filter((r) => r.k === 'step' && r.n === n).length;
  }

  // [P0] 异步化改造：addStep 改为 async
  async addStep(n, { tool, args, ok, obs }) {
    const i = (await this.stepCount(n)) + 1; // [P0] 异步化改造
    let a = ''; try { a = typeof args === 'string' ? args : JSON.stringify(args || {}); } catch (_) { /* [P0] 故意忽略：args序列化失败用空字符串兜底 */ }
    return this._add({ k: 'step', n, i, tool: String(tool || ''), ok: !!ok, args: clip(a, MAX_ARGS), obs: clip(obs, MAX_OBS) });
  }

  /** 存一个文件到档案目录。返回 { name, size, url? }；存不下就返回 null。 */
  // [P0] 异步化改造：saveFile 改为 async
  async saveFile(n, { name, content, dataUrl, url, kind }) {
    try {
      await this._ensureDir(); // [P0] 异步化改造：确保目录存在
      const base = 't' + n + '-' + safeName(name, 'file');
      if (url && !content && !dataUrl) {   // 已经有公开地址的文件（文件库 / 生成图）：只记地址
        await this._add({ k: 'file', n, name: base, kind: kind || 'file', url: String(url).slice(0, 500), size: 0 }); // [P0] 异步化改造
        return { name: base, size: 0, url };
      }
      if (this._over) return null;
      let buf;
      if (dataUrl) { const m = /^data:[^;,]+;base64,(.*)$/s.exec(String(dataUrl)); if (!m) return null; buf = Buffer.from(m[1], 'base64'); }
      else buf = Buffer.from(String(content == null ? '' : content), 'utf8');
      if (buf.length > MAX_FILE_BYTES) return null;
      let fname = base, k = 1;
      // [P0] 异步化改造：文件名冲突检测改为异步
      while (true) {
        try { await fsp.access(path.join(this.fdir, fname)); fname = base.replace(/(\.[^.]*)?$/, '') + '(' + (++k) + ')' + (path.extname(base) || ''); if (k > 50) break; }
        catch (_) { break; } // [P0] 异步化改造：access失败=文件不存在，可用此文件名
      }
      await fsp.writeFile(path.join(this.fdir, fname), buf); // [P0] 异步化改造：避免阻塞事件循环
      await this._add({ k: 'file', n, name: fname, kind: kind || 'file', size: buf.length, url: url ? String(url).slice(0, 500) : '' }); // [P0] 异步化改造
      return { name: fname, size: buf.length, url };
    } catch (e) { console.error('[convmem] 存文件失败：' + String((e && e.message) || e).slice(0, 80)); return null; }
  }

  /** 把这一轮 state.artifacts 里还没存过的产物存起来（每步之后调用，所以被打断的轮次产物也在）。 */
  // [P0] 异步化改造：syncArtifacts 改为 async
  async syncArtifacts(n, artifacts) {
    if (!Array.isArray(artifacts)) return;
    this._synced = this._synced || new Map();
    const seen = this._synced.get(n) || new Set();
    const promises = []; // [P0] 异步化改造：收集所有保存操作的promise
    for (const a of artifacts) {
      if (!a || typeof a !== 'object') continue;
      const id = (a.filename || '') + '|' + String(a.url || '').slice(0, 80) + '|' + String(a.content || '').length;
      if (seen.has(id)) continue;
      seen.add(id);
      const nm = a.filename || ('artifact.' + (a.type === 'html' ? 'html' : a.type === 'image' ? 'jpg' : 'txt'));
      const c = typeof a.content === 'string' ? a.content : '';
      const u = String(a.url || '');
      if (/^data:image\//.test(u) || /^data:image\//.test(c)) promises.push(this.saveFile(n, { name: nm, dataUrl: /^data:image\//.test(u) ? u : c, kind: a.type || 'image' }));
      else if (u && /^(\/|https?:)/.test(u)) promises.push(this.saveFile(n, { name: nm, url: u, kind: a.type || 'file' }));
      else if (c) promises.push(this.saveFile(n, { name: nm, content: c, kind: a.type || 'text' }));
    }
    await Promise.all(promises); // [P0] 异步化改造：并行等待所有产物保存
    this._synced.set(n, seen);
  }

  // [P0] 异步化改造：endTurn 改为 async
  async endTurn(n, { status, final }) { return this._add({ k: 'end', n, status: status || 'done', final: clip(final, MAX_FINAL) }); }

  /** 给系统提示用的「档案目录」。只放摘要，细节让模型自己 recall。 */
  // [P0] 异步化改造：digestSection 改为 async
  async digestSection() {
    const turns = await this._turns(); // [P0] 异步化改造
    if (!turns.length) return '';
    const ST = { done: '完成', interrupted: '被打断', error: '出错', empty: '无回复', running: '进行中' };
    const L = ['【本对话档案】服务器已把这段对话里每一轮的消息、每一步工具调用的完整返回、上传的文件、生成的文件和截图都存下来了，对话再长也不会丢。下面是目录（只有摘要）：'];
    const shown = turns.slice(-30);   // 目录放最近 30 轮（以前 14 轮，再早的只能靠 search）
    if (turns.length > shown.length) L.push('（更早的 ' + (turns.length - shown.length) + ' 轮略，recall_conversation 的 index / search 能查到）');
    for (const T of shown) {
      const tc = {};
      T.steps.forEach((s) => { const k = s.tool + (s.ok ? '' : '✗'); tc[k] = (tc[k] || 0) + 1; });
      const tools = Object.keys(tc).map((k) => k + (tc[k] > 1 ? '×' + tc[k] : '')).join('、') || '没用工具';
      const files = T.files.map((f) => f.name).slice(0, 10).join('、');
      L.push('第' + T.n + '轮［' + (ST[T.status] || T.status) + '］用户：' + one(T.user, 60) + ' ｜ 做了：' + tools.slice(0, 120) + (files ? ' ｜ 文件：' + files.slice(0, 160) : '') + (T.final ? ' ｜ 回复：' + one(T.final, 70) : ''));
    }
    const last = turns[turns.length - 1];
    if (last.steps.length && (last.status === 'interrupted' || last.status === 'error' || last.status === 'running' || last.status === 'empty')) {
      L.push('第' + last.n + '轮没有正常收尾，它已经做完的最后几步（不要从头重做，接着往下或直接用这些成果）：');
      last.steps.slice(-6).forEach((s) => L.push('  #' + s.i + ' ' + s.tool + (s.ok ? ' ✓ ' : ' ✗ ') + one(s.args, 80) + ' → ' + one(s.obs, 140)));
    }
    L.push('用法：用户说「刚才 / 之前 / 上面 / 那个文件 / 你不是做好了吗 / 继续」，或你想核对以前做过什么 → 先调用 recall_conversation（index 看目录；turn 看某一轮每一步；step 读某一步完整返回；search 搜关键词；file 读存档的文件）。已有的成果直接用，不要重新做一遍；被打断的那一轮从断点接着做。');
    return '\n\n' + L.join('\n');
  }

  /** recall_conversation 工具的实现。返回给模型看的文本。 */
  // [P0] 异步化改造：recall 改为 async
  async recall(args) {
    args = args || {};
    const act = String(args.action || 'index');
    const turns = await this._turns(); // [P0] 异步化改造
    if (!turns.length) return '档案是空的（这是对话的第一轮）。';
    const page = (s, off) => { s = String(s); off = Math.max(0, parseInt(off, 10) || 0); const seg = s.slice(off, off + READ_PAGE); return seg + (off + READ_PAGE < s.length ? '\n…（还有，用 offset=' + (off + READ_PAGE) + ' 继续读；总长 ' + s.length + ' 字）' : ''); };
    if (act === 'index') {
      const L = [];
      for (const T of turns) {
        L.push('== 第' + T.n + '轮 [' + T.status + '] ' + new Date(T.t + 8 * 3600e3).toISOString().slice(5, 16).replace('T', ' ') + ' ==');
        L.push('用户：' + one(T.user, 200));
        T.steps.slice(0, 120).forEach((s) => L.push('  #' + s.i + ' ' + s.tool + (s.ok ? ' ✓ ' : ' ✗ ') + one(s.obs, 90)));
        if (T.steps.length > 120) L.push('  …共 ' + T.steps.length + ' 步（用 turn 看全部）');
        if (T.files.length) L.push('  文件：' + T.files.map((f) => f.name + (f.url ? '(' + f.url + ')' : '')).join('、'));
        if (T.final) L.push('回复：' + one(T.final, 200));
      }
      return page(L.join('\n'), args.offset);
    }
    if (act === 'turn') {
      const T = turns.find((x) => x.n === parseInt(args.turn, 10));
      if (!T) return '没有第 ' + args.turn + ' 轮。共 ' + turns.length + ' 轮。';
      const L = ['第' + T.n + '轮 状态=' + T.status, '用户：' + T.user];
      if (T.uploads.length) L.push('用户带的图：' + T.uploads.join('、'));
      T.steps.forEach((s) => L.push('#' + s.i + ' ' + s.tool + (s.ok ? ' ✓' : ' ✗') + '\n  参数：' + clip(s.args, 600) + '\n  返回：' + clip(s.obs, 1500)));
      if (T.files.length) L.push('文件：' + T.files.map((f) => f.name + (f.size ? '(' + f.size + 'B)' : '') + (f.url ? ' ' + f.url : '')).join('、'));
      L.push('最终回复：' + (T.final || '（无）'));
      return page(L.join('\n'), args.offset);
    }
    if (act === 'step') {
      const T = turns.find((x) => x.n === parseInt(args.turn, 10));
      const s = T && T.steps.find((x) => x.i === parseInt(args.step, 10));
      if (!s) return '没有这一步（turn=' + args.turn + ' step=' + args.step + '）。先用 turn 看这一轮有哪些步。';
      return page('第' + T.n + '轮 #' + s.i + ' ' + s.tool + (s.ok ? ' ✓' : ' ✗') + '\n参数：' + s.args + '\n返回：\n' + s.obs, args.offset);
    }
    if (act === 'search') {
      const q = String(args.query || '').trim().toLowerCase();
      if (!q) return '缺少 query。';
      const PAGE = 40;   // 一次返回 40 处；更多用 offset 翻页（以前最多 15 处、没有翻页，老对话里的内容搜不全）
      const off = Math.max(0, parseInt(args.offset, 10) || 0), want = off + PAGE + 1;
      const hits = [];
      const snip = (text, label) => {
        const low = String(text).toLowerCase(); let p = low.indexOf(q), c = 0;
        while (p >= 0 && c < 3 && hits.length < want) { hits.push(label + '：…' + String(text).slice(Math.max(0, p - 60), p + q.length + 100).replace(/\s+/g, ' ') + '…'); p = low.indexOf(q, p + q.length + 100); c++; }
      };
      for (const T of turns) {
        snip(T.user, '第' + T.n + '轮 用户消息');
        T.steps.forEach((s) => { snip(s.args, '第' + T.n + '轮 #' + s.i + ' ' + s.tool + ' 参数'); snip(s.obs, '第' + T.n + '轮 #' + s.i + ' ' + s.tool + ' 返回'); });
        snip(T.final, '第' + T.n + '轮 回复');
        if (hits.length >= want) break;
      }
      if (!hits.length) return '没搜到「' + args.query + '」。';
      if (off >= hits.length) return '没有更多了（共找到 ' + hits.length + ' 处，已经翻完）。';
      return hits.slice(off, off + PAGE).join('\n') + (hits.length > off + PAGE ? '\n…还有更多，用 offset=' + (off + PAGE) + ' 继续搜' : '');
    }
    if (act === 'file') {
      const all = (await this._load()).filter((r) => r.k === 'file'); // [P0] 异步化改造
      const want = String(args.name || '').trim();
      if (!want) return all.length ? '存档的文件：\n' + all.map((f) => '- ' + f.name + (f.size ? ' (' + f.size + 'B)' : '') + (f.url ? ' ' + f.url : '') + ' [第' + f.n + '轮 ' + f.kind + ']').join('\n') : '这段对话还没有存档文件。';
      const f = all.slice().reverse().find((x) => x.name === want) || all.slice().reverse().find((x) => x.name.toLowerCase().includes(want.toLowerCase()));
      if (!f) return '没有叫「' + want + '」的存档文件。不带 name 调用可列出全部。';
      const p = path.join(this.fdir, path.basename(f.name));
      let exists;
      try { await fsp.access(p); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
      if (!exists) return f.url ? '这个文件没有存本体，公开地址：' + f.url : '文件本体不在了。';
      if (/\.(jpe?g|png|gif|webp)$/i.test(f.name)) return '这是图片存档（' + f.size + 'B），文字模式读不了像素。' + (f.url ? '公开地址：' + f.url : '要看内容请重新截图 / 用 look 让看图模型看。');
      let txt;
      try { txt = await fsp.readFile(p, 'utf8'); } // [P0] 异步化改造：避免阻塞事件循环
      catch (e) { return '读取失败：' + String((e && e.message) || e).slice(0, 80); }
      return page(txt, args.offset);
    }
    return '未知 action：' + act + '。可用：index / turn / step / search / file。';
  }
}

// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 替代手动 size 检查
const LRUMap = require('../core/lru-map');
const OPEN = new LRUMap({ maxSize: 200, ttlMs: 4 * 3600 * 1000 }); // 最多200个对话实例，4小时TTL
function open(owner, key) {
  if (!ROOT || !owner || !okKey(key)) return null;
  const id = owner + '|' + key;
  let c = OPEN.get(id);
  if (!c) { try { c = new Conv(owner, key); } catch (e) { console.warn('[convmem] 打开失败：' + String((e && e.message) || e).slice(0, 80)); return null; } OPEN.set(id, c); }
  return c;
}

const RECALL_DEF = {
  type: 'function',
  function: {
    name: 'recall_conversation',
    description: '翻阅【本对话】的完整档案：每一轮的用户消息、每一步工具调用的完整返回、用户上传的文件内容、生成的文件。用户提到「刚才 / 之前 / 上面 / 那个文件 / 你不是做好了吗 / 继续」，或你要核对以前做过什么、拿以前的数据 / 文件 / 截图时，先用它查，不要凭印象，更不要把已经做完的事重做一遍。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['index', 'turn', 'step', 'search', 'file'], description: 'index=全部轮次目录；turn=某一轮的每一步；step=某一步的完整参数和返回；search=在全部档案里搜关键词；file=读存档文件（不带 name 列出全部）' },
        turn: { type: 'number', description: 'action=turn / step 时的轮号' },
        step: { type: 'number', description: 'action=step 时的步号' },
        query: { type: 'string', description: 'action=search 的关键词' },
        name: { type: 'string', description: 'action=file 的文件名（可写一部分）' },
        offset: { type: 'number', description: 'index / turn / step / file：内容太长时分页读取的起点字符位置；search：从第几处命中开始（0 = 第一页，每页 40 处）' },
      },
      required: ['action'],
    },
  },
};

async function purgeUser(owner) { if(ROOT) await fsp.rm(ownerDir(owner),{recursive:true,force:true}); }
module.exports = { purgeUser, init, open, resolveKey, RECALL_DEF, gc, _internal: { Conv, safeName, _resetInit: () => { _initPromise = null; ROOT = ''; } } };
