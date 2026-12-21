'use strict';
// 第三步：登录确认、浏览器返回瘦身 / 折叠、代码核对、工具按需加载、输入组成统计
const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const core = require('../aegnt/aegnt-agent');
const BR = require('../aegnt/aegnt-browser');
const S = require('../aegnt/browser-slim');
const D = require('../aegnt/tool-defer');
const C = require('../aegnt/context-stats');
const create = require('../chat/chat-tool-loop');

const fakePage = (results) => ({ evaluate: async () => results.shift() });
const login = (results) => BR._doAction(fakePage(results), { type: 'login' }, [], [], async () => {}, true);

test('login：已登录时带账号名，并说明不用再核对', async () => {
  const m = await login([{ formOpen: false, acctBtn: '' }, { name: '白莉测试' }]);
  assert.match(m, /^login: 已经是登录状态/);
  assert.match(m, /已确认登录账号「白莉测试」/);
});
test('login：接口说没有账号就算失败；接口不可用时不加确认', async () => {
  await assert.rejects(login([{ formOpen: false, acctBtn: '' }, { none: true }]), /登录状态矛盾/);
  assert.doesNotMatch(await login([{ formOpen: false, acctBtn: '' }, null]), /已确认/);
});

const diag = () => ({ title: 't', text: 'x'.repeat(2500), visibleText: 'y'.repeat(2500), counts: { a: 1 }, layout: { horizontalOverflow: false, tinyTapTargets: ['a'] }, interactive: [{ sel: 'div', text: '' }, { sel: '#acctBtn', text: '' }, { sel: 'button', text: '发送' }] });

test('瘦身：日常操作只留精简信息，网页测试给完整诊断（去重）', () => {
  const a = S.slimResult({ finalUrl: 'https://baili.bond/', diagnosis: diag() }, { args: {}, taskText: '登陆你的网站' });
  assert.strictEqual(a.diagnosis.text, undefined);
  assert.strictEqual(a.diagnosis.counts, undefined);
  assert.strictEqual(a.diagnosis.visibleText.length, 800);
  assert.strictEqual(a.diagnosis.interactive.length, 2);
  const b = S.slimResult({ finalUrl: 'https://baili.bond/', diagnosis: diag() }, { args: {}, taskText: '测试一下网页有没有 bug' });
  assert.strictEqual(b.diagnosis.text, undefined);
  assert.ok(b.diagnosis.counts && b.diagnosis.layout.tinyTapTargets);
  assert.ok(S.wantsFull({ finalUrl: 'http://127.0.0.1:3000/preview-page/ab' }, {}, ''));
});

test('折叠：只保留最近一条全文，页面回复原文和提示不丢', () => {
  const body = JSON.stringify({ ok: true, finalUrl: 'u', actionLog: ['1. ✓ eval → ' + 'z'.repeat(2000)], diagnosis: diag() });
  const msgs = [{ role: 'system', content: 's' }, { role: 'tool', name: 'browser', content: body + '\n\n【页面回复原文】原样' }, { role: 'tool', name: 'browser', content: body }];
  assert.strictEqual(S.foldOld(msgs), 1);
  assert.ok(msgs[1].content.length < 2000);
  assert.match(msgs[1].content, /【页面回复原文】原样$/);
  assert.strictEqual(msgs[2].content, body);
  assert.strictEqual(S.foldOld(msgs), 0);
});

test('代码核对：只拦「说完成了但操作全部失败」', () => {
  const bad = [{ tool: 'browser', ok: false, preview: '超时' }];
  assert.strictEqual(core.checkClaimsByCode(bad, '已经登录好了').ok, false);
  assert.strictEqual(core.checkClaimsByCode(bad, '登录没成功：超时').ok, true);
  assert.strictEqual(core.checkClaimsByCode([{ tool: 'browser', ok: true }], '已经登录好了').ok, true);
  assert.strictEqual(core.checkClaimsByCode([], '已经登录好了').ok, true);
});

const def = (n) => ({ type: 'function', function: { name: n, description: n, parameters: { type: 'object', properties: {} } } });
test('工具裁剪：提到才给，没提到的可用 load_tools 取回', () => {
  const tools = ['browser', 'phone_control', 'server_ops'].map(def);
  const d = D.apply(tools, '看看服务器日志');
  assert.deepStrictEqual(tools.map((t) => t.function.name), ['browser', 'server_ops', 'load_tools']);
  const offered = new Set(tools.map((t) => t.function.name));
  assert.match(d.load({ names: ['phone_control'] }, offered), /"ok":true/);
  assert.ok(offered.has('phone_control') && tools.some((t) => t.function.name === 'phone_control'));
  assert.match(d.load({ names: ['nope'] }, offered), /"ok":false/);
});

