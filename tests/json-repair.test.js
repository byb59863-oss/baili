'use strict';
// 模型输出的坏 JSON：规划清单要能救回来（通用修复，不针对某个任务）
const test = require('node:test');
const assert = require('node:assert');
const PB = require('../aegnt/parallel-build');
const JR = require('../aegnt/json-repair');

const part = (id, brief) => '{"id":"' + id + '","name":"部件' + id + '","kind":"part","tier":"minor","brief":' + brief + '}';
const doc = (parts, head) => '{"units":"cm","dims":{"cabW":255},' + (head || '') + '"parts":[' + parts.join(',') + ']}';
const three = (b) => [part('a', b), part('b', '"x"'), part('c', '"y"')];
const ids = (t) => { const p = PB.parsePlan(t); return p ? p.parts.map((x) => x.id).join(',') : null; };

const cases = {
  '正常': doc(three('"ok"')),
  '尾逗号': doc(three('"ok"')).replace('"y"}', '"y"},'),
  '行首注释': '{\n// 说明\n"units":"cm","dims":{},"parts":[' + three('"ok"').join(',') + ']}',
  '行尾注释': '{"units":"cm", // 单位\n"dims":{},"parts":[' + three('"ok"').join(',') + ']}',
  '块注释': '{"units":"cm", /* 说明 */ "dims":{},"parts":[' + three('"ok"').join(',') + ']}',
  'brief 里有英文双引号': doc(three('"格栅用"银色"横条，宽255"')),
  'brief 里有真实换行': doc(three('"第一行\n第二行"')),
  '数字带单位': doc(three('"ok"')).replace('"cabW":255', '"cabW":255cm'),
  '算式': doc(three('"ok"')).replace('"cabW":255', '"cabW":255*0.5'),
  '中文引号': doc(three('“ok”')),
  '单引号': doc(three("'ok'")),
  '没加引号的 key': '{units:"cm",dims:{cabW:255},parts:[' + three('"ok"').join(',') + ']}',
  '缺逗号': doc(three('"ok"')).replace('},{"id":"b"', '}{"id":"b"'),
  '数组里夹文字': doc(three('"ok"')).replace('"y"}]', '"y"},\n// ...其余部件省略\n]'),
  '前后有废话和围栏': '好的，规划如下：\n```json\n' + doc(three('"ok"')) + '\n```\n以上。',
  '顶层是数组': '[' + three('"ok"').join(',') + ']',
  'parts 换了键名': doc(three('"ok"')).replace('"parts"', '"assemblies"'),
  '中文键名': doc(three('"ok"')).replace('"parts"', '"部件"'),
};
for (const [name, text] of Object.entries(cases)) {
  test('规划 JSON 修复：' + name, () => { assert.strictEqual(ids(text), 'a,b,c'); });
}

test('规划 JSON 修复：被截断的输出，每个截断位置都能救回已完整的部件', () => {
  const full = doc(three('"ok"'));
  for (let cut = 1; cut < full.length - 70; cut++) {
    const o = JR.repairJson(full.slice(0, -cut));
    assert.ok(o, '截断 ' + cut + ' 个字符后没救回来');
  }
  assert.strictEqual(ids(full.slice(0, -4)), 'a,b,c');
});

test('规划 JSON 修复：多种坏法叠在一起（接近真实的车头规划）', () => {
  const t = '```json\n{\n  "units": "cm", // 单位\n  "axes": "车长沿 Z，车头朝 +Z",\n  "dims": {"cabW": 255, "cabH": 350cm,},\n'
    + '  "palette": {"white": "#f2f2f2"},\n  "parts": [\n'
    + '    {"id": "cab", "name": "驾驶室", "kind": "assembly", "tier": "hero", "estParts": 40, "brief": "侧脸轮廓挤出，前脸"微倾"，\n车顶前高后低，白色车漆",},\n'
    + '    {"id": "wheels", "name": "轮组", "kind": "assembly", "tier": "major", "dynamic": true, "brief": "6 条轮胎，轴头盖为"红色""},\n'
    + '    {"id": "chassis", "name": "底盘", "kind": "assembly", "tier": "major", "brief": "两根大梁，间距 90cm"}\n'
    + '  ],\n}\n```';
  const p = PB.parsePlan(t);
  assert.ok(p);
  assert.deepStrictEqual(p.parts.map((x) => x.id), ['cab', 'wheels', 'chassis']);
  assert.strictEqual(p.dims.cabH, 350);
  assert.ok(/微倾/.test(p.parts[0].brief));
  assert.strictEqual(p.parts[1].dynamic, true);
});

test('规划 JSON 修复：修不了的返回 null，不抛异常；部件太少仍然拒绝', () => {
  assert.strictEqual(PB.parsePlan('完全没有 JSON'), null);
  assert.strictEqual(PB.parsePlan(''), null);
  assert.strictEqual(PB.parsePlan(doc([part('a', '"x"')])), null);
});

test('诊断信息：能说出真正的原因', () => {
  assert.match(PB.diagnosePlan(''), /为空/);
  assert.match(PB.diagnosePlan('{"units":"cm","foo":1}'), /找不到部件数组/);
  assert.match(PB.diagnosePlan(doc([part('a', '"x"')])), /少于/);
});

test('子总成展开也走通用修复', () => {
  const parent = { id: 'cab', name: '驾驶室' };
  const t = '{"parts":[{"id":"door","name":"门","brief":"门板上有"把手"，带密封条"},{"id":"glass","name":"玻璃","brief":"ok"}]}';
  const r = PB.parseSubPlan(t, parent);
  assert.ok(r);
  assert.deepStrictEqual(r.parts.map((x) => x.id), ['cab_door', 'cab_glass']);
});
