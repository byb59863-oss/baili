'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { _shouldCaptureScreenshot: shouldCapture } = require('../aegnt/aegnt-browser');

test('captures an automatic screenshot only for an interaction or an explicit need', () => {
  assert.equal(shouldCapture({}), false);
  assert.equal(shouldCapture({ interacted: true }), true);
  assert.equal(shouldCapture({ requested: true }), true);
  assert.equal(shouldCapture({ failed: true }), true);
  assert.equal(shouldCapture({ challenge: true }), true);
});

test('pure form filling stays screenshot-free unless requested or failed', () => {
  assert.equal(shouldCapture({ pureFill: true, interacted: true }), false);
  assert.equal(shouldCapture({ pureFill: true, requested: true }), true);
  assert.equal(shouldCapture({ pureFill: true, failed: true }), true);
});
