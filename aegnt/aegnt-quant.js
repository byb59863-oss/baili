'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
/* ============================================================
 * Aegnt · 量化专用工具（读本地K线 + 受限地改量化文件）
 *
 * 一、读K线（只读）：list_klines / klines
 *   数据来自量化页已经缓存在本机的K线（DATA_DIR/lianghua/pz/<周期>/、btk/<周期>/，两处合并取根数多的）。
 *   run_code 沙箱里也能用：ctx.klineSymbols(iv) / ctx.klines(sym, iv, {from,to,limit})。
 *   K线格式：[开盘时间ms, 开, 高, 低, 收, 量]。
 *
 * 二、改文件（受限）：write_file / edit_file / restore_file
 *   - 只能改代码目录里的 lianghua*.js / pz-*.js；实盘下单的 lianghua-live.js / lianghua-trader.js 默认不让改
 *     （要放开：环境变量 AEGNT_WRITE_UNLOCK_LIVE=1）。config / .env / 密钥 / 数据一概碰不了。
 *   - 每次改之前：先做语法检查（不通过就根本不写），再把旧文件备份到 DATA_DIR/aegnt-backups/，再原子写入；
 *     每次操作记一行到 DATA_DIR/aegnt-backups/log.jsonl。restore_file 能还原到最近一次备份。
 *   - 返回里会告诉你改完要不要重启：前端文件刷新就生效；回测计算进程下一次回测就生效；其余后端文件要重启。
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const PATHS = require('../core/paths');
let DATA = path.resolve(PATHS.DEFAULT_DATA_DIR);
function configure(deps) { if (deps && deps.DATA_DIR) DATA = path.resolve(String(deps.DATA_DIR)); }

const NAMES = new Set(['list_klines', 'klines', 'write_file', 'edit_file', 'restore_file']);
const METHODS = new Set(['klines', 'klineSymbols']);   // run_code 沙箱里可用的 ctx 方法
const W_PZ = 6, W_BT = 8, MAX_BARS = 6000, MAX_WRITE = 600 * 1024;

// ---------- K线 ----------
const okIv = (iv) => /^\d{1,2}[mhdw]$/.test(String(iv || ''));
const okSym = (s) => /^[A-Z0-9]{2,24}$/.test(s);
const normSym = (s) => { s = String(s || '').trim().toUpperCase(); if (!s) return ''; if (!/USDT$/.test(s) && !/USDC$/.test(s)) s += 'USDT'; return s; };
const dirs = (iv) => [{ dir: path.join(DATA, 'lianghua', 'pz', iv), w: W_PZ }, { dir: path.join(DATA, 'lianghua', 'btk', iv), w: W_BT }];

function readBars(file, w) {
  let buf; try { buf = fs.readFileSync(file); } catch (_) { return null; }
  const n = Math.floor(buf.length / (w * 8)); if (!n) return null;
  const a = new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * w * 8)), out = new Array(n);
  for (let i = 0; i < n; i++) { const b = i * w; out[i] = [a[b], a[b + 1], a[b + 2], a[b + 3], a[b + 4], a[b + 5]]; }
  return out;
}
function loadBars(sym, iv) {   // 两处数据取根数多的那份
  let best = null;
  for (const { dir, w } of dirs(iv)) { const r = readBars(path.join(dir, sym + '.bin'), w); if (r && (!best || r.length > best.length)) best = r; }
  return best;
}
function klineSymbols(iv) {
  iv = String(iv || '1d'); if (!okIv(iv)) throw new Error('周期格式不对，如 15m / 1h / 1d');
  const set = new Set();
  for (const { dir } of dirs(iv)) { try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.bin')) set.add(f.slice(0, -4)); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-quant 辅助操作失败不影响主流程 */ } }
  return [...set].filter(okSym).sort();
}
function klines(sym, iv, opts) {
  sym = normSym(sym); iv = String(iv || '1d'); opts = opts || {};
  if (!okSym(sym)) throw new Error('币种格式不对：' + sym);
  if (!okIv(iv)) throw new Error('周期格式不对，如 15m / 1h / 1d');
  let bars = loadBars(sym, iv); if (!bars) throw new Error('本地没有 ' + sym + ' ' + iv + ' 的K线缓存（可以用 ctx.binanceGet("/fapi/v1/klines") 现拉，或先在量化页下载）');
  const from = Number(opts.from), to = Number(opts.to);
  if (isFinite(from)) bars = bars.filter((b) => b[0] >= from);
  if (isFinite(to)) bars = bars.filter((b) => b[0] <= to);
  const limit = Math.max(1, Math.min(MAX_BARS, Math.floor(Number(opts.limit)) || MAX_BARS));
  const cut = bars.length > limit;
  if (cut) bars = bars.slice(bars.length - limit);   // 超出时保留最近的
  return { sym, iv, n: bars.length, truncated: cut, first: bars.length ? bars[0][0] : null, last: bars.length ? bars[bars.length - 1][0] : null, bars };
}
function listKlines(args) {
  const iv = String((args && args.interval) || '1d'); const syms = klineSymbols(iv);
  const sample = []; for (const s of syms.slice(0, 3)) { const b = loadBars(s, iv); if (b) sample.push({ sym: s, n: b.length, from: new Date(b[0][0]).toISOString().slice(0, 10), to: new Date(b[b.length - 1][0]).toISOString().slice(0, 10) }); }
  const ivs = {}; for (const x of ['1d', '4h', '1h', '30m', '15m', '5m']) { try { ivs[x] = klineSymbols(x).length; } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-quant 辅助操作失败不影响主流程 */ } }
  return { interval: iv, symbols: syms.length, symbolList: syms.length > 400 ? syms.slice(0, 400).concat(['…']) : syms, sample, coinsByInterval: ivs, note: 'K线格式 [开盘时间ms, 开, 高, 低, 收, 量]；用 klines 工具取单个币，或在 run_code 里用 ctx.klines 批量取。数据不够长可用 ctx.binanceGet("/fapi/v1/klines") 现拉（日线单次最多 1500 根）。' };
}

