'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let A = null;
try { A = require('../aegnt/aegnt-agent'); } catch (_) { /* 缺少 axios 等依赖时跳过（和其他 agent 测试一样） */ }
const maybe = A ? test : test.skip;

maybe('judge3d：有验收清单时，清单逐项写进给视觉模型的提示；没有清单时提示里没有这一段', async () => {
  const shots = { front: 'data:image/png;base64,A', side: 'data:image/png;base64,B', oblique: 'data:image/png;base64,C' };
  let seen = null;
  const ask = async (msgs) => { seen = msgs; return { text: '{"pass": false, "problems": ["正面格栅：只有 3 层横条，参考是 4 层"]}', key: 'fake' }; };
  const withList = await A.judge3d({}, { title: '牵引车', category: '', checklist: ['正面：格栅为四层横向网孔', '大灯：两侧长条形'] }, '做一个牵引车', shots, ask);
  const textOf = (m) => m[1].content.find((c) => c.type === 'text').text;
  assert.match(textOf(seen), /逐项核对/);
  assert.match(textOf(seen), /1\. 正面：格栅为四层横向网孔/);
  assert.equal(withList.checked, true);
  assert.equal(withList.pass, false);
  assert.match(withList.problems[0], /正面格栅/);

  await A.judge3d({}, { title: '牵引车', category: '' }, '做一个牵引车', shots, ask);
  assert.ok(!/逐项核对/.test(textOf(seen)));
});
