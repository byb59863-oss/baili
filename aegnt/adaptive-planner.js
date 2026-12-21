/* Baili Aegnt v3.0 — 方案三：自适应规划引擎（Adaptive Planning Engine）
 *
 * 【v3.0 新增】复杂任务先分解为子任务树，带依赖关系和验收标准，
 * 执行中根据实际结果动态调整计划，支持并行执行无依赖子任务。
 *
 * 核心机制：
 * 1. 规划阶段：专用模型调用生成结构化 JSON 计划
 * 2. 执行器：按计划驱动 ReAct 循环，每完成子任务检查验收标准
 * 3. 动态修订：连续失败/新信息/用户补充需求时触发局部重规划
 * 4. 与 v2.5 快照集成：计划状态纳入 session_snapshot.json
 * 5. 简单任务快速通道：跳过规划直接进入 ReAct
 *
 * 用法：
 *   const planner = require('./adaptive-planner');
 *   planner.init();
 *   // 判断是否需要规划
 *   if (planner.shouldPlan(prompt, attachments)) {
 *     const plan = await planner.generatePlan({ prompt, tools, chatOnce, deps, modelKey });
 *     // 按计划执行...
 *     planner.updatePlan(plan, subtaskId, status);
 *   }
 */
'use strict';

// ==================== 配置 ====================
const CONFIG = {
  enabled: process.env.AEGNT_PLANNER === '1',   // 默认关：额外调一次模型生成计划并注入，会把模型钉死在凭空计划上；要用显式设 AEGNT_PLANNER=1
  // [P2] 智能化：自适应规划触发优化 — 降低复杂度阈值从80到50，提高触发率
  complexityThreshold: Number(process.env.AEGNT_PLAN_THRESHOLD) || 50,
  maxSubtasks: Number(process.env.AEGNT_PLAN_MAX_SUBTASKS) || 12,
  maxRevisions: Number(process.env.AEGNT_PLAN_MAX_REVISIONS) || 3,
  simplePatterns: /^(打开|关闭|关掉|退出|切换|换|看一下|查一下|搜一下|帮我|请)/,
  // [P2] 智能化：新增补充触发条件配置
  // 连续失败步数达到此值时触发重规划
  failStreakThreshold: Number(process.env.AEGNT_PLAN_FAIL_STREAK) || 3,
  // 上下文消息数接近此值时触发规划（防止窗口溢出）
  contextWindowThreshold: Number(process.env.AEGNT_PLAN_CONTEXT_LIMIT) || 50,
  // 最小触发间隔（毫秒），避免过度触发
  minTriggerIntervalMs: Number(process.env.AEGNT_PLAN_MIN_INTERVAL) || 30000,
  // 【提速】出一份 JSON 计划不需要深度思考；原来固定 high，是开工前最慢的一次模型调用。AEGNT_PLAN_EFFORT=high 即旧行为。
  planEffort: ['low', 'medium', 'high'].includes(process.env.AEGNT_PLAN_EFFORT) ? process.env.AEGNT_PLAN_EFFORT : 'low',
};

// [P3] 触发频率限制：按 sessionKey（或 taskId）分别记录，不再所有用户共用一个全局时间戳。
// 用 LRUMap 存，防止长期运行时 key 无限增长。没有 sessionKey 时无法归属，不做限流。
const LRUMap = require('../core/lru-map');
const _lastTriggerBySession = new LRUMap({ maxSize: 2000, ttlMs: 60 * 60 * 1000 });
const toIds = (list) => (Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);

function normalizeSubtasks(items, opts) {
  const o = opts || {};
  const existingIds = new Set(toIds(o.existingIds));
  if (!Array.isArray(items) || !items.length || items.length > CONFIG.maxSubtasks) return null;
  const subtasks = [];
  const ids = new Set(existingIds);
  for (let i = 0; i < items.length; i++) {
    const source = items[i];
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const id = Number(source.id) || i + 1;
    const desc = String(source.desc || '').trim().slice(0, 300);
    const acceptance = String(source.acceptance || '').trim().slice(0, 200);
    if (!Number.isInteger(id) || id < 1 || ids.has(id) || !desc || !acceptance) return null;
    ids.add(id);
    const rawDeps = source.dependsOn == null ? [] : source.dependsOn;
    if (!Array.isArray(rawDeps)) return null;
    const dependsOn = rawDeps.map(Number);
    if (dependsOn.some((dep) => !Number.isInteger(dep) || dep < 1) || new Set(dependsOn).size !== dependsOn.length || dependsOn.includes(id)) return null;
    subtasks.push({ id, desc, dependsOn, acceptance, status: 'pending', result: '', retries: 0 });
  }
  const knownIds = new Set([...existingIds, ...subtasks.map((s) => s.id)]);
  if (subtasks.some((s) => s.dependsOn.some((id) => !knownIds.has(id)))) return null;
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const visiting = new Set();
  const visited = new Set();
  const hasCycle = (id) => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    const st = byId.get(id);
    if (st && st.dependsOn.some((dep) => byId.has(dep) && hasCycle(dep))) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (subtasks.some((s) => hasCycle(s.id))) return null;
  return subtasks;
}

