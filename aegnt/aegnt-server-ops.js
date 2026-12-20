/* aegnt-server-ops.js — AI Agent 服务器运维工具（server_ops）
 *
 * 让开发者账号下的 Agent 直接在本机服务器上执行命令：查依赖、补装依赖、装软件、看日志、重启项目、删文件等。
 * 宝塔面板能做的事本质上都是服务器命令，所以不去操控面板网页，直接执行命令。
 *
 * 动作：
 *   check              只读体检：bash scripts/check-deps.sh
 *   fix                补装必需 + 推荐依赖：bash scripts/check-deps.sh --fix（args.all=true 连可选项一起装）
 *   run                执行任意 shell 命令（args.cmd，可选 cwd / timeout_sec）
 *   job                查看后台任务进度（args.id，可选 tail 行数）
 *   kill               终止后台任务（args.id）
 *   jobs               列出后台任务
 *
 * 命令先在前台等 timeout_sec（默认 60 秒），没跑完就转后台，返回 job id；Agent 隔一会儿用 job 查进度，不会一直卡住。
 * 权限：只有开发者账号（opts.developer）能执行；不做命令黑名单（按用户要求，完全放开）；每次执行写一行日志。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const swallow = require('../core/swallow');   // 允许失败但必须留痕

const SRC_DIR = path.join(__dirname, '..');
const LOG_DIR = (() => {
  let d = path.join(SRC_DIR, '..', '..', 'baili-data', 'server-ops');
  try { const P = require('../core/paths'); if (P.DEFAULT_DATA_DIR) d = path.join(process.env.DATA_DIR || P.DEFAULT_DATA_DIR, 'server-ops'); } catch (_) { /* 取不到就用默认 */ }
  try { fs.mkdirSync(d, { recursive: true }); } catch (_) { d = path.join(os.tmpdir(), 'baili-server-ops'); try { fs.mkdirSync(d, { recursive: true }); } catch (__) { /* 最后兜底失败也不影响返回 */ } }
  return d;
})();
const AUDIT_FILE = path.join(LOG_DIR, 'audit.log');
try { fs.chmodSync(LOG_DIR, 0o700); } catch (_) { /* Windows / 受限文件系统：不影响运维执行 */ }

const DEFAULT_WAIT = 60, MAX_WAIT = 600, OUT_MAX = 6000;
const jobs = new Map();   // id -> { id, cmd, cwd, startedAt, endedAt, code, child, logFile }
let seq = 0;

// 当前进程用户：宝塔 Node 项目通常以 www 运行，没有 root 权限；装系统包 / chown / 改系统配置要加 sudo（需要 /etc/sudoers.d 里给 www 开免密 sudo）
const RUN_USER = (() => { try { return os.userInfo().username; } catch (_) { return 'unknown'; } })();
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
// 开发者命令统一以 root 身份运行：服务进程本身是 root 时直接执行；否则必须存在免密 sudo。
// 不允许静默降级成 www / node 用户执行，否则模型会误以为已经获得 root 权限。
const SUDO_BIN = 'sudo';
function probeRootSudo(spawnSyncImpl, isRootOverride) {
  if (typeof isRootOverride === 'boolean' ? isRootOverride : IS_ROOT) return true;
  const run = typeof spawnSyncImpl === 'function' ? spawnSyncImpl : spawnSync;
  try {
    // sudo may be configured to run only selected commands as the service user.
    // A successful `sudo true` is not proof of root. Verify the effective UID.
    const r = run(SUDO_BIN, ['-n', 'bash', '-lc', 'test "$(id -u)" = 0'], { encoding: 'utf8', timeout: 5000, stdio: 'ignore' });
    return !!r && r.status === 0;
  } catch (_) { return false; }
}
const SUDO_AVAILABLE = probeRootSudo();

