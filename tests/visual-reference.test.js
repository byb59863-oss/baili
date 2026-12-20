'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const VR = require('../aegnt/visual-reference');

test('parseIndices：取出合法序号，去重，越界丢弃，最多 2 张', () => {
  assert.deepEqual(VR.parseIndices('[3, 7]', 12), [3, 7]);
  assert.deepEqual(VR.parseIndices('答案是 [5,5,99,0,2,8]', 12), [5, 2]);
  assert.deepEqual(VR.parseIndices('没有 JSON', 12), []);
  assert.deepEqual(VR.parseIndices('[1]', 0), []);
});

test('parseEval：单层与双层 JSON 都能取值', () => {
  assert.equal(VR.parseEval({ actionLog: ['1. ✓ eval → 12'] }), 12);
  assert.deepEqual(VR.parseEval({ actionLog: ['1. ✓ eval → ' + JSON.stringify(JSON.stringify({ src: 'https://x/y.jpg', w: 1200 }))] }), { src: 'https://x/y.jpg', w: 1200 });
  assert.equal(VR.parseEval({ actionLog: [] }), null);
});

test('完整流程：每个部件先看结果页、挑图、点开大图、逐张描述，结果按部件分组', async () => {
  const calls = [];
  const run = async (args) => {
    const code = (args.actions || []).map((a) => a.code || '').join('|');
    calls.push(args.url);
    if (code.includes('naturalWidth||i.width)>=120') && !code.includes('im[')) {
      return { actionLog: ['1. ✓ eval → 12'], screenshots: [{ dataUrl: 'data:image/png;base64,GRID' }] };
    }
    return { actionLog: ['1. ✓ eval → ' + JSON.stringify({ src: 'https://img.example/big.jpg', w: 1400 })] };
  };
  const ask = async (url, q) => {
    if (url.includes('GRID')) return '[2,9]';                     // 结果页挑中第 2、9 张
    return '格栅为四层横向网孔，中间有 SCANIA 字标，大灯位于两侧';   // 大图描述
  };
  const download = async (u) => (u.endsWith('big.jpg') ? 'data:image/jpeg;base64,BIG' : null);
  const block = await VR.createVisualReference({ generic: true, run, ask, download, log: () => {} })('做一个斯堪尼亚 R 系列 6x2 牵引车');
  assert.match(block, /视觉参考/);
  assert.match(block, /大图 1400px：格栅为四层横向网孔/);
  assert.ok(calls.length >= 2 * 6, '每个牵引车部件都要搜一次结果页');
});

test('结果页取不到截图：该部件标注为推断，不编造，整体不报错', async () => {
  const run = async () => ({ actionLog: ['1. ✓ eval → 0'], screenshots: [] });
  const block = await VR.createVisualReference({ run, ask: async () => '', download: async () => null, log: () => {} })('斯堪尼亚牵引车');
  assert.equal(block, '', '没有任何可用视觉参考时返回空串，由调用方回退');
});

test('看图模型说看不到：描述被丢弃，不写进参考', async () => {
  const run = async (args) => (args.actions.some((a) => (a.code || '').includes('im[')) || args.actions.length > 2)
    ? { actionLog: ['1. ✓ eval → ' + JSON.stringify({ src: 'https://img.example/b.jpg', w: 900 })] }
    : { actionLog: ['1. ✓ eval → 5'], screenshots: [{ dataUrl: 'data:image/png;base64,G' }] };
  const ask = async (url) => (url.includes('G') ? '[1]' : '看不到图片内容');
  const block = await VR.createVisualReference({ run, ask, download: async () => 'data:image/jpeg;base64,X', log: () => {} })('斯堪尼亚牵引车');
  assert.equal(block, '');
});

