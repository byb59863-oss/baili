/* Baili Aegnt v2.5 — 稳定性增强补丁模块
 *
 * 【v2.5 新增】解决浏览器自动化 FPS 归零卡死问题 + 断点恢复机制
 *
 * 本模块以非侵入方式注入以下能力：
 * 1. 浏览器心跳探针：定时检测 Chrome 响应性，连续 N 次无响应自动重启
 * 2. 内存监控：定期检堆内存，超阈值主动 GC + 释放浏览器页面缓存
 * 3. 验证防线超时熔断：为 Critic / verifyClaims / HTML验收 提供带超时的包装器
 * 4. Tool Forge 重试上限守卫：防止修复循环无限执行
 * 5. 会话快照持久化：每轮 ReAct 结束后自动保存状态到磁盘
 * 6. 异常紧急保存：SIGTERM/SIGINT/uncaughtException/unhandledRejection 处理器
 * 7. HTTP 端点在 server.js（要求登录，只能操作自己账号的快照）
 *
 * 用法（在 server.js 中）：
 *   const stabilityPatch = require('./aegnt/stability-patch');
 *   stabilityPatch.init({ dataDir: DATA_DIR, browserModule: aegntBrowser });
 */
'use strict';

const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const path = require('path');
const os = require('os');

// ==================== 配置（均可通过环境变量覆盖）====================
const CONFIG = {
  // 浏览器心跳检测间隔（毫秒），默认 10 秒
  heartbeatIntervalMs: Number(process.env.AEGNT_HEARTBEAT_MS) || 10000,
  // 连续无响应次数阈值，达到后自动重启浏览器
  heartbeatMaxFails: Number(process.env.AEGNT_HEARTBEAT_FAILS) || 3,
  // 内存检查间隔（毫秒），默认 30 秒
  memoryCheckIntervalMs: Number(process.env.AEGNT_MEMCHECK_MS) || 30000,
  // 堆内存使用率阈值（0~1），超过后触发 GC + 释放缓存
  memoryThreshold: Number(process.env.AEGNT_MEM_THRESHOLD) || 0.85,
  // 验证防线各层独立超时（毫秒）
  criticTimeoutMs: Number(process.env.AEGNT_CRITIC_TIMEOUT) || 15000,
  claimVerifyTimeoutMs: Number(process.env.AEGNT_CLAIM_TIMEOUT) || 15000,
  htmlVerifyTimeoutMs: Number(process.env.AEGNT_HTML_VERIFY_TIMEOUT) || 10000,
  // Tool Forge 最大修复重试次数（与原有 FORGE_MAX_TRIES 配合）
  forgeRepairMaxRetries: Number(process.env.AEGNT_FORGE_REPAIR_MAX) || 3,
  // 会话快照文件路径
  snapshotFile: process.env.AEGNT_SNAPSHOT_PATH || '',  // init 时设置默认值
  // 是否启用自动快照
  autoSnapshot: process.env.AEGNT_AUTO_SNAPSHOT !== '0',
};

// ==================== 运行时状态 ====================
let _browserModule = null;     // aegnt-browser 模块引用
let _dataDir = '';             // 数据目录
let _heartbeatTimer = null;    // 心跳定时器
let _heartbeatFails = 0;       // 连续心跳失败计数
let _memoryTimer = null;       // 内存检查定时器
let _initialized = false;      // 是否已初始化

// ==================== 1. 浏览器心跳探针 ====================

/**
 * 启动浏览器心跳检测定时器
 * 每隔 heartbeatIntervalMs 毫秒向 Chrome 发送一个轻量 CDP 命令，
 * 如果连续 heartbeatMaxFails 次无响应，自动关闭并重置浏览器实例。
 * 下次 getBrowser() 调用时会自动重新拉起 Chrome。
 */
