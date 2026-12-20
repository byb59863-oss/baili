'use strict';
const test = require('node:test');
const assert = require('node:assert');
const log = require('../core/logger');
const swallow = require('../core/swallow');

function capture(fn) {
  const calls = [];
  const orig = {};
  for (const lv of ['debug', 'info', 'warn', 'error']) { orig[lv] = log[lv]; log[lv] = (m) => calls.push([lv, String(m)]); }
  try { fn(); } finally { for (const lv of Object.keys(orig)) log[lv] = orig[lv]; }
  return calls;
}
const err = (code, msg) => Object.assign(new Error(msg || 'boom'), { code });

test('swallow：ENOENT 视为预期，只记 debug', () => {
  swallow._reset();
  const c = capture(() => swallow('t.unlink', err('ENOENT')));
  assert.deepStrictEqual(c.map((x) => x[0]), ['debug']);
});

test('swallow：意外错误默认 warn，level:error 记 error，且带 tag 和错误码', () => {
  swallow._reset();
  const c = capture(() => { swallow('t.a', err('EACCES', 'denied')); swallow('t.b', err('EIO'), { level: 'error' }); });
  assert.strictEqual(c[0][0], 'warn');
  assert.match(c[0][1], /t\.a EACCES: denied/);
  assert.strictEqual(c[1][0], 'error');
});

test('swallow：自定义 expect（建索引「已存在」不当错误，其它 DB 错误照记）', () => {
  swallow._reset();
  const o = { expect: ['ER_DUP_KEYNAME'], level: 'error' };
  const c = capture(() => { swallow('ddl', err('ER_DUP_KEYNAME'), o); swallow('ddl', err('ECONNREFUSED'), o); });
  assert.deepStrictEqual(c.map((x) => x[0]), ['debug', 'error']);
});

test('swallow：同一位置 60 秒内去重', () => {
  swallow._reset();
  const c = capture(() => { for (let i = 0; i < 50; i++) swallow('loop', err('EIO')); });
  assert.strictEqual(c.length, 1);
});

test('swallow：任何入参都不会抛，也不会输出整段堆栈', () => {
  swallow._reset();
  const c = capture(() => {
    swallow('x', null); swallow('x', undefined); swallow('x', 'str'); swallow('x', { code: 5 });
    swallow('s', Object.assign(new Error('secret-in-stack'), { stack: 'STACKLINE at /a/b.js' }));
  });
  assert.ok(c.every((x) => !/STACKLINE/.test(x[1])));
});
