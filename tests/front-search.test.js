'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { create, clipResults, isToolUnsupported, frontTool, MAX_PARALLEL } = require('../chat/front-search');
const fa = require('../chat/front-agent');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tc = (id, q) => ({ id, type: 'function', function: { name: 'web_search', arguments: typeof q === 'string' && q.startsWith('{') ? q : JSON.stringify({ query: q }) } });
const say = (content) => ({ message: { role: 'assistant', content }, finish: 'stop' });
const call = (...tcs) => ({ message: { role: 'assistant', content: null, tool_calls: tcs }, finish: 'tool_calls' });
const SEARCH_TOOL = { type: 'function', function: { name: 'web_search', description: '旧描述', parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } } } };

function mk(script, extra) {
  const calls = [], searches = [];
  const state = { active: 0, peak: 0 };
  const deps = Object.assign({
    chatOnce: async (cd, key, msgs, tools, effort, mt, skip, copts) => {
      calls.push({ cd, key, msgs: msgs.slice(), tools, effort, mt, copts });
      const r = script.shift();
      if (r instanceof Error) throw r;
      return r;
    },
    runWebSearch: async (q, prov) => { searches.push([q, prov]); state.active++; state.peak = Math.max(state.peak, state.active); await sleep(15); state.active--; return '[1] 标题（站点） 2026-12-01\nhttp://x\n正文 ' + q; },
    wrapResults: ({ query, text }) => '【联网搜索结果】「' + query + '」\n' + text,
    getModel: (k) => ({ provider: 'deepseek', label: k }),
    isExternal: () => false,
    makeDeps: (k) => ({ pinKey: k }),
    maxTokens: () => 4096,
    errMsg: (e) => String((e && e.message) || e),
    sampling: { chat: { temperature: 1.1, presence_penalty: 0.8 }, grounded: { temperature: 0.4, presence_penalty: 0 } },
    searchTool: SEARCH_TOOL,
  }, extra);
  return { fs: create(deps), calls, searches, state };
}