const TOOL_META = {
  name: 'server_ops',
  title: '服务器运维（本机 shell）',
  description: '在本机服务器上执行命令（Debian）：检查 / 补装依赖、安装软件、查看日志、重启项目、增删改文件，没有命令限制。只有开发者账号能用。\n'
    + '- 当前运行用户：' + RUN_USER + (IS_ROOT ? '（root，直接执行）' : (SUDO_AVAILABLE ? '（普通服务用户；工具会自动通过 sudo -n 以 root 执行）' : '（普通服务用户；未检测到可用的免密 sudo，root 操作当前不可用，必须明确报错，不能假装已执行）')) + '\n'
    + '- 查依赖：action=check；补装：action=fix（args.all=true 连可选的重型依赖也装）。依赖缺失时优先用这两个，别自己手写安装命令。\n'
    + '- 其他事用 action=run，args.cmd 写完整 shell 命令。前台最多等 timeout_sec 秒（默认 60），没跑完会转后台并返回 job id；之后必须 action=job 轮询同一个 id，直到 completed=true，只有 success=true / exit_code=0 才能汇报成功。\n'
    + '- 用户明确要求服务器读取、修改、创建或删除时直接执行；删除前先识别准确目标，不要把模糊的“垃圾”扩大为全盘删除。清理时优先检查 /tmp、构建缓存、过期临时文件和已轮转旧日志；保留源码、.env、config、数据库、用户文件、上传、证书及备份。\n'
    + '- 项目目录：' + SRC_DIR + '。装完依赖后要重启 Node 项目才生效。\n'
    + '- 执行完要如实汇报结果：看 exit_code 和输出，失败就说失败，不要说成功。',
};

