'use strict';
// [P3] 意图分类器：以代码实际行为为准（共 22 种 KINDS），并覆盖快速通道误伤与 guardCall 不拦非 browser 工具
const test = require('node:test');
const assert = require('node:assert');
const I = require('../aegnt/aegnt-intent');
const { quick, KINDS, guardCall, section, parseContract, CONFIDENCE_THRESHOLD } = I;
const kindOf = (t) => { const r = quick(t); return r === undefined ? undefined : (typeof r === 'string' ? r : r.kind); };

test('KINDS：原有 6 种 + close_window + 新增 16 种 = 23 种，且无重复', () => {
  assert.strictEqual(KINDS.length, 23);
  assert.strictEqual(new Set(KINDS).size, 23);
  for (const k of ['chat', 'close_browser', 'close_site', 'close_window', 'open_site', 'operate_page', 'other']) assert.ok(KINDS.includes(k), k);
  for (const k of ['code_generate', 'code_debug', 'file_operation', 'data_analysis', 'translate', 'summarize', 'knowledge_qa', 'task_planning',
    'tool_recommend', 'multi_turn_clarify', 'sentiment', 'chitchat', 'system_control', 'batch_operation', 'format_convert', 'search_info']) assert.ok(KINDS.includes(k), k);
});

test('快速通道：各类典型输入', () => {
  assert.strictEqual(kindOf('关闭浏览器'), 'close_browser');
  assert.strictEqual(kindOf('打开百度'), 'open_site');
  assert.strictEqual(kindOf('写一个计算器'), 'code_generate');
  assert.strictEqual(kindOf('搜一下今天的新闻'), 'search_info');
  assert.strictEqual(kindOf('翻译成英文'), 'translate');
  assert.strictEqual(kindOf('总结一下这段'), 'summarize');
  assert.strictEqual(kindOf('太棒了'), 'sentiment');
  assert.strictEqual(kindOf('切换到pro模型'), 'system_control');
  assert.strictEqual(kindOf('转为pdf'), 'format_convert');
  assert.strictEqual(quick('打开浏览器'), 'none');
  assert.strictEqual(quick('这是一段完全无关的文字xyz'), undefined);
});

test('打招呼：hi/hello/嗨/在吗/你好 → chitchat（「你好」不再被前缀归一化吃掉）', () => {
  for (const g of ['hi', 'hello', '嗨', '在吗', '早上好']) assert.strictEqual(kindOf(g), 'chitchat', g);
  assert.strictEqual(kindOf('你好'), 'chitchat');
  assert.strictEqual(kindOf('你好！'), 'chitchat');
});

test('code_generate 不误伤：安卓/APK/应用/小程序/截图/复合任务 一律不抢标', () => {
  const mustNotBeCode = ['做一个安卓软件', '做一个工具APK', '做一个游戏安卓应用', '做一个计算器app', '做一个网页游戏的apk', '做一个待办小程序',
    '生成页面截图', '生成网页并发布', '做一个页面然后打开浏览器看看', '做一个计算器网页然后关闭浏览器', '写一个计算器' + '，然后部署到服务器上并且发布'];
  for (const t of mustNotBeCode) assert.notStrictEqual(kindOf(t), 'code_generate', t);
  for (const t of ['写一个计算器', '写一个脚本', '创建页面', '生成网页', '写一个函数']) assert.ok(['code_generate', undefined].includes(kindOf(t)), t);
  assert.strictEqual(kindOf('写一个计算器'), 'code_generate');
});

test('截图不会被标成生图', () => {
  assert.notStrictEqual(kindOf('生成页面截图'), 'other');
  assert.strictEqual(kindOf('画一张头像'), 'other');
});

test('code_generate 的提示要求自己规划实现并测试交付', () => {
  const c = quick('写一个计算器');
  const txt = section(c);
  assert.match(txt, /运行测试并交付/);
  assert.doesNotMatch(txt, /build_android_app/);
});

