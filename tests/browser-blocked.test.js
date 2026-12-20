// aegnt-browser 被拦页面分类（classifyBlocked）单元测试
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyBlocked } = require('../aegnt/aegnt-browser');

describe('classifyBlocked 风控拦截识别', () => {
  test('Google 不安全浏览器', () => {
    const r = classifyBlocked(200, '登录', '此浏览器或应用可能不安全，请尝试使用其他浏览器');
    assert.equal(r.kind, 'google_unsafe_browser');
    assert.ok(r.hint.includes('不要再点'));
  });
  test('X 的 403 拒绝页', () => {
    const r = classifyBlocked(403, 'x.com', "Access to x.com was denied You don't have authorization to view this page. HTTP ERROR 403");
    assert.equal(r.kind, 'http_403');
  });
  test('Cloudflare / 人机验证页', () => {
    assert.equal(classifyBlocked(403, 'Just a moment...', '').kind, 'bot_check');
    assert.equal(classifyBlocked(200, 'Reddit - Prove your humanity', 'Prove your humanity').kind, 'bot_check');
    assert.equal(classifyBlocked(200, '验证码中间页', '').kind, 'bot_check');
  });
  test('限流', () => {
    assert.equal(classifyBlocked(429, '', 'Too Many Requests').kind, 'rate_limited');
  });
  test('正常页面不误报', () => {
    assert.equal(classifyBlocked(200, 'X。尽是新鲜事 / X', '正发生. 使用手机号继续 继续使用 Google'), null);
    assert.equal(classifyBlocked(200, 'GitHub', 'Skip to content Navigation Menu'), null);
    assert.equal(classifyBlocked(404, 'Not Found', '这个页面不存在，' + 'x'.repeat(400)), null);
  });
});

test('Google OAuth 400 拒绝页也被识别', () => {
  const r = classifyBlocked(400, 'Google', '400. 出现了错误。服务器无法处理该请求，因为其格式不正确。请勿重新提交该请求。');
  assert.equal(r && r.kind, 'google_unsafe_browser');
});