// ---------- 写文件（受限） ----------
const WRITE_OK = /^(lianghua[\w-]*|pz-[\w-]*)\.js$/;
const LIVE_RE = /^(lianghua-live|lianghua-trader)\.js$/;
const HOT_STATIC = /^(lianghua-ui|lianghua-pz-ui|lianghua-pz-algo)\.js$/;      // 服务器每次请求都重新读磁盘
const HOT_WORKER = /^(lianghua-bt2-worker|lianghua-btworker)\.js$/;            // 每次回测新开子进程重新读
const backDir = () => { const d = path.join(DATA, 'aegnt-backups'); fs.mkdirSync(d, { recursive: true }); return d; };
const log = (o) => { try { fs.appendFileSync(path.join(backDir(), 'log.jsonl'), JSON.stringify(Object.assign({ t: new Date().toISOString() }, o)) + '\n'); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-quant 辅助操作失败不影响主流程 */ swallow('aegnt-quant.appendFileSync', __e, { level: 'error' }); } };

function target(input) {
  const base = path.basename(String(input || '').trim().replace(/\\/g, '/'));
  if (!WRITE_OK.test(base)) throw new Error('只允许修改量化相关的 lianghua*.js / pz-*.js 文件，收到：' + (base || '空'));
  if (LIVE_RE.test(base) && process.env.AEGNT_WRITE_UNLOCK_LIVE !== '1') throw new Error(base + ' 负责实盘下单，默认不允许 Agent 修改。需要改的话，把建议改动写进 final_answer 让用户确认，或由用户设置环境变量 AEGNT_WRITE_UNLOCK_LIVE=1 放开。');
  return { base, file: PATHS.findSourceFile(base) || PATHS.newSourceFilePath(base) };   // 只认文件名；文件在哪个子目录由 core/paths.js 去找
}
function checkJs(src) { try { new vm.Script(src, { filename: 'check.js' }); return null; } catch (e) { return String((e && e.message) || e); } }
function restartNote(base) {
  if (HOT_STATIC.test(base)) return { restart: false, how: '前端/识别算法文件：刷新页面就生效，不用重启。' };
  if (HOT_WORKER.test(base)) return { restart: false, how: '回测计算进程文件：下一次点「开始回测」就生效，不用重启。' };
  return { restart: true, how: '后端文件：服务启动时只加载一次，需要让用户重启（pm2 restart）后才生效。' };
}
const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const PENDING_DIR = () => { const d = path.join(DATA, 'aegnt-pending'); fs.mkdirSync(d, { recursive: true }); return d; };
const PENDING_ID_RE = /^[a-z0-9]+-[a-f0-9]{8}$/;

