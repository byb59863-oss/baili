'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../aegnt/html-edit-helpers');

const SRC = [
  '<script>',
  '  const dx = 1, dz = 2;',
  '  let px = dx * rr * 1.32;',
  '  let pz = dz * rr;',
  '  function shade(a) {',
  '    return a * 2;',
  '  }',
  '  shade(1); shade(2);',
  '</script>',
].join('\n');

test('精确唯一匹配：直接替换', () => {
  const r = H.applyEdits(SRC, [{ old_str: 'let pz = dz * rr;', new_str: 'let pz = dz * rr * 2;' }]);
  assert.equal(r.applied, 1); assert.equal(r.fails.length, 0); assert.equal(r.fuzzy, 0);
  assert.ok(r.html.includes('dz * rr * 2'));
});

test('只有空白不同：自动容错并唯一替换', () => {
  const r = H.applyEdits(SRC, [{ old_str: 'let   px =\n dx * rr *   1.32;', new_str: 'let px = dx * rr * 1.5;' }]);
  assert.equal(r.applied, 1); assert.equal(r.fuzzy, 1); assert.equal(r.fails.length, 0);
  assert.ok(r.html.includes('dx * rr * 1.5'));
  assert.ok(!r.html.includes('1.32'));
});

test('找不到：失败说明里带最接近的页面片段（带行号）', () => {
  const r = H.applyEdits(SRC, [{ old_str: 'let px = dx * rr * 9.99; // 凭记忆写错了', new_str: 'x' }]);
  assert.equal(r.applied, 0);
  assert.equal(r.fails.length, 1);
  assert.match(r.fails[0], /最接近的片段/);
  assert.match(r.fails[0], /L3: .*let px = dx \* rr \* 1\.32;/);
});

test('完全无关：提示先用 view，不给错误片段', () => {
  const r = H.applyEdits(SRC, [{ old_str: 'completelyUnrelatedThing()', new_str: 'x' }]);
  assert.match(r.fails[0], /view/);
});

test('不唯一：报出现次数和第一处行号', () => {
  const r = H.applyEdits(SRC, [{ old_str: 'shade(', new_str: 'x(' }]);
  assert.equal(r.applied, 0);
  assert.match(r.fails[0], /出现了 3 次/);
  assert.match(r.fails[0], /第 5 行/);
});

test('部分成功：成功的保留，失败的逐条说明', () => {
  const r = H.applyEdits(SRC, [
    { old_str: 'return a * 2;', new_str: 'return a * 3;' },
    { old_str: '这段不存在的内容 abcdefgh', new_str: 'y' },
  ]);
  assert.equal(r.applied, 1); assert.equal(r.fails.length, 1);
  assert.match(r.fails[0], /^第 2 处/);
  assert.ok(r.html.includes('a * 3'));
});

test('空 old_str、特殊正则字符都不会炸', () => {
  const r = H.applyEdits('a.b(c) [d]+e', [{ old_str: '', new_str: 'x' }, { old_str: 'a.b(c)\n   [d]+e', new_str: 'ok' }]);
  assert.equal(r.fails.length, 1);
  assert.equal(r.html, 'ok');
});

test('viewSource：按关键词看，带行号和上下文', () => {
  const r = H.viewSource(SRC, { grep: 'function shade', context: 1 });
  assert.match(r.text, /L5: .*function shade/);
  assert.match(r.text, /L4:/); assert.match(r.text, /L6:/);
  assert.equal(r.total_lines, 9);
});

test('viewSource：按行号区间；超界自动收敛；没命中有提示', () => {
  const r = H.viewSource(SRC, { from: 2, to: 3 });
  assert.match(r.text, /L2:/); assert.match(r.text, /L3:/); assert.ok(!/L4:/.test(r.text));
  const r2 = H.viewSource(SRC, { from: 8, to: 999 });
  assert.match(r2.text, /L9:/);
  const r3 = H.viewSource(SRC, { grep: 'nope-nope' });
  assert.match(r3.text, /没有包含/);
});

test('viewSource：起始行超过文件末尾时给出范围提示，不返回空白成功结果', () => {
  const r = H.viewSource('line one\nline two\n', { from: 2560, to: 2594 });
  assert.equal(r.ok, true);
  assert.equal(r.total_lines, 3);
  assert.match(r.text, /超出页面总行数 3/);
});

test('viewSource：输出有上限，不会把整份源码灌回去', () => {
  const big = Array.from({ length: 4000 }, (_, i) => 'const v' + i + ' = ' + i + '; // ' + 'x'.repeat(60)).join('\n');
  const r = H.viewSource(big, { from: 1, to: 4000 });
  assert.ok(r.text.length < 13000);
});