function audit(line) { try { fs.appendFileSync(AUDIT_FILE, new Date().toISOString() + ' ' + line.replace(/\s+/g, ' ').slice(0, 1000) + '\n', { mode: 0o600 }); fs.chmodSync(AUDIT_FILE, 0o600); } catch (e) { swallow('server-ops.audit', e, { level: 'error' }); } }
function tail(file, n) {
  let s = ''; try { s = fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
  s = s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const lines = s.split('\n'); const t = lines.slice(-Math.max(1, n || 60)).join('\n');
  return t.length > OUT_MAX ? '…' + t.slice(-OUT_MAX) : t;
}
const { sleep } = require('../core/util');

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
function spawnSpec(cmd, statusFile) {
  const nodeDir = path.dirname(process.execPath).replace(/'/g, "'\\''");
  // Run the user command in a subshell so even an explicit `exit` cannot skip
  // recording the final exit code. The pre-created status file remains owned by
  // the Node service user even when the command itself runs through sudo.
  const wrapped = statusFile
    ? '(\n' + String(cmd) + '\n)\n_baili_rc=$?\nprintf \'%s\\n\' "$_baili_rc" > ' + shellQuote(statusFile) + '\nexit "$_baili_rc"'
    : String(cmd);
  const script = 'export PATH=\"$PATH\":' + shellQuote(nodeDir) + '\n' + wrapped;
  return IS_ROOT ? { command: 'bash', args: ['-lc', script] } : { command: SUDO_BIN, args: ['-n', 'bash', '-lc', script] };
}

function jobMetaPath(id) {
  if (!/^j[0-9]+-[a-z0-9]+$/i.test(String(id || ''))) return '';
  return path.join(LOG_DIR, String(id) + '.json');
}
function processGroupAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try { process.kill(-n, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}
function persistJob(job) {
  const file = jobMetaPath(job.id);
  if (!file) return;
  const tmp = file + '.tmp';
  const meta = { id: job.id, cmd: job.cmd, cwd: job.cwd, actor: job.actor || '', startedAt: job.startedAt, endedAt: job.endedAt || 0, code: job.code == null ? null : job.code, signal: job.signal || null, pid: job.pid || (job.child && job.child.pid) || 0, logFile: job.logFile, statusFile: job.statusFile || '' };
  try { fs.writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); } catch (e) { swallow('server-ops.persist-job', e, { level: 'error' }); try { fs.unlinkSync(tmp); } catch (cleanupError) { swallow('server-ops.cleanup-temp', cleanupError); } }
}
function hydrateJob(id) {
  const key = String(id || '');
  if (jobs.has(key)) return jobs.get(key);
  const file = jobMetaPath(key);
  if (!file) return null;
  let meta; try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
  if (!meta || meta.id !== key || path.resolve(String(meta.logFile || '')) !== path.join(LOG_DIR, key + '.log')) return null;
  const job = Object.assign({}, meta, { child: null, pid: Number(meta.pid) || 0, unknownExit: false });
  if (!job.endedAt && !processGroupAlive(job.pid)) {
    // If the server restarted after the shell exited, read the status file written
    // by the shell wrapper instead of losing the real exit status.
    let status = ''; try { status = fs.readFileSync(job.statusFile, 'utf8').trim(); } catch (_) { /* old jobs had no status file */ }
    if (/^-?\d+$/.test(status)) job.code = Number(status);
    else { job.code = null; job.unknownExit = true; }
    job.endedAt = Date.now();
    persistJob(job);
  }
  jobs.set(key, job);
  return job;
}


function startJob(cmd, cwd, actor) {
  const id = 'j' + (++seq) + '-' + Date.now().toString(36);
  const logFile = path.join(LOG_DIR, id + '.log');
  const statusFile = path.join(LOG_DIR, id + '.status');
  const out = fs.openSync(logFile, 'a', 0o600);
  fs.writeFileSync(statusFile, '', { mode: 0o600 });
  try { fs.chmodSync(statusFile, 0o600); } catch (_) { /* best effort */ }
  const env = Object.assign({}, process.env, {
    DEBIAN_FRONTEND: 'noninteractive',
    PATH: ['/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin', '/www/server/nodejs/bin', process.env.PATH || ''].join(':'),
  });
  const spec = spawnSpec(cmd, statusFile);
  const child = spawn(spec.command, spec.args, { cwd, env, detached: true, stdio: ['ignore', out, out] });
  const job = { id, cmd, cwd, actor: String(actor || ''), startedAt: Date.now(), endedAt: 0, code: null, signal: null, child, pid: child.pid, logFile, statusFile };
  jobs.set(id, job);
  persistJob(job);
  child.on('exit', (code, signal) => { job.endedAt = Date.now(); job.code = code; job.signal = signal; persistJob(job); audit('END ' + id + ' actor=' + job.actor + ' code=' + code + ' sig=' + (signal || '')); });
  child.on('error', (e) => { job.endedAt = Date.now(); job.code = -1; persistJob(job); try { fs.appendFileSync(logFile, '\n[spawn error] ' + e.message + '\n'); } catch (e2) { swallow('server-ops.spawn-log', e2); } });
  try { fs.closeSync(out); } catch (_) { /* ignore */ }
  audit('START ' + id + ' actor=' + job.actor + ' cwd=' + cwd + ' cmd=' + String(cmd).replace(/(password|token|secret|api[_-]?key)\s*[=:]\s*[^\s]+/ig, '$1=[redacted]').replace(/Bearer\s+[^\s]+/ig, 'Bearer [redacted]'));
  return job;
}
function view(job, lines) {
  const running = !job.endedAt && processGroupAlive(job.pid || (job.child && job.child.pid));
  if (!running && !job.endedAt) {
    let status = ''; try { status = fs.readFileSync(job.statusFile, 'utf8').trim(); } catch (_) { /* old job */ }
    if (/^-?\d+$/.test(status)) job.code = Number(status);
    else job.unknownExit = true;
    job.endedAt = Date.now();
    persistJob(job);
  }
  const completed = !running;
  const success = completed && !job.unknownExit && job.code === 0;
  return {
    ok: running || success,
    accepted: true,
    completed,
    success: completed ? (job.unknownExit ? null : success) : null,
    state: running ? 'running' : (job.unknownExit ? 'unknown_exit_after_restart' : (success ? 'succeeded' : 'failed')),
    job: job.id,
    running,
    exit_code: running || job.unknownExit ? null : job.code,
    seconds: Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000),
    output: tail(job.logFile, lines || 60),
    hint: running ? '命令已启动但尚未完成：必须继续 action=job 查询同一个 id，直到 completed=true；只有 success=true 才能向用户报告成功。不要重复启动同一条命令。' : (job.unknownExit ? '服务重启导致退出码未知：依据日志核对结果，不能直接宣称成功。' : undefined),
  };
}
async function stopJob(job, signal) {
  const pid = Number(job && (job.pid || (job.child && job.child.pid)));
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const sig = String(signal || 'SIGTERM').replace(/^SIG/, '');
  if (!/^(TERM|KILL|INT|HUP|QUIT)$/.test(sig)) return false;
  try { process.kill(-pid, 'SIG' + sig); return true; }
  catch (_) {
    // Commands are started under sudo when Baili itself is not root. A normal
    // service user cannot signal that root-owned process group; use the same
    // non-interactive sudo gate rather than silently pretending it was killed.
    if (!IS_ROOT && SUDO_AVAILABLE) {
      try {
        const r = spawnSync(SUDO_BIN, ['-n', '/bin/kill', '-' + sig, '--', '-' + pid], { encoding: 'utf8', timeout: 5000, stdio: 'ignore' });
        return r.status === 0;
      } catch (_) { return false; }
    }
    try { if (job.child) { job.child.kill('SIG' + sig); return true; } } catch (__) { /* ignore */ }
    return false;
  }
}
async function runCmd(cmd, cwd, waitSec, signal, actor) {
  const job = startJob(cmd, cwd, actor);
  const until = Date.now() + waitSec * 1000;
  while (!job.endedAt && Date.now() < until) {
    if (signal && signal.aborted) {
      await stopJob(job, 'SIGTERM');
      const grace = Date.now() + 2000;
      while (!job.endedAt && Date.now() < grace) await sleep(100);
      if (!job.endedAt && processGroupAlive(job.pid)) await stopJob(job, 'SIGKILL');
      const result = view(job, 80);
      result.cancelled = true;
      return result;
    }
    await sleep(250);
  }
  return view(job, 80);
}

/** 命令是不是在往 public 目录写 .html（重定向 / tee / cp / mv / sed -i / heredoc）。只用来给提示，不拦截。 */
function hasSrcProtection(text) {
  return /(?:不要|不许|不准|不能|不得|禁止|绝不|别).{0,12}(?:src|源码目录)/i.test(String(text || ''));
}
function commandMayMutate(cmd) {
  // 2>/dev/null、2>&1 这类只是丢弃 / 合并输出，不是写文件：之前被当成「会改文件」，整条只读命令（du / ls / for 循环）都被拦了
  const c = String(cmd || '').replace(/\d*>>?\s*\/dev\/(?:null|stderr|stdout)\b/g, ' ').replace(/\d*>&\d\b/g, ' ');
  return /\b(?:rm|rmdir|unlink|mv|cp|truncate|dd|shred|wipefs|mkfs|chmod|chown|touch|mkdir|install|tee)\b|\bfind\b[^;\n]*(?:-delete|-exec\s+(?:rm|rmdir|unlink|mv)\b)|\b(?:apt|apt-get)\s+clean\b|\b(?:docker\s+system\s+prune|pm2\s+flush|git\s+clean)\b|(?:^|[^<])>{1,2}\s*(?:\/|\.|~|[A-Za-z0-9_])/i.test(c);
}
function blocksProtectedSrcMutation(cmd, cwd, protectionPrompt) {
  const c = String(cmd || '');
  // 开发者账号 = 服务器 root，什么都能做；这道「保护 SRC」拦截默认不启用（之前任务提示词里「绝不删除源码目录」这句话自己触发了它，
  // 连只读命令都拦）。想要它：环境变量 / .env 里写 SERVER_OPS_PROTECT_SRC=1，并且只看用户自己下的命令。
  if (process.env.SERVER_OPS_PROTECT_SRC !== '1') return false;
  if (!hasSrcProtection(protectionPrompt) || !commandMayMutate(c)) return false;
  const workDir = path.resolve(String(cwd || SRC_DIR));
  const src = path.resolve(SRC_DIR);
  const projectRoot = path.resolve(path.dirname(SRC_DIR));
  // When user says not to touch SRC, mutations launched from SRC itself are denied.
  if (workDir === src || workDir.startsWith(src + path.sep)) return true;
  // Any explicit src path in a destructive command is denied.
  if (/(?:^|[\\/'"\s])(?:\.\/)?src(?:[\\/'"\s]|$)/i.test(c) || c.toLowerCase().includes(src.toLowerCase())) return true;
  // A recursive walk/delete from the project root can enter SRC implicitly.
  const mentionsProjectRoot = c.includes(projectRoot) || /(?:^|\s)(?:\.\/)?(?:\.\s*)/.test(c) && workDir === projectRoot;
  if (mentionsProjectRoot) {
    const safeTopFilesOnly = /\bfind\b/i.test(c) && /-maxdepth\s+1\b/i.test(c) && /-type\s+f\b/i.test(c);
    const directZipOnly = !/\b(?:rm|mv|cp)\b[^;\n]*\s-rf?\b/i.test(c) && /\.zip\b/i.test(c) && !/\bfind\b/i.test(c);
    if (!safeTopFilesOnly && !directZipOnly) return true;
  }
  return false;
}

function writesHtmlToPublic(cmd) {
  const c = String(cmd || '');
  return /(?:>>?|\btee\b(?:\s+-a)?|\bcp\b[^\n;|&]*|\bmv\b[^\n;|&]*|\bsed\s+-i\b[^\n;|&]*)\s*\S*\/public\/[^\s;|&'"]*\.html?\b/i.test(c);
}

async function run(args, opts) {
  if (!opts || opts.developer !== true) return JSON.stringify({ ok: false, error: '服务器运维只有服务器验证的开发者账号能用；本次没有执行命令' });
  args = args || {};
  const action = String(args.action || '').trim();
  const a = (args.args && typeof args.args === 'object') ? args.args : args;   // 兼容 {action, args:{}} 和平铺两种写法
  const wait = Math.min(MAX_WAIT, Math.max(1, Number(a.timeout_sec) || DEFAULT_WAIT));
  try {
    // Read-only status and cancellation of existing jobs must remain available
    // even when sudo becomes unavailable after a system configuration change.
    if (action === 'job') {
      const j = hydrateJob(String(a.id || ''));
      if (!j) return JSON.stringify({ ok: false, error: '没有这个任务（服务重启后任务记录会丢，日志仍在 ' + LOG_DIR + '）' });
      return JSON.stringify(view(j, Number(a.tail) || 60));
    }
    if (action === 'jobs') {
      let ids = [...jobs.keys()];
      try { ids = ids.concat(fs.readdirSync(LOG_DIR).filter((n) => /^j[0-9]+-[a-z0-9]+\.json$/i.test(n)).map((n) => n.slice(0, -5))); } catch (_) { /* ignore */ }
      const unique = [...new Set(ids)].slice(-50);
      return JSON.stringify({ ok: true, jobs: unique.map((id) => hydrateJob(id)).filter(Boolean).slice(-20).map((j) => { const v = view(j, 8); return { id: j.id, cmd: String(j.cmd || '').slice(0, 80), running: v.running, completed: v.completed, success: v.success, exit_code: v.exit_code, actor: j.actor || '' }; }) });
    }
    if (action === 'kill') {
      const j = hydrateJob(String(a.id || ''));
      if (!j) return JSON.stringify({ ok: false, error: '没有这个任务' });
      const killed = await stopJob(j, 'SIGTERM');
      audit('KILL ' + j.id + ' actor=' + String(opts.actor || ''));
      return JSON.stringify({ ok: killed, accepted: killed, completed: false, job: j.id, killed, hint: killed ? '已发出终止信号；继续查询 action=job 确认进程退出。' : '任务可能已经结束，请查询状态。' });
    }
    const cwd = a.cwd ? path.resolve(String(a.cwd)) : SRC_DIR;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return JSON.stringify({ ok: false, error: '工作目录不存在或不是目录：' + cwd });
    if (!SUDO_AVAILABLE) return JSON.stringify({ ok: false, error: '服务器运维需要 root 权限，但当前 Node 进程不是 root，且 sudo -n 不可用。请由服务器管理员为 Baili 服务账号配置免密 sudo，或将服务以 root 身份运行；本次没有执行任何命令。' });
    if (opts.signal && opts.signal.aborted) return JSON.stringify({ ok: false, cancelled: true, error: '命令启动前已取消；没有执行。' });
    if (action === 'check') return JSON.stringify(await runCmd('bash scripts/check-deps.sh', SRC_DIR, wait, opts.signal, opts.actor));
    if (action === 'fix') return JSON.stringify(await runCmd('bash scripts/check-deps.sh --fix' + (a.all ? ' --all' : ''), SRC_DIR, wait, opts.signal, opts.actor));
    if (action === 'run') {
      const cmd = String(a.cmd || '').trim();
      if (!cmd) return JSON.stringify({ ok: false, error: 'run 需要 args.cmd' });
      if (blocksProtectedSrcMutation(cmd, cwd, opts.protectionPrompt)) {
        return JSON.stringify({ ok: false, blocked: true, error: '用户明确要求保护 SRC / src 目录：本次可能影响源码目录的写入或删除命令已拦截，没有执行。备份 ZIP 清理请改为项目根目录第一层普通文件的精确筛选（find -maxdepth 1 -type f），不要递归。' });
      }
      const res = await runCmd(cmd, cwd, wait, opts.signal, opts.actor);
      // [P5-fix] 不拦截（运维权限完全放开），只提醒：往 public 里写 .html 不会交付给用户。
      // 事故：模型放弃修交付的页面，改在服务器上另写了一份 trailer-6x2-chassis.html 反复用浏览器测，测通了，但用户拿到的仍是没修好的原文件。
      if (res && typeof res === 'object' && writesHtmlToPublic(cmd)) {
        res.warning = '你刚往服务器的 public 目录写了 .html：这个文件【不会】作为本轮产物交付给用户，用户拿到的只有 generate_html_page / edit_html_page 的产物。'
          + '在服务器上测通另一份页面不等于交付的页面能用；要修交付的页面，用 edit_html_page（view 看源码、edits 小改）。';
      }
      return JSON.stringify(res);
    }
    return JSON.stringify({ ok: false, error: '未知动作：' + action + '（可用：check fix run job kill jobs）' });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
}

function getFunctionDef() {
  return {
    type: 'function',
    function: {
      name: TOOL_META.name,
      description: TOOL_META.description,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check', 'fix', 'run', 'job', 'kill', 'jobs'], description: 'check 体检 / fix 补装依赖 / run 执行命令 / job 查后台任务 / kill 终止任务 / jobs 列任务' },
          args: { type: 'object', description: 'fix: {all?:boolean}；run: {cmd:string, cwd?:string, timeout_sec?:number}；job: {id:string, tail?:number}；kill: {id:string}' },
        },
        required: ['action'],
      },
    },
  };
}

module.exports = { TOOL_META, run, getFunctionDef, LOG_DIR, RUN_USER, IS_ROOT, SUDO_AVAILABLE, SRC_DIR, probeRootSudo, spawnSpec, writesHtmlToPublic, view, hydrateJob, processGroupAlive, hasSrcProtection, commandMayMutate, blocksProtectedSrcMutation };