test('PR #1 工具按需加载：普通问答延迟图片与代码执行工具，但可按需取回', () => {
  const tools = ['browser', 'generate_image', 'run_code'].map(def);
  const d = D.apply(tools, '你好');
  assert.deepStrictEqual(tools.map((t) => t.function.name), ['browser', 'load_tools']);
  const offered = new Set(tools.map((t) => t.function.name));
  assert.match(d.load({ names: ['generate_image', 'run_code'] }, offered), /"ok":true/);
  assert.ok(offered.has('generate_image') && offered.has('run_code'));
});

test('新增的可视化工具在无相关意图时延迟加载，图表请求仍直接提供', () => {
  const tools = ['browser', 'generate_view'].map(def);
  D.apply(tools, '你好');
  assert.ok(!tools.some((t) => t.function.name === 'generate_view'));
  const chartTools = ['browser', 'generate_view'].map(def);
  D.apply(chartTools, '请生成一个数据图表');
  assert.ok(chartTools.some((t) => t.function.name === 'generate_view'));
});

test('输入组成统计', () => {
  const s = C.measure([{ role: 'system', content: 'ab' }, { role: 'tool', name: 'browser', content: 'abcd' }, { role: 'user', content: [{ type: 'image_url' }] }], [def('a')]);
  assert.deepStrictEqual([s.system, s.toolResults, s.browserResults, s.images, s.toolCount], [2, 4, 4, 1, 1]);
  assert.strictEqual(s.totalChars, 2 + 4 + JSON.stringify([def('a')]).length);
  assert.ok(s.estimatedTokens.total > 0);
  assert.match(C.line(1, s, { prompt_tokens: 66000 }), /接口实测输入 66\.0k token/);
  const wide = [def('a'), def('b')];
  const measured = C.measure([], wide.slice(0, 1), { toolDefBaselineChars: JSON.stringify(wide).length });
  assert.equal(measured.toolDefSavedChars, JSON.stringify(wide).length - JSON.stringify(wide.slice(0, 1)).length);
  assert.match(C.line(1, measured), /按需加载前少/);
});

test('聊天循环：load_tools 后能调用取回的工具；收尾不再请模型核对员；每轮有 [ctx] 记录', async () => {
  const realPost = axios.post;
  const seen = [], systems = []; let noToolCalls = 0;
  const tc = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + seen.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const script = [tc('load_tools', { names: ['server_ops'] }), { role: 'assistant', content: '看过了，这次没有做任何改动。' }];
  axios.post = async (url, payload) => {
    if (!payload.tools) { noToolCalls++; return { data: { choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] } }; }
    seen.push(payload.tools.map((t) => t.function.name));
    systems.push(payload.messages[0].content);
    const m = script.shift();
    return { data: { choices: [{ finish_reason: m.tool_calls ? 'tool_calls' : 'stop', message: m }] }, usage: {} };
  };
  try {
    const MODELS = { m1: { id: 'm1', label: '假模型', provider: 'fake', tier: 'mid' } };
    const run = create({
      makeAegntDeps: (x) => Object.assign({ MODELS, COMPAT: { fake: { base: 'http://x', key: 'k' } }, errMsg: (e) => e.message, loadLessons: () => [], pushLesson() {}, aegntToolSnapshot: () => [], allAegntToolMeta: () => [], extractAegntTaskSpec: () => ({}) }, x),
      errMsg: (e) => e.message, CHAT_TOOL_STEPS: 6, DEEPSEEK_MAX_TOKENS: 4000, CHAT_CLAIM_VERIFY: 'tools', CHAT_VERIFY_ROLE: 'score', aegntAgentCore: core,
    });
    const notes = [];
    const r = await run('m1', 'sys', [{ role: 'user', content: '你好' }], { deep: false }, { emit: (t, d) => { if (t === 'note') notes.push(d.text); }, owner: 'u', developer: true, userText: '你好', tag: 't', aborted: () => false, liveView: null });
    assert.match(r.content, /没有做任何改动/);
    assert.ok(seen[0].includes('load_tools') && !seen[0].includes('server_ops'), seen[0].join(','));
    assert.ok(seen[1].includes('server_ops'));
    assert.doesNotMatch(systems[0], /generate_image/);
    assert.match(systems[0], /本轮没有删除工具/);
    assert.strictEqual(noToolCalls, 0);
    assert.strictEqual(notes.filter((n) => n.startsWith('[ctx]')).length, 2);
    console.log('# tools first round:', seen[0].length, notes[0]);
  } finally { axios.post = realPost; }
});
