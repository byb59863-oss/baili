'use strict';
process.env.AEGNT_GOAL = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
const test = require('node:test');
const assert = require('node:assert');
const GC = require('../aegnt/goal-contract');

const ctxOf = (reply) => ({ call: async () => reply, deps: {}, modelKey: 'x', timeoutMs: 500 });

test('「没说停就不要停，出了一单再汇报」→ 生成持续合同，终点是出单', async () => {
  const g = await GC.extract({ prompt: '你帮我运营我的闲鱼，你负责全权帮我接管运营，我没说停止你不要停止来跟我说进度，出了一单再跟我汇报', previousContext: '' }, ctxOf('乱码，不是JSON'));
  assert.ok(g && g.persistent);
  assert.match(g.doneWhen.join(''), /第一笔真实成交订单/);   // 模型解析失败也有规则兜底
});

test('模型解析成功时用模型给的完成条件', async () => {
  const g = await GC.extract({ prompt: '一直帮我盯着这个店直到卖出一单', previousContext: '' }, ctxOf('{"until_done":true,"goal":"闲鱼卖出一单","done_when":["订单页出现已付款订单"],"report_when":"出单后","free_hands":"想发什么发什么"}'));
  assert.deepStrictEqual(g.doneWhen, ['订单页出现已付款订单']);
  assert.match(GC.section(g), /goal_done/);
});

test('普通一次性任务不进入目标模式', async () => {
  assert.strictEqual(await GC.extract({ prompt: '帮我写个冒泡排序', previousContext: '' }, ctxOf('{"until_done":false}')), null);
  assert.strictEqual(await GC.extract({ prompt: '查一下目标价是多少', previousContext: '' }, ctxOf('{"until_done":false}')), null);
});

test('用户喊停不进入目标模式', async () => {
  assert.ok(GC.isStopText('停'));
  assert.ok(GC.isStopText('算了吧'));
  assert.strictEqual(await GC.extract({ prompt: '停', previousContext: '我没说停你不要停' }, ctxOf('')), null);
});

test('核对员：没证据直接打回；说 false 打回；说 true 放行；核对员挂了放行', async () => {
  const g = await GC.extract({ prompt: '接管运营，出了一单再汇报', previousContext: '' }, ctxOf('x'));
  assert.strictEqual((await GC.judge(g, { evidence: '' }, '[]', ctxOf('{"met":true}'))).met, false);
  assert.strictEqual((await GC.judge(g, { evidence: '已经发布了商品，应该很快会出单' }, '[]', ctxOf('{"met":false,"reason":"发布≠出单"}'))).met, false);
  assert.strictEqual((await GC.judge(g, { evidence: '订单页：订单号 123，已付款' }, '[]', ctxOf('{"met":true,"reason":"ok"}'))).met, true);
  assert.strictEqual((await GC.judge(g, { evidence: '订单页：订单号 123，已付款' }, '[]', { call: async () => { throw new Error('boom'); }, deps: {} })).met, true);
});

test('goal_wait 能被「停止」打断，并记下备忘', async () => {
  const g = await GC.extract({ prompt: '接管运营，出了一单再汇报', previousContext: '' }, ctxOf('x'));
  let stop = false; setTimeout(() => { stop = true; }, 100);
  const t0 = Date.now();
  await GC.wait({ seconds: 300, memo: '已发布3个商品' }, g, () => stop, null);
  assert.ok(Date.now() - t0 < 3000);
  assert.strictEqual(g.memo, '已发布3个商品');
});

test('折叠历史：保留 system+首条请求+尾部，不切断 tool 配对', async () => {
  const g = await GC.extract({ prompt: '接管运营，出了一单再汇报', previousContext: '' }, ctxOf('x'));
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'task' }];
  for (let i = 0; i < 40; i++) { m.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'browser', arguments: '{}' } }] }); m.push({ role: 'tool', tool_call_id: 'c' + i, content: 'r' + i }); }
  assert.ok(GC.foldHistory(m, g, [{ tool: 'browser', ok: true, preview: 'x' }]));
  assert.ok(m.length < 25);
  assert.strictEqual(m[0].role, 'system'); assert.strictEqual(m[1].content, 'task');
  assert.match(m[2].content, /历史已折叠/);
  assert.notStrictEqual(m[3].role, 'tool');
  const ids = new Set(m.filter((x) => x.tool_calls).flatMap((x) => x.tool_calls.map((c) => c.id)));
  m.filter((x) => x.role === 'tool').forEach((x) => assert.ok(ids.has(x.tool_call_id)));
});

test('拦截话术含目标和完成条件', async () => {
  const g = await GC.extract({ prompt: '接管运营，出了一单再汇报', previousContext: '' }, ctxOf('x'));
  assert.match(GC.rejectNote(g, 'text'), /目标还没达成/);
  assert.strictEqual(g.rejects, 1);
});
