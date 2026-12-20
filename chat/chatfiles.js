/* 聊天文件包：用户上传的 zip / 大文本不再整份塞进对话，而是存在服务器内存里，
 * 模型通过 list_files / read_file / grep 三个只读工具按需读取（和 Claude 读上传文件的方式一样）。
 *
 * 安全：
 *  - 只存在内存里（重启即清空），按账号隔离，别的账号拿到 id 也读不到
 *  - 工具只读，没有任何写入 / 执行 / 访问服务器磁盘的能力，路径只是内存里的虚拟路径
 *  - 24 小时过期；每个账号最多 20 个包、合计 60MB
 */
'use strict';

const TTL_MS = 24 * 3600 * 1000;
const MAX_BUNDLES_PER_OWNER = 20;
const MAX_OWNER_BYTES = 60 * 1024 * 1024;
const MAX_FILES = 3000;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const READ_MAX_LINES = 400;
const READ_MAX_CHARS = 30000;
const GREP_MAX_OUT = 20000;
const LINE_CUT = 300;

const STORE = new Map(); // id -> { owner, label, files: [{ path, vpath, text, lines, bytes }], bytes, at }
const ID_RE = /^[a-z0-9]{12}$/;

function newId() {
  let s = '';
  while (s.length < 12) s += Math.random().toString(36).slice(2);
  return s.slice(0, 12);
}
function gc() {
  const now = Date.now();
  for (const [id, b] of STORE) if (now - b.at > TTL_MS) STORE.delete(id);
}
setInterval(gc, 30 * 60 * 1000).unref();

