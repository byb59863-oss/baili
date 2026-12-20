'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createTeam, ROLES, looksMultiTask } = require('../chat/team');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tdef = (name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
const ALL = ['browser', 'web_search', 'run_code', 'file_library_read', 'generate_image', 'edit_file'].map(tdef);

// 假的 core：模型脚本 = 每个员工第 1 步调一个工具，第 2 步给文字结论
function mkCore(script) {
  const stats = { active: 0, peak: 0, execs: [], chats: [], browserActive: 0, browserPeak: 0 };
  return {
    stats,
    parseToolArgs: (a) => { try { return { ok: true, args: JSON.parse(a || '{}') }; } catch (e) { return { ok: false, err: String(e) }; } },
    summarizeObservation: (x) => String(x),
    canSeeImages: () => false,
    fitContextBudget: () => 0,
    chatOnce: async (deps, key, msgs, tools) => {
      const sys = msgs[0].content, user = msgs[1].content;
      stats.chats.push({ sys, user, tools: tools ? tools.map((t) => t.function.name) : null });
      const used = msgs.some((m) => m.role === 'tool');
      const plan = script(sys, user);
      if (!used && plan.tool && tools) return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: plan.tool, arguments: '{}' } }] } };
      return { message: { role: 'assistant', content: plan.say || '完成：' + user.slice(0, 20) } };
    },
    executeTool: async (deps, key, name, args, task) => {
      stats.active++; stats.peak = Math.max(stats.peak, stats.active);
      if (name === 'browser') { stats.browserActive++; stats.browserPeak = Math.max(stats.browserPeak, stats.browserActive); }
      stats.execs.push(name);
      if (name === 'browser') (stats.browserArgs = stats.browserArgs || []).push(args);
      await sleep(80);
      stats.active--; if (name === 'browser') stats.browserActive--;
      if (name === 'run_code' && /BOOM/.test(task)) throw new Error('炸了');
      return 'ok:' + name;
    },
  };
}
const mkEnv = (extra) => Object.assign({ deps: { MODELS: {} }, key: 'm', owner: 'u1', tools: ALL, state: { steps: [], artifacts: [] }, emit() {}, userText: '原话', maxTokens: 100 }, extra || {});
const quiet = { log() {} };

