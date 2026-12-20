/* 「回复草稿被拦下重来」的总预算：一轮任务里所有拦截器共用。
 *
 * 背景：模型给出不带工具调用的回复 = 它认为做完了，这条回复同时已经流式显示给用户。
 * 几种拦截器（说了要做没做 / 没调浏览器却说做了 / 没画图却说画好了 / 核对员发现说法没依据）
 * 一旦判定「草稿不行」，就会擦掉已显示的回复、再让模型多想一轮。以前各自有各自的次数上限（2+1+1+2），
 * 叠在一起最多多绕 6 轮——每轮都要把几万字的上下文重发一遍，用户已经看到的回复还被擦掉重来。
 *
 * 现在：所有「擦掉重来」共用 maxRewrites 次（默认 1）；核对员这次额外的模型调用，一轮任务最多 maxJudgements 次（默认 1）。
 * 预算用完后拦截器只能「在回复后面如实标注」，不能再让模型重来。新增拦截器只要接这个预算，就不会让总轮数失控。 */
'use strict';

function createDraftBudget(opts) {
  const o = opts || {};
  const maxRewrites = Number.isFinite(o.maxRewrites) ? Math.max(0, o.maxRewrites) : 1;
  const maxJudgements = Number.isFinite(o.maxJudgements) ? Math.max(0, o.maxJudgements) : 1;
  let rewrites = 0, judgements = 0;
  return {
    // lastStep：已经是最后一步，再重来也没有步数了
    canRewrite: (lastStep) => !lastStep && rewrites < maxRewrites,
    spendRewrite: () => { rewrites++; return rewrites; },
    canJudge: () => judgements < maxJudgements,
    spendJudge: () => { judgements++; return judgements; },
    stats: () => ({ rewrites, judgements, maxRewrites, maxJudgements }),
  };
}

module.exports = { createDraftBudget };
