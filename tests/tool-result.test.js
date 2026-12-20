'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isExplicitFailure, parseStructuredResult } = require('../core/tool-result');

test('detects object and JSON string failures across every tool', () => {
  assert.equal(isExplicitFailure({ ok: false, error: 'no' }), true);
  assert.equal(isExplicitFailure('{"ok":false,"error":"no"}'), true);
  assert.equal(isExplicitFailure('{"success":false}'), true);
  assert.equal(isExplicitFailure('{"ok":true,"running":true,"completed":false}'), false);
});

test('does not interpret normal text or malformed JSON as a failed tool result', () => {
  assert.equal(isExplicitFailure('not JSON'), false);
  assert.equal(isExplicitFailure('{bad'), false);
  assert.equal(parseStructuredResult('hello'), null);
});
