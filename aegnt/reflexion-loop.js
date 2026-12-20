/* Baili Aegnt v3.0 — 方案一：反思式自我进化循环（Reflexion Self-Evolution Loop）
 *
 * 【v3.0 新增】任务完成后自动生成结构化经验总结，存入经验库，
 * 后续任务按相关性检索并注入提示词，实现"越用越聪明"的学习型 Agent。
 *
 * 核心机制：
 * 1. 任务结束后触发反思调用，分析成功模式/失败教训
 * 2. 提炼为结构化经验规则：当[条件]时，应该[行动]，因为[原因]
 * 3. 经验存入 JSON 文件（轻量级，无需额外数据库依赖）
 * 4. 新任务开始时按标签+关键词检索 top-K 条相关经验注入 prompt
 * 5. 经验带时间衰减和命中率追踪，低质经验自动淘汰
 *
 * 用法：
 *   const reflexion = require('./reflexion-loop');
 *   reflexion.init({ dataDir: DATA_DIR });
 *   // 任务结束后
 *   await reflexion.reflect({ prompt, steps, result, status, modelKey });
 *   // 新任务开始时
 *   const experiences = reflexion.retrieveRelevant(prompt, toolNames);
 *   // 注入系统提示词
 *   sys += reflexion.formatForPrompt(experiences);
 */
'use strict';

const fs = require('fs');
const fsp = require('fs').promises; // [P0] 异步化改造：引入 fs.promises 用于异步IO
const path = require('path');

// 【P1-1】Embedding 服务：语义级经验检索（优雅降级到 bigram）
const EmbeddingService = require('./embedding-service');
const _embeddingService = new EmbeddingService({ cacheSize: 500 });
let _embeddingInitPromise = null;

/**
 * 异步初始化 Embedding 服务（首次调用时触发，不阻塞主流程）
 */
async function _ensureEmbedding() {
  if (_embeddingService.isAvailable()) return true;
  if (!_embeddingInitPromise) {
    _embeddingInitPromise = _embeddingService.init().catch(e => {
      console.warn('[reflexion] Embedding 初始化失败:', String(e.message || e).slice(0, 100));
      return false;
    });
  }
  return _embeddingInitPromise;
}

// ==================== 配置 ====================
const CONFIG = {
  // 经验库文件路径（init 时设置）
  storePath: '',
  // 最大存储经验条数
  maxExperiences: Number(process.env.AEGNT_REFLEXION_MAX) || 500,
  // 检索返回的最大条数
  retrieveTopK: Number(process.env.AEGNT_REFLEXION_TOPK) || 5,
  // 经验衰减天数（超过此天数未被命中则降权）
  decayDays: Number(process.env.AEGNT_REFLEXION_DECAY_DAYS) || 30,
  // 最低保留分数（低于此值自动淘汰）
  minScore: Number(process.env.AEGNT_REFLEXION_MIN_SCORE) || 0.1,
  // 是否启用反思（可通过环境变量关闭）
  enabled: process.env.AEGNT_REFLEXION === '1',   // 默认关：模型自己写的“经验”没人验证，错的会反复注入；要用显式设 AEGNT_REFLEXION=1
};

// ==================== 运行时状态 ====================
let _store = [];          // 内存中的经验库
const _removedIds = new Set();   // 本进程里被淘汰 / 清理的条目 id：合并磁盘数据时要排除
let _storeLoaded = false; // 是否已从磁盘加载
let _initialized = false;
// 【P1-6 修复】写入锁已改为 Promise 链模式（见 _saveStore），不再需要手动锁变量

// ==================== 经验数据结构 ====================
/**
 * Experience 对象结构：
 * {
 *   id: string,           // 唯一标识
 *   createdAt: string,    // ISO 时间戳
 *   taskType: string,     // 任务类型标签（browser/code/html/search/quant/chat/other）
 *   tools: string[],      // 涉及的工具名列表
 *   outcome: string,      // success/fail/partial
 *   rule: string,         // 经验规则文本："当X时，应该Y，因为Z"
 *   detail: string,       // 详细分析（可选）
 *   hitCount: number,     // 被检索命中次数
 *   lastHitAt: string,    // 最近一次命中的时间
 *   score: number,        // 综合评分（初始1.0，随时间和命中率调整）
 *   source: string,       // 来源标记：reflexion/lesson/manual
 * }
 */


