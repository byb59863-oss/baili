'use strict';
/* 长期记忆（longmem）：跨对话记住用户——照 Muse 的记忆分层搬过来。
*
* 和 convmem 的区别：convmem 是「每段对话的原样档案」；longmem 是「提炼过的长期条目」，
* 换对话、刷新、重启都在，开聊时注入系统提示，模型还能用 memory_search / memory_save 工具读写。
*
* 存储：DATA_DIR/memory/<账号哈希>/ 下三个 Markdown（人能直接看改）+ state.json（整理进度）
* USER.md 用户档案（作息、收入、身份这类稳定事实）
* MEMORY.md 长期记忆（事实 / 偏好 / 规矩 / 承诺 分节，memory_save 写这里）
* PEOPLE.md 人物档案
* 按账号隔离：每个账号一个目录，普通用户看不到主人的记忆。
*
* 前缀缓存：promptBlock() 的输出只取决于文件内容，文件没变就逐字稳定（带 mtime 缓存），
* 调用方把它拼进 system 静态段；动态内容（时间/任务清单）仍走消息尾巴，不受影响。
*/
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const swallow = require('../core/swallow');

let ROOT = '';
const FILES = ['USER.md', 'MEMORY.md', 'PEOPLE.md'];
const SECTIONS = ['Facts', 'Preferences', 'Rules', 'Commitments'];
const SECTION_ALIAS = { '事实': 'Facts', '偏好': 'Preferences', '规矩': 'Rules', '承诺': 'Commitments' };
const RECALL_LIMIT = 6;
const RECALL_CAP = 2200;
const SEARCH_LIMIT = 8;
const SEARCH_CAP = 3200;
const MAX_ENTRIES = 100;
const MAX_MEMORY_CHARS = 20000;
const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_IMPORTANCE = { Facts: 0.65, Preferences: 0.8, Rules: 1, Commitments: 1 };
const cache = new Map(); // ownerHash -> { stamp, block}

function init(dataDir) {
if (ROOT) return ROOT;
ROOT = path.join(dataDir || require('../core/datadir').DATA_DIR, 'memory');
try { fs.mkdirSync(ROOT, { recursive: true});} catch (e) { console.warn('[longmem] 记忆目录建不了，长期记忆停用：' + String((e && e.message) || e).slice(0, 100)); ROOT = '';}
return ROOT;
}
const ownerHash = (owner) => crypto.createHash('sha1').update(String(owner || '')).digest('hex').slice(0, 16);
const dirOf = (owner) => (ROOT? path.join(ROOT, ownerHash(owner)): '');

const TEMPLATES = {
'USER.md': '# User Profile\n\n(Stable facts like schedule, identity and income go here.)\n',
'MEMORY.md': '# Memory\n\n## Facts\n\n## Preferences\n\n## Rules\n\n## Commitments\n',
'PEOPLE.md': '# People\n\n(The people who matter, and how they relate to you.)\n',
};
const DEV_SEED = {}; // 开源版不带任何个人种子记忆

/** 确保该账号的记忆文件存在（开发者账号首次写入种子记忆；其他账号只建空模板）。同步小文件，开聊时调用。 */
function ensure(owner, isDeveloper) {
const dir = dirOf(owner);
if (!dir ||!owner) return '';
try {
fs.mkdirSync(dir, { recursive: true});
for (const f of FILES) {
const p = path.join(dir, f);
if (!fs.existsSync(p)) fs.writeFileSync(p, (isDeveloper && DEV_SEED[f]) || TEMPLATES[f], 'utf8');
}
const sp = path.join(dir, 'state.json');
if (!fs.existsSync(sp)) fs.writeFileSync(sp, JSON.stringify({ sub: String(owner), createdAt: Date.now(), lastConsolidatedAt: Date.now()}), 'utf8');
} catch (e) { console.warn('[longmem] 记忆文件初始化失败：' + String((e && e.message) || e).slice(0, 100)); return '';}
return dir;
}