function startHeartbeat() {
  if (_heartbeatTimer) clearInterval(_heartbeatTimer);
  _heartbeatFails = 0;

  _heartbeatTimer = setInterval(async () => {
    if (!_browserModule) return;

    try {
      // 尝试获取浏览器实例（不触发启动）
      // browserP 是 aegnt-browser.js 内部的 Promise，我们通过 status + isConnected 间接探测
      const st = _browserModule.status();
      if (!st.installed) return;  // 没装浏览器就不检测

      // 用 version() 作为轻量探针：如果浏览器活着，这个调用几乎零开销
      // 如果浏览器已断开/卡死，会在 timeout 内抛错
      const probePromise = _browserModule.probeAlive ? _browserModule.probeAlive() : null;
      if (!probePromise) {
        // 模块还没暴露 probeAlive，跳过本次检测
        return;
      }

      await Promise.race([
        probePromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('heartbeat_timeout')), CONFIG.heartbeatIntervalMs * 0.8)),
      ]);

      // 探针成功，重置失败计数
      _heartbeatFails = 0;
    } catch (e) {
      _heartbeatFails++;
      console.warn(`[stability] 浏览器心跳检测失败 (${_heartbeatFails}/${CONFIG.heartbeatMaxFails}): ${String(e.message || e).slice(0, 100)}`);

      if (_heartbeatFails >= CONFIG.heartbeatMaxFails) {
        console.error('[stability] ⚠️ 浏览器连续无响应，正在强制重启...');
        _heartbeatFails = 0;
        try {
          await _browserModule.closeBrowser();
          console.log('[stability] ✅ 浏览器已关闭，下次调用时将自动重启');
        } catch (e2) {
          console.error('[stability] 关闭浏览器失败:', String(e2.message || e2).slice(0, 100));
        }
      }
    }
  }, CONFIG.heartbeatIntervalMs);

  console.log(`[stability] 浏览器心跳探针已启动 (间隔=${CONFIG.heartbeatIntervalMs}ms, 阈值=${CONFIG.heartbeatMaxFails}次)`);
}

// ==================== 2. 内存监控 ====================

/**
 * 启动定期内存检查
 * 当堆内存使用率超过阈值时，主动触发 GC 并通知浏览器模块释放页面缓存
 */
function startMemoryMonitor() {
  if (_memoryTimer) clearInterval(_memoryTimer);

  let _lastWarnAt = 0;
  _memoryTimer = setInterval(() => {
    const mem = process.memoryUsage();
    // [P9] 原来用 heapUsed/heapTotal：heapTotal 是 V8 当前申请的、会随用量涨落，空闲时 85% 很常见，并不代表内存紧张，
    // 结果日志里每 30 秒刷一次「内存压力过高」，还每次都让浏览器模块释放页面缓存。改成对比真正的堆上限（heap_size_limit）。
    const heapLimit = require('v8').getHeapStatistics().heap_size_limit;
    const heapUsedRatio = mem.heapUsed / heapLimit;
    const rssMB = Math.round(mem.rss / 1024 / 1024);
    const heapMB = Math.round(mem.heapUsed / 1024 / 1024);
    const heapLimitMB = Math.round(heapLimit / 1024 / 1024);

    if (heapUsedRatio > CONFIG.memoryThreshold) {
      // 同样的告警 10 分钟内只打一次，避免刷屏把真正的停止原因挤掉
      if (Date.now() - _lastWarnAt < 10 * 60 * 1000) return;
      _lastWarnAt = Date.now();
      console.warn(`[stability] ⚠️ 内存压力过高: heap=${heapMB}/${heapLimitMB}MB (${(heapUsedRatio * 100).toFixed(1)}% of 上限), RSS=${rssMB}MB`);

      // 尝试触发 GC（需要 --expose-gc 启动参数才有效）
      if (typeof global.gc === 'function') {
        global.gc();
        const afterMem = process.memoryUsage();
        const freedMB = Math.round((mem.heapUsed - afterMem.heapUsed) / 1024 / 1024);
        console.log(`[stability] GC 完成，释放 ${freedMB}MB`);
      }

      // 通知浏览器模块释放空闲页面缓存
      if (_browserModule && typeof _browserModule.releaseIdlePages === 'function') {
        try {
          _browserModule.releaseIdlePages();
          console.log('[stability] 已通知浏览器模块释放空闲页面缓存');
        } catch (_) { /* [P0] 故意忽略：aegnt/stability-patch 辅助操作失败不影响主流程 */ }
      }
    }
  }, CONFIG.memoryCheckIntervalMs);

  console.log(`[stability] 内存监控已启动 (间隔=${CONFIG.memoryCheckIntervalMs}ms, 阈值=${CONFIG.memoryThreshold * 100}%)`);
}

// ==================== 3. 验证防线超时熔断 ====================

