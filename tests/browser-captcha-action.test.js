'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const browser = require('../aegnt/aegnt-browser');

test('browser action rejects CAPTCHA auto-solver aliases', async () => {
  for (const type of ['solve_slider', 'slide_captcha', 'solve_slide', 'solve_captcha']) {
    await assert.rejects(
      browser._doAction({}, { type }, [], [], async () => {}, true),
      /已禁用自动识别、拖动或提交人机验证码/
    );
  }
});