// 真正落盘（只能由开发者确认后的 applyPending 调用）：备份 → 原子写入 → 记日志
function writeNow(base, file, content, reason, op) {
  let backup = '';
  if (fs.existsSync(file)) { backup = Date.now() + '__' + base; fs.copyFileSync(file, path.join(backDir(), backup)); }
  const tmp = file + '.aegnt-tmp'; fs.writeFileSync(tmp, content); fs.renameSync(tmp, file);
  const rn = restartNote(base);
  log({ op, file: base, bytes: Buffer.byteLength(content), backup, reason: String(reason || '').slice(0, 300) });
  return { ok: true, applied: true, path: base, bytes: Buffer.byteLength(content), backup: backup || '(新文件，无备份)', needRestart: rn.restart, effect: rn.how };
}

// 修复：Agent 的写入请求只做语法检查并「暂存」，不直接改项目文件。
// 暂存时记下原文件的哈希；确认时若原文件已变化，拒绝应用（避免覆盖别人的改动）。
function commit(base, file, content, reason, op) {
  if (Buffer.byteLength(content) > MAX_WRITE) throw new Error('文件太大（超过 600KB）');
  if (!content.trim()) throw new Error('内容是空的，拒绝暂存');
  const err = checkJs(content); if (err) throw new Error('语法检查没通过，没有暂存任何东西：' + err);
  const baseHash = fs.existsSync(file) ? sha1(fs.readFileSync(file)) : '';
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const dir = PENDING_DIR();
  fs.writeFileSync(path.join(dir, id + '.js'), content);
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({
    id, base, op, reason: String(reason || '').slice(0, 300), baseHash,
    bytes: Buffer.byteLength(content), createdAt: new Date().toISOString(),
  }));
  log({ op: 'stage_' + op, file: base, bytes: Buffer.byteLength(content), reason: String(reason || '').slice(0, 300), pendingId: id });
  return {
    ok: true, pending: true, pendingId: id, path: base, bytes: Buffer.byteLength(content),
    effect: '修改已暂存（待确认，id=' + id + '），项目文件尚未改动。需要开发者在智能体管理页确认后才会写入。',
  };
}

/** 列出待确认的修改（给开发者审核用，含完整内容） */
function listPending() {
  const dir = PENDING_DIR();
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const cf = path.join(dir, meta.id + '.js');
      return Object.assign(meta, { content: fs.existsSync(cf) ? fs.readFileSync(cf, 'utf8') : '' });
    } catch (_) { return null; }
  }).filter(Boolean).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
}

/** 确认并应用一条待确认修改。原文件若已变化则拒绝。 */
function applyPending(id) {
  id = String(id || '');
  if (!PENDING_ID_RE.test(id)) throw new Error('待确认修改的 id 格式不对');
  const dir = PENDING_DIR(), mf = path.join(dir, id + '.json'), sf = path.join(dir, id + '.js');
  if (!fs.existsSync(mf) || !fs.existsSync(sf)) throw new Error('找不到待确认的修改：' + id);
  const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const content = fs.readFileSync(sf, 'utf8');
  const { base, file } = target(meta.base);   // 再次检查文件名与实盘保护
  const curHash = fs.existsSync(file) ? sha1(fs.readFileSync(file)) : '';
  if (curHash !== meta.baseHash) throw new Error('原文件在暂存之后已经被改动，这个待确认修改已过期，请让智能体基于最新文件重新生成');
  const err = checkJs(content); if (err) throw new Error('语法检查没通过，未写入：' + err);
  const r = writeNow(base, file, content, meta.reason, meta.op + '_applied');
  fs.unlinkSync(mf); fs.unlinkSync(sf);
  return r;
}

