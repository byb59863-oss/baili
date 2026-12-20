// 纯问答快速通道：只有确定不需要工具 / 实时数据 / 文件的短问题才走快速通道（不带工具说明、不开思考）
const test = require('node:test');
const assert = require('node:assert/strict');
const { isPlainQuestion, shouldUseFastTurn } = require('../chat/plain-question');

test('普通知识问答走快速通道', () => {
  for (const q of ['我看了很多ai软件，基本打开都是新对话，为什么', '什么是MACD？', '为什么天空是蓝的', 'TCP和UDP有什么区别']) assert.equal(isPlainQuestion(q), true, q);
});
test('要动手 / 要实时数据 / 带链接的一律走完整流程', () => {
  for (const q of ['今天BTC为什么跌', '帮我写个贪吃蛇', '打开 baili.bond 看看', '搜一下最新的AI新闻吗', 'https://a.com 是什么网站', '这个文件是什么意思【文件包#1】', '某家公司最近是什么情况？', '这个网址是什么']) assert.equal(isPlainQuestion(q), false, q);
});
test('太长的不走快速通道', () => assert.equal(isPlainQuestion('为什么' + '很复杂'.repeat(60)), false));

test('只有明确的短闲聊 / 致谢 / 身份问候走无搜索快速通道', () => {
  const { isSearchFreeTurn } = require('../chat/plain-question');
  for (const q of ['你好', 'hello!', '在吗', '谢谢你', '好的', '收到', '你是谁？', '你能做什么']) assert.equal(isSearchFreeTurn(q), true, q);
  for (const q of ['马斯克最近怎么样', '今天有什么新闻', '帮我查一下天气', '你好，帮我写个脚本', 'https://example.com']) assert.equal(isSearchFreeTurn(q), false, q);
});

test('手动开启搜索或存在文件工具时绝不绕过用户选择', () => {
  assert.equal(shouldUseFastTurn({ plainQa: true, search: true }), false);
  assert.equal(shouldUseFastTurn({ museFront: true, lastUserText: '你好', search: true }), false);
  assert.equal(shouldUseFastTurn({ plainQa: true, fileTools: true }), false);
  assert.equal(shouldUseFastTurn({ plainQa: true, search: false }), true);
  assert.equal(shouldUseFastTurn({ museFront: true, lastUserText: '你好', search: false }), true);
});
