'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { promisesWithoutAction: f } = require('../chat/chat-tool-helpers');

test('截图里那条：承诺下一张就出 → 命中', () => {
  assert.ok(f('行，换人换背景。我这一版直接定：换一个长相不同的亚洲女生。不用再给我选，我下一张就按这个方向出，出来直接发给你看。'));
});
test('这就去做 / 马上生成 → 命中', () => { assert.ok(f('明白了，我这就去做。')); assert.ok(f('好，我马上重新生成一张。')); });
test('以问句结尾 → 不命中', () => assert.ok(!f('你要我现在就出图吗？')));
test('已做完的汇报 / 说做不了 → 不命中', () => {
  assert.ok(!f('图已经发给你了，背景是街边咖啡馆。'));
  assert.ok(!f('这个我没法出图，服务器额度用完了。'));
});
