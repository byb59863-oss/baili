/* Baili Aegnt v3.0 — 方案七：Tool Forge 2.0 — 组合工具生成与能力图谱
 *
 * 【v3.0 新增】从生成单个工具升级为编排工具链（pipeline），
 * 维护工具能力图谱，新工具自动归类并发现组合可能。
 *
 * 核心机制：
 * 1. 工具能力图谱：每个工具的输入/输出类型、副作用、前置条件、适用场景
 * 2. 组合工具生成：将多个已有工具编排为复合工作流
 * 3. 能力缺口检测：规划阶段查询图谱判断当前工具集能否覆盖任务
 * 4. 工具链 DSL：支持顺序、条件分支、循环、错误回退的编排
 * 5. 宏工具提炼：常用工具链自动固化为可复用的"宏工具"
 *
 * 用法：
 *   const forge2 = require('./tool-forge-v2');
 *   forge2.init({ dataDir });
 *   // 构建能力图谱
 *   forge2.buildCapabilityGraph(toolMetas);
 *   // 检测能力缺口
 *   const gap = forge2.detectCapabilityGap(taskDesc, graph);
 *   // 生成组合工具
 *   const pipeline = await forge2.generatePipeline(taskDesc, graph, ctx);
 */
'use strict';

const fs = require('fs');
const fsp = require('fs').promises; // [P0] 异步化改造：引入 fs.promises 用于异步IO
const path = require('path');

const CONFIG = {
  enabled: process.env.AEGNT_FORGE2 !== '0',
  graphPath: '',
  pipelinesPath: '',
  maxPipelineSteps: Number(process.env.AEGNT_FORGE2_MAX_STEPS) || 8,
};

let _graph = {};           // 工具能力图谱
let _pipelines = [];       // 已保存的工具链
let _initialized = false;

// ==================== 【P2-10 新增】持久化加载/保存 ====================

