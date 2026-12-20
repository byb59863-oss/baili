process.env.AEGNT_METACOG = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
// 三处修复的回归测试：metacog 同工具判定、限流按时间回升、进度条不显示占位的 16 轮
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// ---------- metacog：不同参数的正常排查不算；相同参数原地打转才算 ----------
test('metacog：连续 3 次 grep 搜不同的内容（正常排查）不触发干预', () => {
  const mc = require('../aegnt/metacog-monitor');
  const sid = 'fix-test-diff-args-' + Date.now();
  mc.setGoal(sid, '看看服务器有几个账号在使用网站');
  mc.recordStep(sid, { tool: 'grep_code', args: { pattern: 'app\\.(get|post)' }, ok: true, result: 'a', step: 1 });
  mc.recordStep(sid, { tool: 'grep_code', args: { pattern: 'SELECT COUNT' }, ok: true, result: 'b', step: 2 });
  mc.recordStep(sid, { tool: 'grep_code', args: { pattern: 'FROM users' }, ok: true, result: 'c', step: 3 });
  assert.equal(mc.checkIntervention(sid, '看看服务器有几个账号在使用网站'), null);
  mc.destroySession(sid);
});

test('metacog：连续 3 次用相同参数调用同一工具，仍会提示', () => {
  const mc = require('../aegnt/metacog-monitor');
  const sid = 'fix-test-same-args-' + Date.now();
  mc.setGoal(sid, '搜索最新新闻');
  for (let i = 1; i <= 3; i++) mc.recordStep(sid, { tool: 'web_search', args: { q: 'news' }, ok: true, result: 'r', step: i });
  const r = mc.checkIntervention(sid, '搜索最新新闻');
  assert.ok(r, '相同参数重复应当提示');
  assert.match(r.details.join(' '), /相同参数/);
  mc.destroySession(sid);
});

test('metacog：同一工具换参数但连续全部失败（真的卡住）仍会提示', () => {
  const mc = require('../aegnt/metacog-monitor');
  const sid = 'fix-test-fail-streak-' + Date.now();
  mc.setGoal(sid, '抓取页面');
  for (let i = 1; i <= 6; i++) mc.recordStep(sid, { tool: 'analyze_url', args: { url: 'u' + i }, ok: false, result: '', step: i });
  assert.ok(mc.checkIntervention(sid, '抓取页面'), '连续 6 次全部失败应当提示');
  mc.destroySession(sid);
});

test('metacog：干预文案不再使用「认知退化」这类吓人的说法', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'metacog-monitor.js'), 'utf8');
  const reasons = src.split('\n').filter((l) => /reason = '/.test(l));
  assert.equal(reasons.length, 3);
  for (const l of reasons) assert.doesNotMatch(l, /退化/);
});

// ---------- 限流：长时间没有 429 时按时间回升一半 ----------
test('限流：撞 429 后，超过 60 秒没有新的 429，成功一次就回升一半上限', async () => {
  const L = require('../chat/provider-limiter');
  const model = 'fix-test-recover-' + Date.now();
  const realNow = Date.now;
  let clock = realNow.call(Date);
  Date.now = () => clock;
  try {
    const e429 = Object.assign(new Error('rate limited'), { response: { status: 429 } });
    await L.run('scnet', async () => { throw e429; }, { model }).catch(() => {});
    const st = L._state('scnet', model);
    const lowered = st.cur;
    assert.ok(lowered < 24, '429 后上限应当下降，实际 ' + lowered);
    // 60 秒内成功：不回升（还没到时间）
    await L.run('scnet', async () => 'ok', { model });
    assert.equal(L._state('scnet', model).cur, lowered);
    // 超过 60 秒后成功一次：回升一半剩余空间
    clock += 61 * 1000;
    await L.run('scnet', async () => 'ok', { model });
    const after = L._state('scnet', model).cur;
    assert.ok(after > lowered, '应当回升，实际 ' + lowered + ' → ' + after);
  } finally {
    Date.now = realNow;
  }
});