// ==================== 【v3.0-opt】文本相似度计算 ====================

/**
 * 计算两个字符串的字符级 bigram Jaccard 相似度
 * @param {string} a - 字符串 A
 * @param {string} b - 字符串 B
 * @returns {number} 相似度 0~1
 */
function _textSimilarity(a, b) {
  const sa = String(a || '').toLowerCase().trim();
  const sb = String(b || '').toLowerCase().trim();
  if (sa === sb) return 1;
  if (!sa || !sb) return 0;

  // 生成字符级 bigram 集合
  const bigramsOf = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };

  const setA = bigramsOf(sa);
  const setB = bigramsOf(sb);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  // Jaccard coefficient
  let intersection = 0;
  for (const bg of setA) {
    if (setB.has(bg)) intersection++;
  }
  return intersection / (setA.size + setB.size - intersection);
}

// ==================== 存储层 ====================

// [P0] 异步化改造：_ensureStore 改为 async
async function _ensureStore() {
  if (_storeLoaded) return;
  if (!CONFIG.storePath) { _storeLoaded = true; return; }
  try {
    let exists;
    try { await fsp.access(CONFIG.storePath); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
    if (exists) {
      const raw = await fsp.readFile(CONFIG.storePath, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      _store = JSON.parse(raw);
      if (!Array.isArray(_store)) _store = [];
    }
  } catch (e) {
    console.warn('[reflexion] 加载经验库失败，将使用空库:', String(e.message || e).slice(0, 100));
    _store = [];
  }
  _storeLoaded = true;
  console.log(`[reflexion] 经验库已加载: ${_store.length} 条经验`);
}

/**
 * 【修复 6.3.2】原子写入：在 Promise 链基础上增加文件锁（lockfile），
 * 防止多进程/多实例并发写入导致经验丢失或重复。
 * 读取-修改-写入操作在锁保护下完成，确保原子性。
 */
let _saveChain = Promise.resolve();
let _writeLockFd = null; // 文件描述符锁

// 返回是否拿到了锁。等满 5 秒仍拿不到：先看锁文件是不是「陈尸」（持有者崩溃没释放，超过 30 秒），是就清掉再试一轮；
// 仍然拿不到就放弃这次写入（内存里的数据还在，下一次保存会再试），不再「无声地无锁硬写」（审计 REFL-01）。
const LOCK_STALE_MS = 30000;
async function _acquireLock() {
  if (!CONFIG.storePath) return true;
  const lockPath = CONFIG.storePath + '.lock';
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 100; i++) {   // 最多等 5 秒（100 × 50ms）
      try {
        const fd = await fsp.open(lockPath, 'wx');
        _writeLockFd = fd;
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') await new Promise((r) => setTimeout(r, 50));
        else return true;   // 无法创建锁文件（目录只读等）：降级为无锁，和以前一致
      }
    }
    try {
      const st = await fsp.stat(lockPath);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { await fsp.unlink(lockPath); console.warn('[reflexion] 清除了超过 30 秒的残留锁文件'); continue; }
    } catch (_) { continue; }   // 锁刚好被释放，再试一轮
    break;
  }
  return false;
}

// [P0] 异步化改造：_releaseLock 改为 async
async function _releaseLock() {
  if (_writeLockFd !== null) {
    try { await _writeLockFd.close(); } catch (_) { /* [P0] 故意忽略：关闭文件描述符失败不影响后续 */ } // [P0] 异步化改造
    _writeLockFd = null;
    try { await fsp.unlink(CONFIG.storePath + '.lock'); } catch (_) { /* [P0] 故意忽略：锁文件删除失败不影响数据 */ } // [P0] 异步化改造
  }
}