describe('team', () => {
  test('不同员工真的并行：总耗时约等于最慢的一个', async () => {
    const core = mkCore((sys) => ({ tool: /浏览器员工/.test(sys) ? 'browser' : /研究员/.test(sys) ? 'web_search' : 'file_library_read' }));
    const team = createTeam(core, quiet);
    const t0 = Date.now();
    const out = await team.delegate({ tasks: [{ worker: 'browser', task: 'a' }, { worker: 'research', task: 'b' }, { worker: 'file', task: 'c' }] }, mkEnv());
    const ms = Date.now() - t0;
    assert.ok(core.stats.peak >= 3, '峰值并发 ' + core.stats.peak);
    assert.ok(ms < 80 * 3, '耗时 ' + ms);
    assert.match(out, /浏览器员工 ✓/); assert.match(out, /研究员 ✓/); assert.match(out, /文件员工 ✓/);
  });

  test('只有 1 个浏览器窗口时：同一用户的两个浏览器任务排队，不同时操作浏览器；其他员工不受影响', async () => {
    const core = mkCore((sys) => ({ tool: /浏览器员工/.test(sys) ? 'browser' : 'web_search' }));
    const team = createTeam(core, { log() {}, windows: 1 });
    await team.delegate({ tasks: [{ worker: 'browser', task: 'a' }, { worker: 'browser', task: 'b' }, { worker: 'research', task: 'c' }] }, mkEnv());
    assert.equal(core.stats.browserPeak, 1);
    assert.ok(core.stats.peak >= 2);
  });

  test('工具白名单：员工只拿到自己的工具，拿不到别人的', async () => {
    const core = mkCore(() => ({ tool: 'generate_image' }));   // 研究员硬要调生图
    const team = createTeam(core, quiet);
    const out = await team.delegate({ tasks: [{ worker: 'research', task: 'x' }] }, mkEnv());
    const offered = core.stats.chats[0].tools;
    assert.deepEqual(offered.sort(), ['web_search']);
    assert.ok(!core.stats.execs.includes('generate_image'));
    assert.match(out, /研究员 ✗/);   // 唯一一次工具调用被拒 → 不算完成
  });

  test('after 依赖：前置结果交给后面的员工', async () => {
    const core = mkCore((sys, user) => ({ say: /前置任务/.test(user) ? '拿到了前置:' + (user.match(/完成：[^\n]*/) || [''])[0] : '完成：数据A' }));
    const team = createTeam(core, quiet);
    const out = await team.delegate({ tasks: [{ worker: 'research', task: '数据A' }, { worker: 'code', task: '用数据', after: [0] }] }, mkEnv());
    assert.match(out, /拿到了前置:完成：数据A/);
  });

  test('一个员工失败不拖垮其他员工，并如实标 ✗', async () => {
    const core = mkCore((sys) => ({ tool: /代码员工/.test(sys) ? 'run_code' : 'web_search' }));
    const team = createTeam(core, quiet);
    const out = await team.delegate({ tasks: [{ worker: 'code', task: 'BOOM' }, { worker: 'research', task: 'ok' }] }, mkEnv());
    assert.match(out, /代码员工 ✗/); assert.match(out, /研究员 ✓/);
  });

  test('有代码员工时自动审核；用户自己派了审核员就不重复审', async () => {
    let reviews = 0;
    const core = mkCore((sys) => { if (/审核员/.test(sys)) { reviews++; return { say: 'PASS' }; } return { tool: 'run_code' }; });
    const team = createTeam(core, quiet);
    const out = await team.delegate({ tasks: [{ worker: 'code', task: 'x' }] }, mkEnv());
    assert.equal(reviews, 1); assert.match(out, /【审核员(?: PASS)?】\nPASS/);
    reviews = 0;
    await team.delegate({ tasks: [{ worker: 'code', task: 'x' }, { worker: 'review', task: '查', after: [0] }] }, mkEnv());
    assert.equal(reviews, 1);   // 只有手动派的那一次
  });

  test('员工执行记录并回总管 state；产物也并入', async () => {
    const core = mkCore(() => ({ tool: 'browser' }));
    const team = createTeam(core, quiet);
    const env = mkEnv();
    await team.delegate({ tasks: [{ worker: 'browser', task: 'x' }] }, env);
    assert.equal(env.state.steps.length, 1);
    assert.equal(env.state.steps[0].tool, 'browser'); assert.equal(env.state.steps[0].worker, 'browser');
  });

  test('参数不合法时给出明确提示，不抛异常', async () => {
    const team = createTeam(mkCore(() => ({})), quiet);
    assert.match(await team.delegate({ tasks: [] }, mkEnv()), /没有给任务/);
    assert.match(await team.delegate({ tasks: [{ worker: 'ghost', task: 'x' }] }, mkEnv()), /格式不对/);
  });

  test('员工自己没有 delegate，不会递归', () => {
    Object.values(ROLES).forEach((r) => assert.ok(!r.tools.includes('delegate')));
  });

  test('2 个浏览器窗口：两个浏览器任务同时跑，各用自己的窗口', async () => {
    const core = mkCore((sys) => ({ tool: /浏览器员工/.test(sys) ? 'browser' : 'web_search' }));
    const team = createTeam(core, { log() {}, windows: 2 });
    const t0 = Date.now();
    const out = await team.delegate({ tasks: [{ worker: 'browser', task: '小红书' }, { worker: 'browser', task: '微软生图' }, { worker: 'file', task: '发视频' }] }, mkEnv());
    assert.equal(core.stats.browserPeak, 2, '浏览器峰值并发 ' + core.stats.browserPeak);
    assert.ok(Date.now() - t0 < 80 * 3);
    assert.deepEqual(core.stats.browserArgs.map((a) => a.window).sort(), [1, 2]);
    assert.match(out, /浏览器员工 ✓/);
  });

  test('3 个浏览器任务只有 2 个窗口：窗口轮流分配，同一窗口内排队，峰值并发仍是 2', async () => {
    const core = mkCore(() => ({ tool: 'browser' }));
    const team = createTeam(core, { log() {}, windows: 2 });
    await team.delegate({ tasks: [{ worker: 'browser', task: 'a' }, { worker: 'browser', task: 'b' }, { worker: 'browser', task: 'c' }] }, mkEnv());
    assert.equal(core.stats.browserPeak, 2);
    assert.deepEqual(core.stats.browserArgs.map((a) => a.window).sort(), [1, 1, 2]);
  });

  test('不同用户的浏览器任务互不排队', async () => {
    const core = mkCore(() => ({ tool: 'browser' }));
    const team = createTeam(core, { log() {}, windows: 1 });
    await Promise.all([
      team.delegate({ tasks: [{ worker: 'browser', task: 'a' }] }, mkEnv({ owner: 'u1' })),
      team.delegate({ tasks: [{ worker: 'browser', task: 'b' }] }, mkEnv({ owner: 'u2' })),
    ]);
    assert.equal(core.stats.browserPeak, 2);
  });

  test('looksMultiTask：列了多件事 / 说了同时做 → true；单件事 → false', () => {
    assert.equal(looksMultiTask('1,打开小红书分析帖子\n2,用微软ai生图做网页\n3,发个视频给我'), true);
    assert.equal(looksMultiTask('你同时帮我查A和写B'), true);
    assert.equal(looksMultiTask('一边查资料一边写代码'), true);
    assert.equal(looksMultiTask('帮我打开百度搜一下天气'), false);
    assert.equal(looksMultiTask('把标题改成红色'), false);
    assert.equal(looksMultiTask(''), false);
  });
});