/** 丢弃一条待确认修改 */
function discardPending(id) {
  id = String(id || '');
  if (!PENDING_ID_RE.test(id)) throw new Error('待确认修改的 id 格式不对');
  const dir = PENDING_DIR();
  for (const f of [id + '.json', id + '.js']) { try { fs.unlinkSync(path.join(dir, f)); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-quant 辅助操作失败不影响主流程 */ swallow('aegnt-quant.unlinkSync', __e); } }
  log({ op: 'discard_pending', pendingId: id });
  return { ok: true, discarded: id };
}

function writeFile(a) {
  const { base, file } = target(a.path);
  if (typeof a.content !== 'string') throw new Error('缺少 content（文件完整内容）');
  if (fs.existsSync(file)) { const old = fs.readFileSync(file, 'utf8'); if (a.content.length < old.length * 0.5) throw new Error('新内容比原文件短一半以上，疑似漏写，已拒绝。小改动请用 edit_file'); }
  return commit(base, file, a.content, a.reason, 'write_file');
}
function editFile(a) {
  const { base, file } = target(a.path);
  if (!fs.existsSync(file)) throw new Error('文件不存在：' + base);
  const old = fs.readFileSync(file, 'utf8'), s = String(a.old_str == null ? '' : a.old_str);
  if (!s) throw new Error('old_str 不能为空');
  const n = old.split(s).length - 1;
  if (n === 0) throw new Error('old_str 在文件里找不到（要和原文逐字一致，包括空格和换行）');
  if (n > 1 && !a.replace_all) throw new Error('old_str 在文件里出现了 ' + n + ' 处，请加长上下文让它唯一，或传 replace_all=true');
  const next = a.replace_all ? old.split(s).join(String(a.new_str == null ? '' : a.new_str)) : old.replace(s, () => String(a.new_str == null ? '' : a.new_str));
  return commit(base, file, next, a.reason, 'edit_file');
}
function restoreFile(a) {
  const { base, file } = target(a.path);
  const list = fs.readdirSync(backDir()).filter((f) => f.endsWith('__' + base)).sort();
  if (!list.length) throw new Error('没有 ' + base + ' 的备份');
  const pick = a.backup ? list.find((f) => f === String(a.backup)) : list[list.length - 1]; if (!pick) throw new Error('找不到这个备份：' + a.backup + '。可用：' + list.slice(-10).join('、'));
  const content = fs.readFileSync(path.join(backDir(), pick), 'utf8');
  const r = commit(base, file, content, '还原到备份 ' + pick, 'restore_file'); r.restoredFrom = pick; return r;
}

async function run(name, args) {
  args = args || {};
  if (name === 'list_klines') return JSON.stringify(listKlines(args));
  if (name === 'klines') { const r = klines(args.symbol, args.interval, Object.assign({}, args, { limit: args.limit || 300 })); return JSON.stringify(r); }   // 直接调工具默认只给最近 300 根（结果太长会被截断）；要批量/长历史请在 run_code 里用 ctx.klines
  if (name === 'write_file') return JSON.stringify(writeFile(args));
  if (name === 'edit_file') return JSON.stringify(editFile(args));
  if (name === 'restore_file') return JSON.stringify(restoreFile(args));
  throw new Error('未知工具：' + name);
}

module.exports = { configure, NAMES, METHODS, run, klines, klineSymbols, listPending, applyPending, discardPending };
