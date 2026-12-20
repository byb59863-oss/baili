/* Baili Aegnt v3.3 — P0-1: 对话状态追踪器（Dialogue State Tracker）
 *
 * 【v3.3 新增】显式对话状态管理，解决多轮对话中话题切换丢失上下文、
 * 已确认信息重复询问、长对话早期内容被遗忘等问题。
 *
 * 核心能力：
 * 1. 话题栈管理：检测话题切换，自动保存旧话题摘要
 * 2. 已确认事实持久化：避免重复询问用户已提供的信息
 * 3. 待澄清队列：支持结构化追问而非开放式提问
 * 4. LRU 淘汰 + 定时清理：内存可控，不会无限增长
 *
 * 用法：
 *   const DialogueStateTracker = require('./dialogue-state');
 *   const tracker = new DialogueStateTracker({ maxTopicStack: 10 });
 *   // 每轮对话开始时
 *   const state = tracker.onTurnStart(sessionId, prompt, previousContext);
 *   // 注入系统提示词
 *   sys += tracker.buildPromptInjection(state);
 *   // 记录已确认事实
 *   tracker.confirmFact(sessionId, 'target_url', 'https://example.com');
 *   // 添加待澄清问题
 *   tracker.addClarification(sessionId, '请确认目标文件格式');
 */
'use strict';

class DialogueStateTracker {
  /**
   * @param {Object} opts - 配置选项
   * @param {number} [opts.maxTopicStack=10] - 话题历史栈最大深度
   * @param {number} [opts.maxConfirmedFacts=50] - 每个会话最多保留的已确认事实数
   * @param {number} [opts.maxClarifications=10] - 每个会话最多待澄清问题数
   * @param {number} [opts.cleanupIntervalMs=3600000] - 自动清理间隔（毫秒），默认1小时
   * @param {number} [opts.sessionMaxAgeMs=86400000] - 会话过期时间（毫秒），默认24小时
   */
  constructor(opts = {}) {
    this.maxTopicStack = opts.maxTopicStack || 10;
    this.maxConfirmedFacts = opts.maxConfirmedFacts || 50;
    this.maxClarifications = opts.maxClarifications || 10;
    this.cleanupIntervalMs = opts.cleanupIntervalMs || 3600000;
    this.sessionMaxAgeMs = opts.sessionMaxAgeMs || 86400000;
    this.sessions = new Map(); // sessionId -> DialogueState
    this._cleanupTimer = null;
    this._startedCleanup = false;
  }

  /**
   * 获取或创建会话状态
   * @param {string} sessionId - 会话标识
   * @returns {Object} 会话状态对象
   */
  getState(sessionId) {
    const sid = String(sessionId || 'default');
    if (!this.sessions.has(sid)) {
      this.sessions.set(sid, {
        currentTopic: null,         // 当前话题标识
        topicHistory: [],           // [{topic, summary, artifacts, turnRange}]
        confirmedFacts: new Map(),  // key -> {value, confirmedAt, source}
        pendingClarifications: [],  // 待澄清问题队列
        turnCount: 0,               // 对话轮次计数
        lastTurnAt: null,           // 最近一轮的时间戳
        contextSummary: '',         // 压缩后的历史摘要
        lastPromptHash: '',         // 上一轮 prompt 的简单哈希（用于变化检测）
      });
    }
    return this.sessions.get(sid);
  }

  /**
   * 每轮对话开始时调用：更新状态、检测话题切换
   * @param {string} sessionId - 会话标识
   * @param {string} prompt - 用户本轮输入
   * @param {string} previousContext - 上一轮对话上下文
   * @returns {Object} 更新后的会话状态
   */
  onTurnStart(sessionId, prompt, previousContext) {
    const state = this.getState(sessionId);
    state.turnCount++;
    state.lastTurnAt = new Date().toISOString();

    // 话题切换检测（基于关键词重叠度 + 语义变化）
    const newTopic = this._detectTopic(prompt, state);
    if (state.currentTopic && newTopic !== state.currentTopic) {
      this._pushTopicStack(state);
      // 话题切换时生成简要摘要
      state.contextSummary = this._generateTopicSummary(state, prompt);
    }
    state.currentTopic = newTopic;

    // 更新 prompt 哈希用于后续变化检测
    state.lastPromptHash = this._simpleHash(String(prompt || ''));

    // 启动定时清理（仅首次）
    if (!this._startedCleanup) {
      this._startCleanupTimer();
    }

    return state;
  }

