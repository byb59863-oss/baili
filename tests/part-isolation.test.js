const test = require('node:test'), assert = require('node:assert');
const vm = require('vm');
const PB = require('../aegnt/parallel-build');
const PP = require('../aegnt/part-patch');

test('IIFE 部件引用未定义 D：被拒绝（试跑）', () => {
  const r = PB.referenceCheck('(function(THREE, scene, K){ return D.x; })()');
  assert.equal(r.ok, false);
});
test('立即执行但不报错的部件：也被拒绝（不是函数）', () => {
  const r = PB.referenceCheck('(function(){ return 1; })()');
  assert.equal(r.ok, false);
  assert.match(r.error, /函数表达式/);
});
test('正常函数部件通过', () => {
  assert.equal(PB.referenceCheck('function(THREE, scene, K, D){ scene.add(new THREE.Group()); }').ok, true);
});
test('定义阶段出错只让该部件变空，其余部件照常', () => {
  const bad = PB.wrapPart({ id: 'bad', name: 'bad' }, '(function(){ return D.x; })()');
  const good = PB.wrapPart({ id: 'good', name: 'good' }, 'function(THREE, scene){ window.__ran = 1; }');
  const win = { THREE: { Group: function () { this.children = []; this.add = function () {}; } }, KIT: {} };
  win.window = win;
  vm.createContext(win);
  vm.runInContext('var scene = { add(){} }; ' + bad + '\n' + good, win);
  assert.equal(win.__ran, 1);
  assert.equal(win.__partErrors.length, 1);
  assert.equal(win.__partErrors[0].id, 'bad');
});
test('part-patch 能从新格式读回代码', () => {
  const code = 'function(THREE, scene){ scene.add(1); }';
  const html = '<script>\n' + PB.wrapPart({ id: 'p1', name: 'p1' }, code) + '\n</script>';
  const r = PP.extractPartCode(html, 'p1');
  assert.equal(r.found, true);
  assert.equal(r.code.trim(), code);
});
