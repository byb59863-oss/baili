'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const AGENT_POLICY = require('../aegnt/agent-policy');
const HTML_DESIGN = require('../aegnt/html-design');
const GUARD = require('../aegnt/html-progress-guard');
const core = require('../aegnt/aegnt-agent');
const { createTeam, ROLES } = require('../chat/team');

test('agent-policy: isSimpleTask classifies trivial vs complex/attached tasks', () => {
  assert.equal(AGENT_POLICY.isSimpleTask('你好'), true);
  assert.equal(AGENT_POLICY.isSimpleTask('今天天气怎么样'), true);
  assert.equal(AGENT_POLICY.isSimpleTask('帮我审计代码里的 bug'), false);
  assert.equal(AGENT_POLICY.isSimpleTask('做一个交互式数据看板'), false);
  assert.equal(AGENT_POLICY.isSimpleTask('ok', [{ name: 'a.js', text: 'x' }]), false);
  assert.equal(AGENT_POLICY.isSimpleTask('这是一个超过三十二个字符的复杂需求描述，用来验证任务复杂度判定是否可靠。'), false);
});

test('agent-policy: effortForStep upgrades default effort and respects AEGNT_FAST_EFFORT', () => {
  const prev = process.env.AEGNT_FAST_EFFORT;
  delete process.env.AEGNT_FAST_EFFORT;
  try {
    assert.equal(AGENT_POLICY.effortForStep(1, false, false), 'high');
    assert.equal(AGENT_POLICY.effortForStep(2, false, false), 'medium');
    assert.equal(AGENT_POLICY.effortForStep(2, true, false), 'medium');   // 单次失败多半是偶发，不再升 high
    assert.equal(AGENT_POLICY.effortForStep(2, true, false, { consecutiveFails: 2 }), 'high');
    assert.equal(AGENT_POLICY.effortForStep(2, false, false, { isCode: true }), 'high');
    assert.equal(AGENT_POLICY.effortForStep(1, false, true), 'medium');
    assert.equal(AGENT_POLICY.effortForStep(2, false, true), 'low');

    process.env.AEGNT_FAST_EFFORT = '1';
    assert.equal(AGENT_POLICY.effortForStep(1, false, false), 'high');
    assert.equal(AGENT_POLICY.effortForStep(2, false, false), 'low');
  } finally {
    if (prev === undefined) delete process.env.AEGNT_FAST_EFFORT;
    else process.env.AEGNT_FAST_EFFORT = prev;
  }
});

test('agent-policy: workerEffort & shouldSkipCriticPolicy enforce high rigor', () => {
  assert.equal(AGENT_POLICY.workerEffort('code'), 'high');
  assert.equal(AGENT_POLICY.workerEffort('research'), 'high');
  assert.equal(AGENT_POLICY.workerEffort('review'), 'high');
  assert.equal(AGENT_POLICY.workerEffort('file'), 'medium');

  const baseSkip = {
    prompt: '天气怎么样',
    steps: [{ tool: 'web_search', ok: true }],
    artifacts: [],
    candidate: '今天晴',
    confAssess: { score: 0.96, level: 'low', isHighRisk: false },
    getVerifyLevelFn: () => 'skip',
    shouldVerifyFn: () => false,
  };
  assert.equal(AGENT_POLICY.shouldSkipCriticPolicy(baseSkip).skip, true);

  assert.equal(AGENT_POLICY.shouldSkipCriticPolicy(Object.assign({}, baseSkip, {
    artifacts: [{ type: 'html', filename: 'a.html' }],
  })).skip, false);

  assert.equal(AGENT_POLICY.shouldSkipCriticPolicy(Object.assign({}, baseSkip, {
    steps: [{ tool: 'web_search', ok: true }, { tool: 'analyze_url', ok: true }],
  })).skip, false);

  assert.equal(AGENT_POLICY.shouldSkipCriticPolicy(Object.assign({}, baseSkip, {
    prompt: '帮我分析今天比特币走势并做方案对比',
  })).skip, false);

  assert.equal(AGENT_POLICY.shouldSkipCriticPolicy(Object.assign({}, baseSkip, {
    confAssess: { score: 0.85, level: 'low', isHighRisk: false },
  })).skip, false);
});

test('agent-policy: pickParallelReadIndices selects leading read tools up to cap and stops before writes', () => {
  const mk = (name) => ({ type: 'function', function: { name } });
  const calls = [
    mk('read_file'),
    mk('grep_code'),
    mk('web_search'),
    mk('analyze_url'),
    mk('list_files'),
    mk('project_map'),
    mk('run_code'), // write
    mk('read_file'), // after write: must NOT prefetch
  ];
  const picks = AGENT_POLICY.pickParallelReadIndices(calls, 8, core.toolEffect);
  assert.deepEqual(picks, [0, 1, 2, 3, 4, 5]);
});

