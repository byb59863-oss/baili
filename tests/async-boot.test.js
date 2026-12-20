const test = require('node:test'), assert = require('node:assert');
const vm = require('vm'), fs = require('fs'), path = require('path');
const PB = require('../aegnt/parallel-build');
const shells = { 'hard-surface': fs.readFileSync(path.join(__dirname, 'fixtures', 'shell-hard-surface.html'), 'utf8') };   // 外壳骨架：测试夹具

test('所有外壳 boot 都是 async，并保留部件标记', () => {
  for (const [k, v] of Object.entries(shells)) {
    assert.ok(/KIT\.boot\(\s*async\s+function/.test(v), k);
    assert.ok(v.includes(PB.PART_MARK), k);
  }
});
test('部件多时拼装出的页面脚本语法正确（含 await）', () => {
  const parts = Array.from({ length: 12 }, (_, i) => ({ id: 'p' + i, name: 'p' + i, code: 'function(THREE, scene){ }' }));
  const html = PB.assemble(shells['hard-surface'], parts, {}, null);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const main = scripts[scripts.length - 1];
  assert.ok(main.includes('KIT.progress("正在生成模型 12/12")'));
  assert.doesNotThrow(() => new vm.Script(main));
});
test('部件少或非 async 外壳不插 await', () => {
  const parts = Array.from({ length: 12 }, (_, i) => ({ id: 'p' + i, name: 'p' + i, code: 'function(){}' }));
  const sync = shells['hard-surface'].replace('async function', 'function');
  assert.ok(!PB.assemble(sync, parts, {}, null).includes('KIT.progress'));
  assert.ok(!PB.assemble(shells['hard-surface'], parts.slice(0, 3), {}, null).includes('KIT.progress'));
});
