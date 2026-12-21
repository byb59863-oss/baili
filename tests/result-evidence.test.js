'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { verifyResultClaim, evidenceFromActions } = require('../task/result-evidence');

test('任务 memo / action.out 的散文不能作为页面校验失败证据', () => {
  const actions = [{ tool: 'browser', ok: true, out: '页面校验失败，卡号无效；这只是工具返回摘要，不是 DOM 状态' }];
  const r = verifyResultClaim('卡号校验不过，页面拒绝了。', actions);
  assert.match(r.text, /卡号字段校验结果未确认/);
  assert.deepEqual(r.corrected, ['card-validation-claim-without-card-field-evidence']);
  assert.equal(r.evidence.validationFailed, false);
});

test('浏览器结构化 DOM 状态可证明页面显示校验错误', () => {
  const actions = [{ tool: 'browser', ok: true, meta: { pageState: { validationMessages: ['请输入有效卡号'], invalidFields: 1 } } }];
  const r = verifyResultClaim('页面校验没通过。', actions);
  assert.equal(r.text, '页面校验没通过。');
  assert.equal(r.evidence.validationFailed, true);
});

test('提交成功需要真实提交动作与页面成功状态同时存在', () => {
  const pageState = { successMessages: ['订单已创建'] };
  const noSubmit = [{ tool: 'browser', ok: true, meta: { pageState } }];
  assert.match(verifyResultClaim('订单已提交。', noSubmit).text, /是否已提交未确认/);
  const submitted = [{ tool: 'browser', ok: true, args: { actions: [{ type: 'click', text: '提交订单' }] }, meta: { pageState } }];
  assert.equal(verifyResultClaim('订单已提交。', submitted).corrected.length, 0);
});

test('账单地址无效不能证明卡号无效或支付被拒', () => {
  const actions = [{ tool: 'browser', ok: true, meta: { pageState: { invalidFields: 1, invalidFieldDetails: [{ name: 'billing_address', label: '账单地址' }] } } }];
  const card = verifyResultClaim('卡号其实已经校验不过两次了。', actions);
  assert.match(card.text, /卡号字段校验结果未确认/);
  assert.equal(card.evidence.validationFailed, true);
  assert.equal(card.evidence.cardFailure, false);
  const payment = verifyResultClaim('这张卡被银行拒绝了。', actions);
  assert.match(payment.text, /支付是否被拒绝未确认/);
  assert.equal(payment.evidence.paymentFailure, false);
});

test('只有卡号字段 DOM 错误能支持卡号校验结论，支付拒绝还需明确页面错误', () => {
  const cardField = [{ tool: 'browser', meta: { pageState: { invalidFields: 1, invalidFieldDetails: [{ name: 'cc-number', autocomplete: 'cc-number', label: 'Card number' }] } } }];
  assert.equal(verifyResultClaim('卡号校验不过。', cardField).corrected.length, 0);
  const rejected = [{ tool: 'browser', meta: { pageState: { validationMessages: ['Your card was declined by the bank'] } } }];
  assert.equal(verifyResultClaim('这张卡被银行拒绝了。', rejected).corrected.length, 0);
});

test('没有 pageState 时，任何历史文字都不升级为证据', () => {
  const actions = [
    { tool: 'browser', ok: true, out: '验证失败' },
    { tool: 'task_memo', ok: true, out: '页面校验没过' },
  ];
  assert.equal(evidenceFromActions(actions).hasPageState, false);
  assert.match(verifyResultClaim('校验不通过。', actions).text, /页面校验结果未确认/);
});
