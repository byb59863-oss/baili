/* [P9] 停止原因记录：服务器每次停下来都要留下「为什么」。
 *
 * 背景：宝塔「项目日志」只有几 KB，重启一次就被清空；而进程被系统 OOM / 面板强杀（SIGKILL）时，
 *       Node 自己什么都来不及打印，所以早上醒来只看到「停了」，看不到原因。
 *
 * 做法（日志写到 DATA_DIR/.baili/stop-reasons.log，重启不会被清；同时打到项目日志里，前缀 [停止原因]）：
 *  1. 能捕获的：SIGTERM / SIGINT / SIGHUP / SIGQUIT / 未捕获异常 / 未处理的 Promise 拒绝 / process.exit(code) —— 都记原因、时间、当时内存、正在跑的任务。
 *  2. 不能捕获的（SIGKILL / OOM / 断电）：每 10 秒写一次「心跳状态文件」(run-state.json)，正常退出会标 clean=true。
 *     下次启动发现上次没有 clean → 记「上次未正常退出」，附最后心跳时间、当时 RSS / 系统剩余内存 / 占内存最大的进程，
 *     并对比 cgroup 的 oom_kill 计数、尝试读 dmesg 里的 "Killed process" —— 能直接证明是不是被 OOM 杀的。
 *  3. Node 自己的致命错误（堆内存爆了）会自动写诊断报告到 DATA_DIR/.baili/reports/。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');
const cp = require('child_process');
const { swallow } = require('./swallow');

const MB = 1024 * 1024;
let _dir = null, _logFile = null, _stateFile = null, _reportDir = null;
let _inited = false, _timer = null, _scanTimer = null, _healthTimer = null;
let _getExtra = () => ({});
let _lastTop = [];
let _shuttingDown = false;
let _lastSignal = '';
let _exitLogged = false;

function bj(d) { return new Date((d || new Date()).getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19); }
function stamp(d) { d = d || new Date(); return d.toISOString() + '（北京 ' + bj(d) + '）'; }
function mb(n) { return Math.round(Number(n || 0) / MB); }

function appendLine(line) {
  if (!_logFile) return;
  try {
    try { if (fs.statSync(_logFile).size > 2 * MB) fs.renameSync(_logFile, _logFile + '.1'); } catch (e) { swallow('crash-log.rotate', e); }
    fs.appendFileSync(_logFile, line + '\n');
  } catch (e) { swallow('crash-log.append', e); }
}

/** 记一条「停止原因 / 重要事件」：写文件 + 打到项目日志 */
function record(kind, text) {
  const line = '[' + stamp() + '] [' + kind + '] pid=' + process.pid + ' ' + text;
  appendLine(line);
  try { console.error('[停止原因] ' + line); } catch (_) { /* [P0] 故意忽略：控制台写入失败不影响主流程 */ }
  return line;
}

// ---------- 系统信息 ----------
function readNum(f) { try { const s = fs.readFileSync(f, 'utf8').trim(); return s === 'max' ? Infinity : Number(s); } catch (_) { return null; } }
function readOomKill() {
  // cgroup v2
  try { const m = fs.readFileSync('/sys/fs/cgroup/memory.events', 'utf8').match(/oom_kill\s+(\d+)/); if (m) return Number(m[1]); } catch (_) { /* 不是 cgroup v2 */ }
  // cgroup v1
  try { const m = fs.readFileSync('/sys/fs/cgroup/memory/memory.oom_control', 'utf8').match(/oom_kill\s+(\d+)/); if (m) return Number(m[1]); } catch (_) { /* 内核太老或不在 cgroup 里 */ }
  return null;
}
function cgroupMem() {
  const max = readNum('/sys/fs/cgroup/memory.max') ?? readNum('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const cur = readNum('/sys/fs/cgroup/memory.current') ?? readNum('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  return { limit: (max && max < 1e15) ? max : null, current: cur };
}
function topProcs(n) {
  const out = [];
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const rss = Number(fs.readFileSync('/proc/' + pid + '/statm', 'utf8').split(' ')[1]) * 4096;
        const comm = fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim();
        out.push({ pid: Number(pid), comm, rssMB: mb(rss) });
      } catch (_) { /* 进程刚好退出：跳过 */ }
    }
  } catch (_) { return []; }
  out.sort((a, b) => b.rssMB - a.rssMB);
  return out.slice(0, n || 5);
}
function snapshot() {
  const m = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const cg = cgroupMem();
  let extra = {};
  try { extra = _getExtra() || {}; } catch (_) { /* [P0] 故意忽略：取任务状态失败不影响记录 */ }
  return {
    pid: process.pid,
    startedAt: _startedAt,
    lastBeat: Date.now(),
    clean: false,
    uptimeSec: Math.round(process.uptime()),
    rssMB: mb(m.rss), heapUsedMB: mb(m.heapUsed), heapLimitMB: mb(hs.heap_size_limit),
    sysFreeMB: mb(os.freemem()), sysTotalMB: mb(os.totalmem()),
    cgroupLimitMB: cg.limit ? mb(cg.limit) : null, cgroupUsedMB: cg.current != null ? mb(cg.current) : null,
    oomKill: readOomKill(),
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    top: _lastTop,
    extra,
  };
}
const _startedAt = Date.now();

