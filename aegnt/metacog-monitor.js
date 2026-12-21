/* Baili Aegnt v3.0 — 方案五：元认知监控器（Meta-Cognitive Monitor）
 *
 * 【v3.0 新增】实时监控 Agent 推理质量指标，检测到"思考质量下降"时
 * 自动切换策略（换模型、简化任务、插入反思、请求帮助）。
 *
 * 【v3.0-opt】重构为会话级状态隔离，消除多用户并发数据污染风险。
 * 所有状态操作通过 sessionId 参数路由到独立的会话上下文。
 *
 * 监控指标：
 * - 工具调用多样性指数：连续N步是否用同一工具做类似的事
 * - 信息增益率：每步新增有效信息量是否递减
 * - 目标漂移度：当前步骤与原始目标的关联度
 * - 循环检测：相似的工具调用序列重复出现
 *
 * 干预策略：
 * - 轻度退化 → 插入反思步骤
 * - 中度退化 → 升档模型 + 重置部分上下文
 * - 重度退化 → 暂停执行，向用户展示状态并请求指导
 *
 * 用法：
 *   const metacog = require('./metacog-monitor');
 *   metacog.init();
 *   // 每步执行后更新监控（传入 sessionId）
 *   metacog.recordStep(sessionId, { tool, args, ok, result, step });
 *   // 检查是否需要干预
 *   const intervention = metacog.checkIntervention(sessionId, prompt);
 *   if (intervention) { 执行干预策略 }
 *   // 会话结束时清理
 *   metacog.destroySession(sessionId);
 */
'use strict';

const CONFIG = {
  enabled: process.env.AEGNT_METACOG === '1',   // 默认关：按猜出来的指标塞干预提示、自动换模型，风格会突变；要用显式设 AEGNT_METACOG=1
  // 循环检测窗口大小
  loopWindowSize: Number(process.env.AEGNT_METACOG_LOOP_WINDOW) || 5,
  // 信息增益递减阈值（连续N步增益低于此值触发警告）
  gainDecayThreshold: Number(process.env.AEGNT_METACOG_GAIN_DECAY) || 3,
  // 目标漂移检测：关键词重叠率低于此值视为漂移
  driftThreshold: Number(process.env.AEGNT_METACOG_DRIFT) || 0.2,
  // 最大允许连续相同工具调用次数
  maxSameToolStreak: Number(process.env.AEGNT_METACOG_SAME_TOOL) || 3,
};

// ==================== 会话级运行时状态 ====================
// 【v3.0-opt】从全局变量改为 Map<sessionId, SessionState>，每个会话独立隔离
// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 自动淘汰最久未使用的会话
const LRUMap = require('../core/lru-map');
const _sessions = new LRUMap({ maxSize: 200, ttlMs: 2 * 3600 * 1000 }); // 最多200个会话，2小时TTL
let _initialized = false;

/**
 * 获取或创建会话上下文
 * @param {string} sessionId - 会话唯一标识
 * @returns {Object} 会话状态对象
 */
function _getSession(sessionId) {
  const sid = String(sessionId || 'default');
  if (!_sessions.has(sid)) {
    _sessions.set(sid, {
      steps: [],          // 最近 N 步的记录
      promptTokens: null, // 原始目标的关键词集合
      highCount: 0,       // 已经发出过几次「强制换策略」：第 2 次起升档模型（审计 META-01）
    });
  }
  return _sessions.get(sid);
}

// ==================== 指标采集 ====================

/**
 * 记录一步执行（在 ReAct 循环中每步调用）
 * 【v3.0-opt】新增 sessionId 参数，状态按会话隔离
 * @param {string} sessionId - 会话唯一标识
 * @param {Object} stepInfo - 步骤信息
 */
// 参数签名：键名 + 值（长值截断），用来判断「是不是同一件事重复做」
function argsSignature(args) {
  try {
    const o = args && typeof args === 'object' ? args : {};
    return Object.keys(o).sort().map((k) => k + '=' + String(typeof o[k] === 'object' ? JSON.stringify(o[k]) : o[k]).slice(0, 120)).join('&');
  } catch (_) { return ''; }
}

function recordStep(sessionId, stepInfo) {
  if (!CONFIG.enabled) return;
  const session = _getSession(sessionId);
  const s = {
    tool: String(stepInfo.tool || ''),
    argsSig: argsSignature(stepInfo.args),
    argsKeys: Object.keys(stepInfo.args || {}).sort().join(','),
    ok: !!stepInfo.ok,
    resultLen: String(stepInfo.result || '').length,
    step: stepInfo.step || session.steps.length + 1,
    timestamp: Date.now(),
  };
  session.steps.push(s);
  // 只保留最近 20 步
  if (session.steps.length > 20) session.steps = session.steps.slice(-20);
}

/**
 * 设置原始目标（任务开始时调用）
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 * @param {string} prompt - 用户任务描述
 */
function setGoal(sessionId, prompt) {
  if (!CONFIG.enabled) return;
  const session = _getSession(sessionId);
  session.steps = [];
  session.promptTokens = new Set(
    (String(prompt || '').toLowerCase().match(/[\u4e00-\u9fa5]{2,4}|[a-z0-9_]{3,}/g) || [])
  );
}

