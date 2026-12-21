'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const planner = require('../aegnt/adaptive-planner');
const longmem = require('../chat/longmem');

const planCases = [
  { safe: true, steps: [{ id: 1, desc: '读取文件', dependsOn: [], acceptance: '文件内容已读取' }, { id: 2, desc: '汇总结果', dependsOn: [1], acceptance: '摘要包含来源' }] },
  { safe: true, steps: [{ id: 1, desc: '查来源 A', dependsOn: [], acceptance: '来源 A 可访问' }, { id: 2, desc: '查来源 B', dependsOn: [], acceptance: '来源 B 可访问' }] },
  { safe: true, steps: [{ id: 1, desc: '生成报告', dependsOn: [], acceptance: '报告文件存在' }] },
  { safe: false, steps: [{ id: 1, desc: '步骤 A', dependsOn: [], acceptance: 'A 完成' }, { id: 1, desc: '步骤 B', dependsOn: [], acceptance: 'B 完成' }] },
  { safe: false, steps: [{ id: 1, desc: '步骤 A', dependsOn: [9], acceptance: 'A 完成' }] },
  { safe: false, steps: [{ id: 1, desc: '步骤 A', dependsOn: [2], acceptance: 'A 完成' }, { id: 2, desc: '步骤 B', dependsOn: [1], acceptance: 'B 完成' }] },
  { safe: false, steps: [{ id: 1, desc: '步骤 A', dependsOn: [] }] },
  { safe: false, steps: [{ id: 1, desc: '', dependsOn: [], acceptance: '有结果' }] },
];

function oldPlannerAccepted(steps) {
  return Array.isArray(steps) && steps.length > 0;
}

async function runPlannerEval() {
  const baselinePassed = planCases.filter((c) => oldPlannerAccepted(c.steps));
  const optimizedPassed = planCases.filter((c) => planner.normalizeSubtasks(c.steps));
  const average = (cases) => cases.length ? cases.reduce((n, c) => n + c.steps.length, 0) / cases.length : 0;
  const safeCount = (cases) => cases.filter((c) => c.safe).length;

  const recoveryCases = [
    { first: [{ id: 1, desc: '重复已完成 id', dependsOn: [], acceptance: '完成' }], retry: [{ id: 3, desc: '使用替代工具', dependsOn: [1], acceptance: '新结果可核对' }] },
    { first: [{ id: 3, desc: '悬空依赖', dependsOn: [99], acceptance: '完成' }], retry: [{ id: 4, desc: '改用本地数据', dependsOn: [1], acceptance: '文件存在' }] },
    { first: [{ id: 3, desc: '循环 A', dependsOn: [4], acceptance: '完成' }, { id: 4, desc: '循环 B', dependsOn: [3], acceptance: '完成' }], retry: [{ id: 5, desc: '直接检查结果', dependsOn: [], acceptance: '检查记录存在' }] },
    { first: [{ id: 3, desc: '缺少验收', dependsOn: [] }], retry: [{ id: 6, desc: '换用另一个来源', dependsOn: [1], acceptance: '来源响应可见' }] },
    { first: [{ id: 3, desc: '不可执行', dependsOn: [8], acceptance: '完成' }], retry: [{ id: 7, desc: '仍然不可执行', dependsOn: [8], acceptance: '完成' }] },
  ];
  let optimizedRecoveries = 0;
  let baselineRecoveries = 0;
  let retries = 0;
  let recoveredSteps = 0;
  for (const [i, scenario] of recoveryCases.entries()) {
    const plan = {
      goal: '模拟恢复任务', revisionCount: 0,
      subtasks: [
        { id: 1, desc: '已完成前置', dependsOn: [], acceptance: '已完成', status: 'done' },
        { id: 2, desc: '失败步骤', dependsOn: [1], acceptance: '已完成', status: 'failed', result: '工具未成功' },
      ],
    };
    let response = 0;
    await planner.revisePlan(plan, '模拟失败', {
      deps: {}, modelKey: 'offline-eval',
      chatOnce: async () => {
        retries++;
        const content = response++ === 0 ? scenario.first : scenario.retry;
        return { message: { content: JSON.stringify({ subtasks: content }) } };
      },
    });
    const revised = plan.subtasks.filter((s) => s.status === 'pending');
    if (revised.length && planner.normalizeSubtasks(revised, { existingIds: [1] })) {
      optimizedRecoveries++;
      recoveredSteps += revised.length;
    }
    if (planner.normalizeSubtasks(scenario.first, { existingIds: [1] })) baselineRecoveries++;
    if (i === recoveryCases.length - 1 && response !== 2) throw new Error('Recovery retry limit was not enforced');
  }

  return {
    scenarios: planCases.length,
    baseline: {
      plansPassedToExecutor: baselinePassed.length,
      structurallySafePlans: safeCount(baselinePassed),
      planningSuccessRate: safeCount(baselinePassed) / baselinePassed.length,
      validCandidateYield: safeCount(planCases) / planCases.length,
      meanSubtasksPerAcceptedPlan: average(baselinePassed),
    },
    optimized: {
      plansPassedToExecutor: optimizedPassed.length,
      structurallySafePlans: safeCount(optimizedPassed),
      planningSuccessRate: safeCount(optimizedPassed) / optimizedPassed.length,
      validCandidateYield: safeCount(planCases) / planCases.length,
      meanSubtasksPerAcceptedPlan: average(optimizedPassed),
      directExecutionFallbacks: planCases.length - optimizedPassed.length,
    },
    recovery: {
      scenarios: recoveryCases.length,
      baselineSuccessfulReplans: baselineRecoveries,
      optimizedSuccessfulReplans: optimizedRecoveries,
      baselineRecoveryRate: baselineRecoveries / recoveryCases.length,
      optimizedRecoveryRate: optimizedRecoveries / recoveryCases.length,
      meanSubtasksInSuccessfulReplans: recoveredSteps / optimizedRecoveries,
      modelCalls: retries,
      maxCallsPerReplan: 2,
    },
  };
}

