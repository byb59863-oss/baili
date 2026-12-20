// [P8] 失败守卫测试
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createFailGuard, errClass } = require('../chat/fail-guard');

describe('errClass', () => {
  test('HTTP 状态码归为一类，不管网址不同', () => {
    assert.equal(errClass('工具执行失败： HTTP 404'), 'HTTP 404');
    assert.equal(errClass('https://a.com/x.jpg 工具执行失败：HTTP 404'), 'HTTP 404');
  });
  test('browser 的 actionLog 里取出失败的动作和原因', () => {
    const obs = '{"ok":false,"actionLog":["1. ✗ upload：没有找到可上传的文件（source=generated）"]}';
    assert.equal(errClass(obs), 'upload:没有找到可上传的文件');
  });
  test('超时 / 找不到 等常见原因', () => {
    assert.equal(errClass('请求 timeout 了'), 'timeout');
    assert.match(errClass('没有找到这个文件'), /没有找到/);
  });
  test('兜底：把网址和数字抹掉再截断', () => {
    assert.equal(errClass('abc https://x.y/z 123 def'), 'abc URL # def');
    assert.equal(errClass(''), 'unknown');
  });
});

describe('createFailGuard', () => {
  test('同一类第 1 次不提醒，第 2 次软提醒，第 3 次起硬提醒', () => {
    const g = createFailGuard();
    assert.equal(g.record('analyze_url', '工具执行失败：HTTP 404'), '');
    const soft = g.record('analyze_url', '工具执行失败：HTTP 404');
    assert.match(soft, /失败 2 次/);
    assert.match(soft, /不要再用同样的方式重试/);
    assert.match(soft, /编造网址/);
    const hard = g.record('analyze_url', '工具执行失败：HTTP 404');
    assert.match(hard, /失败 3 次/);
    assert.match(hard, /不要再调用它/);
  });

  test('不同网址的 404 算同一类（这正是「编网址」的场景）', () => {
    const g = createFailGuard();
    g.record('analyze_url', 'https://baili.bond/screenshots/screenshot-1.jpg 工具执行失败：HTTP 404');
    const n = g.record('analyze_url', 'https://baili.bond/screenshot-1.jpg 工具执行失败：HTTP 404');
    assert.match(n, /HTTP 404/);
  });

  test('不同工具、不同原因互不影响', () => {
    const g = createFailGuard();
    assert.equal(g.record('analyze_url', 'HTTP 404'), '');
    assert.equal(g.record('browser', '{"ok":false,"actionLog":["1. ✗ upload：没有找到可上传的文件"]}'), '');
    assert.equal(g.record('analyze_url', 'HTTP 500'), '');
  });

  test('同一工具原因各不相同、累计失败 4 次时提醒一次', () => {
    const g = createFailGuard();
    assert.equal(g.record('browser', '{"ok":false,"actionLog":["1. ✗ click：元素 A 不存在"]}'), '');
    assert.equal(g.record('browser', 'timeout'), '');
    assert.equal(g.record('browser', '{"ok":false,"actionLog":["1. ✗ type：输入框被遮住"]}'), '');
    const n = g.record('browser', 'HTTP 502');
    assert.match(n, /失败 4 次/);
  });

  test('每轮一个实例，计数互不串', () => {
    const a = createFailGuard(); const b = createFailGuard();
    a.record('t', 'HTTP 404'); a.record('t', 'HTTP 404');
    assert.equal(b.record('t', 'HTTP 404'), '');
  });
});