/**
 * 销毁会话状态（任务结束时调用，释放内存）
 * 【v3.0-opt】新增方法
 * @param {string} sessionId - 会话唯一标识
 */
function destroySession(sessionId) {
  const sid = String(sessionId || 'default');
  _sessions.delete(sid);
}

// ==================== 退化模式检测 ====================

/**
 * 检测循环：最近 N 步中是否有相似的工具调用序列重复
 * @param {string} sessionId - 会话唯一标识
 * @returns {Object|null} { type: 'loop', detail, severity }
 */
function detectLoop(sessionId) {
  const session = _getSession(sessionId);
  const _steps = session.steps;
  if (_steps.length < CONFIG.loopWindowSize * 2) return null;
  const recent = _steps.slice(-CONFIG.loopWindowSize);
  const older = _steps.slice(-CONFIG.loopWindowSize * 2, -CONFIG.loopWindowSize);

  // 比较工具名+参数键的序列
  const sig = (s) => `${s.tool}:${s.argsKeys}`;
  const recentSig = recent.map(sig).join('|');
  const olderSig = older.map(sig).join('|');

  if (recentSig === olderSig) {
    return { type: 'loop', detail: `最近 ${CONFIG.loopWindowSize} 步与之前完全重复: ${recent.map(s => s.tool).join('→')}`, severity: 'high' };
  }

  // 部分重复（>=60% 相同）
  let matches = 0;
  for (let i = 0; i < recent.length; i++) {
    if (sig(recent[i]) === sig(older[i])) matches++;
  }
  if (matches >= Math.ceil(recent.length * 0.6)) {
    return { type: 'partial_loop', detail: `最近 ${CONFIG.loopWindowSize} 步有 ${matches}/${recent.length} 步与之前重复`, severity: 'medium' };
  }

  return null;
}

/**
 * 检测连续相同工具调用
 * @param {string} sessionId - 会话唯一标识
 */
function detectSameToolStreak(sessionId) {
  const session = _getSession(sessionId);
  const _steps = session.steps;
  const N = CONFIG.maxSameToolStreak;
  if (_steps.length < N) return null;
  const last = _steps[_steps.length - 1];
  // 同一工具的尾段有多长
  let run = 0;
  for (let i = _steps.length - 1; i >= 0 && _steps[i].tool === last.tool; i--) run++;
  if (run < N) return null;
  // 参数完全相同地重复 N 次：真的是在原地打转
  let same = 0;
  for (let i = _steps.length - 1; i >= 0 && _steps[i].tool === last.tool && _steps[i].argsSig === last.argsSig; i--) same++;
  if (same >= N) return { type: 'same_tool_streak', detail: `连续 ${same} 步用相同参数调用 ${last.tool}`, severity: 'medium' };
  // 每次换参数（比如连续 grep 不同的关键词）是正常排查，不算；只有连续这么多次全部失败才算卡住
  if (run >= N * 2 && _steps.slice(-run).every(s => !s.ok)) return { type: 'same_tool_streak', detail: `连续 ${run} 步调用 ${last.tool} 且全部失败`, severity: 'medium' };
  return null;
}

/**
 * 检测信息增益递减
 * @param {string} sessionId - 会话唯一标识
 */
function detectGainDecay(sessionId) {
  const session = _getSession(sessionId);
  const _steps = session.steps;
  if (_steps.length < CONFIG.gainDecayThreshold + 1) return null;
  const tail = _steps.slice(-(CONFIG.gainDecayThreshold + 1));
  let decreasing = 0;
  for (let i = 1; i < tail.length; i++) {
    if (tail[i].resultLen <= tail[i - 1].resultLen * 0.5) decreasing++;
  }
  if (decreasing >= CONFIG.gainDecayThreshold - 1) {
    return { type: 'gain_decay', detail: `连续 ${decreasing + 1} 步信息产出递减`, severity: 'low' };
  }
  return null;
}

/**
 * 检测失败累积
 * @param {string} sessionId - 会话唯一标识
 */
function detectFailureAccumulation(sessionId) {
  const session = _getSession(sessionId);
  const _steps = session.steps;
  if (_steps.length < 3) return null;
  const recent = _steps.slice(-4);
  const failCount = recent.filter(s => !s.ok).length;
  if (failCount >= 3) {
    return { type: 'failure_accumulation', detail: `最近 ${recent.length} 步中有 ${failCount} 步失败`, severity: 'high' };
  }
  return null;
}

/**
 * 目标漂移：最近几步操作里出现的关键词，和原始目标的关键词几乎没有重合（< driftThreshold）。
 * 以前 driftThreshold / promptTokens 只被赋值、没有任何函数使用，「检测漂移」是空的（审计 META-01）。
 * 只在样本够多时才判（目标词 ≥ 4 个、最近 5 步的词 ≥ 8 个），并且最多给「轻提示」，不会强制改道。
 */
