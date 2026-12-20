'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../aegnt/html-progress-guard');

const SHOT = 'data:image/jpeg;base64,AAAA';

test('第一次登记基线：第 1 版，之后 hasBaseline 为真', () => {
  const g = G.createGuard({ spec: '生土豆' });
  assert.equal(G.hasBaseline(g, 'a.html'), false);
  G.recordBaseline(g, 'a.html', '<v1>', SHOT);
  assert.equal(G.hasBaseline(g, 'a.html'), true);
  assert.equal(G.bestVersion(g, 'a.html').n, 1);
  assert.equal(G.bestVersion(g, 'a.html').content, '<v1>');
});

test('比上一版更好才保存：better 接受并成为新的最好版本', () => {
  const g = G.createGuard({ spec: '生土豆' });
  G.recordBaseline(g, 'a.html', '<v1>', SHOT);
  const d = G.decide(g, 'a.html', { content: '<v2>', shot: SHOT }, 'better');
  assert.equal(d.accept, true);
  assert.equal(d.version, 2);
  assert.equal(G.bestVersion(g, 'a.html').content, '<v2>');
});

test('worse 丢弃，最好版本不变；same 允许推进但不覆盖「更好」版本', () => {
  const g = G.createGuard({ spec: '生土豆' });
  G.recordBaseline(g, 'a.html', '<v1>', SHOT);
  const bad = G.decide(g, 'a.html', { content: '<bad>', shot: SHOT }, 'worse');
  assert.equal(bad.accept, false);
  assert.equal(bad.version, 1);
  assert.equal(G.bestVersion(g, 'a.html').content, '<v1>', '最好版本不能被坏版本覆盖');

  const same = G.decide(g, 'a.html', { content: '<v1b>', shot: SHOT }, 'same');
  assert.equal(same.accept, true, '没有明显差别的改动不能被丢掉');
  assert.equal(same.version, 2);
});

test('same 连续超过上限后停止修改，任何 better 会清零计数', () => {
  const g = G.createGuard({ spec: 'x' });
  G.recordBaseline(g, 'a.html', '<v1>', SHOT);
  for (let i = 0; i < G.MAX_SAME_STREAK; i++) {
    assert.equal(G.decide(g, 'a.html', { content: '<s' + i + '>', shot: SHOT }, 'same').accept, true);
  }
  const stop = G.decide(g, 'a.html', { content: '<more>', shot: SHOT }, 'same');
  assert.equal(stop.accept, false, '连续无进展超过上限必须停下');
  assert.match(stop.reason, /停止修改/);

  assert.equal(G.decide(g, 'a.html', { content: '<gain>', shot: SHOT }, 'better').accept, true);
  assert.equal(G.decide(g, 'a.html', { content: '<s-again>', shot: SHOT }, 'same').accept, true, 'better 之后计数清零，可以重新推进');
});

test('反向改进被挡住：好版本之后的「更差」改动不会被保存', () => {
  const g = G.createGuard({ spec: '生土豆' });
  G.recordBaseline(g, 'a.html', '<good>', SHOT);
  G.decide(g, 'a.html', { content: '<better>', shot: SHOT }, 'better');   // 第 2 版更好
  const d = G.decide(g, 'a.html', { content: '<土块>', shot: SHOT }, 'worse');
  assert.equal(d.accept, false);
  assert.equal(G.bestVersion(g, 'a.html').content, '<better>', '应该保留第 2 版，而不是退回第 1 版或保存土块');
});

test('没有截图或看图模型（verdict=null）：照常保存', () => {
  const g = G.createGuard({ spec: 'x' });
  G.recordBaseline(g, 'a.html', '<v1>', null);
  const d = G.decide(g, 'a.html', { content: '<v2>', shot: null }, null);
  assert.equal(d.accept, true);
  assert.equal(d.judged, false);
  assert.equal(G.bestVersion(g, 'a.html').content, '<v2>');
});

test('parseVerdict：JSON 回答、带多余文字的回答、解析失败', () => {
  assert.equal(G.parseVerdict('{"winner":"2","reason":"更像土豆"}'), 'better');
  assert.equal(G.parseVerdict('{"winner":"1","reason":"更差"}'), 'worse');
  assert.equal(G.parseVerdict('{"winner":"same","reason":"差不多"}'), 'same');
  assert.equal(G.parseVerdict('结论如下：{"winner": 2, "reason": "好"}。'), 'better');
  assert.equal(G.parseVerdict('winner: "2"'), 'better');
  assert.equal(G.parseVerdict('我看不清'), 'same', '解析不出来必须保守：不保存');
  assert.equal(G.parseVerdict(''), 'same');
});

