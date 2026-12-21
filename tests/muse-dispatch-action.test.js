'use strict';
// museDispatch 端到端（假任务引擎）：把 server.js 里的 museDispatch 抽出来，用桩跑「失败 → 继续 → 试啊」这类序列。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const frontAgent = require('../chat/front-agent');

const file = path.join(__dirname, '..', 'server.js');
const src = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const i = src.indexOf('async function museDispatch'), j = src.indexOf('/** 后台任务有结果了');
const skip = i < 0 || j < i ? 'server.js 里没找到 museDispatch' : false;

const RESUMABLE = ['failed', 'paused', 'waiting'];
function harness(tasks, openResult) {
  const calls = [], openCalls = [];
  const engine = {
    calls,
    async resumeInfo(sub, id) { const t = tasks.find((x) => x.id === id); return { id, status: t.status, resumable: RESUMABLE.includes(t.status), needsSecret: !!t.needsSecret && !t.primed }; },
    async reprime(sub, id, original) { calls.push(['reprime', id, original]); tasks.find((x) => x.id === id).primed = true; },
    async action(sub, id, act) { calls.push([act, id]); const t = tasks.find((x) => x.id === id); if (act === 'resume' && RESUMABLE.includes(t.status)) { t.status = 'queued'; return { changed: true }; } return { changed: false }; },
    async create(sub, input) { calls.push(['create', input.prompt]); return 'N' + calls.length; },
    async amend(sub, id, input) { calls.push(['amend', id, input]); return id; },
  };
  const stubs = {
    frontAgent, taskEngine: engine, taskEngineLib: { shortTitle: (p) => String(p).slice(0, 12) },
    redactText: (x) => String(x).replace(/\d{13,19}/g, '[已打码]'), currentSiteOf: () => null, slimSession: () => ({}),
    probeGuessedSite: async () => true, hostOfUrl: () => '', sameSiteHost: () => true, liveViewOf: () => null, accessForSession: () => ({}),
    aegntBrowser: { preopenLive: async (o) => { openCalls.push(o.url); return openResult || null; } }, currentSiteByOwner: new Map(),
    verifyResultClaim: require('../task/result-evidence').verifyResultClaim,
  };
  const names = Object.keys(stubs);
  const fn = new Function(...names, src.slice(i, j) + '\nreturn museDispatch;')(...names.map((n) => stubs[n]));
  const list = () => tasks.map((t) => Object.assign({}, t));
  return { engine, openCalls, run: (raw, msgs, opts) => fn({ sub: 'u1' }, { convId: 'c1' }, raw, msgs, list(), 'm', opts) };
}
const mk = (over) => Object.assign({ id: 'T1', conv: 'c1', title: '结账：填卡下单', status: 'failed', createdAt: Date.now() - 60000, updatedAt: Date.now() - 1000 }, over || {});
const chat = (...pairs) => pairs.map(([role, content]) => ({ role, content }));