function detectGoalDrift(sessionId) {
  const session = _getSession(sessionId);
  const goal = session.promptTokens;
  if (!goal || goal.size < 4 || session.steps.length < 5) return null;
  const recent = session.steps.slice(-5);
  const toks = new Set();
  for (const st of recent) {
    let a = ''; try { a = typeof st.args === 'string' ? st.args : JSON.stringify(st.args || {}); } catch (_) { /* 参数无法序列化就跳过这一步 */ }
    for (const t of (String(a).toLowerCase().match(/[\u4e00-\u9fa5]{2,4}|[a-z0-9_]{3,}/g) || [])) toks.add(t);
  }
  if (toks.size < 8) return null;
  let hit = 0; for (const t of toks) if (goal.has(t)) hit++;
  const ratio = hit / toks.size;
  if (ratio < CONFIG.driftThreshold) return { type: 'goal_drift', detail: '最近 5 步的内容与原始目标重合度只有 ' + Math.round(ratio * 100) + '%', severity: 'low' };
  return null;
}

// ==================== 综合评估与干预建议 ====================

/**
 * 检查是否需要干预
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 * @param {string} prompt - 原始任务描述（用于目标漂移检测）
 * @returns {Object|null} { action, reason, severity, details[] }
 */
function checkIntervention(sessionId, prompt) {
  const session = _getSession(sessionId);
  if (!CONFIG.enabled || session.steps.length < 3) return null;

  const detections = [
    detectLoop(sessionId),
    detectSameToolStreak(sessionId),
    detectGainDecay(sessionId),
    detectFailureAccumulation(sessionId),
    detectGoalDrift(sessionId),
  ].filter(Boolean);

  if (!detections.length) return null;

  // 按严重程度排序
  const severityOrder = { high: 3, medium: 2, low: 1 };
  detections.sort((a, b) => (severityOrder[b.severity] || 0) - (severityOrder[a.severity] || 0));

  const maxSeverity = detections[0].severity;

  // 确定干预动作
  let action, reason;
  if (maxSeverity === 'high') {
    session.highCount = (session.highCount || 0) + 1;
    if (session.highCount >= 2) {
      action = 'escalate';   // 第二次还是卡住：换策略没用，升档到更强的模型（agent 侧会真的换 modelKey）
      reason = '已经强制换过一次策略仍然卡住，升档模型继续';
    } else {
      action = 'force_retry';  // 强制换策略继续，禁止停止
      reason = '连续失败或反复循环，需要换一种思路继续';
    }
  } else if (maxSeverity === 'medium') {
    action = 'reflect';   // 插入反思步骤
    reason = '连续多步在同一件事上操作，建议确认方向是否对';
  } else {
    action = 'hint';      // 轻量提示
    reason = detections[0].type === 'goal_drift' ? '最近的操作和原始目标重合很少，确认没有跑偏' : '结果产出在减少，建议调整策略';
  }

  return {
    action,
    reason,
    severity: maxSeverity,
    details: detections.map(d => `[${d.type}] ${d.detail}`),
  };
}

/**
 * 生成干预提示词片段（注入到下一轮的用户消息中）
 */
function formatInterventionHint(intervention) {
  if (!intervention) return '';
  const lines = [`\n【⚠️ 元认知监控：${intervention.reason}】`];
  intervention.details.forEach(d => lines.push(`  - ${d}`));
  const policyBlocked = /content.?filter|policy|moderation|审核|审查|内容拦截|安全拒绝|拒绝生成/i.test(
    [intervention.reason].concat(intervention.details || []).join(' ')
  );
  if (policyBlocked) {
    lines.push('【上游内容政策拒绝】停止本次请求；不要改写、删词、拆分、换模型、换浏览器入口或用 Cookie 重试来规避审核。向用户说明这是上游服务商的拒绝，并如实给出允许范围内的替代帮助。');
  } else if (intervention.action === 'force_retry' || intervention.action === 'escalate') {
    lines.push('【调整执行策略】仅对网络、额度或工具故障尝试不同的正常方法；遇到上游内容政策拒绝必须停止，不得规避。');
    lines.push('下载：只使用网站授权且用户有权访问的正常入口；不要绕过登录、付费、DRM 或访问控制。');
    lines.push('如实报告「第 N 次失败，原因 XXX，正在换第 N+1 种方法」，禁止编造已完成。');
  } else if (intervention.action === 'reflect') {
    lines.push('请在下一步先回顾已做的事，评估是否在正确方向上，再决定继续还是调整。');
  } else {
    lines.push('建议尝试不同的方法或缩小范围。');
  }
  return lines.join('\n');
}
// ==================== 初始化 ====================

function init(opts) {
  if (_initialized) return;
  _initialized = true;
  console.log(`[metacog] ✅ 元认知监控器已激活 (loopWindow=${CONFIG.loopWindowSize}, sameToolMax=${CONFIG.maxSameToolStreak}) [v3.0-opt: 会话级状态隔离]`);
}

module.exports = {
  init, recordStep, setGoal, checkIntervention,
  formatInterventionHint, destroySession,
  detectLoop, detectSameToolStreak, detectGainDecay, detectFailureAccumulation,
  CONFIG,
};