function cleanLabel(s) {
  return String(s || '文件').replace(/\.zip$/i, '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim().slice(0, 60) || '文件';
}
function cleanPath(s) {
  return String(s || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/(^|\/)\.\.(?=\/|$)/g, '$1_').slice(0, 300);
}
const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const countLines = (s) => { if (!s) return 0; let n = 1; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++; return n; };

// 存一个文件包；files = [{ path, text }]
function put(owner, name, files, assets) {
  gc();
  owner = String(owner || '');
  if (!owner) throw new Error('未登录');
  if (!Array.isArray(files) || !files.length) throw new Error('没有文件');
  if (files.length > MAX_FILES) throw new Error('文件数量太多（上限 ' + MAX_FILES + ' 个）');
  const label = cleanLabel(name);
  const used = new Set();
  const out = []; let bytes = 0;
  for (const f of files) {
    if (!f || typeof f.text !== 'string') continue;
    let p = cleanPath(f.path) || '文件';
    if (used.has(p)) { let i = 2; while (used.has(p + '(' + i + ')')) i++; p = p + '(' + i + ')'; }
    used.add(p);
    const b = byteLen(f.text);
    bytes += b;
    if (bytes > MAX_TOTAL_BYTES) throw new Error('文本合计超过 ' + (MAX_TOTAL_BYTES >> 20) + 'MB 上限');
    out.push({ path: p, vpath: label + '/' + p, text: f.text, lines: countLines(f.text), bytes: b });
  }
  if (!out.length) throw new Error('没有可读的文本文件');
  // 单文件包（大文本）：虚拟路径就用文件名本身，省得 "a.js/a.js"
  if (out.length === 1 && out[0].path === label) out[0].vpath = label;
  // 超过个数/总量上限：挤掉这个账号最旧的包，给新的腾位置
  const mine = [...STORE.entries()].filter(([, b]) => b.owner === owner).sort((x, y) => x[1].at - y[1].at);
  let total = mine.reduce((acc, [, b]) => acc + b.bytes, 0) + bytes, count = mine.length + 1;
  while (mine.length && (count > MAX_BUNDLES_PER_OWNER || total > MAX_OWNER_BYTES)) {
    const [oid, old] = mine.shift();
    STORE.delete(oid); total -= old.bytes; count--;
  }
  // 图片资源（安卓工程 res/drawable*/ 里的 png/jpg/webp）：base64 解成 Buffer，单张 ≤3MB，合计 ≤14MB，格式由 OpenHands 构建流程识别
  const imgs = []; let imgBytes = 0;
  for (const a of (Array.isArray(assets) ? assets : []).slice(0, 30)) {
    if (!a || typeof a.b64 !== 'string') continue;
    const data = Buffer.from(a.b64, 'base64');
    if (!data.length || data.length > 3 * 1024 * 1024) continue;
    imgBytes += data.length; if (imgBytes > 14 * 1024 * 1024) break;
    imgs.push({ name: String(a.name || '').toLowerCase(), ext: String(a.ext || '').toLowerCase(), data });
  }
  bytes += imgBytes;
  const id = newId();
  STORE.set(id, { owner, label, files: out, assets: imgs, bytes, at: Date.now() });
  return { id, label, n: out.length, bytes, list: out.map((f) => ({ path: f.vpath, lines: f.lines, bytes: f.bytes })) };
}

function get(owner, id) {
  const b = STORE.get(String(id || ''));
  if (!b || b.owner !== String(owner || '')) return null;
  if (Date.now() - b.at > TTL_MS) { STORE.delete(id); return null; }
  return b;
}

// 从消息文本里找文件包标记：【文件包#xxxxxxxxxxxx ...
function idsInText(text) {
  const out = [];
  const re = /【文件包#([a-z0-9]{12})/g; let m;
  const s = String(text || '');
  while ((m = re.exec(s))) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

function fmtBytes(n) { return n < 1024 ? n + 'B' : n < 1048576 ? (n / 1024).toFixed(1) + 'KB' : (n / 1048576).toFixed(2) + 'MB'; }

// ---------- 工具定义（OpenAI function calling 格式） ----------
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '列出用户上传的文件包里的文件（路径、行数、大小）。可用 prefix 只看某个目录。文件很多时先用它了解结构。',
      parameters: { type: 'object', properties: { prefix: { type: 'string', description: '可选：路径前缀，如 "项目名/src/"' }, offset: { type: 'integer', description: '可选：从第几个文件开始（翻页），默认 0' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '按行读取一个文件，返回带行号的原文。一次最多 ' + READ_MAX_LINES + ' 行；更长就用 start_line/end_line 分段读。要改代码前必须先读到相关部分，不要凭印象写。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径（list_files / grep 里看到的完整路径）' }, start_line: { type: 'integer', description: '起始行（从 1 开始），默认 1' }, end_line: { type: 'integer', description: '结束行（含），默认 start_line+' + (READ_MAX_LINES - 1) } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: '在文件包里搜索文字，返回「路径:行号: 内容」。默认按普通文字搜索（不区分大小写）；regex=true 时按正则。用来快速定位函数、变量、报错位置，再用 read_file 看上下文。',
      parameters: { type: 'object', properties: { pattern: { type: 'string', description: '要搜的文字或正则（最长 200 字符）' }, regex: { type: 'boolean', description: '是否按正则，默认 false' }, case_sensitive: { type: 'boolean', description: '区分大小写，默认 false' }, path: { type: 'string', description: '可选：只搜这个路径前缀（目录或文件）' }, context: { type: 'integer', description: '每个命中前后各带几行上下文，0~3，默认 0' }, max_results: { type: 'integer', description: '最多返回几处命中，默认 40，上限 120' } }, required: ['pattern'] },
    },
  },
];

// 给「直接编译上传的安卓工程」用：返回某个文件包里的全部文本文件（zip 里的原始路径 + 内容）；包不存在 / 不是本人的返回 null
function bundleFiles(owner, id) {
  const b = get(owner, id);
  if (!b) return null;
  return { id, label: b.label, files: b.files.map((f) => ({ path: f.path, text: f.text })), assets: (b.assets || []).slice() };
}

function allFiles(owner, ids) {
  const out = [];
  for (const id of ids) { const b = get(owner, id); if (b) out.push(...b.files); }
  return out;
}

function toolListFiles(files, a) {
  const prefix = cleanPath(a.prefix || '');
  const off = Math.max(0, parseInt(a.offset, 10) || 0);
  const list = files.filter((f) => !prefix || f.vpath.startsWith(prefix));
  if (!list.length) return '没有匹配的文件' + (prefix ? '（前缀：' + prefix + '）' : '') + '。';
  const page = list.slice(off, off + 200);
  return '共 ' + list.length + ' 个文件' + (off ? '，从第 ' + off + ' 个起' : '') + '：\n' +
    page.map((f) => f.vpath + '  (' + f.lines + ' 行, ' + fmtBytes(f.bytes) + ')').join('\n') +
    (off + page.length < list.length ? '\n…… 还有 ' + (list.length - off - page.length) + ' 个，用 offset=' + (off + page.length) + ' 继续' : '');
}

function findFile(files, p) {
  p = cleanPath(p);
  let f = files.find((x) => x.vpath === p) || files.find((x) => x.path === p);
  if (f) return { f };
  const tail = files.filter((x) => x.vpath.endsWith('/' + p) || x.vpath.toLowerCase() === p.toLowerCase());
  if (tail.length === 1) return { f: tail[0] };
  if (tail.length > 1) return { err: '路径有歧义，匹配到多个：\n' + tail.slice(0, 8).map((x) => x.vpath).join('\n') };
  return { err: '找不到文件：' + p + '。先用 list_files 或 grep 确认完整路径。' };
}

function toolReadFile(files, a) {
  const r = findFile(files, a.path);
  if (r.err) return r.err;
  const f = r.f;
  const lines = f.text.split('\n');
  let s = Math.max(1, parseInt(a.start_line, 10) || 1);
  let e = parseInt(a.end_line, 10) || (s + READ_MAX_LINES - 1);
  if (s > lines.length) return f.vpath + ' 只有 ' + lines.length + ' 行，start_line=' + s + ' 超出范围。';
  e = Math.min(lines.length, e, s + READ_MAX_LINES - 1);
  let out = '', last = s - 1;
  for (let i = s; i <= e; i++) {
    const row = i + '\t' + lines[i - 1] + '\n';
    if (out.length + row.length > READ_MAX_CHARS && i > s) break;
    out += row; last = i;
  }
  const more = last < lines.length ? '\n[已读到第 ' + last + ' 行，共 ' + lines.length + ' 行；继续请用 start_line=' + (last + 1) + ']' : '\n[文件结束，共 ' + lines.length + ' 行]';
  return '# ' + f.vpath + '（第 ' + s + '–' + last + ' 行）\n' + out + more;
}

function toolGrep(files, a) {
  const pat = String(a.pattern == null ? '' : a.pattern);
  if (!pat) return 'pattern 不能为空';
  if (pat.length > 200) return 'pattern 太长（最多 200 字符）';
  const cs = a.case_sensitive === true;
  let re;
  try {
    re = new RegExp(a.regex === true ? pat : pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), cs ? '' : 'i');
  } catch (e) { return '正则写错了：' + e.message; }
  const prefix = cleanPath(a.path || '');
  const ctx = Math.min(3, Math.max(0, parseInt(a.context, 10) || 0));
  const maxR = Math.min(120, Math.max(1, parseInt(a.max_results, 10) || 40));
  let hits = 0, out = '', filesHit = 0, truncated = false;
  outer:
  for (const f of files) {
    if (prefix && !f.vpath.startsWith(prefix)) continue;
    const lines = f.text.split('\n');
    let fileHit = false, lastShown = 0;
    for (let i = 0; i < lines.length; i++) {
      // 只拿每行前 2000 字符匹配，避免恶意/超长行把正则拖死
      if (!re.test(lines[i].length > 2000 ? lines[i].slice(0, 2000) : lines[i])) continue;
      if (!fileHit) { fileHit = true; filesHit++; }
      hits++;
      const from = Math.max(lastShown + 1, i + 1 - ctx), to = Math.min(lines.length, i + 1 + ctx);
      for (let k = from; k <= to; k++) {
        const t = lines[k - 1];
        out += f.vpath + (k === i + 1 ? ':' : '-') + k + (k === i + 1 ? ': ' : '- ') + (t.length > LINE_CUT ? t.slice(0, LINE_CUT) + '…' : t) + '\n';
      }
      lastShown = to;
      if (hits >= maxR || out.length > GREP_MAX_OUT) { truncated = true; break outer; }
    }
  }
  if (!hits) return '没有找到「' + pat + '」' + (prefix ? '（范围：' + prefix + '）' : '') + '。可以换个关键词，或试试 regex=true。';
  return '命中 ' + hits + ' 处，涉及 ' + filesHit + ' 个文件' + (truncated ? '（已达上限，结果被截断，可缩小范围或换更具体的关键词）' : '') + '：\n' + out;
}

