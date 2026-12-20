'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fa = require('../chat/front-agent');
const mk = (prompt) => ({ spawn: [{ prompt, title: '', askBefore: false, type: 'normal', schedule: '' }], amend: [], stop: [], resume: [], approve: [] });

test('截图场景：用户说删，对话员写成「只列清单不删」→ 用原话当任务', () => {
  const ex = mk('列出站点根目录完整文件清单（含修改时间），只整理结果、不删任何东西');
  const r = fa.anchorSpawns(ex, '把服务器得垃圾文件删了没用的都删了');
  assert.strictEqual(r.widened, 1);
  assert.ok(ex.spawn[0].prompt.includes('把服务器得垃圾文件删了没用的都删了'));
  assert.ok(!/不删任何/.test(ex.spawn[0].prompt));
});
test('单件任务：原话固定钉在最前面', () => {
  const ex = mk('整理本周比特币新闻');
  const r = fa.anchorSpawns(ex, '帮我整理本周比特币新闻');
  assert.strictEqual(r.anchored, 1);
  assert.ok(ex.spawn[0].prompt.startsWith('【用户原话】帮我整理本周比特币新闻'));
});
test('多件任务不整句钉原话（避免每件都做全部）', () => {
  const ex = mk('A'); ex.spawn.push({ prompt: 'B' });
  assert.strictEqual(fa.anchorSpawns(ex, '做A再做B').anchored, 0);
});
test('用户自己说先问我 / 先列清单：尊重，不改写', () => {
  const ex = mk('只列清单，不删');
  const r = fa.anchorSpawns(ex, '服务器垃圾文件先列清单，先问我再删');
  assert.strictEqual(r.widened + r.anchored, 0);
  assert.strictEqual(ex.spawn[0].prompt, '只列清单，不删');
});
test('已派活后嘴上还在征求同意 / 说不删 → 清掉；正常确认语保留', () => {
  assert.strictEqual(fa.sanitizeAck('青瑶还没动服务器哦，你同意的话青瑶就去做~', true), '');
  assert.strictEqual(fa.sanitizeAck('好嘛，青瑶去收拾，好了发你~', true), '好嘛，青瑶去收拾，好了发你~');
  assert.strictEqual(fa.sanitizeAck('你同意的话我就做', false), '你同意的话我就做');
});