test('judgeCandidate：调用看图模型两次（交换顺序），消息里带上需求和两张图', async () => {
  const calls = [];
  // 位置一致的裁判：谁是图2 就选图2（即判断「第 2 张更好」）；这里模拟的是「新版确实更好」，即新版永远更好
  const ask = async (msgs) => { calls.push(msgs); const imgs = msgs[1].content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url); return { text: JSON.stringify({ winner: imgs[1] === 'data:image/jpeg;base64,BBBB' ? '2' : '1', reason: 'ok' }) }; };
  const v = await G.judgeCandidate('生土豆，带泥土', SHOT, 'data:image/jpeg;base64,BBBB', ask);
  assert.equal(v, 'better');
  assert.equal(calls.length, 2, '两个顺序各判一次');
  const text = calls[0][1].content.map((p) => p.text || '').join('');
  assert.match(text, /生土豆，带泥土/);
  const urls = calls[0][1].content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
  assert.deepEqual(urls, [SHOT, 'data:image/jpeg;base64,BBBB'], '第一次：图1 是最好版，图2 是新版');
});

test('judgeCandidate：位置偏好的裁判（永远选第 2 张）不能算「更好」', async () => {
  const alwaysSecond = async () => ({ text: '{"winner":"2","reason":"偏好"}' });
  assert.equal(await G.judgeCandidate('x', SHOT, 'data:image/jpeg;base64,BBBB', alwaysSecond), 'same');
});

test('judgeCandidate：两次都认为新版变差才算 worse', async () => {
  const alwaysFirst = async () => ({ text: '{"winner":"1","reason":"旧版好"}' });
  assert.equal(await G.judgeCandidate('x', SHOT, 'data:image/jpeg;base64,BBBB', alwaysFirst), 'same', '位置偏好不能当成变差');
  const realWorse = async (msgs) => {
    const imgs = msgs[1].content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
    return { text: JSON.stringify({ winner: imgs[0] === SHOT ? '1' : '2', reason: '旧版确实更好' }) };
  };
  assert.equal(await G.judgeCandidate('x', SHOT, 'data:image/jpeg;base64,BBBB', realWorse), 'worse');
});

test('judgeCandidate：缺截图、没有看图模型、看图调用报错时返回 null（无法判断）', async () => {
  assert.equal(await G.judgeCandidate('x', null, SHOT, async () => ({ text: '{}' })), null);
  assert.equal(await G.judgeCandidate('x', SHOT, null, async () => ({ text: '{}' })), null);
  assert.equal(await G.judgeCandidate('x', SHOT, SHOT, null), null);
  assert.equal(await G.judgeCandidate('x', SHOT, SHOT, async () => null), null);
  assert.equal(await G.judgeCandidate('x', SHOT, SHOT, async () => { throw new Error('boom'); }), null);
});

test('withOriginalTask：原话逐字附在看图问题前面，不改写', () => {
  const task = '使用three.js做一个3d土豆模型，要求生土豆，带一点泥土，可使用光线渲染等，必须做的跟真的一样';
  const out = G.withOriginalTask('画面里的土豆像不像真的？', task);
  assert.ok(out.includes(task), '原话必须逐字出现');
  assert.ok(out.includes('画面里的土豆像不像真的？'), '本次问题保留');
  assert.ok(out.indexOf(task) < out.indexOf('本次问题'), '原话在前');
  assert.equal(G.withOriginalTask('', task), '', '问题为空时不附加');
  assert.equal(G.withOriginalTask('问', ''), '问', '没有原话时原样返回');
});

test('withVerbatimTask：生成提示词里原话在最前，整理版在后，原话不被改写', () => {
  const task = '使用three.js做一个3d土豆模型，要求生土豆，带一点泥土';
  const out = G.withVerbatimTask('做一个高度逼真的生土豆', task);
  assert.ok(out.startsWith('用户原始任务（与页面相关的部分，原文逐字，以此为准）：\n' + task));
  assert.ok(out.includes('做一个高度逼真的生土豆'));
  assert.equal(G.withVerbatimTask('只有整理', ''), '只有整理', '没有原话时原样返回');
});