function _saveStore() {
  if (!CONFIG.storePath) return Promise.resolve();
  _saveChain = _saveChain.then(async () => {
    const locked = await _acquireLock();
    if (!locked) { console.warn('[reflexion] 经验库被占用，本次写入跳过（内存数据保留，下次保存重试）'); return; }
    try {
      /* 【修复 6.3.2】先重新读取磁盘上的最新数据，合并内存变更后再写入，避免覆盖其他进程的写入 */
      let diskStore = [];
      try {
        let exists;
        try { await fsp.access(CONFIG.storePath); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
        if (exists) {
          const raw = await fsp.readFile(CONFIG.storePath, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
          diskStore = JSON.parse(raw);
          if (!Array.isArray(diskStore)) diskStore = [];
        }
      } catch (_) { /* [P0] 故意忽略：读取失败用空数组兜底 */ diskStore = []; }
      // 合并策略：以内存中的 _store 为准（包含最新的增删改），但保留磁盘中内存没有的条目
      const memIds = new Set(_store.map(e => e.id));
      const extraFromDisk = diskStore.filter(e => e && e.id && !memIds.has(e.id) && !_removedIds.has(e.id));   // 被淘汰 / 清理掉的条目不再从磁盘「复活」
      const merged = _store.concat(extraFromDisk);
      // 截断到上限
      if (merged.length > CONFIG.maxExperiences) merged.length = CONFIG.maxExperiences;

      const dir = path.dirname(CONFIG.storePath);
      await fsp.mkdir(dir, { recursive: true }); // [P0] 异步化改造：避免阻塞事件循环
      const tmp = CONFIG.storePath + '.tmp.' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2, 6);
      await fsp.writeFile(tmp, JSON.stringify(merged, null, 2), 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      await fsp.rename(tmp, CONFIG.storePath); // [P0] 异步化改造：避免阻塞事件循环
    } catch (e) {
      console.error('[reflexion] 保存经验库失败:', String(e.message || e).slice(0, 100));
    } finally {
      await _releaseLock(); // [P0] 异步化改造
    }
  });
  return _saveChain;
}

// ==================== 任务类型推断 ====================

const TASK_TYPE_PATTERNS = {
  browser: /浏览器|打开|登录|网页|点击|截图|页面|网站|chrome|browser/i,
  html: /html|网页|游戏|页面|可视化|图表|landing|portfolio/i,
  code: /代码|脚本|bug|修复|审计|重构|函数|模块|debug|code/i,
  search: /搜索|查询|新闻|天气|最新|实时|search/i,
  quant: /k线|回测|策略|行情|币安|binance|交易|量化/i,
  image: /画图|生成图|图片|头像|海报|image|画/i,
  video: /视频|下载视频|生视频|转码|video/i,
  file: /文件|上传|下载|读取|压缩|zip|pdf/i,
};

function inferTaskType(prompt, tools) {
  const text = String(prompt || '');
  const toolStr = (tools || []).join(' ');
  const combined = text + ' ' + toolStr;
  for (const [type, pattern] of Object.entries(TASK_TYPE_PATTERNS)) {
    if (pattern.test(combined)) return type;
  }
  return 'other';
}

// ==================== 反思核心 ====================

/**
 * 从执行记录中提取关键转折点
 * @param {Array} steps - 工具调用步骤列表
 * @returns {string} 关键步骤摘要
 */
function extractCriticalSteps(steps) {
  if (!steps || !steps.length) return '无工具调用';
  const critical = steps.filter(s => !s.ok || s.tool === 'forge_tool' || s.tool === 'repair_tool' || s.tool === 'final_answer');
  if (!critical.length) return `共 ${steps.length} 步全部成功`;
  return critical.slice(0, 5).map(s => `${s.tool}(${s.ok ? '✓' : '✗'})`).join(' → ');
}

/**
 * 生成反思提示词
 * @param {Object} ctx - 任务上下文
 * @returns {Array} messages 数组
 */
function buildReflectionPrompt(ctx) {
  const taskType = inferTaskType(ctx.prompt, (ctx.steps || []).map(s => s.tool));
  const criticalSteps = extractCriticalSteps(ctx.steps);
  const stepCount = (ctx.steps || []).length;
  const failedSteps = (ctx.steps || []).filter(s => !s.ok).length;

  const sys = `你是经验提炼师。根据一次 Agent 任务的执行记录，提炼一条可复用的经验规则。
输出格式（严格遵守，只输出一行）：
RULE: 当[具体条件]时，应该[具体行动]，因为[原因]
TAGS: 逗号分隔的标签（任务类型、工具名、场景关键词）

规则要求：
1. 必须是具体的、可操作的，不要泛泛而谈
2. 条件要明确（什么情况下触发），行动要具体（做什么），原因要简洁
3. 如果是成功案例，提炼"为什么成功"的模式
4. 如果是失败案例，提炼"如何避免"的教训
5. 如果任务太简单或没有可提炼的经验，输出 RULE: NONE`;

  const user = `任务描述：${String(ctx.prompt || '').slice(0, 500)}
任务类型：${taskType}
执行结果：${ctx.status || 'unknown'}（${stepCount} 步，${failedSteps} 步失败）
关键转折：${criticalSteps}
最终结论：${String(ctx.result || '').slice(0, 300)}

请提炼一条经验规则：`;

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/**
 * 解析反思模型的输出
 * @param {string} text - 模型输出文本
 * @returns {Object|null} 解析后的经验对象
 */
function parseReflectionOutput(text) {
  const t = String(text || '').trim();
  const ruleMatch = /^RULE:\s*(.+)$/mi.exec(t);
  if (!ruleMatch) return null;
  const rule = ruleMatch[1].trim();
  if (/^NONE$/i.test(rule)) return null;

  const tagsMatch = /^TAGS:\s*(.+)$/mi.exec(t);
  const tags = tagsMatch ? tagsMatch[1].split(',').map(s => s.trim()).filter(Boolean).slice(0, 10) : [];

  return { rule, tags };
}

/**
 * 执行反思并存储经验
 * @param {Object} ctx - { prompt, steps, result, status, modelKey, chatOnce, deps }
 * @returns {Object|null} 生成的经验对象，或 null（跳过/失败）
 */
async function reflect(ctx) {
  if (!CONFIG.enabled) return null;
  await _ensureStore(); // [P0] 异步化改造：_ensureStore 现在是 async

  // 太短的任务不值得反思（闲聊/直接回答）
  const stepCount = (ctx.steps || []).length;
  if (stepCount < 2 && ctx.status === 'answered') return null;

  try {
    // 构建反思提示词
    const messages = buildReflectionPrompt(ctx);

    // 调用模型进行反思（轻量：low effort、最多 400 token——只提炼一条规则，不需要强模型）
    let reflectionText = '';
    if (typeof ctx.chatOnce === 'function' && ctx.deps) {
      try {
        const r = await ctx.chatOnce(ctx.deps, ctx.modelKey, messages, undefined, 'low', 400);
        reflectionText = String((r.message && r.message.content) || '');
      } catch (e) {
        console.warn('[reflexion] 反思调用失败:', String(e.message || e).slice(0, 100));
        return null;
      }
    } else {
      // 没有模型调用能力时，从执行记录中简单提取
      const failedTools = (ctx.steps || []).filter(s => !s.ok).map(s => s.tool);
      if (failedTools.length) {
        reflectionText = `RULE: 当${failedTools[0]}失败时，应该换参数或换工具重试，因为原样重试不会改变结果\nTAGS: ${failedTools.join(',')},retry`;
      } else if (ctx.status === 'completed' && stepCount > 3) {
        reflectionText = `RULE: NONE`;  // 成功且无特殊之处，不生成经验
      } else {
        return null;
      }
    }

    // 解析输出
    const parsed = parseReflectionOutput(reflectionText);
    if (!parsed) return null;

    // 构建经验对象
    const taskType = inferTaskType(ctx.prompt, (ctx.steps || []).map(s => s.tool));
    const tools = [...new Set((ctx.steps || []).map(s => s.tool).filter(Boolean))];
    const experience = {
      id: 'exp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      createdAt: new Date().toISOString(),
      taskType,
      tools: tools.slice(0, 15),
      outcome: ctx.status || 'unknown',
      rule: parsed.rule.slice(0, 500),
      tags: parsed.tags,
      hitCount: 0,
      lastHitAt: null,
      score: 1.0,
      source: 'reflexion',
      owner: ctx.owner ? String(ctx.owner).slice(0, 64) : undefined,   // 谁的任务提炼出来的：只给这个人用，不跨用户泄露任务细节（旧条目没有 owner，仍然共享）
      usedCount: 0, okCount: 0,
    };

    // 【v3.0-opt】模糊去重：基于字符级 bigram Jaccard 相似度，避免措辞略异就重复存储
    const isDuplicate = _store.some(e => _textSimilarity(e.rule, experience.rule) > 0.85);
    if (isDuplicate) {
      console.log('[reflexion] 相似经验已存在（模糊匹配），跳过存储');
      return null;
    }

    // 【P1-1】异步计算经验向量（不阻塞存储流程）
    _ensureEmbedding().then(async () => {
      if (_embeddingService.isAvailable()) {
        try {
          const vec = await _embeddingService.embed(experience.rule);
          if (vec) {
            experience.embedding = Array.from(vec); // 转为普通数组以便 JSON 序列化
            _saveStore();
          }
        } catch (e) {
          console.warn('[reflexion] 经验向量化失败:', String(e.message || e).slice(0, 80));
        }
      }
    }).catch(() => {});

    // 存入经验库
    _store.push(experience);

    // 超限淘汰：按分数排序，移除最低分的
    if (_store.length > CONFIG.maxExperiences) {
      _store.sort((a, b) => b.score - a.score);
      for (const e of _store.slice(CONFIG.maxExperiences)) _removedIds.add(e.id);
      _store = _store.slice(0, CONFIG.maxExperiences);
    }

    _saveStore();
    console.log(`[reflexion] ✅ 新经验已存储: "${experience.rule.slice(0, 60)}..." (type=${taskType})`);
    return experience;
  } catch (e) {
    console.error('[reflexion] 反思流程异常:', String(e.message || e).slice(0, 200));
    return null;
  }
}

// ==================== 经验检索 ====================

/**
 * 计算经验与查询的相关性分数
 * @param {Object} exp - 经验对象
 * @param {string} queryText - 查询文本
 * @param {string[]} queryTools - 查询涉及的工具名
 * @returns {number} 相关性分数 0~1
 */
/**
 * 【P1-1】升级为支持 Embedding 余弦相似度，降级时回退到 bigram Jaccard
 * @param {Object} exp - 经验对象
 * @param {string} queryText - 查询文本
 * @param {string[]} queryTools - 查询涉及的工具名
 * @param {Float32Array|null} queryEmbedding - 查询文本的向量（可选）
 * @returns {number} 相关性分数 0~1
 */
// [P2] 智能化：语义检索升级 — 混合检索（向量 + bigram 融合排序）
function relevanceScore(exp, queryText, queryTools, queryEmbedding) {
  let score = 0;
  const qt = String(queryText || '').toLowerCase();
  const ruleLower = String(exp.rule || '').toLowerCase();
  const tagsLower = (exp.tags || []).map(t => String(t).toLowerCase());

  // [P2] 智能化：语义检索升级 — 混合检索策略
  const hasVector = !!(queryEmbedding && exp.embedding);
  if (hasVector) {
    // 向量余弦相似度（权重 0.4）
    const vecSim = _embeddingService.cosineSimilarity(queryEmbedding, exp.embedding);
    // bigram Jaccard（权重 0.15）— 补充向量可能遗漏的精确关键词匹配
    const bigramSim = _textSimilarity(String(exp.rule || ''), String(queryText || ''));
    score += 0.4 * vecSim + 0.15 * bigramSim;
  } else {
    // [P2] 智能化：降级方案 — embedding 不可用时 bigram 权重提升到 0.45
    score += 0.45 * _textSimilarity(String(exp.rule || ''), String(queryText || ''));
  }

  // 2. 任务类型匹配（权重 0.15）
  if (exp.taskType && qt.includes(exp.taskType)) score += 0.15;

  // 3. 工具名重叠（权重 0.1）
  if (queryTools && queryTools.length && exp.tools && exp.tools.length) {
    const overlap = queryTools.filter(t => exp.tools.includes(t)).length;
    score += 0.1 * Math.min(1, overlap / Math.max(queryTools.length, 1));
  }

  // 4. 标签关键词匹配（权重 0.1）
  const queryTokens = new Set((qt.match(/[\u4e00-\u9fa5]{2,4}|[a-z0-9_]{3,}/g) || []));
  let tagHits = 0;
  for (const tag of tagsLower) {
    for (const token of queryTokens) {
      if (tag.includes(token) || token.includes(tag)) { tagHits++; break; }
    }
  }
  if (tagsLower.length) score += 0.1 * Math.min(1, tagHits / Math.max(tagsLower.length, 1));

  // 5. 时间衰减因子
  if (exp.lastHitAt || exp.createdAt) {
    const lastActive = new Date(exp.lastHitAt || exp.createdAt).getTime();
    const daysSince = (Date.now() - lastActive) / (24 * 3600 * 1000);
    const decayFactor = Math.max(0.3, 1 - daysSince / (CONFIG.decayDays * 3));
    score *= decayFactor;
  }

  // 6. 历史命中率加成
  score *= (1 + Math.min(0.3, (exp.hitCount || 0) * 0.05));

  // 7. 基础分数
  score *= (exp.score || 1.0);

  return Math.max(0, Math.min(1, score));
}

/**
 * 检索与当前任务相关的经验
 * 【P1-1】升级为异步函数，支持 Embedding 向量预计算
 * @param {string} prompt - 用户任务描述
 * @param {string[]} toolNames - 当前可用的工具名列表
 * @returns {Promise<Object[]>} 相关经验列表（按相关性降序）
 */
async function retrieveRelevant(prompt, toolNames, owner) {
  if (!CONFIG.enabled) return [];
  await _ensureStore(); // [P0] 异步化改造：_ensureStore 现在是 async
  if (!_store.length) return [];

  // [P2] 智能化：语义检索升级 — 预计算查询向量，支持混合检索
  let queryEmbedding = null;
  try {
    await _ensureEmbedding();
    if (_embeddingService.isAvailable()) {
      queryEmbedding = await _embeddingService.embed(prompt);
    }
  } catch (e) {
    console.warn('[reflexion] 查询向量化失败，降级为纯 bigram:', String(e.message || e).slice(0, 80));
  }

  const scored = _store.filter(e => !e.owner || (owner && e.owner === String(owner))).map(exp => ({
    exp,
    score: relevanceScore(exp, prompt, toolNames, queryEmbedding),
  }));

  // 过滤低分 + 排序 + 取 top-K
  const results = scored
    .filter(s => s.score >= CONFIG.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, CONFIG.retrieveTopK)
    .map(s => s.exp);

  // 更新命中记录
  const now = new Date().toISOString();
  for (const exp of results) {
    exp.hitCount = (exp.hitCount || 0) + 1;
    exp.lastHitAt = now;
  }
  if (results.length) _saveStore();

  return results;
}

/**
 * 将经验列表格式化为可注入系统提示词的文本
 * @param {Object[]} experiences - 经验列表
 * @returns {string} 格式化后的文本段落
 */
function formatForPrompt(experiences) {
  if (!experiences || !experiences.length) return '';
  const lines = ['\n【历史经验（从过往任务中提炼的可复用规则，供参考）】'];
  experiences.forEach((exp, i) => {
    lines.push(`${i + 1}. ${exp.rule}`);
  });
  lines.push('以上经验仅供参考，不要机械套用；如果当前情况不同，请按实际情况决策。');
  return lines.join('\n');
}

// ==================== 经验管理 ====================
/** 命中反馈：这次任务用了这些经验，结果成功还是失败（用来淘汰长期没用的经验） */
function feedback(ids, ok) {
  if (!Array.isArray(ids) || !ids.length) return;
  const set = new Set(ids);
  let n = 0;
  for (const e of _store) if (set.has(e.id)) { e.usedCount = (e.usedCount || 0) + 1; if (ok) e.okCount = (e.okCount || 0) + 1; n++; }
  if (n) _saveStore();
}

// ==================== 初始化 ====================

function init(opts) {
  if (_initialized) return;
  const o = opts || {};
  const dataDir = o.dataDir || path.join(process.cwd(), 'data');
  CONFIG.storePath = process.env.AEGNT_REFLEXION_PATH || path.join(dataDir, '.baili', 'reflexion_experiences.json');
  _ensureStore().catch(() => {}); // 后台预加载经验库；其余 API 内部会 await _ensureStore()，init 保持同步
  _initialized = true;
  console.log(`[reflexion] ✅ 反思式自我进化循环已激活 (max=${CONFIG.maxExperiences}, topK=${CONFIG.retrieveTopK}, decay=${CONFIG.decayDays}d)`);
}

// ==================== 导出 ====================

module.exports = {
  init,
  reflect,
  feedback,
  retrieveRelevant,
  formatForPrompt,
  CONFIG,
  inferTaskType,
  buildReflectionPrompt,
  parseReflectionOutput,
};