  /**
   * 注入系统提示词的状态片段
   * @param {Object} state - 会话状态对象
   * @returns {string} 要拼接到系统提示词的文本
   */
  buildPromptInjection(state) {
    if (!state) return '';
    const parts = [];

    // 当前话题
    if (state.currentTopic) {
      parts.push(`【当前话题】${state.currentTopic}`);
    }

    // 历史话题摘要（最近3个）
    if (state.topicHistory.length > 0) {
      const recentTopics = state.topicHistory.slice(-3)
        .map(t => `- ${t.topic}: ${t.summary || '(无摘要)'}`).join('\n');
      parts.push(`【历史话题摘要】\n${recentTopics}`);
    }

    // 已确认事实（最近10条）
    if (state.confirmedFacts.size > 0) {
      const facts = [...state.confirmedFacts.entries()]
        .slice(-10)
        .map(([k, v]) => `- ${k}: ${v.value}`).join('\n');
      parts.push(`【已确认事实】\n${facts}`);
    }

    // 待澄清问题
    if (state.pendingClarifications.length > 0) {
      const clarifications = state.pendingClarifications
        .map((q, i) => `${i + 1}. ${q}`).join('\n');
      parts.push(`【待澄清】\n${clarifications}`);
    }

    // 对话轮次信息
    if (state.turnCount > 1) {
      parts.push(`【对话进度】第 ${state.turnCount} 轮`);
    }

    return parts.length ? '\n\n## 对话状态\n' + parts.join('\n') : '';
  }

  /**
   * 记录已确认的事实
   * @param {string} sessionId - 会话标识
   * @param {string} key - 事实键名（如 'target_url', 'user_name'）
   * @param {string} value - 事实值
   * @param {string} [source='user'] - 来源标记：user/agent/tool
   */
  confirmFact(sessionId, key, value, source = 'user') {
    const state = this.getState(sessionId);
    const safeKey = String(key || '').trim().slice(0, 100);
    const safeValue = String(value || '').trim().slice(0, 500);
    if (!safeKey) return;

    state.confirmedFacts.set(safeKey, {
      value: safeValue,
      confirmedAt: new Date().toISOString(),
      source: String(source || 'user'),
    });

    // LRU 淘汰：超过上限时删除最早的条目
    if (state.confirmedFacts.size > this.maxConfirmedFacts) {
      const firstKey = state.confirmedFacts.keys().next().value;
      state.confirmedFacts.delete(firstKey);
    }
  }

  /**
   * 批量记录已确认事实
   * @param {string} sessionId - 会话标识
   * @param {Object} facts - 键值对对象
   * @param {string} [source='user'] - 来源标记
   */
  confirmFacts(sessionId, facts, source = 'user') {
    if (!facts || typeof facts !== 'object') return;
    for (const [key, value] of Object.entries(facts)) {
      this.confirmFact(sessionId, key, value, source);
    }
  }

  /**
   * 获取已确认的事实值
   * @param {string} sessionId - 会话标识
   * @param {string} key - 事实键名
   * @returns {string|null} 事实值或 null
   */
  getFact(sessionId, key) {
    const state = this.getState(sessionId);
    const entry = state.confirmedFacts.get(String(key || ''));
    return entry ? entry.value : null;
  }

  /**
   * 检查某个事实是否已确认
   * @param {string} sessionId - 会话标识
   * @param {string} key - 事实键名
   * @returns {boolean}
   */
  hasFact(sessionId, key) {
    const state = this.getState(sessionId);
    return state.confirmedFacts.has(String(key || ''));
  }

  /**
   * 添加待澄清问题
   * @param {string} sessionId - 会话标识
   * @param {string} question - 需要澄清的问题
   */
  addClarification(sessionId, question) {
    const state = this.getState(sessionId);
    const safeQ = String(question || '').trim().slice(0, 300);
    if (!safeQ) return;

    // 去重：相同问题不重复添加
    if (state.pendingClarifications.includes(safeQ)) return;

    state.pendingClarifications.push(safeQ);

    // 限制队列长度
    if (state.pendingClarifications.length > this.maxClarifications) {
      state.pendingClarifications.shift();
    }
  }

  /**
   * 清除已解决的澄清问题
   * @param {string} sessionId - 会话标识
   * @param {number|string} indexOrQuestion - 索引或问题文本
   */
  resolveClarification(sessionId, indexOrQuestion) {
    const state = this.getState(sessionId);
    if (typeof indexOrQuestion === 'number') {
      if (indexOrQuestion >= 0 && indexOrQuestion < state.pendingClarifications.length) {
        state.pendingClarifications.splice(indexOrQuestion, 1);
      }
    } else {
      const q = String(indexOrQuestion || '').trim();
      const idx = state.pendingClarifications.indexOf(q);
      if (idx >= 0) state.pendingClarifications.splice(idx, 1);
    }
  }

  /**
   * 清除所有待澄清问题
   * @param {string} sessionId - 会话标识
   */
  clearClarifications(sessionId) {
    const state = this.getState(sessionId);
    state.pendingClarifications = [];
  }

  /**
   * 更新上下文摘要（由外部在适当时机调用，如任务完成时）
   * @param {string} sessionId - 会话标识
   * @param {string} summary - 新的摘要文本
   */
  updateContextSummary(sessionId, summary) {
    const state = this.getState(sessionId);
    state.contextSummary = String(summary || '').slice(0, 1000);
  }