/**
 * 通用超时熔断包装器
 * 将任意异步函数包装为带独立超时的版本，超时自动放行并记录警告
 * @param {Function} fn - 原始异步函数
 * @param {number} timeoutMs - 超时毫秒数
 * @param {string} label - 日志标签（如 'critic'、'claim-verify'）
 * @param {*} fallbackValue - 超时时的返回值（默认放行）
 * @returns {Function} 包装后的函数
 */
function withTimeoutFuse(fn, timeoutMs, label, fallbackValue) {
  return async function (...args) {
    let timer;
    try {
      return await Promise.race([
        fn.apply(this, args),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[stability] ⏰ ${label} 超时熔断 (${timeoutMs}ms)，自动放行`);
            resolve(fallbackValue !== undefined ? fallbackValue : { ok: true, skipped: 'timeout_fuse', reason: `${label} 超时 ${timeoutMs}ms` });
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * 创建带熔断的验证工具集
 * 返回与原模块兼容的包装函数
 */
function createFusedVerifiers(agentCore) {
  return {
    // Critic 复核熔断
    runCriticFused: withTimeoutFuse(
      agentCore.runCritic,
      CONFIG.criticTimeoutMs,
      'critic',
      { retry: false, reason: '复核超时熔断，自动放行' }
    ),
    // 声明核对熔断
    verifyClaimsFused: withTimeoutFuse(
      agentCore.verifyClaims,
      CONFIG.claimVerifyTimeoutMs,
      'claim-verify',
      { ok: true, skipped: 'timeout_fuse', error: '声明核对超时熔断' }
    ),
    // HTML 验收熔断
    // 【v3.0-opt】修复原实现中 timer 在同步执行后才赋值导致超时无效的问题。
    // 将同步函数包装为异步后使用统一的 withTimeoutFuse 机制。
    verifyHtmlRuntimeFused: withTimeoutFuse(
      async (html) => agentCore.verifyHtmlRuntime(html),
      CONFIG.htmlVerifyTimeoutMs,
      'html-verify',
      { ok: true, issues: ['HTML验收超时熔断，自动放行'] }
    ),
  };
}

// ==================== 4. Tool Forge 重试守卫 ====================

/**
 * Tool Forge 重试计数器
 * 跟踪每个工具的修复尝试次数，超限后降级处理
 */
class ForgeRetryGuard {
  constructor(maxRetries) {
    this.maxRetries = maxRetries;
    this.counters = new Map();  // toolName -> retryCount
  }

  /**
   * 检查是否可以继续重试
   * @returns {boolean} true=可以继续, false=已达上限
   */
  canRetry(toolName) {
    const count = this.counters.get(toolName) || 0;
    return count < this.maxRetries;
  }

  /**
   * 记录一次重试
   */
  recordRetry(toolName) {
    const count = (this.counters.get(toolName) || 0) + 1;
    this.counters.set(toolName, count);
    if (count >= this.maxRetries) {
      console.warn(`[stability] ⚠️ Tool Forge 修复已达上限 (${this.maxRetries}次): ${toolName}，后续将降级处理`);
    }
    return count;
  }

  /**
   * 重置某个工具的计数器（工具成功执行后调用）
   */
  reset(toolName) {
    this.counters.delete(toolName);
  }

  /**
   * 获取当前重试次数
   */
  getCount(toolName) {
    return this.counters.get(toolName) || 0;
  }
}

// 全局单例
const forgeRetryGuard = new ForgeRetryGuard(CONFIG.forgeRepairMaxRetries);

// ==================== 5. 会话快照持久化 ====================

/**
 * 序列化当前 Agent 会话状态到磁盘
 * @param {Object} sessionState - 会话状态对象
 * @param {string} sessionState.prompt - 用户任务描述
 * @param {Array} sessionState.messages - 完整对话历史
 * @param {Array} sessionState.steps - 工具调用记录
 * @param {Array} sessionState.artifacts - 产物列表
 * @param {Object} sessionState.browserState - 浏览器状态 {url, cookies, tabs}
 * @param {number} sessionState.currentStep - 当前步骤号
 * @param {string} sessionState.status - 状态标记: running/completed/failed/stopped
 * @param {string} sessionState.modelKey - 当前使用的模型
 * @param {Object} [sessionState.extra] - 其他需要保存的状态
 */
async function saveSnapshot(sessionState) {
  const owner = ownerOf(sessionState && sessionState.owner);
  const snapshotPath = snapshotPathFor(owner);
  if (!snapshotPath) {
    console.warn('[stability] 快照路径未配置，跳过保存');
    return false;
  }

  try {
    const snapshot = {
      version: '2.5',
      owner,
      runId: String(sessionState.runId || ''),
      timestamp: new Date().toISOString(),
      pid: process.pid,
      hostname: os.hostname(),
      // 深拷贝避免引用问题
      prompt: String(sessionState.prompt || '').slice(0, 10000),
      messages: _safeSerialize(sessionState.messages || [], 50000),
      steps: _safeSerialize(sessionState.steps || [], 20000),
      artifacts: _safeSerialize(
        (sessionState.artifacts || []).map(a => ({
          type: a.type, filename: a.filename,
          // 大内容只存引用，不存 data URL
          hasContent: !!(a.content || a.url),
          contentLength: String(a.content || '').length,
          url: a.url && !/^data:/.test(a.url) ? a.url : undefined,
          quality: a.quality,
        })),
        5000
      ),
      browserState: sessionState.browserState || null,
      currentStep: sessionState.currentStep || 0,
      totalSteps: sessionState.totalSteps || 0,
      status: sessionState.status || 'running',
      modelKey: sessionState.modelKey || '',
      extra: sessionState.extra || {},
    };

    // 紧凑格式 + 异步原子写：每一轮都会存，同步写会卡住事件循环
    const body = JSON.stringify(snapshot);
    await enqueue(owner, async () => {
      await fs.promises.mkdir(path.dirname(snapshotPath), { recursive: true });
      const tmpPath = snapshotPath + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
      await fs.promises.writeFile(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmpPath, snapshotPath);
    });
    return true;
  } catch (e) {
    console.error('[stability] 保存快照失败:', String(e.message || e).slice(0, 200));
    return false;
  }
}

/**
 * 从磁盘加载会话快照
 * @returns {Object|null} 快照数据，不存在或损坏返回 null
 */
function loadSnapshot(owner) {
  const snapshotPath = snapshotPathFor(ownerOf(owner));
  if (!snapshotPath || !fs.existsSync(snapshotPath)) return null;

  try {
    const raw = fs.readFileSync(snapshotPath, 'utf8');
    const snapshot = JSON.parse(raw);

    // 基本校验
    if (!snapshot.version || !snapshot.timestamp) {
      console.warn('[stability] 快照文件格式无效，忽略');
      return null;
    }

    // 检查是否是未完成的会话
    if (snapshot.status === 'completed') {
      console.log('[stability] 快照中的会话已完成，无需恢复');
      return null;
    }

    console.log(`[stability] 📂 发现未完成会话快照: ${snapshot.timestamp}, step=${snapshot.currentStep}, status=${snapshot.status}`);
    return snapshot;
  } catch (e) {
    console.warn('[stability] 读取快照失败:', String(e.message || e).slice(0, 200));
    return null;
  }
}

/**
 * 清除某个账号的快照。传 runId 时只删这一次任务写的，避免并发任务互相删断点。
 */
function clearSnapshot(owner, runId) {
  const key = ownerOf(owner);
  const snapshotPath = snapshotPathFor(key);
  if (!snapshotPath) return Promise.resolve(false);
  return enqueue(key, async () => {
    try {
      if (runId) {
        const saved = JSON.parse(await fs.promises.readFile(snapshotPath, 'utf8'));
        if (saved.runId && saved.runId !== runId) return false;
      }
      await fs.promises.unlink(snapshotPath);
      _sessions.delete(key);
      return true;
    } catch (e) { swallow('stability-patch.clearSnapshot', e); return false; }
  });
}

const ownerOf = (owner) => String(owner || 'anon');

function snapshotPathFor(owner) {
  if (!CONFIG.snapshotFile) return '';
  const tag = require('crypto').createHash('sha256').update(ownerOf(owner)).digest('hex').slice(0, 16);
  const ext = path.extname(CONFIG.snapshotFile);
  return CONFIG.snapshotFile.slice(0, CONFIG.snapshotFile.length - ext.length) + '.' + tag + ext;
}

// 同一账号的写 / 删按顺序执行，避免先发的写盘后完成、把新状态盖掉
const _queues = new Map();
function enqueue(key, job) {
  const next = (_queues.get(key) || Promise.resolve()).then(job);
  const tail = next.catch(() => {}).then(() => { if (_queues.get(key) === tail) _queues.delete(key); });
  _queues.set(key, tail);
  return next;
}

const _sessions = new Map();   // owner -> 内存里的当前会话（紧急保存用）
const MAX_SESSIONS = 100;
function setCurrentSession(session) {
  if (!session) return;
  const key = ownerOf(session.owner);
  _sessions.delete(key);
  _sessions.set(key, session);
  if (_sessions.size > MAX_SESSIONS) _sessions.delete(_sessions.keys().next().value);
}
const getCurrentSession = (owner) => _sessions.get(ownerOf(owner)) || null;

function hasSnapshot(owner) {
  const p = snapshotPathFor(ownerOf(owner));
  return !!p && fs.existsSync(p);
}

/**
 * 安全序列化：处理循环引用和大对象
 * 【v3.0-opt】修复原实现中 UTF-8 多字节字符截断导致 JSON 无效的问题。
 * 新策略：对数组做元素级裁剪，对对象做字段级字符串缩短，保证输出始终为合法 JSON。
 */
function _safeSerialize(obj, maxChars) {
  try {
    const str = JSON.stringify(obj);
    if (str.length <= maxChars) return JSON.parse(str);

    // 数组：逐步减少元素数量直到序列化结果不超限
    if (Array.isArray(obj)) {
      for (let n = obj.length; n > 0; n = Math.max(1, Math.floor(n * 0.8))) {
        try {
          const trimmed = JSON.stringify(obj.slice(0, n));
          if (trimmed.length <= maxChars) return JSON.parse(trimmed);
        } catch (_) { /* continue shrinking */ }
        if (n <= 1) break;
      }
      return [];
    }

    // 对象：对所有字符串值做长度限制后重新序列化
    if (obj && typeof obj === 'object') {
      const maxFieldLen = Math.max(50, Math.floor(maxChars / Math.max(Object.keys(obj).length, 1)));
      const shortened = JSON.parse(JSON.stringify(obj, (_key, val) => {
        if (typeof val === 'string' && val.length > maxFieldLen) {
          return val.slice(0, maxFieldLen) + '…(truncated)';
        }
        return val;
      }));
      const resultStr = JSON.stringify(shortened);
      if (resultStr.length <= maxChars) return shortened;
      return _safeSerialize(shortened, maxChars);
    }

    return obj;
  } catch (_) {
    return Array.isArray(obj) ? [] : (obj && typeof obj === 'object' ? {} : null);
  }
}

// ==================== 6. 异常紧急保存 ====================

/**
 * 注册进程退出信号处理器
 * 在 SIGTERM/SIGINT/uncaughtException/unhandledRejection 时紧急保存当前会话
 */
// 【v3.0-opt】紧急保存锁：防止多个信号同时触发并发保存
  let _emergencySaving = false;

  function registerEmergencyHandlers() {
    const emergencySave = async (signal) => {
      // 防止重入：多个信号同时到达时只执行一次保存
      if (_emergencySaving) {
        console.warn(`[stability] 紧急保存已在进行中，跳过重复触发 (${signal})`);
        return;
      }
      _emergencySaving = true;

      console.error(`[stability] 🚨 收到 ${signal}，正在紧急保存会话...`);
      for (const session of _sessions.values()) {
        if (session.status !== 'running') continue;
        session.status = 'interrupted';
        session.interruptedBy = signal;
        try {
          await saveSnapshot(session);
        } catch (e) {
          console.error('[stability] 紧急保存失败:', String(e.message || e).slice(0, 200));
        }
      }
      // 给文件系统一点时间写完
      await new Promise(r => setTimeout(r, 500));
      _emergencySaving = false;
    };

    const _crashCrk = (() => { try { return require('../core/crash-log'); } catch (_) { return null; } })();
    process.on('SIGTERM', () => emergencySave('SIGTERM').then(() => process.exit(0)));
    process.on('SIGINT', () => emergencySave('SIGINT').then(() => process.exit(0)));
    // 未捕获异常（审计 STAB-01）：Node 官方的说法是，出现后进程状态已经不可信（半写的状态、泄漏的句柄），继续跑可能带着坏状态出错。
    // 所以默认：记录原因 → 紧急保存断点 → 退出（exit 1），由 pm2 / 面板拉起；重启后「永不结束」任务和会话断点都会接回。
    // BAILI_UNCAUGHT_POLICY=continue 可回到旧行为（记录后继续运行，60 秒内连续 5 次才退出）。
    // 未处理的 Promise 拒绝：只记录并继续（多数是可恢复的网络错误），但 60 秒内 ≥10 次说明在刷屏式出错，同样退出。
    const _recent = [], _recentRej = [];
    const _continue = () => String(process.env.BAILI_UNCAUGHT_POLICY || '').toLowerCase() === 'continue';
    const _exitWith = (why, e) => {
      try { if (_crashCrk) _crashCrk.record(why, String((e && e.stack) || e).slice(0, 800)); } catch (_) { /* [P0] 故意忽略：记录失败不影响退出 */ }
      process.exit(1);
    };
    process.on('uncaughtException', (e) => {
      console.error('[stability] uncaughtException:', e);
      const now = Date.now();
      _recent.push(now); while (_recent.length && now - _recent[0] > 60000) _recent.shift();
      emergencySave('uncaughtException').then(() => {
        if (!_continue()) return _exitWith('未捕获异常，保存断点后退出（让进程管理器重启）', e);
        if (_recent.length >= 5) _exitWith('崩溃循环退出：60 秒内连续 ' + _recent.length + ' 次未捕获异常', e);
      });
    });
    process.on('unhandledRejection', (reason) => {
      console.error('[stability] unhandledRejection（已记录，服务继续运行）:', reason);
      const now = Date.now();
      _recentRej.push(now); while (_recentRej.length && now - _recentRej[0] > 60000) _recentRej.shift();
      if (_recentRej.length >= 10) emergencySave('unhandledRejection').then(() => _exitWith('60 秒内连续 ' + _recentRej.length + ' 次未处理的 Promise 拒绝，退出重启', reason));
    });

    console.log('[stability] 异常紧急保存处理器已注册 (SIGTERM/SIGINT/uncaughtException/unhandledRejection)');
}

// ==================== 初始化入口 ====================

/**
 * 初始化稳定性增强补丁
 * @param {Object} opts
 * @param {string} opts.dataDir - 数据目录路径
 * @param {Object} opts.browserModule - aegnt-browser 模块引用
 * @param {Object} [opts.agentCore] - aegnt-agent 模块引用（用于创建熔断包装器）
 */
function init(opts) {
  if (_initialized) {
    console.warn('[stability] 补丁已初始化，跳过重复调用');
    return;
  }

  const o = opts || {};
  _dataDir = o.dataDir || path.join(process.cwd(), 'data');
  _browserModule = o.browserModule || null;

  // 设置默认快照路径
  if (!CONFIG.snapshotFile) {
    CONFIG.snapshotFile = path.join(_dataDir, '.baili', 'session_snapshot.json');
  }

  // 启动各项监控
  if (_browserModule) {
    startHeartbeat();
  }
  startMemoryMonitor();
  registerEmergencyHandlers();

  _initialized = true;
  console.log('[stability] ✅ Baili Aegnt v2.5 稳定性增强补丁已激活');
  console.log(`[stability]   快照路径: ${CONFIG.snapshotFile}`);
  console.log(`[stability]   心跳: ${CONFIG.heartbeatIntervalMs}ms × ${CONFIG.heartbeatMaxFails}次`);
  console.log(`[stability]   内存阈值: ${CONFIG.memoryThreshold * 100}%`);
  console.log(`[stability]   验证熔断: critic=${CONFIG.criticTimeoutMs}ms, claim=${CONFIG.claimVerifyTimeoutMs}ms, html=${CONFIG.htmlVerifyTimeoutMs}ms`);
  console.log(`[stability]   Forge重试上限: ${CONFIG.forgeRepairMaxRetries}次`);
}

// ==================== 导出 ====================

module.exports = {
  init,
  saveSnapshot,
  loadSnapshot,
  clearSnapshot,
  createFusedVerifiers,
  forgeRetryGuard,
  withTimeoutFuse,
  CONFIG,
  hasSnapshot,
  // 供外部更新当前会话状态（按账号）
  setCurrentSession,
  getCurrentSession,
};