// 执行一次工具调用，返回字符串（永远不抛错，错误也当结果返回给模型）
function exec(owner, ids, name, args) {
  try {
    const files = allFiles(owner, ids);
    if (!files.length) return '文件包已过期或不存在（服务器只保留 24 小时，重启也会清空）。请让用户重新上传。';
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'list_files') return toolListFiles(files, a);
    if (name === 'read_file') return toolReadFile(files, a);
    if (name === 'grep') return toolGrep(files, a);
    return '未知工具：' + name;
  } catch (e) { return '工具出错：' + (e && e.message || e); }
}

// 追加到系统提示的使用说明
function systemNote(owner, ids) {
  const live = ids.map((id) => get(owner, id)).filter(Boolean);
  if (!live.length) {
    return '\n\n【文件包】用户之前上传过文件包，但服务器上已经过期（只保留 24 小时）。如果用户的问题需要里面的内容，请如实告诉他文件已过期，让他重新上传；不要凭印象猜内容。';
  }
  return '\n\n【文件包】用户上传了 ' + live.length + ' 个文件包（' + live.map((b) => b.label + '：' + b.files.length + ' 个文件，' + fmtBytes(b.bytes)).join('；') + '）。' +
    '文件内容**没有**放进对话，你有三个只读工具可以读：list_files（看结构）、grep（搜关键词定位）、read_file（按行读原文）。\n' +
    '用法：先看消息里的文件清单，再用 grep 定位，然后 read_file 读相关部分；需要整体了解就分段多读几次。不要没读过就断言文件里有什么；引用时带上路径和行号。\n' +
    '修改代码：读到要改的完整部分后，按原有「文件输出规则」给出修改后的完整文件，不要只给片段。每轮最多调用约 10 次工具，够用就直接回答。';
}

module.exports = { put, get, bundleFiles, idsInText, exec, systemNote, TOOLS, ID_RE, limits: { MAX_TOTAL_BYTES } };
