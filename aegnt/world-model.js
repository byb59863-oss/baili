/* Baili Aegnt v3.0 — 方案六：多模态世界模型（Multimodal World Model）
 *
 * 【v3.0 新增】浏览器页面不仅靠截图，还构建 DOM 结构摘要 + 视觉元素关系图，
 * 维护页面内部状态表征，减少对 LLM 视觉理解的依赖。
 *
 * 【v3.0-opt】重构为会话级状态隔离，消除多用户并发数据污染风险。
 * 所有状态操作通过 sessionId 参数路由到独立的会话上下文。
 *
 * 核心机制：
 * 1. 每次浏览器操作后提取 DOM 关键节点摘要
 * 2. 维护页面状态转移历史：state_t + action_t → state_{t+1}
 * 3. 跨页面状态追踪和变化检测
 * 4. 为 noSightNote() 提供结构化替代
 *
 * 用法：
 *   const worldModel = require('./world-model');
 *   worldModel.init();
 *   // 浏览器操作后更新世界模型（传入 sessionId）
 *   worldModel.updateFromBrowser(sessionId, browserResult, actionDesc);
 *   // 获取当前页面状态摘要
 *   const summary = worldModel.getPageSummary(sessionId);
 *   // 检测页面变化
 *   const changes = worldModel.detectChanges(sessionId);
 *   // 会话结束时清理
 *   worldModel.destroySession(sessionId);
 */
'use strict';

const CONFIG = {
  enabled: process.env.AEGNT_WORLDMODEL !== '0',
  // 最大保留的页面状态历史数
  maxHistory: Number(process.env.AEGNT_WM_MAX_HISTORY) || 20,
  // DOM 摘要最大字符数
  domSummaryMaxChars: Number(process.env.AEGNT_WM_DOM_MAX) || 3000,
};

// ==================== 页面状态结构 ====================
/**
 * PageState:
 * {
 *   url: string,
 *   title: string,
 *   timestamp: number,
 *   domSummary: {
 *     headings: string[],      // h1-h3 标题
 *     forms: [{ id, fields }], // 表单及字段
 *     buttons: string[],       // 按钮文本
 *     links: string[],         // 重要链接
 *     errors: string[],        // 错误提示
 *     inputs: string[],        // 输入框 placeholder/id
 *     visibleText: string,     // 可见文本摘要
 *   },
 *   loginState: boolean|null,
 *   viewport: string,          // mobile/desktop
 *   actionTaken: string,       // 导致此状态的操作描述
 * }
 */

// ==================== 会话级运行时状态 ====================
// 【v3.0-opt】从全局变量改为 Map<sessionId, SessionState>，每个会话独立隔离
// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 自动淘汰最久未使用的会话
const LRUMap = require('../core/lru-map');
const _sessions = new LRUMap({ maxSize: 100, ttlMs: 2 * 3600 * 1000 }); // 最多100个会话，2小时TTL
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
      history: [],        // 页面状态历史栈
      siteKnowledge: {},  // 域名 -> 积累的结构知识
    });
  }
  return _sessions.get(sid);
}

// ==================== DOM 摘要提取 ====================

/**
 * 从浏览器返回结果中提取 DOM 摘要
 * @param {Object} browserResult - browser 工具的返回值
 * @returns {Object} domSummary
 */
function extractDomSummary(browserResult) {
  const r = browserResult || {};
  const summary = {
    headings: [],
    forms: [],
    buttons: [],
    links: [],
    errors: [],
    inputs: [],
    visibleText: '',
  };

  // 从页面文字中提取结构化信息
  const text = String(r.text || r.pageText || '').slice(0, CONFIG.domSummaryMaxChars);
  if (text) {
    summary.visibleText = text.slice(0, 1500);

    // 提取错误提示
    const errorPatterns = /(?:error|错误|失败|异常|warning|警告|invalid|无效|expired|过期|denied|拒绝)[:\s]*([^\n]{5,80})/gi;
    let m;
    while ((m = errorPatterns.exec(text)) && summary.errors.length < 5) {
      summary.errors.push(m[0].trim().slice(0, 100));
    }
  }

  // 从可交互元素中提取
  const elements = r.interactiveElements || r.elements || [];
  if (Array.isArray(elements)) {
    for (const el of elements) {
      const tag = String(el.tag || el.type || '').toLowerCase();
      const txt = String(el.text || el.label || el.placeholder || '').trim().slice(0, 60);
      if (!txt) continue;

      if (/button|submit|btn/i.test(tag) || /button/i.test(String(el.role || ''))) {
        if (!summary.buttons.includes(txt)) summary.buttons.push(txt);
      } else if (/input|textarea|select/i.test(tag)) {
        if (!summary.inputs.includes(txt)) summary.inputs.push(txt);
      } else if (/a\b|link/i.test(tag) && /^https?:/.test(String(el.href || ''))) {
        if (summary.links.length < 10) summary.links.push(txt);
      }
    }
  }

  // 登录状态
  if (r.login_state && typeof r.login_state.loggedIn === 'boolean') {
    summary.loginDetected = r.login_state.loggedIn;
  }

  return summary;
}

// ==================== 状态管理 ====================

/**
 * 从浏览器操作结果更新世界模型
 * 【v3.0-opt】新增 sessionId 参数，状态按会话隔离
 * @param {string} sessionId - 会话唯一标识
 * @param {Object} browserResult - browser 工具返回值
 * @param {string} actionDesc - 执行的操作描述
 */