function writeState(patch) {
  if (!_stateFile) return;
  try {
    const st = Object.assign(snapshot(), patch || {});
    const tmp = _stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, _stateFile);
  } catch (e) { swallow('crash-log.state', e); }
}

function describeState(s) {
  if (!s) return '（无）';
  const parts = [
    '最后心跳 ' + stamp(new Date(s.lastBeat)),
    '已运行 ' + Math.round((s.uptimeSec || 0) / 60) + ' 分钟',
    'Node RSS ' + s.rssMB + 'MB / 堆 ' + s.heapUsedMB + 'MB（上限 ' + s.heapLimitMB + 'MB）',
    '系统剩余内存 ' + s.sysFreeMB + 'MB / 共 ' + s.sysTotalMB + 'MB',
  ];
  if (s.cgroupLimitMB) parts.push('容器内存上限 ' + s.cgroupLimitMB + 'MB，已用 ' + s.cgroupUsedMB + 'MB');
  if (s.top && s.top.length) parts.push('占内存最大的进程：' + s.top.map((p) => p.comm + '(' + p.pid + ') ' + p.rssMB + 'MB').join('、'));
  const jobs = s.extra && s.extra.jobs;
  if (jobs && jobs.length) parts.push('当时在跑的任务：' + jobs.map((j) => j.id + (j.forever ? '[永不结束]' : '') + ' 已跑' + j.runMin + '分钟').join('、'));
  if (s.extra && s.extra.phones != null) parts.push('当时在线手机 ' + s.extra.phones + ' 台');
  return parts.join('；');
}

function dmesgHints() {
  try {
    const out = cp.execFileSync('dmesg', ['-T'], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * MB });
    const hits = out.split('\n').filter((l) => /killed process|out of memory|oom-kill|oom_reaper/i.test(l)).slice(-5);
    return hits;
  } catch (_) { return null; }
}

/** 启动时检查：上一次是不是没正常退出 */
function checkPrevious() {
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(_stateFile, 'utf8')); } catch (_) { /* 第一次运行 / 文件坏了 */ }
  if (!prev) return null;
  if (prev.clean) {
    return { clean: true, prev };
  }
  const downMin = Math.max(0, Math.round((Date.now() - prev.lastBeat) / 60000));
  const nowOom = readOomKill();
  const lines = [];
  lines.push('上一次运行（pid=' + prev.pid + '）没有留下退出记录，进程是被「硬杀」的：' + describeState(prev) + '；从最后心跳到现在过了约 ' + downMin + ' 分钟。');
  const evidence = [];
  if (prev.oomKill != null && nowOom != null && nowOom > prev.oomKill) evidence.push('cgroup 的 oom_kill 计数从 ' + prev.oomKill + ' 涨到 ' + nowOom + '（确认：被系统因内存不足杀掉）');
  const dm = dmesgHints();
  if (dm && dm.length) evidence.push('dmesg 里有：' + dm.join(' | '));
  try {
    const reps = fs.readdirSync(_reportDir).filter((f) => /\.json$/.test(f)).map((f) => ({ f, t: fs.statSync(path.join(_reportDir, f)).mtimeMs })).filter((x) => x.t >= prev.lastBeat - 60000).sort((a, b) => b.t - a.t);
    if (reps.length) evidence.push('Node 致命错误报告：' + path.join(_reportDir, reps[0].f) + '（多半是 JS 堆内存爆了）');
  } catch (_) { /* 没有报告目录 */ }
  if (evidence.length) lines.push('证据：' + evidence.join('；'));
  else {
    const low = prev.sysTotalMB && prev.sysFreeMB != null && prev.sysFreeMB < Math.max(80, prev.sysTotalMB * 0.05);
    lines.push('没有找到 OOM 直接证据（读 dmesg 可能需要 root）。' + (low ? '但最后心跳时系统剩余内存只有 ' + prev.sysFreeMB + 'MB，最像是内存不足被杀。' : '可能原因：面板 / pm2 强制重启（SIGKILL）、服务器重启或断电。') + '请在服务器上执行：dmesg -T | grep -i -E "killed process|out of memory"  和  last -x | head 查看。');
  }
  return { clean: false, prev, text: lines.join(' ') };
}