describe('对话员联网搜索：只带 web_search 一个工具，模型自己决定查不查', () => {
  test('没搜：就是一次普通回复（一次模型调用），带的工具只有 web_search，用聊天口吻采样', async () => {
    const t = mk([say('在的～')]);
    const r = await t.fs.run('flash', 'SYS', [{ role: 'user', content: '你好', extra: 'x' }]);
    assert.equal(r.content, '在的～'); assert.equal(r.searched, 0);
    assert.equal(t.calls.length, 1); assert.equal(t.searches.length, 0);
    assert.deepEqual(t.calls[0].tools.map((x) => x.function.name), ['web_search']);
    assert.deepEqual(t.calls[0].msgs, [{ role: 'system', content: 'SYS' }, { role: 'user', content: '你好' }]);
    assert.equal(t.calls[0].effort, 'low'); assert.equal(t.calls[0].mt, 4096);
    assert.deepEqual(t.calls[0].copts, { sampling: { temperature: 1.1, presence_penalty: 0.8 } });
    assert.deepEqual(t.calls[0].cd, { pinKey: 'flash' });
  });

  test('搜了：执行搜索 → 结果以 tool 消息交回（id 对得上）→ 再回复一次；有资料后采样降到「照资料说」', async () => {
    const t = mk([call(tc('c1', '巴菲特 去世 2026')), say('查到了，是真的。')]);
    const r = await t.fs.run('flash', 'SYS', [{ role: 'user', content: '巴菲特死了' }]);
    assert.equal(r.content, '查到了，是真的。'); assert.equal(r.searched, 1);
    assert.deepEqual(t.searches, [['巴菲特 去世 2026', 'deepseek']]);
    assert.equal(t.calls.length, 2);
    const m2 = t.calls[1].msgs;
    assert.equal(m2[m2.length - 2].role, 'assistant'); assert.equal(m2[m2.length - 2].tool_calls[0].id, 'c1');
    assert.equal(m2[m2.length - 1].role, 'tool'); assert.equal(m2[m2.length - 1].tool_call_id, 'c1');
    assert.match(m2[m2.length - 1].content, /【联网搜索结果】「巴菲特 去世 2026」/);
    assert.deepEqual(t.calls[1].copts, { sampling: { temperature: 0.4, presence_penalty: 0 } });
  });

  test('模型一直要搜：最多 3 轮，最后一轮不再给工具，逼它给结论', async () => {
    const t = mk([call(tc('a', 'q1')), call(tc('b', 'q2')), say('综合下来：……')]);
    const r = await t.fs.run('flash', 'SYS', [{ role: 'user', content: 'x' }]);
    assert.equal(r.content, '综合下来：……'); assert.equal(t.calls.length, 3);
    assert.ok(t.calls[0].tools && t.calls[1].tools); assert.equal(t.calls[2].tools, undefined);
  });

  test('同一轮的几个搜索一起跑；超过上限的不执行，但每个 tool_call 都必须有回应（否则接口报错）', async () => {
    const calls5 = [tc('1', 'a'), tc('2', 'b'), tc('3', 'c'), tc('4', 'd'), tc('5', 'e')];
    const t = mk([call(...calls5), say('好')]);
    await t.fs.run('flash', 'S', [{ role: 'user', content: 'x' }]);
    assert.equal(t.searches.length, MAX_PARALLEL); assert.ok(t.state.peak >= 2, '应并发而不是排队');
    const toolMsgs = t.calls[1].msgs.filter((m) => m.role === 'tool');
    assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ['1', '2', '3', '4', '5']);
    assert.match(toolMsgs[3].content, /最多同时搜/);
  });

  test('搜索词为空 / 参数不是合法 JSON：不执行搜索，告诉模型重来', async () => {
    const t = mk([call(tc('1', '{"query":"  "}'), tc('2', '{坏的json')), say('好')]);
    await t.fs.run('flash', 'S', [{ role: 'user', content: 'x' }]);
    assert.equal(t.searches.length, 0);
    const toolMsgs = t.calls[1].msgs.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 2); assert.match(toolMsgs[0].content, /搜索词是空的/); assert.match(toolMsgs[1].content, /搜索词是空的/);
  });

  test('搜索失败：把失败原因交给模型，让它如实说没搜到，聊天不中断', async () => {
    const t = mk([call(tc('1', 'x')), say('没搜到，我不确定。')], { runWebSearch: async () => { throw new Error('搜索全部失败 → 智谱：超时'); } });
    const r = await t.fs.run('flash', 'S', [{ role: 'user', content: 'x' }]);
    assert.equal(r.content, '没搜到，我不确定。');
    const tm = t.calls[1].msgs.find((m) => m.role === 'tool');
    assert.match(tm.content, /搜索失败：搜索全部失败 → 智谱：超时/); assert.match(tm.content, /不要凭记忆编/);
  });

  test('交回模型的搜索结果会截短（越短第二次调用越快），并且在「一条结果」的边界上截', async () => {
    const big = Array.from({ length: 6 }, (_, i) => '[' + (i + 1) + '] 标题' + i + '\nhttp://x/' + i + '\n' + '正文'.repeat(300)).join('\n\n');
    const t = mk([call(tc('1', 'x')), say('ok')], { runWebSearch: async () => big, wrapResults: undefined, resultChars: 1500 });
    await t.fs.run('flash', 'S', [{ role: 'user', content: 'x' }]);
    const tm = t.calls[1].msgs.find((m) => m.role === 'tool').content;
    assert.ok(tm.length <= 1500 && tm.length > 0);
    assert.ok(/\[1\] /.test(tm) && !/\[6\] /.test(tm));
  });

  test('模型不支持工具调用（第一次就 bad_request）：返回 null，让调用方退回无工具回复；别的错误照常抛出', async () => {
    const e1 = Object.assign(new Error('所有候选模型都不可用。xx'), { kind: 'bad_request' });
    const t1 = mk([e1]);
    assert.equal(await t1.fs.run('flash', 'S', [{ role: 'user', content: 'x' }]), null);
    const e2 = Object.assign(new Error('额度用完'), { kind: 'quota' });
    await assert.rejects(mk([e2]).fs.run('flash', 'S', [{ role: 'user', content: 'x' }]), /额度用完/);
    // 搜完之后第二次调用才出错：不能悄悄退回（用户已经等过搜索了），照常抛出，由外层换模型
    await assert.rejects(mk([call(tc('1', 'x')), e1]).fs.run('flash', 'S', [{ role: 'user', content: 'x' }]), /不可用/);
  });

  test('GPT / Claude / 中转平台走直连调用：同样只给 web_search，最后一轮 noTools', async () => {
    const seen = [];
    const script = [call(tc('1', 'x')), say('完')];
    const t = mk([], {
      getModel: () => ({ provider: 'openai', label: 'gpt' }), isExternal: () => true,
      callToolsExternal: async (model, msgs, tools, mt, noTools) => { seen.push({ model: model.provider, tools: tools.map((x) => x.function.name), noTools }); return script.shift(); },
    });
    const r = await t.fs.run('gpt', 'S', [{ role: 'user', content: 'x' }], { maxSteps: 2 });
    assert.equal(r.content, '完'); assert.equal(t.calls.length, 0);
    assert.deepEqual(seen, [{ model: 'openai', tools: ['web_search'], noTools: false }, { model: 'openai', tools: ['web_search'], noTools: true }]);
    assert.deepEqual(t.searches, [['x', 'openai']]);
  });
});

