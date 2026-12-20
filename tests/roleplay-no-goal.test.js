'use strict';
process.env.AEGNT_GOAL = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
// 回归：角色扮演 / 闲聊被误判成「永不结束的任务」（出现「执行任务中 · goal_wait」）
const test = require('node:test');
const assert = require('node:assert');
const GC = require('../aegnt/goal-contract');

const noCall = () => { throw new Error('不应该调用模型'); };
const replyWith = (s) => ({ call: async () => s, deps: {}, modelKey: 'x', timeoutMs: 500 });

test('截图场景：AI 回复里的「一直」不会让「你坐在床上」变成永不结束的任务', async () => {
  const g = await GC.extract({
    prompt: '你坐在床上',
    prevUser: '线下了，然后我带你去了酒店',
    previousContext: '用户：线下了，然后我带你去了酒店\nAI：电梯里我一直没敢抬头看你。',
  }, { call: noCall, deps: {}, modelKey: 'x' });
  assert.strictEqual(g, null);
});

test('普通闲聊里的「一直」不是任务：我一直想你', async () => {
  const g = await GC.extract({ prompt: '我一直想你', prevUser: '', previousContext: '' }, noCall);
  assert.strictEqual(g, null);
});

test('用户明确说过「不能执行任务 / 不能调用工具」：后面的闲聊不设合同，也不调模型', async () => {
  let called = false;
  const g = await GC.extract({
    prompt: '你坐在床上',
    prevUser: '白莉你你自己想一个人设，你不能调用工具，不能执行任务，可以聊骚',
    previousContext: '',
  }, { call: async () => { called = true; return '{"until_done":true,"goal":"x","done_when":["y"]}'; }, deps: {}, modelKey: 'x' });
  assert.strictEqual(g, null);
  assert.strictEqual(called, false);
});

test('用户在禁止之后又明确下了一个长期任务，仍然识别为永不结束', async () => {
  const g = await GC.extract({
    prompt: '一直帮我赚钱，不能停',
    prevUser: '你不能执行任务',
    previousContext: '',
  }, replyWith('x'));
  assert.ok(g && g.forever);
});

test('长期任务的追问（「继续」）仍然沿用用户自己说过的永不结束任务', async () => {
  const g = await GC.extract({
    prompt: '继续',
    prevUser: '操作我的手机帮我赚钱，一直赚不能停止',
    previousContext: '',
  }, replyWith('x'));
  assert.ok(g && g.forever);
});

test('只有 AI 说了「一直」、用户没说任务：「继续」不继承永不结束', async () => {
  const g = await GC.extract({
    prompt: '继续',
    prevUser: '',
    previousContext: 'AI：我一直在等你回复',
  }, { call: noCall, deps: {}, modelKey: 'x' });
  assert.strictEqual(g, null);
});

// Aegnt 路径：调用方只传 previousContext（「用户：…／白莉：…」格式），不传 prevUser
test('Aegnt 路径：白莉回复里的「一直」不让短句变成永不结束任务', async () => {
  const g = await GC.extract({
    prompt: '你坐在床上',
    previousContext: '用户：线下了，然后我带你去了酒店\n白莉：电梯里我一直没敢抬头看你。',
  }, { call: noCall, deps: {}, modelKey: 'x' });
  assert.strictEqual(g, null);
});

test('Aegnt 路径：用户说过「不能执行任务」后，闲聊不设合同', async () => {
  let called = false;
  const g = await GC.extract({
    prompt: '你坐在床上',
    previousContext: '用户：你不能调用工具，不能执行任务\n白莉：好的，我只聊天。',
  }, { call: async () => { called = true; return '{"until_done":true,"goal":"x","done_when":["y"]}'; }, deps: {}, modelKey: 'x' });
  assert.strictEqual(g, null);
  assert.strictEqual(called, false);
});

test('Aegnt 路径：用户自己说过的长期任务，「继续」仍然沿用', async () => {
  const g = await GC.extract({
    prompt: '继续',
    previousContext: '用户：操作我的手机帮我赚钱，一直赚不能停止\n白莉：好的，开始做。',
  }, replyWith('x'));
  assert.ok(g && g.forever);
});