  /**
   * 获取会话统计信息（用于调试和监控）
   * @param {string} sessionId - 会话标识
   * @returns {Object} 统计信息
   */
  getSessionStats(sessionId) {
    const state = this.getState(sessionId);
    return {
      turnCount: state.turnCount,
      topicStackSize: state.topicHistory.length,
      confirmedFactsCount: state.confirmedFacts.size,
      pendingClarificationsCount: state.pendingClarifications.length,
      currentTopic: state.currentTopic,
      lastTurnAt: state.lastTurnAt,
    };
  }

  /**
   * 清理过期会话
   * @param {number} [maxAgeMs] - 自定义过期时间（毫秒）
   * @returns {number} 清理的会话数
   */
  cleanup(maxAgeMs) {
    const ageLimit = maxAgeMs || this.sessionMaxAgeMs;
    const now = Date.now();
    let cleaned = 0;
    for (const [id, state] of this.sessions) {
      if (state.lastTurnAt && (now - new Date(state.lastTurnAt).getTime() > ageLimit)) {
        this.sessions.delete(id);
        cleaned++;
      }
    }
    if (cleaned > 0) {
      console.log(`[dialogue-state] 🧹 清理了 ${cleaned} 个过期会话，剩余 ${this.sessions.size} 个`);
    }
    return cleaned;
  }

  /**
   * 销毁追踪器，停止定时清理
   */
  destroy() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    this.sessions.clear();
    this._startedCleanup = false;
  }

  // ==================== 内部方法 ====================

  /**
   * 话题检测：基于文本特征提取话题标识
   * @param {string} prompt - 用户输入
   * @param {Object} state - 当前会话状态
   * @returns {string} 话题标识
   */
  _detectTopic(prompt, state) {
    const text = String(prompt || '').trim();
    if (!text) return state.currentTopic || 'general';

    // 提取前100个字符作为分析基础
    const snippet = text.slice(0, 100);

    // 话题分类关键词映射
    const TOPIC_PATTERNS = [
      { pattern: /浏览器|打开.*网[页站]|登录|登[陆录]|截图|点击|网页/i, topic: 'browser' },
      { pattern: /代码|编程|脚本|函数|bug|修复|重构|审计|review/i, topic: 'code' },
      { pattern: /生图|画图|绘[制图画]|图片|头像|海报|插画/i, topic: 'image' },
      { pattern: /视频|下载.*视[频]|抖音|剪辑|转码/i, topic: 'video' },
      { pattern: /搜索|查[找询]|新闻|天气|最新|实时/i, topic: 'search' },
      { pattern: /量化|交易|k线|回测|策略|币安|btc|eth/i, topic: 'quant' },
      { pattern: /文件|上传|下载|读取|写入|编辑/i, topic: 'file' },
      { pattern: /你好|hi|hello|谢谢|再见|闲聊/i, topic: 'chat' },
    ];

    for (const { pattern, topic } of TOPIC_PATTERNS) {
      if (pattern.test(snippet)) return topic;
    }

    // 未匹配到已知类别时，取前30个字符作为话题标识
    return snippet.slice(0, 30).replace(/\s+/g, '_') || 'general';
  }

  /**
   * 将当前话题压入历史栈
   * @param {Object} state - 会话状态
   */
  _pushTopicStack(state) {
    if (!state.currentTopic) return;

    state.topicHistory.push({
      topic: state.currentTopic,
      summary: state.contextSummary || '(无摘要)',
      artifacts: [],
      turnRange: [Math.max(0, state.turnCount - 5), state.turnCount],
      switchedAt: new Date().toISOString(),
    });

    // 保持栈深度不超过上限
    if (state.topicHistory.length > this.maxTopicStack) {
      state.topicHistory.shift();
    }
  }

  /**
   * 生成话题切换时的简要摘要
   * @param {Object} state - 会话状态
   * @param {string} newPrompt - 新话题的首条输入
   * @returns {string} 摘要文本
   */
  _generateTopicSummary(state, newPrompt) {
    const prevTopic = state.currentTopic || 'unknown';
    const factCount = state.confirmedFacts.size;
    const turnInfo = state.turnCount > 0 ? `经过${state.turnCount}轮对话` : '';
    return `从「${prevTopic}」切换到新话题${turnInfo}，已积累${factCount}条确认信息`;
  }

  /**
   * 简单的字符串哈希（用于变化检测，非安全用途）
   * @param {string} str - 输入字符串
   * @returns {string} 哈希值
   */
  _simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
  }

  /**
   * 启动定时清理定时器
   */
  _startCleanupTimer() {
    if (this._startedCleanup) return;
    this._startedCleanup = true;
    this._cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch (e) {
        console.warn('[dialogue-state] 清理异常:', String(e.message || e).slice(0, 100));
      }
    }, this.cleanupIntervalMs);
    // 允许进程退出时不被定时器阻塞
    if (this._cleanupTimer && typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }
}

module.exports = DialogueStateTracker;
