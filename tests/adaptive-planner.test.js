'use strict';
process.env.AEGNT_PLANNER = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
// [P3] 自适应规划触发：限流按会话、恢复型触发豁免、now 可注入、runtime 阶段只看运行时信号
const test = require('node:test');
const assert = require('node:assert');
const planner = require('../aegnt/adaptive-planner');

test.beforeEach(() => planner.resetRateLimit());

test('简单短指令不触发', () => {
  for (const p of ['打开百度', '关闭浏览器', '搜一下天气']) assert.strictEqual(planner.shouldPlan(p), false);
});
test('多步骤关键词触发', () => {
  assert.strictEqual(planner.shouldPlan('先分析数据然后生成报告再发送邮件'), true);
  assert.strictEqual(planner.shouldPlan('设计一个网页并且实现交互功能'), true);
});
test('复杂度关键词触发', () => {
  for (const p of ['分析一下这个项目的整体架构和模块划分存在哪些问题', '这段代码的性能瓶颈需要优化，看看怎么改进最合适', '研究一下线上服务最合适的部署方案和回滚策略']) assert.strictEqual(planner.shouldPlan(p), true);
});
test('连续失败 / 上下文溢出 / 无有效输出触发', () => {
  assert.strictEqual(planner.shouldPlan('做一个简单的任务', [], { failStreak: 3, messageCount: 5, stepsWithoutOutput: 0 }), true);
  assert.strictEqual(planner.shouldPlan('继续做', [], { failStreak: 0, messageCount: 55, stepsWithoutOutput: 0 }), true);
  assert.strictEqual(planner.shouldPlan('继续', [], { failStreak: 0, messageCount: 5, stepsWithoutOutput: 5 }), true);
});
test('禁用时永远不触发', () => {
  const orig = planner.CONFIG.enabled; planner.CONFIG.enabled = false;
  try { assert.strictEqual(planner.shouldPlan('非常复杂的任务需要分析和优化以及重构'), false); } finally { planner.CONFIG.enabled = orig; }
});
test('长文本与附件增加复杂度', () => {
  assert.strictEqual(planner.shouldPlan('请帮我完成以下任务：' + '这是一个很长的描述'.repeat(10)), true);
  assert.strictEqual(planner.shouldPlan('处理这些文件', [{ name: 'a.zip' }, { name: 'b.pdf' }]), true);
});

test('限流按会话隔离：A 触发后 30 秒内 A 被限，B 不受影响', () => {
  const t0 = 1_000_000;
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 }), true);
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 + 5000 }), false);
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'B', now: t0 + 5000 }), true);
});
test('限流到期后恢复；间隔取 CONFIG.minTriggerIntervalMs', () => {
  const t0 = 2_000_000, gap = planner.CONFIG.minTriggerIntervalMs;
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 }), true);
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 + gap - 1 }), false);
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 + gap }), true);
});
test('没有 sessionKey 时不限流（无法归属，不能误伤别人）', () => {
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { now: 5 }), true);
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { now: 6 }), true);
});
test('失败恢复型触发不受限流，且不占用限流额度', () => {
  const t0 = 3_000_000;
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 }), true);
  // 限流窗口内，连续失败仍然触发
  assert.strictEqual(planner.shouldPlan('继续', [], { phase: 'runtime', sessionKey: 'A', now: t0 + 1000, failStreak: 3 }), true);
  assert.strictEqual(planner.shouldPlan('继续', [], { phase: 'runtime', sessionKey: 'A', now: t0 + 2000, stepsWithoutOutput: 4 }), true);
  // 恢复触发没有刷新限流时间：从 t0 起算的窗口到期后，正常触发照常放行
  assert.strictEqual(planner.shouldPlan('分析线上服务最近一周的错误日志，总结主要原因', [], { sessionKey: 'A', now: t0 + planner.CONFIG.minTriggerIntervalMs }), true);
});
test('失败恢复不被「简单指令」规则拦截', () => {
  assert.strictEqual(planner.shouldPlan('帮我开一下', [], { failStreak: 3 }), true);
});
test('runtime 阶段只看运行时信号：同一个复杂 prompt 不会每步重复触发', () => {
  const p = '先分析数据然后生成报告再发送邮件';
  assert.strictEqual(planner.shouldPlan(p, [], { phase: 'runtime', sessionKey: 'A', failStreak: 0, stepsWithoutOutput: 0, messageCount: 5 }), false);
  assert.strictEqual(planner.shouldPlan(p, [], { phase: 'runtime', sessionKey: 'A', failStreak: 3, stepsWithoutOutput: 0, messageCount: 5 }), true);
});
test('上下文溢出触发受限流', () => {
  const t0 = 4_000_000;
  assert.strictEqual(planner.shouldPlan('继续', [], { phase: 'runtime', sessionKey: 'A', now: t0, messageCount: 60 }), true);
  assert.strictEqual(planner.shouldPlan('继续', [], { phase: 'runtime', sessionKey: 'A', now: t0 + 1000, messageCount: 60 }), false);
});
test('decidePlan 是纯函数：重复调用结果一致且不产生副作用', () => {
  const ctx = { now: 100, lastTriggerAt: 0, failStreak: 0 };
  const a = planner.decidePlan('分析线上服务最近一周的错误日志，总结主要原因', [], ctx);
  const b = planner.decidePlan('分析线上服务最近一周的错误日志，总结主要原因', [], ctx);
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a.plan, true);
  assert.strictEqual(planner.decidePlan('分析线上服务最近一周的错误日志，总结主要原因', [], { now: 100, lastTriggerAt: 90 }).plan, false);
});

