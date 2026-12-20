'use strict';

/**
 * Baili Aegnt Unified Intelligence, Accuracy & Speed Policies
 *
 * Designed for high-capability, non-token-starved execution:
 * - Rich context retention and generous output limits
 * - High/medium reasoning effort on substantive steps and verification
 * - Multi-pass critic and claim verification gates
 * - Safe wide concurrency for independent read/discovery tools and team workers
 */

const ABUNDANT_BUDGETS = Object.freeze({
  defaultMaxTokens: 16384,
  obsMax: 18000,
  obsReadMax: 30000,   // 读文件类工具（file_library_read / read_file / read_attachment）单次返回的上限；通用 obsMax 会把 20000 字的默认读取截成 1600 字
  readKeepFull: 10,   // 最近这么多份「读文件」返回不参与旧观察压缩（否则 10 条消息后一律砍到 2200 字，模型只能反复重读同一个文件）
  obsPreviewMax: 24000,
  finalMax: 24000,
  contextChars: 360000,
  compactKeep: 6,
  compactKeepRich: 6,
  compactToolThresholdRich: 1200,
  compactToolKeepRich: 800,
  compactArgThresholdRich: 1400,
  criticMaxTokens: 900,
  criticStepsBudget: 12000,
  criticRetriesMax: 2,
  claimVerifyMaxTokens: 800,
  claimVerifyStepsBudget: 20000,
  claimVerifyRetriesMax: 2,
  draftRewritesMax: 1,        // 一轮任务里「回复被拦下、擦掉重来」的总次数（所有拦截器共用，见 chat/draft-budget.js）
  draftJudgementsMax: 1,      // 一轮任务里核对员额外调用模型的次数
  visionMaxTokens: 1000,
  judgeMaxTokens: 500,
  shotDescribeMaxTokens: 1000,
  forgeMaxTokens: 16384,
  summaryFallbackMaxTokens: 4096,
  parallelToolsMax: 8,
  parallelSubtasksMax: 6,
  parallelSubtasksDefault: 5,
  teamWorkerSteps: 12,
  teamMaxParallel: 6,
  teamContextChars: 240000,
  teamReviewMaxTokens: 1600,
  teamWorkerParallelTools: 6,
});

const COMPLEX_TASK_RE = /(分析|审计|找出|研究|回测|策略|优化|重构|设计|写一个|编写|制作|生成|开发|实现|为什么|原因|对比|方案|网页|页面|游戏|看板|仪表盘|代码|搜索|查找|总结|翻译|对比|检查|测试|修复|排错|debug|review|audit|build)/i;
const ONE_SHOT_BLOCK_RE = /(发送|发邮件|邮件|短信|预约|预订|购买|下单|登录|注册|提交|删除|修改|编辑|打开|下载|上传|安装|部署|运行|执行|操作|搜索|查找|查询|最新|今天|今日|现在|实时|当前|最近|价格|天气|新闻|汇率|股价|股票|赛事|赛程|比分|路线|地图|浏览器|网页|网站|文件|附件|项目|代码|脚本|程序|bug|修复|排错|开发|实现|重构|测试|审计|研究|分析|总结|翻译|写一个|编写|生成|制作)/i;

function isSimpleTask(prompt, attachments) {
  const t = String(prompt || '').trim();
  if (attachments && attachments.length) return false;
  if (t.length > 32) return false;
  return !COMPLEX_TASK_RE.test(t);
}

/* 只把确实不需要工具的短问答交给单次模型调用。
 * 有附件、上下文、外部事实、文件或任何副作用迹象时，宁可走完整流程。 */
function isOneShotTask(prompt, attachments, previousContext, opts) {
  const t = String(prompt || '').trim();
  const o = opts || {};
  if (o.subtask || o.forceTools || o.workspace === true) return false;
  if (String(previousContext || '').trim()) return false;
  if (!isSimpleTask(t, attachments)) return false;
  if (!t || t.length > 64 || ONE_SHOT_BLOCK_RE.test(t)) return false;
  return true;
}

/**
 * 思考强度：按「这一步要不要判断」决定，而不是按步数写死。
 *
 * 旧逻辑的问题：第 1 步、每 4 步、任何一次失败后，一律 high；其余 medium。
 * 结果是机械步骤（读结果、点按钮、发文件）也在深想，失败一次就整段都慢下来。
 *
 * 新逻辑（优先级从高到低）：
 *   1. 必须深想 → high：明确的高风险/规划/源码任务、复杂任务的第一步、HTML 任务的第一步、
 *      连续失败 ≥2 次或任务里有 3 件以上待办。
 *   2. 机械跟进 → low：上一步是确定性动作（发文件、下载、等待、截图、读文件）且它成功了，
 *      这一步只是照着做，不需要重新推理。
 *   3. 简单任务 → 第 1 步 medium，其余 low。
 *   4. 其余复杂任务 → 后续步骤 medium；一次普通失败不单独升级为 high。
 *
 * AEGNT_FAST_EFFORT=1 仍然是运维手动覆盖开关，优先级最高。
 */
