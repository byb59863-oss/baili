/* Baili Aegnt v3.0 — 方案二：置信度驱动自适应验证（Confidence-Adaptive Verification）
 *
 * 【v3.0 新增】Agent 每步输出附带置信度评分，动态调节五层验证防线强度。
 * 高置信度(>0.8)跳过部分验证层节省 token，低置信度(<0.4)触发额外验证确保安全。
 *
 * 核心机制：
 * 1. 模型在 final_answer 和关键决策时输出置信度 (0~1) + 不确定性来源
 * 2. 根据置信度自动选择验证级别：skip / light / standard / enhanced
 * 3. 高风险任务（金融/删除/发送）强制最低验证级别
 * 4. 与 v2.5 withTimeoutFuse 联动：高置信度超时更倾向放行
 * 5. 历史校准：同类任务的历史成功率作为先验调整阈值
 *
 * 用法：
 *   const confidence = require('./confidence-verify');
 *   confidence.init();
 *   // 评估置信度
 *   const assessment = confidence.assess({ prompt, steps, draft, taskType });
 *   // 获取验证级别
 *   const level = confidence.getVerifyLevel(assessment.score, taskType);
 *   // 格式化置信度提示注入
 *   sys += confidence.formatPromptHint(assessment);
 */
'use strict';

// ==================== 配置 ====================
const CONFIG = {
  enabled: process.env.AEGNT_CONFIDENCE === '1',   // 默认关；要用显式设 AEGNT_CONFIDENCE=1
  // 置信度阈值
  highThreshold: Number(process.env.AEGNT_CONF_HIGH) || 0.8,
  midThreshold: Number(process.env.AEGNT_CONF_MID) || 0.5,
  lowThreshold: Number(process.env.AEGNT_CONF_LOW) || 0.4,
  // 高风险任务类型（强制最低验证级别）
  highRiskPatterns: /删除|清空|发送|支付|转账|交易|下单|提交|发布|注册|修改密码|drop|delete|purge|clear/i,
  // 验证级别定义
  levels: {
    skip:     { critic: false, claimVerify: false, htmlVerify: false, extraCheck: false, label: '跳过验证' },
    light:    { critic: false, claimVerify: true,  htmlVerify: true,  extraCheck: false, label: '轻量验证' },
    standard: { critic: true,  claimVerify: true,  htmlVerify: true,  extraCheck: false, label: '标准验证' },
    enhanced: { critic: true,  claimVerify: true,  htmlVerify: true,  extraCheck: true,  label: '增强验证' },
  },
};

// ==================== 置信度评估 ====================

/**
 * 从模型输出或执行记录中评估置信度
 * @param {Object} ctx - { prompt, steps, draft, taskType, modelOutput }
 * @returns {Object} { score: 0~1, level: string, reasons: string[], isHighRisk: boolean }
 */
function assess(ctx) {
  if (!CONFIG.enabled) return { score: 0.5, level: 'standard', reasons: ['置信度模块未启用'], isHighRisk: false };

  const c = ctx || {};
  let score = 0.5;  // 默认中等置信度
  const reasons = [];

  // 1. 基于执行记录的客观指标
  const steps = c.steps || [];
  const totalSteps = steps.length;
  // 工具没报错不等于结果对：网页等工具自己报告的 soft_fail / unverified / failed 也算「没成功」（审计 QA-04 / QA-05）
  const failedSteps = steps.filter(s => !s.ok || s.verification === 'soft_fail' || s.verification === 'unverified' || s.verification === 'failed').length;
  const successRate = totalSteps > 0 ? (totalSteps - failedSteps) / totalSteps : 1;

  if (totalSteps === 0) {
    // 没有工具调用（直接回答）：取决于问题复杂度
    score = 0.6;
    reasons.push('无工具调用，直接回答');
  } else {
    // 有工具调用：按成功率调整
    score = 0.3 + successRate * 0.45;  // 0.3~0.75：光是「工具没报错」达不到 light 档（0.8），还要有产物验收通过 / 任务简单等独立证据
    if (failedSteps > 0) reasons.push(`${failedSteps}/${totalSteps} 步失败`);
    else reasons.push(`${totalSteps} 步全部成功`);
  }

  // 2. 基于产物质量
  const artifacts = c.artifacts || [];
  const htmlArtifacts = artifacts.filter(a => a.type === 'html');
  if (htmlArtifacts.length) {
    const allPassed = htmlArtifacts.every(a => !a.quality || a.quality.passed !== false);
    if (allPassed) { score += 0.15; reasons.push('HTML验收通过'); }
    else { score -= 0.2; reasons.push('HTML验收未通过'); }
  }

  // 3. 基于任务复杂度（简单任务天然高置信度）
  const promptLen = String(c.prompt || '').length;
  if (promptLen < 30 && totalSteps <= 2) {
    score += 0.1;
    reasons.push('简单任务');
  } else if (promptLen > 200 || totalSteps > 10) {
    score -= 0.1;
    reasons.push('复杂任务');
  }

  // 4. 基于模型输出的自我评估（如果提供了）
  if (c.modelOutput && typeof c.modelOutput === 'string') {
    // 检测不确定性词汇
    const uncertainWords = /不确定|可能|大概|也许|不太清楚|无法确认|猜测|推测|might|maybe|uncertain|unsure|guess/i;
    // 只看「不确定」的措辞（降分、多复核）；不再因为模型自己说「已验证 / 确认」加分——被验证对象的措辞不该决定验证强度
    if (uncertainWords.test(c.modelOutput)) { score -= 0.15; reasons.push('输出含不确定性表述'); }
  }

  // 4b. 历史校准：同类任务以往通过率偏低，就多复核（样本不足 3 次时不用）
  const prior = getHistoricalPassRate(taskTypeOf(c));
  if (prior !== null && prior < 0.6) { score -= 0.1; reasons.push('同类任务历史通过率偏低'); }

  // 5. 高风险任务检测
  const isHighRisk = CONFIG.highRiskPatterns.test(String(c.prompt || ''));
  if (isHighRisk) {
    reasons.push('高风险任务');
    // 高风险任务置信度上限为 0.7（即使看起来很有把握也要验证）
    score = Math.min(score, 0.7);
  }

  // 归一化到 0~1
  score = Math.max(0, Math.min(1, score));

  // 确定验证级别
  const level = getVerifyLevel(score, isHighRisk);

  return { score: Math.round(score * 100) / 100, level, reasons, isHighRisk };
}