test('计划结构校验拒绝重复 id、悬空依赖、循环和空验收标准', () => {
  const task = (id, dependsOn, acceptance = '产出可核对结果') => ({ id, desc: 'task ' + id, dependsOn, acceptance });
  assert.ok(planner.normalizeSubtasks([task(1, []), task(2, [1])]));
  assert.strictEqual(planner.normalizeSubtasks([task(1, []), task(1, [])]), null);
  assert.strictEqual(planner.normalizeSubtasks([task(1, [9])]), null);
  assert.strictEqual(planner.normalizeSubtasks([task(1, [2]), task(2, [1])]), null);
  assert.strictEqual(planner.normalizeSubtasks([task(1, [], '')]), null);
  assert.strictEqual(planner.normalizeSubtasks([task(1, [4])], { existingIds: [4] })[0].dependsOn[0], 4);
});

test('generatePlan 只接受通过依赖图和验收校验的结构', async () => {
  const call = (content) => planner.generatePlan({
    prompt: '做一个多步骤任务', tools: [], deps: {}, modelKey: 'test',
    chatOnce: async () => ({ message: { content: JSON.stringify({ goal: '目标', subtasks: content }) } }),
  });
  assert.ok(await call([{ id: 1, desc: '收集数据', dependsOn: [], acceptance: '数据文件存在' }]));
  assert.strictEqual(await call([{ id: 1, desc: 'A', dependsOn: [2], acceptance: 'A' }, { id: 2, desc: 'B', dependsOn: [1], acceptance: 'B' }]), null);
});

test('revisePlan 验证候选计划后才原子替换失败步骤', async () => {
  const plan = {
    goal: '目标', revisionCount: 0,
    subtasks: [
      { id: 1, desc: '已完成', dependsOn: [], acceptance: '有结果', status: 'done' },
      { id: 2, desc: '失败', dependsOn: [1], acceptance: '有结果', status: 'failed', result: '工具失败' },
    ],
  };
  const invalid = [{ id: 1, desc: '冲突 id', dependsOn: [], acceptance: '已完成' }];
  const valid = [{ id: 3, desc: '换一条路径', dependsOn: [1], acceptance: '新产物通过校验' }];
  let response = 0;
  const run = () => planner.revisePlan(plan, '失败', {
    deps: {}, modelKey: 'test',
    chatOnce: async () => ({ message: { content: JSON.stringify({ subtasks: response++ === 0 ? invalid : valid }) } }),
  });
  await run();
  assert.strictEqual(plan.revisionCount, 1);
  assert.deepStrictEqual(plan.subtasks.map((s) => s.id), [1, 3]);
  assert.strictEqual(response, 2);

  const unchanged = {
    goal: '目标', revisionCount: 0,
    subtasks: [
      { id: 1, desc: '已完成', dependsOn: [], acceptance: '有结果', status: 'done' },
      { id: 2, desc: '失败', dependsOn: [1], acceptance: '有结果', status: 'failed', result: '工具失败' },
    ],
  };
  let invalidCalls = 0;
  await planner.revisePlan(unchanged, '失败', {
    deps: {}, modelKey: 'test',
    chatOnce: async () => {
      invalidCalls++;
      return { message: { content: JSON.stringify({ subtasks: invalid }) } };
    },
  });
  assert.strictEqual(invalidCalls, 2);
  assert.strictEqual(unchanged.revisionCount, 0);
  assert.strictEqual(unchanged.subtasks[1].desc, '失败');
});