function _sessionKeyOf(ctx) {
  const k = ctx && (ctx.sessionKey || ctx.taskId);
  return k ? String(k) : '';
}
/** 清除某个会话的限流记录（会话结束时调用）；不传则清空全部（测试用） */
function resetRateLimit(sessionKey) {
  if (sessionKey) _lastTriggerBySession.delete(String(sessionKey));
  else _lastTriggerBySession.clear();
}

// ==================== 计划数据结构 ====================
/**
 * Plan 对象结构：
 * {
 *   id: string,
 *   goal: string,           // 标准化目标描述
 *   strategy: string,       // direct / multi_step / forge_needed / browser_heavy
 *   subtasks: [{
 *     id: number,
 *     desc: string,         // 子任务描述
 *     dependsOn: number[],  // 依赖的子任务 ID
 *     acceptance: string,   // 验收标准
 *     status: string,       // pending / running / done / failed / skipped
 *     result: string,       // 执行结果摘要
 *     retries: number,      // 重试次数
 *   }],
 *   estimatedSteps: number,
 *   revisionCount: number,
 *   createdAt: string,
 *   updatedAt: string,
 * }
 */

// ==================== 复杂度评估 ====================

/**
 * 纯决策函数：不读写任何模块级状态，时间和上次触发时间都由调用方传入，便于测试。
 * @param {string} prompt
 * @param {Array} attachments
 * @param {Object} [ctx] { phase: 'start'|'runtime', now, lastTriggerAt, failStreak, messageCount, stepsWithoutOutput }
 *   phase='start'（默认）：任务开头，按任务文本判断是否需要规划；
 *   phase='runtime'：任务进行中，只看运行时信号（连续失败 / 无有效输出 / 上下文过长），不再看任务文本，
 *                    否则同一个 prompt 每一步都会重复触发。
 * @returns {{plan:boolean, kind:string, reason:string}} kind: 'recovery' | 'context' | 'initial' | 'none'
 *   kind='recovery'（连续失败/无输出）不受限流约束；其余受 minTriggerIntervalMs 限流。
 */
function decidePlan(prompt, attachments, ctx) {
  const c = ctx || {};
  const NO = (reason) => ({ plan: false, kind: 'none', reason });
  if (!CONFIG.enabled) return NO('disabled');
  const t = String(prompt || '').trim();
  const now = Number.isFinite(c.now) ? c.now : Date.now();
  const last = Number.isFinite(c.lastTriggerAt) ? c.lastTriggerAt : 0;
  const limited = last > 0 && now - last < CONFIG.minTriggerIntervalMs;

  // 失败恢复型触发：不受限流，也不看「简单指令」——越是失败越需要换路
  if (c.failStreak >= CONFIG.failStreakThreshold) {
    return { plan: true, kind: 'recovery', reason: '连续失败 ' + c.failStreak + ' 步' };
  }
  if (c.stepsWithoutOutput >= 4) {
    return { plan: true, kind: 'recovery', reason: '连续 ' + c.stepsWithoutOutput + ' 步无有效输出' };
  }

  // 上下文接近上限：受限流
  if (c.messageCount >= CONFIG.contextWindowThreshold) {
    return limited ? NO('rate_limited') : { plan: true, kind: 'context', reason: '上下文消息数 ' + c.messageCount + ' 接近上限' };
  }

  if (c.phase === 'runtime') return NO('no_runtime_signal');

  // ---- 以下是任务开头的文本判断 ----
  if (limited) return NO('rate_limited');
  if (CONFIG.simplePatterns.test(t) && t.length < 40) return NO('simple');

  const attachCount = Array.isArray(attachments) ? attachments.length : 0;
  const complexity = t.length + attachCount * 30;

  const multiStepWords = /然后|接着|再|之后|同时|并且|以及|还要|另外|第一步|第二步|先.*再|分析.*然后|设计.*实现/i;
  if (multiStepWords.test(t)) return { plan: true, kind: 'initial', reason: '多步骤关键词' };

  const complexKeywords = /分析|审计|研究|对比|评估|优化|重构|设计|实现|搭建|部署|迁移|集成|测试|验证|排查|诊断|监控|运营|管理|批量|自动化|工作流|pipeline|workflow/i;
  if (complexKeywords.test(t) && t.length > 15) return { plan: true, kind: 'initial', reason: '复杂度关键词' };

  if (complexity >= CONFIG.complexityThreshold) return { plan: true, kind: 'initial', reason: '复杂度 ' + complexity };
  return NO('below_threshold');
}

