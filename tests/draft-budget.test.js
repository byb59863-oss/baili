'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createDraftBudget } = require('../chat/draft-budget');
const { promisesWithoutAction } = require('../chat/chat-tool-helpers');
const AGENT_POLICY = require('../aegnt/agent-policy');

test('预算：所有拦截器共用，用完就不能再让模型重来', () => {
  const b = createDraftBudget({ maxRewrites: 1, maxJudgements: 1 });
  assert.equal(b.canRewrite(false), true);
  b.spendRewrite();                         // 比如「说了要做没做」拦了一次
  assert.equal(b.canRewrite(false), false);   // 核对员 / 浏览器声称 / 画图声称 都不能再拦
  assert.equal(b.canJudge(), true);
  b.spendJudge();
  assert.equal(b.canJudge(), false);          // 核对员一轮只请一次
});

test('预算：最后一步永远不重来；默认值来自 agent-policy', () => {
  assert.equal(createDraftBudget({ maxRewrites: 5 }).canRewrite(true), false);
  const B = AGENT_POLICY.ABUNDANT_BUDGETS;
  assert.equal(B.draftRewritesMax, 1);
  assert.equal(B.draftJudgementsMax, 1);
  assert.equal(createDraftBudget({ maxRewrites: 0 }).canRewrite(false), false);
});

test('「只说不做」检测：已经做完的汇报、条件式邀请不算承诺', () => {
  for (const t of [
    '我已经用浏览器打开了必应首页，页面标题是「搜索 - Microsoft 必应」。',
    '刚才我打开浏览器，停在 bing.com，画面正常。',
    '浏览器已经打开并停在必应首页。窗口会保留几分钟，登录态和页面都还在。',
    '打开浏览器这一步已完成。需要的话我可以继续打开别的网页。',
    '我生成了两张图，都发给你了。',
    '我截了图，发给你了。',
  ]) assert.equal(promisesWithoutAction(t), false, t);
});

test('「只说不做」检测：真正的将来时承诺仍然拦', () => {
  for (const t of [
    '好的，我这就去打开浏览器给你看。',
    '我下一张就按这个方向出。',
    '稍后我会重新生成一版发给你',
    '做完就直接发给你',
    '我先去试试看。',
  ]) assert.equal(promisesWithoutAction(t), true, t);
});

test('一轮任务里「擦掉重来」最多一次：模拟四种拦截器接连命中', () => {
  const b = createDraftBudget({ maxRewrites: 1, maxJudgements: 1 });
  let extraRounds = 0;
  // 同一个任务里，四种拦截器每一轮都想拦：promise → 浏览器声称 → 画图声称 → 核对员
  for (let draft = 0; draft < 6; draft++) {
    let blocked = false;
    for (const guard of ['promise', 'browserClaim', 'imageClaim', 'verifier']) {
      if (blocked) break;
      if (guard === 'verifier' && !b.canJudge()) continue;
      if (guard === 'verifier') b.spendJudge();
      if (b.canRewrite(false)) { b.spendRewrite(); blocked = true; extraRounds++; }
    }
    if (!blocked) break;
  }
  assert.equal(extraRounds, 1);
});
