// 发送账本：复现 2026-10-30 执行日志里「同一条评论回复两次」的场景
const Module = require('module'); const orig = Module._load;
const stub = new Proxy(function () {}, { get: (t, k) => (k === '__esModule' ? false : stub), apply: () => stub, construct: () => stub });
Module._load = function (req) { try { return orig.apply(this, arguments); } catch (e) { if (e.code === 'MODULE_NOT_FOUND' && !req.startsWith('.')) return stub; throw e; } };
const assert = require('assert');
const BR = require('../aegnt/aegnt-browser');
const S = BR._send;
const T = { ph: '回复 走路带风', ctx: '走路带风 评论了你的笔记3小时前 需要扫码就弄不起来了', cls: 'comment-input', multi: true };
const OTHER = { ph: '回复 今天吃什么', ctx: '今天吃什么 评论了你的笔记 我扫码了毫无反应是啥意思啊', cls: 'comment-input', multi: true };
// 2026-10-30 19:30 那次日志：笔记详情页整页共用一个输入框 p#content-textarea，没有提示语
const SHARED = { ph: '', ctx: '共 7 条评论 一只JO 真的吗 我要扫码', cls: 'content-input content-textarea', multi: true };
const run = (fn) => S.SEND_ALS.run({ owner: 'test-' + Math.random() }, fn);

run(() => {
  // 第 10 步：输入 + 点发送 → 记账
  S.sendGuard({}, T); S.sendMarkTyped({}, T, 'ai回复：第一条');
  const note = S.sendMarkClicked('div.comment-wrapper.action-comment > button.submit', 'u', false);
  assert(/已记账/.test(note), '点发送要记账');
  // 第 11 步：同一目标再输入 → 必须被拦
  assert.throws(() => S.sendGuard({}, T), /已拦截重复发送/);
  // 没离开页面时 force_resend 不管用
  assert.throws(() => S.sendGuard({ force_resend: true }, T), /已拦截重复发送/);
  // 另一条评论不受影响
  S.sendGuard({}, OTHER);
  // 去详情页核实后，force_resend 才放行
  S.sendMarkNav();
  S.sendGuard({ force_resend: true }, T);
  assert.throws(() => S.sendGuard({}, T), /已拦截重复发送/);   // 不带 force 仍拦
});
run(() => {   // 登录框 / 搜索框不是评论框：不记账、不拦
  const login = { ph: '手机号', ctx: '登录 手机号 验证码', cls: 'login-input', multi: false };
  S.sendMarkTyped({}, login, '13800000000');
  assert.strictEqual(S.sendMarkClicked('button.submit 登录', 'u', false), '');
  S.sendGuard({}, login);
});
run(() => {   // 输入了但点的是「取消」：不记账
  S.sendMarkTyped({}, T, 'x');
  assert.strictEqual(S.sendMarkClicked('action-cancel 取消', 'u', false), '');
});
run(() => {   // 回车发送
  S.sendMarkTyped({}, OTHER, 'y');
  assert(/已记账/.test(S.sendMarkClicked('', 'u', true)));
  assert.throws(() => S.sendGuard({}, OTHER), /已拦截重复发送/);
});
// 账本按账号保存：换一轮 / 点重试（同账号）仍然拦
const ow = 'same-owner';
S.SEND_ALS.run({ owner: ow }, () => { S.sendMarkTyped({}, T, 'a'); S.sendMarkClicked('button.submit', 'u', false); });
S.SEND_ALS.run({ owner: ow }, () => assert.throws(() => S.sendGuard({}, T), /已拦截重复发送/));
assert(/走路带风/.test(BR.sentLedgerSection(ow)));
assert.strictEqual(BR.sentLedgerSection('nobody'), '');
// 共用输入框（目标认不准）：发过一次后，再往里输入绝不能被拦——只给提示，让模型自己判断是不是回复另一个人
run(() => {
  S.sendGuard({}, SHARED); S.sendMarkTyped({}, SHARED, "'ai回复' 第一条");
  assert(/已记账/.test(S.sendMarkClicked('发送', 'u', false)));
  let note = '';
  assert.doesNotThrow(() => { note = S.sendGuard({}, SHARED); });
  assert(/共用的输入框/.test(note), '应只提示、不拦截');
});
console.log('send-ledger: all passed');
process.exit(0);
