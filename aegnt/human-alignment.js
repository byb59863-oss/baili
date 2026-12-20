/* Baili Aegnt v3.0 — 方案四：协作式人机对齐协议（Collaborative Human-AI Alignment）
 *
 * 【v3.0 新增】关键决策点主动暂停询问用户，提供选项卡片而非开放式提问，
 * 记录用户偏好，后续类似决策自动应用。
 *
 * 用法：
 *   const alignment = require('./human-alignment');
 *   alignment.init({ dataDir });
 *   // 生成决策点
 *   const dp = alignment.createDecisionPoint({ question, options, context, urgency });
 *   // 通过 SSE 推送给用户
 *   emit('decision_point', dp);
 *   // 等待用户选择后继续
 *   const choice = await waitForUserChoice(dp.id);
 *   // 记录偏好
 *   alignment.recordPreference(owner, dp.category, choice);
 */
'use strict';

const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const path = require('path');

const CONFIG = {
  enabled: process.env.AEGNT_ALIGNMENT !== '0',
  preferencesPath: '',
  // 静默模式：用户可选择跳过所有确认
  silentMode: process.env.AEGNT_ALIGNMENT_SILENT === '1',
  // 最大等待用户响应时间（毫秒），超时使用推荐选项
  maxWaitMs: Number(process.env.AEGNT_ALIGNMENT_WAIT) || 300000,
};

let _preferences = {};  // owner -> { category -> preferredOption }
let _initialized = false;
const MAX_PREFERENCES_PER_USER = 100;  // 【P2-10】每个用户最多保留100条偏好，防止无限增长
const MAX_USERS = 1000;                // 【P2-10】最多保留1000个用户的偏好

// ==================== 决策点结构 ====================
/**
 * DecisionPoint:
 * {
 *   id: string,
 *   question: string,       // 问题描述
 *   options: [{             // 选项列表
 *     value: string,        // 选项值
 *     label: string,        // 显示文本
 *     desc: string,         // 详细说明
 *     recommended: boolean, // 是否推荐
 *   }],
 *   context: string,        // 当前上下文说明
 *   urgency: string,        // low / medium / high
 *   category: string,       // 决策类别（用于偏好学习）
 *   createdAt: string,
 *   timeoutMs: number,
 * }
 */

function createDecisionPoint(opts) {
  const o = opts || {};
  return {
    id: 'dp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    question: String(o.question || '请选择').slice(0, 500),
    options: (o.options || []).slice(0, 6).map(opt => ({
      value: String(opt.value || opt.label || ''),
      label: String(opt.label || opt.value || '').slice(0, 100),
      desc: String(opt.desc || '').slice(0, 300),
      recommended: !!opt.recommended,
    })),
    context: String(o.context || '').slice(0, 500),
    urgency: ['low', 'medium', 'high'].includes(o.urgency) ? o.urgency : 'medium',
    category: String(o.category || 'general'),
    createdAt: new Date().toISOString(),
    timeoutMs: o.timeoutMs || CONFIG.maxWaitMs,
  };
}
// ==================== 【P2-2】歧义检测与选项卡片生成 ====================
/**
 * 记录用户偏好
 */
function recordPreference(owner, category, chosenValue) {
  if (!owner) return;
  if (!_preferences[owner]) _preferences[owner] = {};
  _preferences[owner][category] = chosenValue;
  // 【P2-10】LRU 淘汰：单用户偏好超限则删除最早的条目
  const userPrefs = _preferences[owner];
  const keys = Object.keys(userPrefs);
  if (keys.length > MAX_PREFERENCES_PER_USER) {
    delete userPrefs[keys[0]];
  }
  // 【P2-10】全局用户数超限则删除最少偏好的用户
  const owners = Object.keys(_preferences);
  if (owners.length > MAX_USERS) {
    let minOwner = owners[0], minCount = Infinity;
    for (const o of owners) { const c = Object.keys(_preferences[o]).length; if (c < minCount) { minCount = c; minOwner = o; } }
    delete _preferences[minOwner];
  }
  _savePreferences();
}
// ==================== 存储 ====================

function _loadPreferences() {
  if (!CONFIG.preferencesPath) return;
  try {
    if (fs.existsSync(CONFIG.preferencesPath)) {
      _preferences = JSON.parse(fs.readFileSync(CONFIG.preferencesPath, 'utf8'));
    }
  } catch (_) { _preferences = {}; }
}

function _savePreferences() {
  if (!CONFIG.preferencesPath) return;
  try {
    const dir = path.dirname(CONFIG.preferencesPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // 【P2-10】原子写入防止数据损坏
    const tmp = CONFIG.preferencesPath + '.tmp.' + Date.now().toString(36);
    fs.writeFileSync(tmp, JSON.stringify(_preferences, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG.preferencesPath);
  } catch (__e) { /* [P0] 故意忽略：aegnt/human-alignment 辅助操作失败不影响主流程 */ swallow('human-alignment.writeFileSync', __e, { level: 'error' }); }
}

// ==================== 初始化 ====================

function init(opts) {
  if (_initialized) return;
  const o = opts || {};
  const dataDir = o.dataDir || path.join(process.cwd(), 'data');
  CONFIG.preferencesPath = path.join(dataDir, '.baili', 'user_preferences.json');
  _loadPreferences();
  _initialized = true;
  console.log(`[alignment] ✅ 人机对齐协议已激活 (silent=${CONFIG.silentMode}, wait=${CONFIG.maxWaitMs}ms)`);
}

module.exports = {
  init, createDecisionPoint, recordPreference, CONFIG,
  // 【P2-2】新增导出
  };