test('guardCall：只处理 browser；所有新 kind 都不会拦截其他工具', () => {
  const others = ['run_code', 'generate_html_page', 'web_search', 'file_library_send', 'download_video', 'edit_file', 'generate_image', 'final_answer'];
  for (const kind of KINDS) {
    const c = { kind, goal: 'x', must: [], must_not: [], confidence: 0.9 };
    for (const tool of others) assert.strictEqual(guardCall(c, tool, { code: '1' }, 0), '', kind + '/' + tool);
  }
});

test('guardCall：新增 kind 对 browser 的普通调用（打开网址/关闭）也不拦', () => {
  const newKinds = KINDS.filter((k) => !['close_browser', 'close_site', 'close_window', 'open_site', 'chat', 'operate_page', 'other'].includes(k));   // close_window 和 close_site 一样属于「关闭类」，本来就要拦
  for (const kind of newKinds) {
    const c = { kind, goal: 'x', must: ['m'], must_not: ['只给伪代码或TODO', '只给链接不发文件', '凭记忆编造', '机械执行'], confidence: 0.95 };
    assert.strictEqual(guardCall(c, 'browser', { url: 'https://example.com' }, 0), '', kind + ' open');
    assert.strictEqual(guardCall(c, 'browser', { actions: [{ type: 'close' }] }, 0), '', kind + ' close');
  }
});

test('guardCall：旧 kind 的拦截行为保持不变', () => {
  const site = quick('关掉知乎但是不要关闭浏览器');
  assert.ok(site && site.kind === 'close_site');
  assert.match(guardCall(site, 'browser', { actions: [{ type: 'close' }] }, 0), /系统拦截/);
  const only = quick('打开百度');
  assert.match(guardCall(only, 'browser', { url: 'https://baidu.com' }, 1), /系统拦截/);   // actionOnly 且上一步已成功
});

test('置信度：阈值 0.6；parseContract 默认 0.7、上限 1', () => {
  assert.strictEqual(CONFIDENCE_THRESHOLD, 0.6);
  assert.strictEqual(parseContract('{"kind":"other","goal":"做事","must":[],"must_not":[],"ask":""}').confidence, 0.7);
  assert.strictEqual(parseContract('{"kind":"other","goal":"t","must":[],"must_not":[],"ask":"","confidence":1.5}').confidence, 1);
  assert.strictEqual(parseContract('{"kind":"nonexistent_kind","goal":"t","must":[],"must_not":[],"ask":""}').kind, 'other');
});

// ---- 多窗口：关闭某一个窗口 ----
test('close_window：「关闭窗口2」走快速通道，识别出编号 2，不是 close_site', () => {
  for (const t of ['关闭窗口2', '关掉窗口2', '把窗口2关掉', '关窗口②', '请关闭窗口二']) {
    const r = quick(t);
    assert.strictEqual(r && r.kind, 'close_window', t);
    assert.strictEqual(r.slot, 2, t);
    assert.strictEqual(r.actionOnly, true);
  }
  assert.strictEqual(kindOf('关闭浏览器'), 'close_browser');   // 没写编号：还是关整个浏览器
});

test('close_window：模型把它写成 close_site 时按用户原话纠正', () => {
  const c = parseContract(JSON.stringify({ kind: 'close_site', goal: '关闭窗口2（微软Copilot页面），保留窗口1', must: ['关闭窗口2'], must_not: ['关闭窗口1'], confidence: 0.9 }));
  assert.strictEqual(c.kind, 'close_window');
  assert.strictEqual(c.slot, 2);
  assert.strictEqual(c.actionOnly, true);
});