// [P0] 异步化改造：_loadGraph 改为 async
async function _loadGraph() {
  if (!CONFIG.graphPath) return;
  try {
    let exists;
    try { await fsp.access(CONFIG.graphPath); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
    if (exists) {
      const raw = await fsp.readFile(CONFIG.graphPath, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.tools === 'object') {
        _graph = parsed;
        console.log(`[forge2] 能力图谱已加载: ${Object.keys(_graph.tools || {}).length} 个工具`);
      }
    }
  } catch (e) {
    console.warn('[forge2] 加载能力图谱失败:', String(e.message || e).slice(0, 100));
  }
}

/**
 * 保存能力图谱到磁盘（原子写入）
 */
// [P0] 异步化改造：_saveGraph 改为 async
async function _saveGraph() {
  if (!CONFIG.graphPath) return;
  try {
    const dir = path.dirname(CONFIG.graphPath);
    await fsp.mkdir(dir, { recursive: true }); // [P0] 异步化改造：避免阻塞事件循环
    const tmp = CONFIG.graphPath + '.tmp.' + Date.now().toString(36);
    await fsp.writeFile(tmp, JSON.stringify(_graph, null, 2), 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    await fsp.rename(tmp, CONFIG.graphPath); // [P0] 异步化改造：避免阻塞事件循环
  } catch (e) {
    console.error('[forge2] 保存能力图谱失败:', String(e.message || e).slice(0, 100));
  }
}

/**
 * 从磁盘加载已保存的工具链
 */
// [P0] 异步化改造：_loadPipelines 改为 async
async function _loadPipelines() {
  if (!CONFIG.pipelinesPath) return;
  try {
    let exists;
    try { await fsp.access(CONFIG.pipelinesPath); exists = true; } catch (_) { exists = false; } // [P0] 异步化改造
    if (exists) {
      const raw = await fsp.readFile(CONFIG.pipelinesPath, 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        _pipelines = parsed;
        console.log(`[forge2] 工具链已加载: ${_pipelines.length} 条`);
      }
    }
  } catch (e) {
    console.warn('[forge2] 加载工具链失败:', String(e.message || e).slice(0, 100));
  }
}

/**
 * 保存工具链到磁盘（原子写入）
 */
// [P0] 异步化改造：_savePipelines 改为 async
async function _savePipelines() {
  if (!CONFIG.pipelinesPath) return;
  try {
    const dir = path.dirname(CONFIG.pipelinesPath);
    await fsp.mkdir(dir, { recursive: true }); // [P0] 异步化改造：避免阻塞事件循环
    const tmp = CONFIG.pipelinesPath + '.tmp.' + Date.now().toString(36);
    await fsp.writeFile(tmp, JSON.stringify(_pipelines, null, 2), 'utf8'); // [P0] 异步化改造：避免阻塞事件循环
    await fsp.rename(tmp, CONFIG.pipelinesPath); // [P0] 异步化改造：避免阻塞事件循环
  } catch (e) {
    console.error('[forge2] 保存工具链失败:', String(e.message || e).slice(0, 100));
  }
}

// ==================== 能力图谱结构 ====================
/**
 * CapabilityGraph:
 * {
 *   tools: {
 *     [toolName]: {
 *       name: string,
 *       inputTypes: string[],    // 输入数据类型标签
 *       outputTypes: string[],   // 输出数据类型标签
 *       sideEffects: string[],   // 副作用标签: read/write/delete/network/browser/generate
 *       preconditions: string[], // 前置条件
 *       scenarios: string[],     // 适用场景标签
 *       combinableWith: string[],// 可组合的工具名
 *     }
 *   },
 *   patterns: [                 // 已知的组合模式
 *     { name, steps: [toolName], description, useCount }
 *   ],
 *   updatedAt: string,
 * }
 */

// 内置工具的默认能力描述
const BUILTIN_CAPABILITIES = {
  web_search:      { inputTypes: ['query'], outputTypes: ['text', 'urls'], sideEffects: ['network', 'read'], scenarios: ['search', 'news', 'facts'] },
  analyze_url:     { inputTypes: ['url'], outputTypes: ['text', 'html', 'metadata'], sideEffects: ['network', 'read'], scenarios: ['webpage', 'analysis'] },
  run_code:        { inputTypes: ['code', 'args'], outputTypes: ['json', 'any'], sideEffects: ['compute'], scenarios: ['calculate', 'transform', 'aggregate'] },
  generate_image:  { inputTypes: ['prompt', 'ref_image'], outputTypes: ['image'], sideEffects: ['generate', 'network'], scenarios: ['drawing', 'design'] },
  generate_video:  { inputTypes: ['prompt', 'image'], outputTypes: ['video'], sideEffects: ['generate', 'network'], scenarios: ['video', 'animation'] },
  generate_html_page: { inputTypes: ['prompt', 'images', 'videos'], outputTypes: ['html'], sideEffects: ['generate'], scenarios: ['webpage', 'game', 'visualization'] },
  browser:         { inputTypes: ['url', 'actions'], outputTypes: ['screenshot', 'text', 'elements'], sideEffects: ['browser', 'network', 'write'], scenarios: ['automation', 'testing', 'login'] },
  forge_tool:      { inputTypes: ['description'], outputTypes: ['tool'], sideEffects: ['write'], scenarios: ['tool_creation'] },
  repair_tool:     { inputTypes: ['name', 'error'], outputTypes: ['tool'], sideEffects: ['write'], scenarios: ['tool_repair'] },
  read_file:       { inputTypes: ['path'], outputTypes: ['text'], sideEffects: ['read'], scenarios: ['code_review', 'file_read'] },
  grep_code:       { inputTypes: ['pattern', 'path'], outputTypes: ['matches'], sideEffects: ['read'], scenarios: ['search', 'code_review'] },
  edit_file:       { inputTypes: ['path', 'old_str', 'new_str'], outputTypes: ['result'], sideEffects: ['write'], scenarios: ['code_edit'] },
  file_library_list: { inputTypes: ['kind', 'q'], outputTypes: ['file_list'], sideEffects: ['read'], scenarios: ['file_management'] },
  file_library_send: { inputTypes: ['ids'], outputTypes: ['sent_files'], sideEffects: ['read'], scenarios: ['file_sharing'] },
  send_download_link: { inputTypes: ['url', 'filename'], outputTypes: ['sent_files'], sideEffects: ['network'], scenarios: ['file_download', 'file_sharing'] },
  download_to_library: { inputTypes: ['url', 'filename'], outputTypes: ['sent_files'], sideEffects: ['network', 'write'], scenarios: ['file_download', 'file_sharing'] },
  download_video:  { inputTypes: ['url'], outputTypes: ['video_file'], sideEffects: ['network', 'write'], scenarios: ['video_download'] },
  final_answer:    { inputTypes: ['text'], outputTypes: [], sideEffects: [], scenarios: ['delivery'] },
};

// ==================== 图谱管理 ====================

/**
 * 从工具元数据构建能力图谱
 * @param {Array} toolMetas - 工具元数据列表（来自 allAegntToolMeta）
 */
function buildCapabilityGraph(toolMetas) {
  if (!CONFIG.enabled) return;

  const graph = { tools: {}, patterns: [], updatedAt: new Date().toISOString() };

  // 注册内置工具
  for (const [name, cap] of Object.entries(BUILTIN_CAPABILITIES)) {
    graph.tools[name] = {
      name,
      inputTypes: cap.inputTypes || [],
      outputTypes: cap.outputTypes || [],
      sideEffects: cap.sideEffects || [],
      preconditions: cap.preconditions || [],
      scenarios: cap.scenarios || [],
      combinableWith: [],
    };
  }

  // 注册自生成工具
  if (Array.isArray(toolMetas)) {
    for (const meta of toolMetas) {
      if (!meta.name || graph.tools[meta.name]) continue;
      graph.tools[meta.name] = {
        name: meta.name,
        inputTypes: (meta.inputs || []).slice(0, 10),
        outputTypes: ['json'],
        sideEffects: meta.generated ? ['compute'] : ['read'],
        preconditions: [],
        scenarios: (meta.capabilities || []).slice(0, 10),
        combinableWith: [],
        generated: !!meta.generated,
      };
    }
  }

  // 自动推断组合关系：输出类型匹配输入类型的工具对
  const toolNames = Object.keys(graph.tools);
  for (const a of toolNames) {
    for (const b of toolNames) {
      if (a === b) continue;
      const aOut = new Set(graph.tools[a].outputTypes);
      const bIn = graph.tools[b].inputTypes;
      if (bIn.some(t => aOut.has(t))) {
        graph.tools[a].combinableWith.push(b);
      }
    }
  }

  // 预定义常见组合模式
  graph.patterns = [
    { name: 'search_and_analyze', steps: ['web_search', 'analyze_url'], description: '搜索后分析网页内容', useCount: 0 },
    { name: 'fetch_and_visualize', steps: ['run_code', 'generate_html_page'], description: '取数后生成可视化页面', useCount: 0 },
    { name: 'browse_and_capture', steps: ['browser', 'generate_image'], description: '浏览网页后基于截图生成图片', useCount: 0 },
    { name: 'search_and_report', steps: ['web_search', 'run_code', 'final_answer'], description: '搜索数据后汇总报告', useCount: 0 },
    { name: 'download_and_embed', steps: ['download_video', 'generate_html_page'], description: '下载视频后嵌入网页', useCount: 0 },
  ];

  _graph = graph;
  // 【P2-10】构建后自动保存
  _saveGraph().catch((e) => { console.error('[forge2] save graph error:', String((e && e.message) || e).slice(0, 80)); }); // [P0] 异步化改造：fire-and-forget with error logging
  console.log(`[forge2] 能力图谱已构建: ${Object.keys(graph.tools).length} 个工具, ${graph.patterns.length} 个组合模式`);
}

/**
 * 检测能力缺口
 * @param {string} taskDesc - 任务描述
 * @returns {Object|null} { missing: string[], suggestion: string }
 */
function detectCapabilityGap(taskDesc) {
  if (!CONFIG.enabled || !_graph.tools) return null;
  const t = String(taskDesc || '').toLowerCase();

  // 简单的关键词到能力的映射
  const requiredCapabilities = [];
  if (/视频|video/.test(t)) requiredCapabilities.push('video');
  if (/图片|画图|image/.test(t)) requiredCapabilities.push('drawing');
  if (/浏览器|网页操作|browser/.test(t)) requiredCapabilities.push('automation');
  if (/搜索|search|新闻/.test(t)) requiredCapabilities.push('search');
  if (/计算|统计|分析/.test(t)) requiredCapabilities.push('calculate');

  if (!requiredCapabilities.length) return null;

  // 检查是否有工具覆盖这些能力
  const covered = new Set();
  for (const [name, cap] of Object.entries(_graph.tools)) {
    for (const scenario of cap.scenarios) {
      if (requiredCapabilities.includes(scenario)) covered.add(scenario);
    }
  }

  const missing = requiredCapabilities.filter(c => !covered.has(c));
  if (!missing.length) return null;

  return {
    missing,
    suggestion: `当前工具集缺少以下能力: ${missing.join(', ')}。建议使用 forge_tool 生成对应工具，或用 browser 作为替代方案。`,
  };
}

// ==================== 工具链编排 ====================

/**
 * Pipeline DSL 结构：
 * {
 *   name: string,
 *   description: string,
 *   steps: [{
 *     tool: string,
 *     args: Object,          // 静态参数或引用前序步骤结果的表达式
 *     condition: string,     // 可选：执行条件
 *     onError: string,       // 可选：错误处理策略 skip/retry/fallback
 *     outputKey: string,     // 结果存储键名
 *   }],
 *   createdAt: string,
 *   useCount: number,
 * }
 */

/**
 * 生成工具链（由 LLM 辅助）
 * @param {string} taskDesc - 任务描述
 * @param {Object} ctx - { chatOnce, deps, modelKey }
 * @returns {Object|null} Pipeline 对象
 */
async function generatePipeline(taskDesc, ctx) {
  if (!CONFIG.enabled) return null;

  const toolList = Object.keys(_graph.tools || {}).join(', ');
  const sys = `你是工具链编排师。将任务分解为工具调用序列（pipeline）。
输出 JSON 格式：
{
  "name": "pipeline_名称",
  "description": "一句话描述",
  "steps": [
    {"tool": "工具名", "args": {"参数": "值"}, "outputKey": "result_key", "onError": "skip"}
  ]
}

可用工具：${toolList}
规则：
1. 最多 ${CONFIG.maxPipelineSteps} 步
2. args 中的值可以是字符串常量，也可以是 "$前序outputKey.字段名" 引用前序结果
3. onError: skip(跳过) / retry(重试一次) / fail(终止)
4. 最后一步应该是 final_answer 或产生明确产物`;

  try {
    const messages = [
      { role: 'system', content: sys },
      { role: 'user', content: `任务：${String(taskDesc || '').slice(0, 1000)}\n请生成工具链：` },
    ];
    const r = await ctx.chatOnce(ctx.deps, ctx.modelKey, messages, undefined, 'high', 2000);
    const text = String((r.message && r.message.content) || '');

    // 解析 JSON
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) {
      const m = text.match(/\{[\s\S]*\}/);
      if (m) try { parsed = JSON.parse(m[0]); } catch (_) { /* [P0] 故意忽略：aegnt/tool-forge-v2 辅助操作失败不影响主流程 */ }
    }

    if (!parsed || !parsed.steps || !parsed.steps.length) return null;

    const pipeline = {
      name: String(parsed.name || 'pipeline_' + Date.now().toString(36)).slice(0, 60),
      description: String(parsed.description || '').slice(0, 200),
      steps: parsed.steps.slice(0, CONFIG.maxPipelineSteps).map(s => ({
        tool: String(s.tool || ''),
        args: s.args && typeof s.args === 'object' ? s.args : {},
        condition: String(s.condition || ''),
        onError: ['skip', 'retry', 'fail'].includes(s.onError) ? s.onError : 'fail',
        outputKey: String(s.outputKey || ''),
      })),
      createdAt: new Date().toISOString(),
      useCount: 0,
    };

    _pipelines.push(pipeline);
    _savePipelines().catch((e) => { console.error('[forge2] save pipelines error:', String((e && e.message) || e).slice(0, 80)); }); // [P0] 异步化改造：fire-and-forget with error logging
    console.log(`[forge2] ✅ 工具链已生成: ${pipeline.name} (${pipeline.steps.length} 步)`);
    return pipeline;
  } catch (e) {
    console.warn('[forge2] 工具链生成失败:', String(e.message || e).slice(0, 100));
    return null;
  }
}
// ==================== 存储 ====================

// 【修复】已移除旧版持久化函数重复定义，使用上方增强版（含原子写入）

// ==================== 初始化 ====================

// [P0] 异步化改造：init 改为 async（因为内部 await 了 _loadGraph/_loadPipelines）
async function init(opts) {
  if (_initialized) return;
  const o = opts || {};
  const dataDir = o.dataDir || path.join(process.cwd(), 'data');
  CONFIG.graphPath = path.join(dataDir, '.baili', 'capability_graph.json');
  CONFIG.pipelinesPath = path.join(dataDir, '.baili', 'tool_pipelines.json');
  // 【P2-10】加载持久化数据
  await _loadGraph(); // [P0] 异步化改造：_loadGraph 现在是 async
  await _loadPipelines(); // [P0] 异步化改造：_loadPipelines 现在是 async
  _initialized = true;
  console.log(`[forge2] ✅ Tool Forge 2.0 已激活 (tools=${Object.keys(_graph.tools || {}).length}, pipelines=${_pipelines.length})`);
}

module.exports = {
  init, buildCapabilityGraph, detectCapabilityGap,
  generatePipeline, getGraph: () => _graph,
  getPipelines: () => _pipelines,
  CONFIG,
};