// ---- 任意物体：规划视角 / 通用兜底 / 覆盖率与验收清单 ----
test('parsePlan：字段不全、搜索词过短、id 重复的项被丢弃，最多 9 项', () => {
  const ok = JSON.stringify([
    { id: 'front', q: 'Porsche 911 992 front view', focus: '正面：大灯形状与进气口' },
    { id: 'front', q: 'Porsche 911 992 duplicate id', focus: '重复 id 要丢掉' },
    { id: 'x', q: 'ab', focus: '搜索词太短要丢掉' },
    { id: 'y', q: 'Porsche 911 992 rear light bar', focus: '' },
    { id: 'rear', q: 'Porsche 911 992 rear light bar', focus: '尾部：贯穿式灯带与鸭尾' },
  ]);
  assert.deepEqual(VR.parsePlan('```json\n' + ok + '\n```').map((x) => x.id), ['front', 'rear']);
  assert.deepEqual(VR.parsePlan('没有 JSON'), []);
  const many = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ id: 'v' + i, q: 'query number ' + i, focus: '要看清的内容' + i })));
  assert.equal(VR.parsePlan(many).length, VR.MAX_VIEWS);
});

test('subjectOf / genericViews：去掉动作词只留对象；没有对象时不凭空搜', () => {
  assert.equal(VR.subjectOf('帮我做一个保时捷 911 的3D模型，细节拉满'), '保时捷 911 的');
  assert.equal(VR.genericViews('做一个3D模型').length, 0);
  const g = VR.genericViews('做一个保时捷 911 的3D模型');
  assert.ok(g.some((x) => x.id === 'blueprint') && g.every((x) => x.q.startsWith('保时捷 911')));
});

test('detailed：部分部件没查到时，标注未查证、给出覆盖率，验收清单只含已查证的部件', async () => {
  const run = async (args) => {
    const code = (args.actions || []).map((a) => a.code || '').join('|');
    if (/Porsche 911 side/.test(decodeURIComponent(args.url)) ) return { actionLog: ['1. ✓ eval → 0'], screenshots: [] };   // 侧面搜不到
    if (code.includes('naturalWidth||i.width)>=120') && !code.includes('im[')) {
      return { actionLog: ['1. ✓ eval → 12'], screenshots: [{ dataUrl: 'data:image/png;base64,GRID' }] };
    }
    return { actionLog: ['1. ✓ eval → ' + JSON.stringify({ src: 'https://img.example/big.jpg', w: 1600 })] };
  };
  const ask = async (url) => (url.includes('GRID') ? '[1]' : '圆形大灯，四点式日行灯，前唇三段进气口');
  const plan = async () => JSON.stringify([
    { id: 'front', q: 'Porsche 911 front', focus: '正面：大灯与进气口' },
    { id: 'side', q: 'Porsche 911 side', focus: '侧面：车顶弧线' },
    { id: 'bp', q: 'Porsche 911 blueprint', focus: '蓝图：轴距比例' },
  ]);
  const vr = VR.createVisualReference({ run, ask, download: async () => 'data:image/jpeg;base64,BIG', plan, generic: true, log: () => {} });
  const r = await vr.detailed('做一个保时捷 911');
  assert.match(r.block, /覆盖：已查证 2\/3 个部件（未查证：侧面）/);
  assert.match(r.block, /不许说「1:1 还原」/);
  assert.equal(r.parts.filter((p) => p.verified).length, 2);
  assert.equal(r.checklist.length, 2);
  assert.ok(r.checklist.every((x) => !x.startsWith('侧面')), '没查到的部件不进验收清单');
  // 旧接口仍返回文字块
  assert.equal(typeof (await vr('做一个保时捷 911')), 'string');
});

test('resolveViews：先用模型规划；规划失败走通用视角；都没配置则为空', async () => {
  const planned = await VR.resolveViews('做一个保时捷 911', { plan: async () => JSON.stringify([
    { id: 'a', q: 'Porsche 911 front view', focus: '正面整体轮廓与比例' },
    { id: 'b', q: 'Porsche 911 side view', focus: '侧面整体轮廓与比例' },
    { id: 'c', q: 'Porsche 911 rear view', focus: '后部结构与排气' },
  ]) });
  assert.deepEqual(planned.map((x) => x.id), ['a', 'b', 'c']);
  const fallback = await VR.resolveViews('做一个保时捷 911', { plan: async () => { throw new Error('规划失败'); }, generic: true });
  assert.ok(fallback.some((x) => x.id === 'blueprint'));
  assert.deepEqual(await VR.resolveViews('做一个保时捷 911', {}), []);
});