/**
 * 根据置信度分数和任务风险确定验证级别
 * @param {number} score - 置信度 0~1
 * @param {boolean|string} isHighRiskOrTaskType - 是否高风险，或任务类型字符串
 * @returns {string} 验证级别名称
 */
function getVerifyLevel(score, isHighRiskOrTaskType) {
  const isHighRisk = typeof isHighRiskOrTaskType === 'boolean'
    ? isHighRiskOrTaskType
    : CONFIG.highRiskPatterns.test(String(isHighRiskOrTaskType || ''));

  if (isHighRisk) {
    // 高风险任务：最低 standard 级别
    return score >= CONFIG.highThreshold ? 'standard' : 'enhanced';
  }

  if (score >= CONFIG.highThreshold) return 'light';
  if (score >= CONFIG.midThreshold) return 'standard';
  if (score >= CONFIG.lowThreshold) return 'enhanced';
  return 'enhanced';  // 极低置信度也用 enhanced
}

/**
 * 获取验证级别的配置
 * @param {string} level - 验证级别名称
 * @returns {Object} 该级别的验证配置
 */
function getLevelConfig(level) {
  return CONFIG.levels[level] || CONFIG.levels.standard;
}

/**
 * 判断某个验证组件在当前级别下是否应该执行
 * @param {string} level - 验证级别
 * @param {string} component - 组件名: critic / claimVerify / htmlVerify / extraCheck
 * @returns {boolean}
 */
function shouldVerify(level, component) {
  const cfg = getLevelConfig(level);
  return !!cfg[component];
}

// ==================== 提示词集成 ====================

/**
 * 生成置信度相关的提示词片段，注入系统提示词
 * @param {Object} assessment - assess() 的返回值
 * @returns {string} 提示词片段
 */
function formatPromptHint(assessment) {
  if (!CONFIG.enabled || !assessment) return '';
  const a = assessment;
  const lines = [];
  lines.push(`\n【当前置信度评估：${(a.score * 100).toFixed(0)}% (${a.level})】`);
  if (a.reasons && a.reasons.length) {
    lines.push(`依据：${a.reasons.join('；')}`);
  }
  if (a.level === 'enhanced') {
    lines.push('⚠️ 置信度较低，请格外谨慎：每一步都要有真实数据支撑，不确定的地方明确告知用户。');
  } else if (a.level === 'light') {
    lines.push('✅ 置信度较高，可以简洁交付，不需要过度验证。');
  }
  return lines.join('\n');
}
// ==================== 历史校准 ====================

// 简单的历史统计（内存中，重启清零）
const _historyStats = new Map();  // taskType -> { total, verified, passed }

/**
 * 记录一次验证结果（用于历史校准）
 */
function recordVerification(taskType, wasVerified, passed) {
  const key = String(taskType || 'other');
  const stats = _historyStats.get(key) || { total: 0, verified: 0, passed: 0 };
  stats.total++;
  if (wasVerified) stats.verified++;
  if (passed) stats.passed++;
  _historyStats.set(key, stats);
}

/** 任务类型：按实际用到的工具 / 产物归类，供历史校准分桶 */
function taskTypeOf(c) {
  const steps = (c && c.steps) || [], arts = (c && c.artifacts) || [];
  if (arts.some((a) => a && a.type === 'html')) return 'html';
  const used = new Set(steps.map((s) => String((s && s.tool) || '')));
  if (used.has('browser') || used.has('phone_control')) return 'browser';
  if ([...used].some((t) => /^generate_(image|video)|^download_|media/.test(t))) return 'media';
  if (used.has('run_code') || used.has('write_file') || used.has('edit_file')) return 'code';
  if (used.has('web_search') || used.has('analyze_url')) return 'search';
  return steps.length ? 'tools' : 'direct';
}

/**
 * 获取某类任务的历史通过率（用作先验）
 */
function getHistoricalPassRate(taskType) {
  const stats = _historyStats.get(String(taskType || 'other'));
  if (!stats || stats.total < 3) return null;  // 样本太少不可靠
  return stats.passed / stats.total;
}

// ==================== 初始化 ====================

let _initialized = false;
function init(opts) {
  if (_initialized) return;
  _initialized = true;
  console.log(`[confidence] ✅ 置信度驱动验证已激活 (high=${CONFIG.highThreshold}, mid=${CONFIG.midThreshold}, low=${CONFIG.lowThreshold})`);
}

// ==================== 导出 ====================

module.exports = {
  init,
  assess,
  getVerifyLevel,
  getLevelConfig,
  shouldVerify,
  formatPromptHint,
  recordVerification,
  getHistoricalPassRate,
  taskTypeOf,
  CONFIG,
};