function fileTimes(owner) {
const dir = dirOf(owner);
const out = {};
if (!dir) return out;
for (const f of FILES) { try { out[f] = Math.round(fs.statSync(path.join(dir, f)).mtimeMs); } catch (_) { out[f] = 0; } }
return out;
}

function readFiles(owner) {
const dir = dirOf(owner);
const out = {};
if (!dir) return out;
for (const f of FILES) {
try { out[f] = fs.readFileSync(path.join(dir, f), 'utf8');} catch (_) { out[f] = '';}
}
return out;
}
const stampOf = (owner) => {
const dir = dirOf(owner);
if (!dir) return '';
return FILES.map((f) => { try { const s = fs.statSync(path.join(dir, f)); return s.mtimeMs + ':' + s.size;} catch (_) { return '0';}}).join('|');
};
const stripMeta = (line) => String(line || '').replace(/\s*<!-- lm:v1;[^>]* -->\s*$/, '').trim();
const metaFor = (line) => {
const m = String(line || '').match(/<!-- lm:v1;importance=([\d.]+);updatedAt=(\d+);expiresAt=(\d+) -->$/);
return m ? { importance: Math.max(0, Math.min(1, Number(m[1]) || 0)), updatedAt: Number(m[2]) || 0, expiresAt: Number(m[3]) || 0 } : null;
};
const withMeta = (text, meta) => '- ' + text + ' <!-- lm:v1;importance=' + meta.importance.toFixed(2) + ';updatedAt=' + meta.updatedAt + ';expiresAt=' + meta.expiresAt + ' -->';