const MECHANICAL_TOOLS = new Set([
  'file_library_send', 'file_library_read', 'file_library_list', 'send_download_link',
  'download_to_library', 'download_image', 'wait_done', 'screenshot', 'read_file', 'list_files',
]);
function isMechanicalStep(lastStep) {
  return !!(lastStep && lastStep.ok && MECHANICAL_TOOLS.has(lastStep.tool));
}
function effortForStep(step, lastFailed, simple, opts) {
  const o = opts || {};
  if (process.env.AEGNT_FAST_EFFORT === '1') {
    return (step === 1 && !simple) ? 'high' : 'low';
  }
  const fails = Number(o.consecutiveFails) || (lastFailed ? 1 : 0);
  if (o.highRisk || o.isPlan || o.isCode || (o.isHtml && step === 1) || (!simple && step === 1) || fails >= 2) return 'high';
  if ((Number(o.pendingGoals) || 0) >= 3) return 'high';
  if (o.mechanical) return 'low';
  if (simple) return step === 1 ? 'medium' : 'low';
  return 'medium';
}

/**
 * Reasoning effort for specialized team workers.
 */
function workerEffort(role) {
  if (role === 'code' || role === 'research' || role === 'review') return 'high';
  return 'medium';
}

/**
 * Determine whether the post-answer critic can be safely skipped.
 * When tokens are abundant, only skip on genuinely tiny, single-step, all-ok, high-confidence,
 * low-risk queries without artifacts or code/analysis ambiguity.
 */
function shouldSkipCriticPolicy({ prompt, steps, artifacts, candidate, confAssess, assessFn, shouldVerifyFn, getVerifyLevelFn }) {
  try {
    const stepList = Array.isArray(steps) ? steps : [];
    const artList = Array.isArray(artifacts) ? artifacts : [];
    if (!stepList.length) return { skip: false, reason: 'no_steps', assess: null };
    if (artList.length > 0) return { skip: false, reason: 'has_artifacts', assess: null };
    const allOk = stepList.every((s) => s && s.ok);
    if (!allOk) return { skip: false, reason: 'has_failed_steps', assess: null };

    const a = confAssess || (typeof assessFn === 'function'
      ? assessFn({ prompt, steps: stepList, artifacts: artList, modelOutput: candidate })
      : null);
    if (!a) return { skip: false, reason: 'no_assessment', assess: null };
    if (a.isHighRisk) return { skip: false, reason: 'high_risk', assess: a };

    const lvl = typeof getVerifyLevelFn === 'function' ? getVerifyLevelFn(a.score, prompt) : a.level;
    const mustVerify = typeof shouldVerifyFn === 'function' ? shouldVerifyFn(lvl, 'critic') : true;
    if (mustVerify) return { skip: false, reason: 'verify_required', assess: a };

    // Even if confidence level says light/skip, still verify multi-step (>=2) or complex tasks
    if (stepList.length >= 2 || COMPLEX_TASK_RE.test(String(prompt || ''))) {
      return { skip: false, reason: 'multi_step_or_complex', assess: a };
    }
    if (Number(a.score) < 0.92) {
      return { skip: false, reason: 'below_strict_threshold', assess: a };
    }
    return { skip: true, reason: 'strict_high_confidence_trivial', assess: a };
  } catch (_) {
    return { skip: false, reason: 'policy_error', assess: null };
  }
}

const PARALLEL_READ_EXCLUDE = new Set(['final_answer', 'send_images', 'file_library_send', 'send_download_link']);

// 【提速】写入类里「互不依赖、各出各的文件」的重工具（出图 / 出视频 / 下载）也允许同一轮并行。
// 一轮里要 4 张图，原来是 4 × 单张耗时，现在约等于最慢那一张。AEGNT_PARALLEL_HEAVY=0 回到旧行为。
const PARALLEL_SAFE_WRITE = new Set(['generate_image', 'generate_video', 'download_to_library', 'download_image']);

// heavy=true 只由 runAgent 传入：聊天循环在预取之后才检查「生图只能走浏览器」等硬规则，不能让这些工具提前开跑。
function isParallelReadTool(name, toolEffectFn, heavy) {
  if (!name || PARALLEL_READ_EXCLUDE.has(name)) return false;
  if (heavy && process.env.AEGNT_PARALLEL_HEAVY !== '0' && PARALLEL_SAFE_WRITE.has(name)) return true;
  const eff = typeof toolEffectFn === 'function' ? toolEffectFn(name) : 'write';
  return eff === 'read';
}

/**
 * Select eligible read-only tool calls for parallel pre-execution in a single turn.
 * Works both when all calls are read-only and even if mixed (pre-executes all read calls
 * before the sequential loop consumes results in order, provided no prior call in the batch
 * mutates the same resource).
 */
function pickParallelReadIndices(calls, maxExec, toolEffectFn, opts) {
  const heavy = !!(opts && opts.heavy);
  const cap = Math.max(1, Number(maxExec) || ABUNDANT_BUDGETS.parallelToolsMax);
  const slice = (Array.isArray(calls) ? calls : []).slice(0, cap);
  const indices = [];
  let sawWrite = false;
  for (let i = 0; i < slice.length; i++) {
    const nm = slice[i] && slice[i].function && slice[i].function.name;
    if (!isParallelReadTool(nm, toolEffectFn, heavy)) {
      sawWrite = true;
      continue;
    }
    // Safe to prefetch any read tool before the first write tool; after a write tool,
    // keep sequential order so read sees post-write state (e.g. browser screenshot/file edit).
    if (!sawWrite) indices.push(i);
  }
  return indices;
}

module.exports = {
  ABUNDANT_BUDGETS,
  COMPLEX_TASK_RE,
  isSimpleTask,
  isOneShotTask,
  effortForStep,
  isMechanicalStep,
  workerEffort,
  shouldSkipCriticPolicy,
  isParallelReadTool,
  PARALLEL_SAFE_WRITE,
  pickParallelReadIndices,
};
