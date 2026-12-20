'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const PB = require('../aegnt/parallel-build');

const PLAN_JSON = JSON.stringify({
  units: '米', axes: 'X 长度，Y 向上，Z 宽度',
  shared: '白色车漆 #f4f4f4',
  parts: [
    { id: 'chassis', name: '底盘', brief: '两根纵梁 长 6.4m' },
    { id: 'Cab', name: '驾驶室', brief: '宽 2.495m' },
    { id: 'chassis', name: '重复 id', brief: '应被改名' },
    { id: '3wheel', name: '轮组', brief: '双胎' },
  ],
});

test('parsePlan：解析 JSON、清洗 id、去重、拒绝过少部件', () => {
  const p = PB.parsePlan('好的，清单如下：```json\n' + PLAN_JSON + '\n```');
  assert.ok(p);
  assert.deepEqual(p.parts.map((x) => x.id), ['chassis', 'cab', 'chassis_2', 'p_3wheel']);
  assert.equal(p.units, '米');
  assert.equal(PB.parsePlan('{"parts":[{"id":"a"},{"id":"b"}]}'), null, '少于 3 个部件应返回 null');
  assert.equal(PB.parsePlan('不是 json'), null);
  assert.equal(PB.parsePlan('{"parts":"oops"}'), null);
});

test('parsePlan：部件数量默认不设上限（MAX_PARTS=0）；设了 AEGNT_MAX_PARTS 才截断', () => {
  const parts = Array.from({ length: 30 }, (_, i) => ({ id: 'x' + i, name: 'n' + i, brief: 'b' }));
  assert.equal(PB.MAX_PARTS, 0);
  assert.equal(PB.parsePlan(JSON.stringify({ parts })).parts.length, 30);
});

test('extractPartCode：剥离围栏与赋值前缀，拒绝非函数输出', () => {
  const a = PB.extractPartCode('```js\nconst part = function(THREE, scene){ scene.add(new THREE.Group()); };\n```');
  assert.equal(a.ok, true);
  assert.match(a.code, /^function\(THREE, scene\)/);
  assert.equal(PB.extractPartCode('<script>x</script>').ok, false);
});

test('compileCheck：语法错误被拦下，正确代码通过，且不执行代码', () => {
  assert.equal(PB.compileCheck('function(){ return 1; }').ok, true);
  const bad = PB.compileCheck('function(){ return ; ; ( }');
  assert.equal(bad.ok, false);
  // 只编译不执行：含副作用的代码不应被运行
  globalThis.__pbSideEffect = 0;
  PB.compileCheck('function(){ globalThis.__pbSideEffect = 1; }');
  assert.equal(globalThis.__pbSideEffect, 0);
});