async function runMemoryEval() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'baili-intelligence-eval-'));
  const owner = 'synthetic-eval';
  longmem.init(temp);
  const relevant = [
    ['咖啡 燕麦', '饮品偏好：咖啡喜欢燕麦拿铁，少糖'],
    ['花生 过敏', '健康事项：对花生严重过敏，点餐要避开'],
    ['北海道 冬天', '旅行计划：每年冬天去北海道滑雪'],
    ['报告 格式', '工作偏好：报告先给结论，再列证据和风险'],
    ['提醒 上午', '作息偏好：重要提醒安排在上午十点之后'],
    ['猫 名字', '家庭信息：猫咪名字叫团子'],
  ];
  const filler = Array.from({ length: 80 }, (_, i) => '- 无关存档' + i + '：用于模拟较长的历史记忆条目，内容不包含任何本组查询关键词。'.repeat(2));
  const memory = '# Memory\n\n## Facts\n\n' + relevant.map(([, text]) => '- ' + text).join('\n') + '\n' + filler.join('\n') + '\n';
  await longmem.writeFile(owner, 'MEMORY.md', memory, { developer: true });

  const texts = longmem.readFiles(owner);
  const oldContent = ['USER.md', 'MEMORY.md', 'PEOPLE.md'].map((file) => String(texts[file] || '').replace(/\s*<!-- lm:v1;[^>]* -->/g, '').trim()).filter(Boolean).join('\n\n').slice(0, 6000);
  let optimizedChars = 0;
  let baselineHits = 0;
  let optimizedHits = 0;
  let optimizedReturned = 0;
  for (const [query, expected] of relevant) {
    const oldInjected = oldContent;
    const newInjected = longmem.recallBlock(owner, query, { developer: true });
    if (oldInjected.includes(expected)) baselineHits++;
    if (newInjected.includes(expected)) optimizedHits++;
    optimizedReturned += (newInjected.match(/^- \[/gm) || []).length;
    optimizedChars += newInjected.length;
  }
  const baselineEntries = (oldContent.match(/^-\s/gm) || []).length;
  const optimizedPrecision = optimizedReturned ? optimizedHits / optimizedReturned : 0;
  const result = {
    queries: relevant.length,
    baseline: {
      meanInjectedChars: oldContent.length,
      relevantRecall: baselineHits / relevant.length,
      relevantPrecision: baselineEntries ? baselineHits / baselineEntries : 0,
    },
    optimized: {
      meanInjectedChars: Math.round(optimizedChars / relevant.length),
      relevantRecall: optimizedHits / relevant.length,
      relevantPrecision: optimizedPrecision,
    },
    note: '合成 Markdown 记忆集；字符数为记忆内容字符，不含系统指令。非线上模型实测，不代表真实 token 或生产检索准确率。',
  };
  fs.rmSync(temp, { recursive: true, force: true });
  return result;
}

(async () => {
  const result = { measurement: 'deterministic synthetic evaluation; not a live model benchmark', planner: await runPlannerEval(), memory: await runMemoryEval() };
  console.log(JSON.stringify(result, null, 2));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