test('html-design: classifyHtmlTask routes to 3d / game / webapp / showcase accurately', () => {
  assert.equal(HTML_DESIGN.classifyHtmlTask('制作一个 3D 模型场景，带轨道控制'), '3d');
  assert.equal(HTML_DESIGN.classifyHtmlTask('做一个贪吃蛇小游戏，支持键盘和最高分'), 'game');
  assert.equal(HTML_DESIGN.classifyHtmlTask('做一个实时加密货币监控看板 dashboard，带 K线 图表'), 'webapp');
  assert.equal(HTML_DESIGN.classifyHtmlTask('制作一个高级计算器工具'), 'webapp');
  assert.equal(HTML_DESIGN.classifyHtmlTask('为茶室设计一个极简品牌官网 landing page'), 'showcase');

  // 非 3D 的系统提示词只保留输出格式和素材占位符；审美 / 响应式 / 交互完整性由代码验收，不再写进提示词
  for (const track of ['showcase', 'webapp', 'game']) {
    const sp = HTML_DESIGN.buildHtmlSystemPrompt({ track, when: '2026-01-01' });
    assert.ok(sp.length < 400, track + ' 系统提示词应保持极简');
    assert.match(sp, /\{\{IMG:文件名\}\}/);
  }
  const fixed = HTML_DESIGN.ensureBasics('<html><head></head><body></body></html>');
  assert.match(fixed, /name="viewport"/);
  assert.match(fixed, /charset/);
  assert.equal(HTML_DESIGN.ensureBasics(fixed), fixed);   // 幂等

  assert.match(HTML_DESIGN.visualReviewRubric('webapp'), /重叠|截断|溢出/);
  assert.match(HTML_DESIGN.judgeCompareRubric(), /same/);
});

test('aegnt-agent: parseToolArgs repairs trailing prose and single-quoted objects', () => {
  const r1 = core.parseToolArgs('{"a": 1, "b": "ok"} 好了，这就是参数');
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.args, { a: 1, b: 'ok' });

  const r2 = core.parseToolArgs("{'query': 'BTC', 'limit': 10}");
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.args, { query: 'BTC', limit: 10 });
});

test('aegnt-agent: compactHistory respects rich options while preserving default compatibility', () => {
  const longText = 'Z'.repeat(2000);
  const msgsRich = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'tool', tool_call_id: '1', content: longText },
    ...Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: 'recent_' + i })),
  ];
  core.compactHistory(msgsRich, 'rich_sess', { keep: 10, toolMax: 2800, toolKeep: 2200 });
  assert.equal(msgsRich[2].content, longText, '2000 chars preserved under toolMax=2800');

  const msgsDefault = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'tool', tool_call_id: '1', content: longText },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: 'recent_' + i })),
  ];
  core.compactHistory(msgsDefault, 'def_sess');
  assert.ok(msgsDefault[2].content.length < longText.length, 'default compresses >1000 tool outputs');
});

test('aegnt-agent: shouldSkipCritic blocks skipping when artifacts exist', () => {
  assert.equal(core.shouldSkipCritic({
    steps: [{ tool: 'generate_html_page', ok: true, preview: 'ok' }],
    artifacts: [{ type: 'html', filename: 'x.html' }],
  }, '做一个网页', '做好了'), false);
});

test('team.js: workers have FS inspection tools, high/medium effort, and autoReview on 2 workers', async () => {
  assert.ok(ROLES.code.tools.includes('grep_code'));
  assert.ok(ROLES.code.tools.includes('read_file'));
  assert.ok(ROLES.code.tools.includes('check_syntax'));
  assert.ok(ROLES.file.tools.includes('list_files'));
  assert.ok(ROLES.review.tools.includes('grep_code'));

  const seenEfforts = [];
  const fakeCore = {
    async chatOnce(_deps, _key, msgs, tools, effort) {
      seenEfforts.push({ hasTools: !!tools, effort, sys: String(msgs[0].content || '') });
      if (!tools && /审核员/.test(String(msgs[0].content || ''))) {
        return { message: { content: 'PASS' } };
      }
      return { message: { content: '完成检查：无误。' } };
    },
    parseToolArgs: (s) => ({ ok: true, args: JSON.parse(s || '{}') }),
    executeTool: async () => 'ok',
    summarizeObservation: (s) => s,
    canSeeImages: () => false,
    fitContextBudget: (m) => m.length,
  };
  const team = createTeam(fakeCore, { log: () => {} });
  const out = await team.delegate({
    tasks: [
      { worker: 'code', task: '检查代码逻辑' },
      { worker: 'research', task: '查询对比标准' },
    ],
  }, {
    deps: { MODELS: { m1: { label: 'm1' } } },
    key: 'm1',
    tools: [{ type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'web_search' } }],
    state: { steps: [], artifacts: [] },
    emit: () => {},
    userText: '请检查代码并查资料对比',
  });

  assert.match(out, /【审核员 PASS】[\s\S]*PASS/);
  assert.ok(seenEfforts.some((x) => x.effort === 'high' && /代码员工/.test(x.sys)));
  assert.ok(seenEfforts.some((x) => x.effort === 'medium' && /审核员/.test(x.sys)));
});

test('html-progress-guard: judgeCandidate runs A/B comparisons in parallel and resolves consensus', async () => {
  let active = 0;
  let maxActive = 0;
  const ask = async (messages) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    const img1 = String(messages[1].content[1].image_url.url || '');
    return { text: JSON.stringify({ winner: img1 === 'shot_best' ? '2' : '1', reason: 'consistent better' }) };
  };
  const verdict = await GUARD.judgeCandidate('需求', 'shot_best', 'shot_cand', ask);
  assert.equal(verdict, 'better');
  assert.equal(maxActive, 2, 'A and B judging ran concurrently');
});

test('html-design: 作品集里把 Three.js 当技能名列出来，不算 3D，走 showcase', () => {
  const p = '做一个个人作品集单页网站。技能展示：HTML/CSS、JavaScript、React、Node.js、UI 设计、动效、Three.js 等；联系表单用 JS 校验；作品分类筛选。';
  assert.equal(HTML_DESIGN.classifyHtmlTask(p), 'showcase');
  assert.equal(HTML_DESIGN.classifyHtmlTask('做个人作品集，首页用 three.js 做一个旋转的 3D 地球背景'), '3d');
});