test('runPool：并发上限生效、结果保持顺序、单项失败不影响其他项', async () => {
  let running = 0, peak = 0;
  const items = [1, 2, 3, 4, 5, 6];
  const out = await PB.runPool(items, 2, async (x) => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    if (x === 3) throw new Error('boom');
    return x * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(out.map((r) => r.ok), [true, true, false, true, true, true]);
  assert.equal(out[0].value, 10);
  assert.equal(out[5].value, 60);
  assert.match(out[2].error, /boom/);
});

test('assemble：没有标记返回 null；标记被替换且 $& 不会被误解析', () => {
  assert.equal(PB.assemble('<html></html>', []), null);
  const shell = '<script>var scene = {};\n' + PB.PART_MARK + '\nrender();</script>';
  const html = PB.assemble(shell, [{ id: 'a', name: '甲', code: 'function(THREE,scene){ /* $& $1 */ }' }]);
  assert.ok(html.includes('$& $1'), '部件代码里的 $ 符号必须原样保留');
  assert.ok(!html.includes(PB.PART_MARK));
  assert.ok(html.indexOf('part: a') < html.indexOf('render();'));
});

test('拼装后的页面在 vm 里运行：一个部件抛错，其余部件和渲染照常', () => {
  const shell = '<script>var scene = { children: [], add(o){ this.children.push(o); } };\n'
    + PB.PART_MARK + '\nthis.rendered = scene.children.length;</script>';
  const code = (name, body) => 'function(THREE, scene, K){ ' + body + ' scene.add({ name: "' + name + '" }); }';
  const html = PB.assemble(shell, [
    { id: 'ok1', name: 'A', code: code('A', '') },
    { id: 'bad', name: 'B', code: code('B', 'throw new Error("坏部件");') },
    { id: 'ok2', name: 'C', code: code('C', '') },
  ]);
  const body = html.replace(/^<script>|<\/script>$/g, '');
  const ctx = { THREE: {}, console: { error() {} } };
  ctx.window = ctx;   // 浏览器里 window 就是全局对象
  vm.createContext(ctx);
  vm.runInContext(body, ctx);
  assert.equal(ctx.rendered, 2, '坏部件之后的部件也要加上，渲染必须执行');
  assert.equal(ctx.__partErrors.length, 1);
  assert.equal(ctx.__partErrors[0].id, 'bad');
  assert.match(ctx.__partErrors[0].msg, /坏部件/);
});

test('describePlan：包含单位、共用约定与每个部件的 id', () => {
  const p = PB.parsePlan(PLAN_JSON);
  const t = PB.describePlan(p);
  assert.match(t, /单位：米/);
  assert.match(t, /共用约定：白色车漆/);
  assert.match(t, /\[cab\] 驾驶室/);
});

// 回归：模型常在函数前写一行注释或一句说明，以前会把整个部件判为失败（驾驶室与山口场景因此被跳过）
test('extractPartCode：开头有注释或说明文字时仍能提取函数表达式', () => {
  const body = 'function(THREE, scene, K) { scene.add(new THREE.Group()); }';
  for (const text of [
    '// 驾驶室部件\n' + body,
    '/* part: cab */\n' + body,
    '好的，下面是驾驶室部件：\n' + body,
    '// 注释\n/* 另一行 */\nconst __p = ' + body + ';',
  ]) {
    const r = PB.extractPartCode(text);
    assert.equal(r.ok, true, '应能提取：' + text.slice(0, 30));
    assert.ok(r.code.startsWith('function(THREE'), '提取结果应以 function(THREE 开头');
    assert.equal(PB.compileCheck(r.code).ok, true);
  }
});

test('extractPartCode：确实没有函数表达式时仍然拒绝', () => {
  const r = PB.extractPartCode('这里只有说明，没有代码');
  assert.equal(r.ok, false);
  assert.match(r.error, /函数表达式/);
});

test('dims 尺寸表：解析、过滤非法项、写进部件说明，并在拼装时注入 window.__DIM', () => {
  const plan = PB.parsePlan(JSON.stringify({
    dims: { rimR: 0.2667, tireOuterR: 0.363, 'bad name': 1, nan: 'x', big: 12.5 },
    parts: [{ id: 'a', name: 'A', brief: 'a' }, { id: 'b', name: 'B', brief: 'b' }, { id: 'c', name: 'C', brief: 'c' }],
  }));
  assert.deepEqual(plan.dims, { rimR: 0.2667, tireOuterR: 0.363, big: 12.5 });
  const text = PB.describePlan(plan);
  assert.match(text, /尺寸表 D/);
  assert.match(text, /rimR=0\.2667/);
  const html = PB.assemble('<script>\n' + PB.PART_MARK + '\n</script>', [{ id: 'a', name: 'A', code: 'function(THREE,scene,K,D){}' }], plan.dims);
  assert.match(html, /window\.__DIM = \{"rimR":0\.2667/);
  assert.match(html, /window\.KIT \|\| \{\}, window\.__DIM \|\| \{\}, window\.__C \|\| \{\}, window\.__M \|\| \{\}\)/);   // v31：部件第 5、6 个参数 C（色板）、M（挂接点）
  assert.equal(PB.parsePlan(JSON.stringify({ parts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })).dims && Object.keys(PB.parsePlan(JSON.stringify({ parts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })).dims).length, 0);
});
