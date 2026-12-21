'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectHumanVerification, mayOperateDuringHumanVerification } = require('../aegnt/captcha-guard');

test('detects image-selection challenge text used by click-order CAPTCHAs', () => {
  const r = detectHumanVerification({ text: '请在下图依次点击指定内容，然后点击确定。' });
  assert.equal(r && r.detected, true);
  assert.equal(r.source, 'visible_text');
});

test('detects common CAPTCHA widget identifiers', () => {
  const r = detectHumanVerification({ attributes: ['IFRAME title=geetest verification'] });
  assert.equal(r && r.detected, true);
  assert.equal(r.source, 'visible_widget');
});

test('does not treat an incidental CAPTCHA mention as a challenge', () => {
  assert.equal(detectHumanVerification({ text: 'This article compares CAPTCHA providers and their pricing.' }), null);
  assert.equal(detectHumanVerification({ text: 'Please complete the CAPTCHA challenge to continue.' }).detected, true);
});

test('does not mistake a normal SMS verification prompt for a CAPTCHA', () => {
  assert.equal(detectHumanVerification({ text: '请输入短信验证码，我们已发送 6 位数字到你的手机。' }), null);
});

test('allows observation and handoff but blocks automated interaction', () => {
  assert.equal(mayOperateDuringHumanVerification('screenshot'), true);
  assert.equal(mayOperateDuringHumanVerification('handoff'), true);
  assert.equal(mayOperateDuringHumanVerification('click'), false);
  assert.equal(mayOperateDuringHumanVerification('tap'), false);
  assert.equal(mayOperateDuringHumanVerification('eval'), false);
  assert.equal(mayOperateDuringHumanVerification('solve_slider'), false);
  assert.equal(mayOperateDuringHumanVerification('solve_captcha'), false);
});
