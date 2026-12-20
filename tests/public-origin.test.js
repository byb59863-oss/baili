'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../core/public-origin');

test('public preview origin prefers explicit PREVIEW_ORIGIN', () => {
  assert.equal(P.resolvePublicOrigin('https://preview.example/path/', 'https://site.example', 3000), 'https://preview.example');
});
test('public preview origin falls back to SITE_URL instead of container localhost', () => {
  assert.equal(P.resolvePublicOrigin('', 'https://baili.bond/', 3000), 'https://baili.bond');
});
test('invalid or credential-bearing URL is rejected', () => {
  assert.equal(P.normalizeOrigin('javascript:alert(1)'), '');
  assert.equal(P.normalizeOrigin('https://user:pass@example.com'), '');
});
test('local fallback is retained for development', () => {
  assert.equal(P.resolvePublicOrigin('', '', 4321), 'http://127.0.0.1:4321');
});