function liveEntries(owner) {
const texts = readFiles(owner);
const now = Date.now();
const entries = [];
for (const file of FILES) {
let section = '';
let mtime = Date.now();
try { mtime = fs.statSync(path.join(dirOf(owner), file)).mtimeMs; } catch (_) { /* Missing files are initialized by ensure(). */ }
for (const [lineIndex, line] of String(texts[file] || '').split('\n').entries()) {
const h = line.match(/^#{1,3}\s*(.+)/);
if (h) { section = h[1].trim(); continue; }
if (!/^-\s+\S/.test(line.trim())) continue;
const meta = metaFor(line);
const normalizedSection = SECTION_ALIAS[section] || section;
const entry = {
file, lineIndex, line, text: stripMeta(line).replace(/^-\s*/, ''),
section: normalizedSection, importance: meta ? meta.importance : (DEFAULT_IMPORTANCE[normalizedSection] || 0.7),
updatedAt: meta ? meta.updatedAt : mtime, expiresAt: meta ? meta.expiresAt : 0,
};
if (!entry.expiresAt || entry.expiresAt > now) entries.push(entry);
}
}
return entries;
}

const recency = (entry, now) => 1 / (1 + Math.max(0, now - entry.updatedAt) / (365 * DAY));
function rankEntries(entries, query) {
const q = String(query || '').trim().toLowerCase();
const kws = keywords(q);
const now = Date.now();
return entries.map((entry) => {
const low = entry.text.toLowerCase();
const matches = kws.filter((k) => low.includes(k)).length;
const exact = q && low.includes(q) ? 4 : 0;
return Object.assign({}, entry, { score: exact + matches * 2 + entry.importance * 1.5 + recency(entry, now) * 0.5 });
}).filter((entry) => !q || entry.score > entry.importance * 1.5 + 0.5).sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
}

async function trimMemoryFiles(owner) {
const dir = dirOf(owner);
if (!dir) return 0;
const texts = readFiles(owner);
const entries = liveEntries(owner);
const originalCount = FILES.reduce((n, file) => n + String(texts[file] || '').split('\n').filter((line) => /^-\s+\S/.test(line.trim())).length, 0);
const ranked = rankEntries(entries, '');
const keep = new Set();
let chars = 0;
for (const entry of ranked) {
if (keep.size >= MAX_ENTRIES || chars + entry.line.length > MAX_MEMORY_CHARS) continue;
keep.add(entry.file + ':' + entry.lineIndex);
chars += entry.line.length;
}
const pruned = originalCount - keep.size;
if (!pruned) return 0;
for (const file of FILES) {
const lines = String(texts[file] || '').split('\n');
const filtered = lines.filter((line, i) => !/^-\s+\S/.test(line.trim()) || keep.has(file + ':' + i));
const fp = path.join(dir, file);
const tmp = fp + '.tmp-' + process.pid;
await fsp.writeFile(tmp, filtered.join('\n'), 'utf8');
await fsp.rename(tmp, fp);
}
return pruned;
}

/** 静态说明留在 system 前缀；长期记忆按当前任务通过 recallBlock 注入动态尾部。 */
function promptBlock(owner, isDeveloper) {
if (!owner ||!ensure(owner, isDeveloper)) return '';
const key = ownerHash(owner);
const stamp = stampOf(owner);
const hit = cache.get(key);
if (hit && hit.stamp === stamp) return hit.block;
const block = '\n\n长期记忆与当前对话工作记忆分开：工作记忆只用于当前会话；系统会按本轮任务注入少量相关长期记忆。用户明确说「记住」必须存；偏好/规矩/决定/承诺/稳定事实可存，一次性闲聊不要存。新信息纠正旧记忆时用 memory_save 的 replace；问起过去但当前记忆未覆盖时先用 memory_search（可搜记忆和历史对话），搜不到就如实说不记得，不要编。';
cache.set(key, { stamp, block});
return block;
}

const norm = (s) => String(s || '').replace(/\s+/g, '').replace(/[，。；：、,.!?！？~～]/g, '').toLowerCase();
const keywords = (q) => {
const words = String(q || '').toLowerCase().split(/[\s，。；：、,.!?！？/\\|]+/).filter((w) => w.length >= 2);
const out = [];
for (const word of words) {
if (/[\u3400-\u9fff]/.test(word) && word.length > 2) {
for (let i = 0; i < word.length - 1 && out.length < 8; i++) out.push(word.slice(i, i + 2));
} else out.push(word);
}
return Array.from(new Set(out)).slice(0, 8);
};

function recallBlock(owner, query, opts) {
const o = opts || {};
if (!owner || !String(query || '').trim() || !ensure(owner, o.developer)) return '';
const hits = rankEntries(liveEntries(owner), query).slice(0, Math.max(1, Number(o.limit) || RECALL_LIMIT));
if (!hits.length) return '';
let block = '\n\n【与本轮任务相关的长期记忆】\n';
for (const hit of hits) {
const line = '- [' + hit.file.replace('.md', '') + '·' + hit.section + '] ' + hit.text;
if (block.length + line.length + 1 > (Number(o.maxChars) || RECALL_CAP)) break;
block += line + '\n';
}
return block.trimEnd();
}

/** 关键词搜索：记忆文件逐行打分 + 调用方提供的历史对话片段（historySearch 可选，返回字符串数组）。 */
async function search(owner, query, opts) {
const o = opts || {};
const q = String(query || '').trim();
if (!q) return '搜索词是空的，带上具体关键词再调用。';
ensure(owner, o.developer);
const hits = rankEntries(liveEntries(owner), q);
const out = hits.slice(0, Math.max(1, Number(o.limit) || SEARCH_LIMIT)).map((h) => '[' + h.file.replace('.md', '') + '·' + h.section + '] ' + h.text);
if (typeof o.historySearch === 'function') {
try {
const extra = await o.historySearch(q);
for (const s of (Array.isArray(extra)? extra: []).slice(0, 3)) if (s) out.push('[历史对话] ' + String(s).slice(0, 200));
} catch (_) { /* 历史搜索失败不影响记忆搜索 */}
}
if (!out.length) return '记忆和历史对话里没搜到「' + q.slice(0, 40) + '」相关的内容。';
let result = '';
for (const line of out) {
if (result.length + line.length + 1 > (Number(o.maxChars) || SEARCH_CAP)) break;
result += (result ? '\n' : '') + line;
}
return result;
}

/** 写入一条长期记忆：去重（归一化后相同/互相包含就跳过）；replace 给出时先删掉含该关键词的旧行（纠正旧条目）。 */
async function save(owner, args, opts) {
const o = opts || {};
const dir = ensure(owner, o.developer);
if (!dir) return '长期记忆不可用（目录建不了）。';
const text = String((args && args.text) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
if (!text) return '要存的内容是空的。';
const rawSection = SECTION_ALIAS[args && args.section] || (args && args.section);
const section = SECTIONS.includes(rawSection)? rawSection: 'Facts';
const file = section === 'Facts' && args && args.file === 'USER'? 'USER.md': 'MEMORY.md';
const texts = readFiles(owner);
let body = texts[file] || TEMPLATES[file];
let removed = 0;
const replace = String((args && args.replace) || '').trim();
if (replace) {
for (const f of FILES) {
const before = String(texts[f] || '').split('\n');
const kept = before.filter((line) => {
if (/^-\s/.test(line.trim()) && stripMeta(line).includes(replace)) { removed++; return false; }
return true;
});
texts[f] = kept.join('\n');
}
body = texts[file] || TEMPLATES[file];
}
const nt = norm(text);
const dup = FILES.some((f) => String(texts[f] || '').split('\n').some((line) => /^-\s/.test(line.trim()) && norm(stripMeta(line).replace(/^-\s*/, '')) === nt)) && !replace;
if (dup &&!removed) return '这条已经记过了，不用重复存：' + text;
const now = Date.now();
const importance = Number.isFinite(Number(args && args.importance)) ? Math.max(0, Math.min(1, Number(args.importance))) : (DEFAULT_IMPORTANCE[section] || 0.7);
const ttlDays = Number(args && args.ttlDays);
const expiresAt = Number.isFinite(ttlDays) && ttlDays > 0 ? now + Math.min(ttlDays, 36500) * DAY : 0;
const newLine = withMeta(text, { importance, updatedAt: now, expiresAt });
if (file === 'USER.md') {
body = body.replace(/\n*$/, '\n') + newLine + '\n';
} else {
const head = '## ' + section;
const i = body.indexOf(head);
if (i < 0) body = body.replace(/\n*$/, '\n') + '\n' + head + '\n\n' + newLine + '\n';
else {
const rest = body.slice(i + head.length);
const nextHead = rest.search(/\n##\s/);
const secBody = (nextHead < 0? rest: rest.slice(0, nextHead)).replace(/\n*$/, '\n');
body = body.slice(0, i + head.length) + secBody + newLine + '\n' + (nextHead < 0? '': rest.slice(nextHead + 1));
}
}
texts[file] = body;
for (const f of FILES) {
const p = path.join(dir, f);
const tmp = p + '.tmp-' + process.pid;
await fsp.writeFile(tmp, texts[f] || TEMPLATES[f], 'utf8');
await fsp.rename(tmp, p);
}
const pruned = await trimMemoryFiles(owner);
cache.delete(ownerHash(owner));
return '已记下（' + section + '）' + (removed? '，并删掉 ' + removed + ' 条旧的': '') + (pruned ? '，容量整理移除 ' + pruned + ' 条过期/低优先级记忆' : '') + '：' + text;
}

const TOOL_DEFS = [
{
type: 'function',
function: {
name: 'memory_search',
description: '搜长期记忆和历史对话。用户问以前聊过的事、他的偏好/规矩/决定，或你对关于他的事实拿不准时先搜再答，不要凭猜。',
parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: '关键词，如「睡觉」「TTS 参数」'}}},
},
},
{
type: 'function',
function: {
name: 'memory_save',
description: '把值得长期记住的事存进长期记忆：用户的偏好、规矩、决定、承诺、稳定事实。用户说「记住」必存；一次性闲聊不要存。旧条目错了用 replace 写旧条目的关键词，先删后存。',
parameters: {
type: 'object', required: ['text'],
properties: {
text: { type: 'string', description: '一句话条目，写清是什么'},
section: { type: 'string', enum: SECTIONS, description: '分节（英文名），默认 Facts'},
replace: { type: 'string', description: '可选：要纠正的旧条目关键词'},
importance: { type: 'number', description: '可选：重要性 0 到 1；默认按分节分级'},
ttlDays: { type: 'number', description: '可选：有效天数，适合会过期的临时信息；不填则不自动过期'},
},
},
},
},
];