test('close_window：guardCall 只放行 close + window:N；close_page、不带 window、窗口号不符都拦', () => {
  const c = quick('关闭窗口2');
  assert.strictEqual(guardCall(c, 'browser', { actions: [{ type: 'close' }], window: 2 }, 0), '');
  assert.match(guardCall(c, 'browser', { actions: [{ type: 'close_page' }], window: 2 }, 0), /close_page 只关网页/);
  assert.match(guardCall(c, 'browser', { actions: [{ type: 'close' }] }, 0), /没带 window/);
  assert.match(guardCall(c, 'browser', { actions: [{ type: 'close' }], window: 1 }, 0), /窗口2.*窗口1/);
  assert.match(guardCall(c, 'browser', { url: 'https://a.com' }, 0), /不是打开网站/);
  assert.match(guardCall(c, 'browser', { actions: [{ type: 'close' }], window: 2 }, 1), /已经成功完成/);   // 做完一次就不再调浏览器
});

test('close_window：section 里告诉模型用 close + window', () => {
  const t = section(quick('关闭窗口2'));
  assert.match(t, /window:2/);
  assert.match(t, /不要用 close_page/);
});

test('guardCall：「只做一件事」只拦多余调用，不拦用户要的下一个窗口 / 网站', () => {
  const c = { kind: 'open_site', goal: '打开微软和谷歌并各占一个窗口', must: [], must_not: [], actionOnly: true, confidence: 0.9 };
  const done = [{ tool: 'browser', ok: true, args: { url: 'https://copilot.microsoft.com/', window: 1 } }];
  // 第二个窗口打开谷歌：新的（窗口, 网站）→ 放行
  assert.strictEqual(guardCall(c, 'browser', { url: 'https://www.google.com/', window: 2 }, done), '');
  // 第二次又打开同一个窗口同一个网站 / 去读页面：多余 → 拦
  assert.ok(guardCall(c, 'browser', { url: 'https://copilot.microsoft.com/', window: 1 }, done));
  assert.ok(guardCall(c, 'browser', { actions: [{ type: 'screenshot' }] }, done));
  // 两个都开完后再来的调用：拦
  const done2 = done.concat([{ tool: 'browser', ok: true, args: { url: 'https://www.google.com/', window: 2 } }]);
  assert.ok(guardCall(c, 'browser', { url: 'https://www.google.com/', window: 2 }, done2));
  // 旧用法（只传个数）行为不变
  assert.ok(guardCall(c, 'browser', { url: 'https://www.google.com/', window: 2 }, 1));
});

// ---- 回归：「让 Muse 做视频」被当成纯打开网站，往 Muse 里输入的调用被拦，模型改去调视频模型 ----
test('actionOnly：目标里还有「生成 / 做 / 让…」就不是纯开关，不拦页面里的后续操作', () => {
  const c = parseContract(JSON.stringify({ kind: 'open_site', goal: '让Muse生成一个美女视频', must: ['打开muse.ai'], must_not: [], confidence: 0.9 }));
  assert.strictEqual(c.actionOnly, false);
  const done = [{ tool: 'browser', ok: true, args: { url: 'https://muse.ai/' } }];
  const typing = { actions: [{ type: 'type', selector: 'textarea', text: '帮我生成一个视频' }, { type: 'press', key: 'Enter' }, { type: 'wait_done', timeout: 60000 }] };
  assert.strictEqual(guardCall(c, 'browser', typing, done), '');
  // 纯打开仍然是纯动作
  assert.strictEqual(parseContract(JSON.stringify({ kind: 'open_site', goal: '打开百度', must: ['打开百度'], must_not: [], confidence: 0.9 })).actionOnly, true);
  assert.strictEqual(parseContract(JSON.stringify({ kind: 'close_browser', goal: '关闭浏览器', must: [], must_not: [], confidence: 0.9 })).actionOnly, true);
  // 没有开/关动词（模型只写了站名）也不算纯动作
  assert.strictEqual(parseContract(JSON.stringify({ kind: 'open_site', goal: 'Muse', must: [], must_not: [], confidence: 0.9 })).actionOnly, false);
});