function updateFromBrowser(sessionId, browserResult, actionDesc) {
  if (!CONFIG.enabled) return;
  const session = _getSession(sessionId);
  const r = browserResult || {};

  const state = {
    url: String(r.url || r.finalUrl || ''),
    title: String(r.title || ''),
    timestamp: Date.now(),
    domSummary: extractDomSummary(r),
    loginState: r.login_state ? r.login_state.loggedIn : null,
    viewport: String(r.viewport || ''),
    actionTaken: String(actionDesc || '').slice(0, 200),
    consoleErrors: (r.consoleErrors || []).slice(0, 5),
    failedRequests: (r.failedRequests || []).slice(0, 5),
  };

  session.history.push(state);
  if (session.history.length > CONFIG.maxHistory) session.history = session.history.slice(-CONFIG.maxHistory);

  // 积累站点知识
  try {
    const hostname = new URL(state.url).hostname;
    if (hostname && !session.siteKnowledge[hostname]) {
      session.siteKnowledge[hostname] = { firstSeen: Date.now(), visitCount: 0, knownButtons: [], knownForms: [] };
    }
    if (session.siteKnowledge[hostname]) {
      session.siteKnowledge[hostname].visitCount++;
      // 合并新发现的按钮和表单
      const sk = session.siteKnowledge[hostname];
      for (const btn of state.domSummary.buttons) {
        if (!sk.knownButtons.includes(btn)) sk.knownButtons.push(btn);
      }
      sk.knownButtons = sk.knownButtons.slice(0, 30);
    }
  } catch (_) { /* [P0] 故意忽略：aegnt/world-model 辅助操作失败不影响主流程 */ }
}

/**
 * 获取当前页面状态摘要
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 */
function getPageSummary(sessionId) {
  const session = _getSession(sessionId);
  if (!session.history.length) return null;
  return session.history[session.history.length - 1];
}

/**
 * 检测最近两次状态之间的变化
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 * @returns {Object|null} { changed, details[] }
 */
function detectChanges(sessionId) {
  const session = _getSession(sessionId);
  if (session.history.length < 2) return null;
  const prev = session.history[session.history.length - 2];
  const curr = session.history[session.history.length - 1];
  const changes = [];

  if (prev.url !== curr.url) changes.push(`URL 变化: ${prev.url} → ${curr.url}`);
  if (prev.title !== curr.title) changes.push(`标题变化: ${prev.title} → ${curr.title}`);
  if (prev.loginState !== curr.loginState) changes.push(`登录状态变化: ${prev.loginState} → ${curr.loginState}`);

  // 按钮变化
  const prevBtns = new Set(prev.domSummary.buttons || []);
  const currBtns = new Set(curr.domSummary.buttons || []);
  const newBtns = [...currBtns].filter(b => !prevBtns.has(b));
  const lostBtns = [...prevBtns].filter(b => !currBtns.has(b));
  if (newBtns.length) changes.push(`新出现按钮: ${newBtns.join(', ')}`);
  if (lostBtns.length) changes.push(`消失按钮: ${lostBtns.join(', ')}`);

  // 错误变化
  if (curr.domSummary.errors && curr.domSummary.errors.length) {
    const prevErrors = new Set(prev.domSummary.errors || []);
    const newErrors = curr.domSummary.errors.filter(e => !prevErrors.has(e));
    if (newErrors.length) changes.push(`新错误: ${newErrors.join('; ')}`);
  }

  return { changed: changes.length > 0, details: changes };
}

/**
 * 生成结构化的页面状态描述（替代纯视觉的 noSightNote）
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 */
function formatPageState(sessionId) {
  const state = getPageSummary(sessionId);
  if (!state) return '';

  const lines = ['【当前页面状态（结构化摘要）】'];
  lines.push(`URL: ${state.url || '(未知)'}`);
  lines.push(`标题: ${state.title || '(无标题)'}`);
  if (state.loginState !== null && state.loginState !== undefined) {
    lines.push(`登录状态: ${state.loginState ? '已登录' : '未登录'}`);
  }
  const ds = state.domSummary || {};
  if (ds.buttons && ds.buttons.length) lines.push(`可点击按钮: ${ds.buttons.slice(0, 8).join(', ')}`);
  if (ds.inputs && ds.inputs.length) lines.push(`输入框: ${ds.inputs.slice(0, 6).join(', ')}`);
  if (ds.errors && ds.errors.length) lines.push(`⚠️ 错误: ${ds.errors.join('; ')}`);
  if (ds.visibleText) lines.push(`页面文字摘要: ${ds.visibleText.slice(0, 300)}`);

  // 变化检测
  const changes = detectChanges(sessionId);
  if (changes && changes.changed) {
    lines.push(`📊 与上一步相比: ${changes.details.join('; ')}`);
  }

  return lines.join('\n');
}

/**
 * 获取某站点的积累知识
 * 【v3.0-opt】新增 sessionId 参数
 * @param {string} sessionId - 会话唯一标识
 * @param {string} hostname - 站点域名
 */
function getSiteKnowledge(sessionId, hostname) {
  const session = _getSession(sessionId);
  return session.siteKnowledge[hostname] || null;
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

// ==================== 初始化 ====================

function init(opts) {
  if (_initialized) return;
  _initialized = true;
  console.log(`[worldmodel] ✅ 多模态世界模型已激活 (maxHistory=${CONFIG.maxHistory}) [v3.0-opt: 会话级状态隔离]`);
}

module.exports = {
  init, updateFromBrowser, getPageSummary, detectChanges,
  formatPageState, getSiteKnowledge, extractDomSummary, destroySession,
  CONFIG,
};