async function exec(owner, name, args, opts) {
if (name === 'memory_search') return search(owner, args && args.query, opts);
if (name === 'memory_save') return save(owner, args || {}, opts);
return '未知工具：' + name;
}

/* ---------- 后台整理状态 ---------- */
function readState(owner) {
const dir = dirOf(owner);
if (!dir) return null;
try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));} catch (_) { return null;}
}
function writeState(owner, patch) {
const dir = ensure(owner, false);
if (!dir) return;
const cur = readState(owner) || { sub: String(owner)};
try { fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(Object.assign(cur, patch)), 'utf8');} catch (e) { swallow('chat.longmem.writeState', e, { level: 'error' }); }
}

/* 已有记忆目录的账号 sub 列表（后台整理按这个扫，不假设开发者 UID 就是聊天账号） */
function listOwners() {
  if (!ROOT) return [];
  const out = [];
  try {
    for (const d of fs.readdirSync(ROOT)) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(ROOT, d, 'state.json'), 'utf8'));
        if (st && st.sub) out.push(String(st.sub));
      } catch (_) { /* 没 state 的目录跳过 */ }
    }
  } catch (_) { /* 目录读不了就当没有 */ }
  return out;
}

/** 人设页「记忆」文件编辑：整份覆盖写回（白名单三份文件，按账号目录隔离，原子写）。 */
async function writeFile(owner, file, text, opts) {
const o = opts || {};
if (!FILES.includes(file)) throw Object.assign(new Error('没有这份记忆文件'), { statusCode: 400 });
const body = String(text == null ? '' : text).replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
if (body.length > 60000) throw Object.assign(new Error('记忆文件太长，最多 60000 字'), { statusCode: 400 });
const dir = ensure(owner, o.developer);
if (!dir) throw Object.assign(new Error('长期记忆不可用'), { statusCode: 500 });
const proposed = readFiles(owner);
proposed[file] = body;
const stats = FILES.reduce((total, name) => {
const lines = String(proposed[name] || '').split('\n').filter((line) => /^-\s+\S/.test(line.trim()));
return { entries: total.entries + lines.length, chars: total.chars + lines.reduce((n, line) => n + line.length, 0) };
}, { entries: 0, chars: 0 });
if (stats.entries > MAX_ENTRIES || stats.chars > MAX_MEMORY_CHARS) {
throw Object.assign(new Error('长期记忆上限为 ' + MAX_ENTRIES + ' 条 / ' + MAX_MEMORY_CHARS + ' 字，请先精简后再保存'), { statusCode: 400 });
}
const fp = path.join(dir, file);
const tmp = fp + '.tmp-' + process.pid;
await fsp.writeFile(tmp, body, 'utf8');
await fsp.rename(tmp, fp);
cache.delete(ownerHash(owner));
return readFiles(owner);
}

function purgeUser(owner) { const d=dirOf(owner); cache.delete(ownerHash(owner)); if(d) fs.rmSync(d,{recursive:true,force:true}); }
module.exports = { purgeUser, init, ensure, promptBlock, recallBlock, search, save, exec, TOOL_DEFS, readState, writeState, readFiles, writeFile, fileTimes, listOwners, SECTIONS, FILES, _dirOf: dirOf};