describe('工具函数', () => {
  test('clipResults：不超长原样返回；超长在条目边界截；第一条就超长则硬截', () => {
    assert.equal(clipResults('abc', 10), 'abc');
    const s = '[1] a\n' + 'x'.repeat(50) + '\n\n[2] b\n' + 'y'.repeat(50);
    const c = clipResults(s, 70);
    assert.ok(c.startsWith('[1] a') && !c.includes('[2]'));
    assert.equal(clipResults('[1] ' + 'z'.repeat(500), 100).length, 100);
    assert.equal(clipResults(null, 10), '');
  });
  test('isToolUnsupported：认得「不支持工具调用」的几种说法，不把超时 / 额度当成它', () => {
    assert.ok(isToolUnsupported({ kind: 'bad_request' }));
    assert.ok(isToolUnsupported(new Error('This model does not support tools')));
    assert.ok(isToolUnsupported(new Error('tools are not supported for this model')));
    assert.ok(isToolUnsupported(new Error('function calling is unavailable')));
    assert.ok(isToolUnsupported(new Error('该模型不支持函数工具')));
    assert.ok(!isToolUnsupported(new Error('ETIMEDOUT')));
    assert.ok(!isToolUnsupported(Object.assign(new Error('额度用完'), { kind: 'quota' })));
    assert.ok(!isToolUnsupported(null));
  });
  test('frontTool：保留原有参数定义，描述里写明什么时候该搜、冲突时以搜到的为准', () => {
    const t = frontTool(SEARCH_TOOL);
    assert.equal(t.function.name, 'web_search'); assert.deepEqual(t.function.parameters, SEARCH_TOOL.function.parameters);
    assert.match(t.function.description, /先搜再答/); assert.match(t.function.description, /以搜到的为准/);
    assert.equal(frontTool(null).function.name, 'web_search');
  });
});

describe('对话员提示词', () => {
  test('写明自带 web_search 与一条原则；原有的派活 / 不说做不到规则都还在', () => {
    assert.match(fa.FRONT_NOTE, /web_search/); assert.match(fa.FRONT_NOTE, /没查过就不要告诉用户/);
    assert.match(fa.FRONT_NOTE, /【派活：短标题｜任务说明】/); assert.match(fa.FRONT_NOTE, /不要说「我做不到/); assert.match(fa.FRONT_NOTE, /文件库/);
  });
});

