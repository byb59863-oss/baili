'use strict';
// 视觉验收与诚实结果（agent 级，依赖 axios；视觉模型用注入的假 ask，不调用真实模型）
const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../aegnt/aegnt-agent');

const spec = { title: '法棍', category: 'elongated', realSizeCm: [30, 6, 6], parts: [{ kind: 'tube', path: [[-2.5, 0, 0], [-1, 0.05, 0], [1, 0.05, 0], [2.5, 0, 0]], radius: [0.25, 0.5, 0.5, 0.25] }] };
const shots = { front: 'data:image/jpeg;base64,AAA', side: 'data:image/jpeg;base64,BBB', oblique: 'data:image/jpeg;base64,CCC' };

test('parseJudgeJson：能从带多余文字的回复里取出 JSON；格式不对返回 null', () => {
  assert.deepEqual(agent.parseJudgeJson('结论如下：{"pass": false, "problems": ["香蕉是直的"]} 谢谢'), { pass: false, problems: ['香蕉是直的'] });
  assert.equal(agent.parseJudgeJson('没有 JSON'), null);
  assert.equal(agent.parseJudgeJson('{"pass": "yes"}'), null, 'pass 必须是布尔值');
});

test('judge3d：没有截图 → 未判断（不算通过）', async () => {
  const r = await agent.judge3d({}, spec, '做一个法棍', null, async () => { throw new Error('不应被调用'); });
  assert.equal(r.checked, false);
});

test('judge3d：没有可看图的模型 → 未判断，理由写明', async () => {
  const r = await agent.judge3d({}, spec, '做一个法棍', shots, async () => null);
  assert.equal(r.checked, false);
  assert.match(r.reason, /没有配置可看图的模型/);
});

test('judge3d：模型判定不通过 → checked 且 pass=false，问题原样返回', async () => {
  const r = await agent.judge3d({}, spec, '做一个法棍', shots, async () => ({ text: '{"pass": false, "problems": ["法棍被画成扁饼"]}', key: 'm1' }));
  assert.equal(r.checked, true);
  assert.equal(r.pass, false);
  assert.deepEqual(r.problems, ['法棍被画成扁饼']);
});

test('judge3d：送给视觉模型的是三张截图（正面、侧面、斜上方）和名称、真实尺寸', async () => {
  let seen = null;
  await agent.judge3d({}, spec, '做一个法棍', shots, async (msgs) => { seen = msgs; return { text: '{"pass": true, "problems": []}', key: 'm' }; });
  const imgs = seen[1].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url);
  assert.deepEqual(imgs, [shots.front, shots.side, shots.oblique]);
  assert.match(seen[0].content, /法棍/);
  assert.match(seen[0].content, /真实尺寸 30×6×6 厘米/);
});

test('judge3d：视觉模型出错或格式不对 → 未判断，不当作通过', async () => {
  const err = await agent.judge3d({}, spec, '法棍', shots, async () => { throw new Error('配额用完'); });
  assert.equal(err.checked, false);
  assert.match(err.reason, /配额用完/);
  const junk = await agent.judge3d({}, spec, '法棍', shots, async () => ({ text: '看起来还行', key: 'm' }));
  assert.equal(junk.checked, false);
});

test('shotViewVariant：截图页面带上视图名，且只改注入位置，不改页面内容', () => {
  const html = '<!DOCTYPE html><html><head><title>x</title></head><body></body></html>';
  const v = agent.shotViewVariant(html, 'side');
  assert.match(v, /window\.__BAILI_VIEW="side"/);
  assert.match(v, /window\.__BAILI_SHOT=1/);
  assert.equal(v.replace(/<script>[^<]*<\/script>/, ''), html);
});

test('build_3d_model：没有浏览器时结果诚实：verified.render=false、视觉验收未做，质量文字不再写「渲染检查通过」', async () => {
  const state = { artifacts: [], owner: 'u1' };
  const r = JSON.parse(await agent.build3dModelTool({}, 'm', spec, '做一个法棍', state));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.verified.render, false);
  assert.equal(r.verified.vision, 'skipped');
  assert.doesNotMatch(r.quality, /渲染检查通过/);
  assert.match(r.quality, /未做渲染与视觉验收/);
  assert.match(r.note, /真机上确认/);
  assert.equal(state.artifacts.length, 1, '规格通过，网页照常保存');
});