test('失败任务 + 「继续」被模型反问 + 「试啊」：模型写 continue → 任务真的被恢复，回复照常', { skip }, async () => {
  const h = harness([mk()]);
  const msgs = chat(['user', '帮我下单'], ['assistant', '没做成'], ['user', '继续'], ['assistant', '要重新填卡吗？'], ['user', '试啊']);
  const r = await h.run('行，我再试一遍那张卡，重新填进去\n【动作：continue:#1】', msgs);
  assert.deepEqual(h.engine.calls, [['resume', 'T1']]);
  assert.equal(r.text, '行，我再试一遍那张卡，重新填进去');
});
test('答应了 + 动作 none + 有可继续的任务 → 按状态恢复，不静默', { skip }, async () => {
  const h = harness([mk()]);
  const r = await h.run('好，我去重新填卡号再下一次单。\n【动作：none】', chat(['user', '试啊']));
  assert.deepEqual(h.engine.calls, [['resume', 'T1']]);
  assert.match(r.text, /我去重新填卡号/);
});
test('旧话术正则认不出的承诺：靠 opts.repair 让模型按语义补成 continue；补不回来也不会乱动', { skip }, async () => {
  const reply = '行，我再试一遍那张卡，重新填进去\n【动作：none】';
  const h = harness([mk()]);
  let asked = null;
  const r = await h.run(reply, chat(['user', '试啊']), { repair: async (req) => { asked = req; return '【动作：continue:#1】'; } });
  assert.deepEqual(h.engine.calls, [['resume', 'T1']]); assert.match(asked.user, /可继续/); assert.equal(r.text, '行，我再试一遍那张卡，重新填进去');
  const h2 = harness([mk()]);
  await h2.run(reply, chat(['user', '算了不试了']), { repair: async () => '【动作：none】' });
  assert.deepEqual(h2.engine.calls, [], '模型核对后说没答应任何事 → 不恢复');
  const h3 = harness([mk()]);
  await h3.run(reply, chat(['user', '试啊']), { repair: async () => { throw new Error('模型挂了'); } });
  assert.deepEqual(h3.engine.calls, [], '补正失败不抛错、不乱动');
});
test('用户只说「继续」、模型写成 dispatch → 不新建任务，恢复失败的那件', { skip }, async () => {
  const h = harness([mk()]);
  await h.run('好，接着做。\n【派活：继续结账】\n【动作：dispatch】', chat(['user', '继续']));
  assert.deepEqual(h.engine.calls, [['resume', 'T1']]);
});
test('答应了 + none + 没有可继续的任务 → 换成实话，不假装在做', { skip }, async () => {
  const h = harness([mk({ status: 'done' })]);
  const r = await h.run('好，我去弄，好了发你。\n【动作：none】', chat(['user', '好']));
  assert.deepEqual(h.engine.calls, []);
  assert.doesNotMatch(r.text, /好了发你/); assert.match(r.text, /没有任何任务被派出或恢复/);
});
test('continue 指向已经做完 / 正在做的任务：不调用引擎，如实说', { skip }, async () => {
  for (const [status, re] of [['done', /已经做完了/], ['running', /正在做/]]) {
    const h = harness([mk({ status })]);
    const r = await h.run('好\n【动作：continue:#1】', chat(['user', '继续']));
    assert.deepEqual(h.engine.calls, [], status); assert.match(r.text, re); assert.doesNotMatch(r.text, /^好$/);
  }
});
test('敏感信息：库里只有打码版 → 从最近聊天在内存补原文再恢复；回复里绝不出现卡号', { skip }, async () => {
  const h = harness([mk({ needsSecret: true })]);
  const msgs = chat(['user', '卡号 4111111111111111 有效期 12/30 安全码 123'], ['assistant', '收到'], ['user', '试啊']);
  const r = await h.run('行，我再试一遍\n【动作：continue:#1】', msgs);
  assert.equal(h.engine.calls[0][0], 'reprime'); assert.match(h.engine.calls[0][2], /4111111111111111/);
  assert.deepEqual(h.engine.calls[1], ['resume', 'T1']);
  assert.doesNotMatch(JSON.stringify(r), /4111111111111111/);
});
test('敏感信息：聊天里也找不回原文 → 不拿打码版去跑，让用户重新提供', { skip }, async () => {
  const h = harness([mk({ needsSecret: true })]);
  const r = await h.run('行，我再试一遍\n【动作：continue:#1】', chat(['user', '试啊']));
  assert.deepEqual(h.engine.calls, []);
  assert.match(r.text, /重新发一次/); assert.doesNotMatch(r.text, /^行，我再试一遍$/m);
});
test('正常派活不受影响：dispatch + 派活标记 → 新建一次，不恢复旧任务', { skip }, async () => {
  const h = harness([mk()]);
  await h.run('好，在做了。\n【派活：做互动水族箱网页｜做一个互动水族箱网页】\n【动作：dispatch】', chat(['user', '帮我做一个互动水族箱网页']));
  assert.equal(h.engine.calls.filter((c) => c[0] === 'create').length, 1);
  assert.equal(h.engine.calls.filter((c) => c[0] === 'resume').length, 0);
});
test('事故复现：当前在 GPT 结账页说「输入吧」，missing-action 先 repair 派新活，绝不恢复旧 Claude 任务', { skip }, async () => {
  const old = mk({ id: 'OLD', title: '让Claude写结构化动作补丁', status: 'paused', siteHost: 'claude.ai', createdAt: Date.now() - 8 * 3600000, updatedAt: Date.now() - 8 * 3600000 });
  const h = harness([old]);
  const msgs = chat(['user', '打开GPT'], ['assistant', '打开了'], ['user', '输入吧']);
  const r = await h.run('行，我这就把卡的信息填进结账页。', msgs, { repair: async () => '【派活：在GPT结账页填写｜在 https://chatgpt.com/checkout 页面按用户要求填写】\n【动作：dispatch】' });
  assert.equal(h.engine.calls.filter((c) => c[0] === 'resume').length, 0, '不得恢复旧任务');
  assert.equal(h.engine.calls.filter((c) => c[0] === 'create').length, 1, '应按当前站点派新活');
  assert.ok(r.text.length > 0);
});
test('编造结果断言无证据：回复说卡被拒但任务无证据 → 改述未确认', { skip }, async () => {
  const h = harness([mk({ status: 'done', memo: '' })]);
  const r = await h.run('上次那张卡被支付页拒了，卡号校验没过，换张卡再试。\n【动作：none】', chat(['user', '怎么样了']));
  assert.doesNotMatch(r.text, /被支付页拒了/);
  assert.match(r.text, /未确认/);
});

test('复合祈使 + 尾部无关反问：真实打开站点，并在同一轮创建页面操作任务', { skip }, async () => {
  const h = harness([], { ok: true, finalUrl: 'https://chatgpt.com/' });
  const user = '打开ChatGPT，然后在页面搜索框输入 Baili 无害测试短语';
  const reply = 'ChatGPT 已经打开了，我接着处理。之前暂停的旧任务要不要一起接着做？';
  const r = await h.run(reply, chat(['user', user]));
  assert.deepEqual(h.openCalls, ['https://chatgpt.com/']);
  assert.equal(h.engine.calls.filter((x) => x[0] === 'create').length, 1);
  assert.match(h.engine.calls.find((x) => x[0] === 'create')[1], /chatgpt\.com/);
  assert.match(r.text, /ChatGPT 已经打开了/);
});

test('打开没有 live 导航证据时，不得回复称站点已经打开', { skip }, async () => {
  const h = harness([]);
  const user = '打开ChatGPT，然后在页面搜索框输入 Baili 无害测试短语';
  const r = await h.run('ChatGPT 已经打开了，我接着处理。', chat(['user', user]));
  assert.deepEqual(h.openCalls, ['https://chatgpt.com/']);
  assert.doesNotMatch(r.text, /已经打开|已收到浏览器导航结果/);
  assert.match(r.text, /没有返回已导航的页面地址/);
  assert.equal(h.engine.calls.filter((x) => x[0] === 'create').length, 1);
});
