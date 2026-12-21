'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../aegnt/browser-retry-policy');

test('retries transient failures for ordinary, reversible browser actions', () => {
  assert.equal(P.isRetryableBrowserAction({ type: 'click', text: '搜索' }, new Error('waiting for selector timed out')), true);
  assert.equal(P.isRetryableBrowserAction({ type: 'type', selector: '#search', text: '汉服' }, new Error('Execution context was destroyed')), true);
  assert.equal(P.isRetryableBrowserAction({ type: 'elements' }, new Error('Protocol error: timed out')), true);
  assert.equal(P.isRetryableBrowserAction({ type: 'scroll', to: 'bottom' }, new Error('Timeout')), true);
  assert.equal(P.isRetryableBrowserAction({ type: 'scroll', dy: 500 }, new Error('Timeout')), false);
});

test('never retries CAPTCHA, authentication or one-way/high-impact actions', () => {
  assert.equal(P.isRetryableBrowserAction({ type: 'click', text: '提交订单' }, new Error('waiting for selector timed out')), false);
  assert.equal(P.isRetryableBrowserAction({ type: 'click', selector: '#pay' }, new Error('waiting for selector timed out')), false);
  assert.equal(P.isRetryableBrowserAction({ type: 'tap', x: 20, y: 30 }, new Error('Timeout')), false);
  assert.equal(P.isRetryableBrowserAction({ type: 'sms_code' }, new Error('Timeout')), false);
  assert.equal(P.isRetryableBrowserAction({ type: 'click', text: '下一步' }, new Error('人机验证 CAPTCHA')), false);
});

test('does not repeat append-only typing and caps attempts at five', () => {
  assert.equal(P.isRetryableBrowserAction({ type: 'type', selector: '#q', text: 'x', clear: false }, new Error('Timeout')), false);
  assert.equal(P.MAX_ATTEMPTS, 5);
  assert.equal(P.retryDelay(2), 300);
  assert.equal(P.retryDelay(5), 2000);
});