describe('对话员流式预览（v105）：边写边推，内部标记不露出来', () => {
  const { createDeltaFilter } = require('../chat/front-search');
  const collect = () => { const ev = []; return { ev, emit: (t) => ev.push(t), text: () => ev.filter((x) => x != null).join('') }; };

  test('没传 onDelta：和以前完全一样（copts 里没有 onDelta）', async () => {
    const t = mk([say('在的～')]);
    await t.fs.run('flash', 'SYS', [{ role: 'user', content: '你好' }]);
    assert.equal(t.calls[0].copts.onDelta, undefined);
  });

  test('传了 onDelta：正文逐段推出去，派活标记（哪怕被切成几段）一个字都不露', () => {
    const c = collect(); const f = createDeltaFilter(c.emit);
    ['好的，我去', '做。\n【派', '活：画猫｜画一只橘', '猫】\n', '稍等～'].forEach((x) => f.push(x));
    f.end();
    assert.equal(c.text(), '好的，我去做。\n\n稍等～');
  });

  test('普通的【】不是内部标记：照常显示；开头只写到一半的【先扣住，收尾时放出', () => {
    const c = collect(); const f = createDeltaFilter(c.emit);
    f.push('【重点】先说结论'); f.push('。【'); f.end();
    assert.equal(c.text(), '【重点】先说结论。【');
  });

  test('搜索那几秒屏幕上保留上一轮的话；新一轮真出字时才先清再写（不会出现空白）', async () => {
    const c = collect();
    const t = mk([call(tc('c1', '巴菲特')), say('查到了。')], {});
    // 第一轮模型边写过渡话边要求搜索；第二轮写结论
    let n = 0;
    t.fs = create({
      chatOnce: async (cd, key, msgs, tools, effort, mt, skip, copts) => {
        if (n++ === 0) { copts.onDelta('我查一下'); return call(tc('c1', '巴菲特')); }
        copts.onDelta('查到了。'); return say('查到了。');
      },
      runWebSearch: async () => '[1] x\nhttp://x\n正文',
      getModel: () => ({ provider: 'deepseek' }), isExternal: () => false, makeDeps: () => ({}), maxTokens: () => 100, searchTool: SEARCH_TOOL,
    });
    const r = await t.fs.run('flash', 'SYS', [{ role: 'user', content: '巴菲特死了吗' }], { onDelta: c.emit });
    assert.equal(r.content, '查到了。');
    assert.deepEqual(c.ev, ['我查一下', null, '查到了。']);
  });

  test('重试 / 换模型（chatOnce 调 onDelta(null)）：立刻清屏', () => {
    const c = collect(); const f = createDeltaFilter(c.emit);
    f.push('写到一半'); f.reset(); f.push('重来');
    assert.deepEqual(c.ev, ['写到一半', null, '重来']);
  });
});

describe('对话员无工具快速通道', () => {
  test('只做一次无工具模型调用，保留聊天采样与流式预览过滤', async () => {
    const calls = [], deltas = [];
    const fs = create({
      chatOnce: async (cd, key, msgs, tools, effort, mt, skip, copts) => {
        calls.push({ cd, key, msgs, tools, effort, mt, copts });
        copts.onDelta('你好，【派'); copts.onDelta('活：不应泄露】今天怎么了？');
        return say('你好，【派活：不应泄露】今天怎么了？');
      },
      getModel: () => ({ provider: 'deepseek' }), isExternal: () => false,
      makeDeps: () => ({ pinned: true }), maxTokens: () => 4096,
      sampling: { chat: { temperature: 1.1, presence_penalty: 0.8 } },
    });
    const r = await fs.runFast('flash', 'SYS', [{ role: 'user', content: '你好' }], { effort: 'low', onDelta: (x) => deltas.push(x) });
    assert.equal(r.content, '你好，【派活：不应泄露】今天怎么了？');
    assert.equal(r.searched, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tools, undefined);
    assert.equal(calls[0].effort, 'low');
    assert.deepEqual(calls[0].msgs, [{ role: 'system', content: 'SYS' }, { role: 'user', content: '你好' }]);
    assert.deepEqual(calls[0].cd, { pinned: true });
    assert.deepEqual(calls[0].copts.sampling, { temperature: 1.1, presence_penalty: 0.8 });
    assert.equal(deltas.filter((x) => x !== null).join(''), '你好，今天怎么了？');
  });

  test('可用 maxTokens 参数收紧回复上限，减少长回复生成等待', async () => {
    const t = mk([say('简短回答')]);
    await t.fs.runFast('flash', 'SYS', [{ role: 'user', content: '什么是 TCP？' }], { maxTokens: 256 });
    assert.equal(t.calls[0].mt, 256);
    assert.equal(t.calls[0].tools, undefined);
  });

  test('外部模型返回 null，由调用方保留原有带搜索工具的直连路径', async () => {
    const t = mk([], { getModel: () => ({ provider: 'openai' }), isExternal: () => true });
    assert.equal(await t.fs.runFast('gpt', 'SYS', [{ role: 'user', content: '你好' }]), null);
    assert.equal(t.calls.length, 0);
  });

  test('模型调用错误不吞掉，交给外层原有重试 / 换模型机制', async () => {
    const t = mk([new Error('供应商暂时不可用')]);
    await assert.rejects(t.fs.runFast('flash', 'SYS', [{ role: 'user', content: '你好' }]), /供应商暂时不可用/);
  });
});