function install() {
  const onSignal = (sig) => () => {
    _lastSignal = sig;
    _shuttingDown = true;
    record('收到信号', sig + '：有人 / 面板 / pm2 / 系统要求本进程停止（不是程序自己崩的）。当时状态：' + describeState(snapshot()));
  };
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, onSignal(sig));   // 退出由 server.js / stability-patch 里原有的处理器完成，这里只记原因
  for (const sig of ['SIGHUP', 'SIGQUIT']) {   // 这两个原本是直接终止；加了监听就不会自己退了，所以记完要自己退
    process.on(sig, () => { onSignal(sig)(); setTimeout(() => process.exit(128 + (sig === 'SIGHUP' ? 1 : 3)), 300); });
  }
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    record('未捕获异常', '(' + origin + ') ' + String((err && err.stack) || err).slice(0, 1500));
  });
  process.on('unhandledRejection', (reason) => {
    record('未处理的Promise拒绝', String((reason && reason.stack) || reason).slice(0, 1500) + '（服务已继续运行，没有因此退出）');
  });
  process.on('disconnect', () => record('IPC断开', '和父进程（pm2 / 面板）的通道断了，通常说明管理进程被停掉或重启。'));
  process.on('exit', (code) => {
    if (_exitLogged) return;
    _exitLogged = true;
    const why = _lastSignal ? '因信号 ' + _lastSignal + ' 退出' : (code === 0 ? '正常退出（process.exit(0) / 事件循环空了）' : '异常退出，退出码 ' + code + '（见前面的「未捕获异常」或日志）');
    record('进程退出', why + '，已运行 ' + Math.round(process.uptime() / 60) + ' 分钟。');
    writeState({ clean: true, exitCode: code, exitReason: why, lastBeat: Date.now() });
  });
  try {
    process.report.directory = _reportDir;
    process.report.reportOnFatalError = true;
    process.report.reportOnUncaughtException = false;
    process.report.reportOnSignal = false;
  } catch (_) { /* 旧版本 Node 没有 process.report：跳过 */ }
}

/**
 * opts: { dataDir, getExtra: () => ({jobs:[...], phones:n}), install: true, beatMs: 10000 }
 * 返回 checkPrevious() 的结果（给调用方决定要不要做别的事，比如恢复任务）
 */
function init(opts) {
  const o = opts || {};
  if (_inited) return null;
  _inited = true;
  _dir = path.join(o.dataDir || path.join(process.cwd(), 'data'), '.baili');
  _reportDir = path.join(_dir, 'reports');
  try { fs.mkdirSync(_reportDir, { recursive: true }); } catch (_) { /* [P0] 故意忽略：目录创建失败时下面写文件也会静默失败 */ }
  _logFile = path.join(_dir, 'stop-reasons.log');
  _stateFile = path.join(_dir, 'run-state.json');
  if (typeof o.getExtra === 'function') _getExtra = o.getExtra;

  const prev = checkPrevious();
  if (prev && !prev.clean) record('上次未正常退出', prev.text);
  else if (prev && prev.clean) {
    const p = prev.prev;
    appendLine('[' + stamp() + '] [上次正常退出] ' + (p.exitReason || '') + '，退出时间 ' + stamp(new Date(p.lastBeat)));
  }
  record('启动', '服务器启动。Node ' + process.version + '，内存上限(堆) ' + mb(v8.getHeapStatistics().heap_size_limit) + 'MB，系统内存 ' + mb(os.totalmem()) + 'MB。');

  if (o.install !== false) install();
  _lastTop = topProcs(5);
  writeState();
  const beat = o.beatMs || 10000;
  _timer = setInterval(() => writeState(), beat); if (_timer.unref) _timer.unref();
  _scanTimer = setInterval(() => { _lastTop = topProcs(5); }, 30000); if (_scanTimer.unref) _scanTimer.unref();
  _healthTimer = setInterval(() => {
    const s = snapshot();
    console.log('[health] 运行 ' + Math.round(s.uptimeSec / 60) + ' 分钟｜RSS ' + s.rssMB + 'MB｜系统剩余内存 ' + s.sysFreeMB + 'MB｜任务 ' + ((s.extra.jobs || []).length) + ' 个｜手机 ' + (s.extra.phones == null ? '-' : s.extra.phones) + ' 台');
  }, 30 * 60 * 1000); if (_healthTimer.unref) _healthTimer.unref();
  return prev;
}

function isShuttingDown() { return _shuttingDown; }
function markShuttingDown(reason) { _shuttingDown = true; if (reason) _lastSignal = _lastSignal || reason; }
function readTail(n) {
  try {
    const lines = fs.readFileSync(_logFile, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-(n || 100));
  } catch (_) { return []; }
}
function paths() { return { dir: _dir, log: _logFile, state: _stateFile, reports: _reportDir }; }
function stop() { for (const t of [_timer, _scanTimer, _healthTimer]) if (t) clearInterval(t); _timer = _scanTimer = _healthTimer = null; _inited = false; }

module.exports = { init, record, readTail, paths, isShuttingDown, markShuttingDown, writeState, describeState, snapshot, stop };