/**
 * 判断是否需要显式规划（兼容旧接口，返回 boolean）。
 * 限流状态按 ctx.sessionKey / ctx.taskId 分别记录；没有 sessionKey 则不限流。
 * 时间可通过 ctx.now 注入。
 */
function shouldPlan(prompt, attachments, runtimeCtx) {
  const ctx = runtimeCtx || {};
  const key = _sessionKeyOf(ctx);
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const lastTriggerAt = key ? (_lastTriggerBySession.get(key) || 0) : 0;
  const d = decidePlan(prompt, attachments, Object.assign({}, ctx, { now, lastTriggerAt }));
  if (d.plan) {
    console.log('[planner] 触发规划：' + d.reason);
    // 恢复型触发不占用限流额度，避免失败恢复把后续正常触发也挤掉
    if (key && d.kind !== 'recovery') _lastTriggerBySession.set(key, now);
  }
  return d.plan;
}

// ==================== 计划生成 ====================

/**
 * 构建规划提示词
 */
function buildPlanningPrompt(ctx) {
  const toolNames = (ctx.tools || []).map(t => {
    if (typeof t === 'string') return t;
    return (t && t.function && t.function.name) || '';
  }).filter(Boolean);

  const sys = `你是任务规划师。将用户的任务分解为可执行的子任务计划。
输出严格的 JSON 格式（不要 Markdown 围栏，不要其他文字）：
{
  "goal": "一句话标准化目标",
  "strategy": "direct 或 multi_step 或 forge_needed 或 browser_heavy",
  "subtasks": [
    {"id": 1, "desc": "具体要做什么", "dependsOn": [], "acceptance": "怎样算完成"},
    {"id": 2, "desc": "...", "dependsOn": [1], "acceptance": "..."}
  ],
  "estimatedSteps": 预估总步数
}

规则：
1. subtasks 最多 ${CONFIG.maxSubtasks} 个，每个要具体、可执行、有明确验收标准
2. dependsOn 写依赖的子任务 id 数组，无依赖写空数组
3. strategy 选择：能一步完成=direct；需要多步=multi_step；缺工具=forge_needed；主要靠浏览器=browser_heavy
4. 如果任务很简单（一问一答），subtasks 只写一个即可
5. 不要包含"告诉用户结果"这种交付步骤，那是自动的
6. 每个 id 唯一；依赖必须指向本计划中的其他 id，不能自依赖或形成循环
7. 验收标准要可观察、可验证，不能只写"完成即可"`;

  const user = `用户任务：${String(ctx.prompt || '').slice(0, 2000)}
可用工具：${toolNames.join('、') || '无'}
${ctx.attachments && ctx.attachments.length ? '附件：' + ctx.attachments.map(a => a.name || 'unnamed').join('、') : ''}

请生成执行计划：`;

  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

/**
 * 生成结构化计划
 * @param {Object} ctx - { prompt, tools, attachments, chatOnce, deps, modelKey }
 * @returns {Object|null} Plan 对象，或 null（不需要规划/生成失败）
 */
async function generatePlan(ctx) {
  if (!CONFIG.enabled) return null;

  try {
    const messages = buildPlanningPrompt(ctx);
    let planText = '';

    if (typeof ctx.chatOnce === 'function' && ctx.deps) {
      const r = await ctx.chatOnce(ctx.deps, ctx.modelKey, messages, undefined, CONFIG.planEffort, 2000);
      planText = String((r.message && r.message.content) || '');
    } else {
      return null;
    }

    // 解析 JSON
    const parsed = _parsePlanJson(planText);
    const subtasks = parsed && normalizeSubtasks(parsed.subtasks);
    if (!parsed || !subtasks) {
      console.warn('[planner] 计划解析失败，回退到直接执行');
      return null;
    }

    // 规范化
    const plan = {
      id: 'plan_' + Date.now().toString(36),
      goal: String(parsed.goal || ctx.prompt || '').slice(0, 500),
      strategy: ['direct', 'multi_step', 'forge_needed', 'browser_heavy'].includes(parsed.strategy) ? parsed.strategy : 'multi_step',
      subtasks,
      estimatedSteps: Math.min(50, Math.max(1, Number(parsed.estimatedSteps) || parsed.subtasks.length * 3)),
      revisionCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    console.log(`[planner] ✅ 计划已生成: ${plan.subtasks.length} 个子任务, 策略=${plan.strategy}, 预估${plan.estimatedSteps}步`);
    return plan;
  } catch (e) {
    console.warn('[planner] 计划生成失败:', String(e.message || e).slice(0, 100));
    return null;
  }
}

/**
 * 宽容解析计划 JSON
 */
function _parsePlanJson(text) {
  const t = String(text || '').trim();
  // 尝试直接解析
  try { return JSON.parse(t); } catch (_) { /* [P0] 故意忽略：JSON解析失败尝试下一种策略 */ }
  // 尝试提取 JSON 块
  const fenceMatch = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) { try { return JSON.parse(fenceMatch[1].trim()); } catch (_) { /* [P0] 故意忽略：围栏内JSON解析失败尝试下一种策略 */ } }
  // 尝试找第一个 { 到最后一个 }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (_) { /* [P0] 故意忽略：花括号提取JSON解析失败返回null */ } }
  return null;
}

// ==================== 计划执行辅助 ====================
/**
 * 获取所有可并行执行的子任务
 * @param {Object} plan - Plan 对象
 * @returns {Object[]} 可并行的子任务列表
 */
function getParallelSubtasks(plan) {
  if (!plan || !plan.subtasks) return [];
  const ready = [];
  for (const st of plan.subtasks) {
    if (st.status !== 'pending') continue;
    const depsMet = st.dependsOn.every(depId => {
      const dep = plan.subtasks.find(s => s.id === depId);
      return dep && (dep.status === 'done' || dep.status === 'skipped');
    });
    if (depsMet) ready.push(st);
  }
  return ready;
}

/**
 * 更新子任务状态
 * @param {Object} plan - Plan 对象
 * @param {number} subtaskId - 子任务 ID
 * @param {string} status - done / failed / skipped / running
 * @param {string} [result] - 执行结果摘要
 */
function updatePlan(plan, subtaskId, status, result) {
  if (!plan || !plan.subtasks) return;
  const st = plan.subtasks.find(s => s.id === subtaskId);
  if (!st) return;
  st.status = status;
  if (result) st.result = String(result).slice(0, 500);
  if (status === 'failed') st.retries = (st.retries || 0) + 1;
  plan.updatedAt = new Date().toISOString();
}
// ==================== 计划修订 ====================

/**
 * 触发局部重规划（当子任务连续失败或发现新信息时）
 * @param {Object} plan - 当前计划
 * @param {string} reason - 修订原因
 * @param {Object} ctx - { chatOnce, deps, modelKey }
 * @returns {Object} 修订后的计划
 */
async function revisePlan(plan, reason, ctx) {
  if (!plan || plan.revisionCount >= CONFIG.maxRevisions) {
    console.warn('[planner] 计划修订已达上限，不再重规划');
    return plan;
  }

  const remaining = plan.subtasks.filter(s => s.status === 'pending' || s.status === 'failed');
  if (!remaining.length) return plan;

  const sys = `你是任务规划师。原计划部分失败，请修订剩余子任务。
原目标：${plan.goal}
修订原因：${reason}
已完成：${plan.subtasks.filter(s => s.status === 'done').map(s => s.desc).join('；') || '无'}
失败：${plan.subtasks.filter(s => s.status === 'failed').map(s => `${s.desc}(原因:${s.result})`).join('；') || '无'}

输出 JSON 对象 {"subtasks":[...]}，只包含需要重新执行的子任务。
id 必须唯一且不得与已完成任务冲突；依赖只能指向已完成任务或本次新任务，必须无循环。
每项都要有明确、可观察的验收标准；不要原样重试失败步骤：`;

  try {
    const messages = [
      { role: 'system', content: sys },
      { role: 'user', content: '请修订计划：' },
    ];
    if (typeof ctx.chatOnce !== 'function' || !ctx.deps) return plan;
    const keepDone = plan.subtasks.filter(s => s.status === 'done' || s.status === 'skipped');
    let newSubtasks = null;
    for (let attempt = 0; attempt < 2 && !newSubtasks; attempt++) {
      const r = await ctx.chatOnce(ctx.deps, ctx.modelKey, messages, undefined, attempt ? 'medium' : 'high', 1500);
      const parsed = _parsePlanJson(String((r.message && r.message.content) || ''));
      newSubtasks = parsed && normalizeSubtasks(parsed.subtasks, { existingIds: keepDone.map((s) => s.id) });
      if (!newSubtasks && attempt === 0) {
        messages.push({ role: 'user', content: '候选计划未通过结构校验（id/依赖/循环/验收标准）。请换一种方案，输出完整 JSON 对象 {"subtasks":[...]}；不要重复原失败步骤。' });
      }
    }
    if (newSubtasks) {
      plan.subtasks = keepDone.concat(newSubtasks);
      plan.revisionCount++;
      plan.updatedAt = new Date().toISOString();
      console.log(`[planner] 📝 计划已修订 (第${plan.revisionCount}次): ${newSubtasks.length} 个新子任务`);
    }
  } catch (e) {
    console.warn('[planner] 计划修订失败:', String(e.message || e).slice(0, 100));
  }

  return plan;
}

// ==================== 提示词集成 ====================

/**
 * 将计划格式化为系统提示词片段
 */
function formatForPrompt(plan) {
  if (!plan || !plan.subtasks || !plan.subtasks.length) return '';
  const lines = [`\n【执行计划（${plan.strategy}，共${plan.subtasks.length}个子任务）】`];
  lines.push(`目标：${plan.goal}`);
  plan.subtasks.forEach(st => {
    const icon = st.status === 'done' ? '✅' : st.status === 'failed' ? '❌' : st.status === 'running' ? '🔄' : '⬜';
    const deps = st.dependsOn.length ? ` (依赖:${st.dependsOn.join(',')})` : '';
    lines.push(`${icon} ${st.id}. ${st.desc}${deps} [验收:${st.acceptance}]`);
  });
  lines.push('按依赖关系安排子任务；每完成一个就对照验收标准核验。失败后分析原因，改用不同工具或路径，不要原样重复。');
  return lines.join('\n');
}

// ==================== 初始化 ====================

let _initialized = false;
function init(opts) {
  if (_initialized) return;
  _initialized = true;
  console.log(`[planner] ✅ 自适应规划引擎已激活 (threshold=${CONFIG.complexityThreshold}, maxSubtasks=${CONFIG.maxSubtasks}, maxRevisions=${CONFIG.maxRevisions})`);
}

// ==================== 【修复 6.3.3】计划-执行联动 + 熔断机制 ====================

/**
 * 将计划子任务状态同步到 ReAct 步骤计数器。
 * 返回当前计划已消耗的逻辑步数（含已完成和失败的子任务）。
 */
function getPlanConsumedSteps(plan) {
  if (!plan || !plan.subtasks) return 0;
  return plan.subtasks.filter(s => s.status === 'done' || s.status === 'failed' || s.status === 'skipped').length;
}

/**
 * 【修复 6.3.3】熔断检查：连续失败或总步数超阈值时触发降级。
 * @param {Object} plan - 当前计划
 * @param {number} currentStep - 当前 ReAct 步骤号
 * @param {Object} opts - { maxConsecutiveFails, maxTotalSteps }
 * @returns {{ tripped: boolean, reason: string }}
 */
function checkCircuitBreaker(plan, currentStep, opts) {
  opts = opts || {};
  const maxConsecFails = opts.maxConsecutiveFails || Number(process.env.AEGNT_CIRCUIT_MAX_FAILS) || 5;
  const maxTotal = opts.maxTotalSteps || Number(process.env.AEGNT_CIRCUIT_MAX_STEPS) || 50;

  if (!plan || !plan.subtasks) return { tripped: false, reason: '' };

  // 检查连续失败
  let consecFails = 0;
  for (let i = plan.subtasks.length - 1; i >= 0; i--) {
    if (plan.subtasks[i].status === 'failed') consecFails++;
    else break;
  }
  if (consecFails >= maxConsecFails) {
    return { tripped: true, reason: '连续 ' + consecFails + ' 个子任务失败，触发熔断' };
  }

  // 检查总步数
  const consumed = getPlanConsumedSteps(plan);
  if (consumed >= maxTotal) {
    return { tripped: true, reason: '已执行 ' + consumed + ' 步超过上限 ' + maxTotal + '，触发熔断' };
  }

  // 检查修订次数过多
  if (plan.revisionCount >= CONFIG.maxRevisions && plan.subtasks.some(s => s.status === 'failed')) {
    return { tripped: true, reason: '计划已修订 ' + plan.revisionCount + ' 次仍有失败子任务，触发熔断' };
  }

  return { tripped: false, reason: '' };
}

// ==================== 导出 ====================

module.exports = {
  init,
  shouldPlan,
  decidePlan,
  resetRateLimit,
  normalizeSubtasks,
  generatePlan,
  getParallelSubtasks,
  updatePlan,
  revisePlan,
  formatForPrompt,
  getPlanConsumedSteps,
  checkCircuitBreaker,
  CONFIG,
};
