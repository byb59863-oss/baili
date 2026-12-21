'use strict';
// v26：改完页面要看图验收（三视图 + 和上一版比较）；真实参考照片直接交给生成与验收模型
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../aegnt/html-progress-guard');
const VR = require('../aegnt/visual-reference');

let A = null;
try { A = require('../aegnt/aegnt-agent'); } catch (_) { /* 缺少 axios 等依赖时跳过（和其他 agent 测试一样） */ }
const maybe = A ? test : test.skip;

const views = (t) => ({ front: 'data:image/png;base64,' + t + 'F', side: 'data:image/png;base64,' + t + 'S', oblique: 'data:image/png;base64,' + t + 'O' });
const imgsOf = (msgs) => msgs[1].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url);
const textsOf = (msgs) => msgs[1].content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------- html-progress-guard：多视角比较 ----------
test('多视角比较消息：真实参考照片在前，随后是版本1、版本2 各三张渲染图', () => {
  const refs = [{ name: '驾驶室侧面', dataUrl: 'data:image/jpeg;base64,R1' }, { name: '前脸', dataUrl: 'data:image/jpeg;base64,R2' }];
  const m = G.buildCompareMessagesViews('做一个牵引车', views('B'), views('C'), refs);
  assert.deepEqual(imgsOf(m), ['data:image/jpeg;base64,R1', 'data:image/jpeg;base64,R2'].concat(Object.values(views('B')), Object.values(views('C'))));
  assert.match(textsOf(m), /真实参考照片/);
  assert.match(m[0].content, /以真实照片|真实参考照片/);
  const noRef = G.buildCompareMessagesViews('做一个牵引车', views('B'), views('C'), []);
  assert.equal(imgsOf(noRef).length, 6);
  assert.ok(!/【真实参考照片】/.test(textsOf(noRef)));
});

test('judgeCandidateViews：两个顺序各判一次；都说新版好 → better，顺序不一致 → same', async () => {
  const seenOrders = [];
  const ask = async (msgs) => {
    const imgs = imgsOf(msgs);
    seenOrders.push(imgs[0]);
    // 总是认为「含 C 的那一组」更好
    const firstIsCand = imgs[0].includes('CF');
    return { text: JSON.stringify({ winner: firstIsCand ? '1' : '2' }) };
  };
  assert.equal(await G.judgeCandidateViews('x', views('B'), views('C'), ask, []), 'better');
  assert.equal(seenOrders.length, 2);
  assert.notEqual(seenOrders[0], seenOrders[1], '两次调用必须交换版本顺序');
  const biased = async () => ({ text: '{"winner":"2"}' });   // 总选第 2 组：位置偏好
  assert.equal(await G.judgeCandidateViews('x', views('B'), views('C'), biased, []), 'same');
  const worse = async (msgs) => ({ text: JSON.stringify({ winner: imgsOf(msgs)[0].includes('BF') ? '1' : '2' }) });
  assert.equal(await G.judgeCandidateViews('x', views('B'), views('C'), worse, []), 'worse');
});

test('judgeCandidateViews：缺视图 / 没有看图模型 / 看图出错 → null（无法判断，不假装比较过）', async () => {
  const ok = async () => ({ text: '{"winner":"same"}' });
  assert.equal(await G.judgeCandidateViews('x', null, views('C'), ok, []), null);
  assert.equal(await G.judgeCandidateViews('x', views('B'), {}, ok, []), null);
  assert.equal(await G.judgeCandidateViews('x', views('B'), views('C'), undefined, []), null);
  assert.equal(await G.judgeCandidateViews('x', views('B'), views('C'), async () => { throw new Error('boom'); }, []), null);
});

test('guard：基线与每个保存版本都带着三视图，供下一次修改比较', () => {
  const g = G.createGuard({ spec: 's' });
  G.recordBaseline(g, 'a.html', '<p>1</p>', 'shot1', views('B'));
  assert.deepEqual(G.bestVersion(g, 'a.html').views, views('B'));
  const d = G.decide(g, 'a.html', { content: '<p>2</p>', shot: 's2', views: views('C') }, 'better');
  assert.equal(d.accept, true);
  assert.deepEqual(G.bestVersion(g, 'a.html').views, views('C'));
  const w = G.decide(g, 'a.html', { content: '<p>3</p>', shot: 's3', views: views('D') }, 'worse');
  assert.equal(w.accept, false);
  assert.deepEqual(G.bestVersion(g, 'a.html').views, views('C'), '更差的版本被丢弃，最好版的视图不变');
});

// ---------- visual-reference：留下真实照片 ----------
test('pickRefImages：只留合法 data URL，单张 / 总量 / 张数都有上限', () => {
  const ok = (n) => ({ id: n, name: n, focus: n, dataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(100) });
  assert.equal(VR.pickRefImages([ok('a'), { name: 'bad', dataUrl: 'http://x/y.jpg' }, null, { name: 'n', dataUrl: 5 }]).length, 1);
  assert.equal(VR.pickRefImages(Array.from({ length: 12 }, (_, i) => ok('p' + i))).length, VR.MAX_REF_IMAGES);
  const huge = { id: 'h', name: 'h', dataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(2000000) };
  assert.equal(VR.pickRefImages([huge, ok('b')]).length, 1, '超大的一张被跳过，不拖累其余');
  assert.deepEqual(VR.pickRefImages(undefined), []);
});

test('detailed()：除了文字描述，还返回每个已查证部件的真实照片', async () => {
  const run = async (args) => {
    const code = (args.actions || []).map((a) => a.code || '').join('|');
    if (code.includes('naturalWidth||i.width)>=120') && !code.includes('im[')) return { actionLog: ['1. ✓ eval → 12'], screenshots: [{ dataUrl: 'data:image/png;base64,GRID' }] };
    return { actionLog: ['1. ✓ eval → ' + JSON.stringify({ src: 'https://img.example/big.jpg', w: 1400 })] };
  };
  const ask = async (url) => (url.includes('GRID') ? '[2]' : '驾驶室侧面：挡风玻璃向后倾斜约 20 度，车门 1 扇');
  const download = async () => 'data:image/jpeg;base64,REALPHOTO';
  const res = await VR.createVisualReference({ run, ask, download, log: () => {}, generic: true }).detailed('做一个斯堪尼亚 R 系列 6x2 牵引车');
  assert.ok(res.block.includes('视觉参考'));
  assert.ok(res.refImages.length >= 1 && res.refImages.length <= VR.MAX_REF_IMAGES);
  assert.equal(res.refImages[0].dataUrl, 'data:image/jpeg;base64,REALPHOTO');
  assert.ok(res.refImages[0].name);
  // 没有任何可用参考时：空数组而不是 undefined
  const none = await VR.createVisualReference({ run: async () => ({ actionLog: ['1. ✓ eval → 0'], screenshots: [] }), ask: async () => '', download: async () => null, log: () => {} }).detailed('斯堪尼亚牵引车');
  assert.deepEqual(none.refImages, []);
});

// ---------- aegnt-agent：参考照片的使用 ----------
maybe('judge3d：有真实参考照片时，照片排在渲染图前面，并要求逐项对照；没有照片时提示里没有这一段', async () => {
  const shots = views('R');
  let seen = null;
  const ask = async (msgs) => { seen = msgs; return { text: '{"pass": false, "problems": ["驾驶室：挡风玻璃是竖直的，参考照片是斜的"]}', key: 'fake' }; };
  const refs = [{ name: '驾驶室侧面', dataUrl: 'data:image/jpeg;base64,REAL1' }];
  const r = await A.judge3d({}, { title: '牵引车', category: '', refImages: refs }, '做一个牵引车', shots, ask);
  const imgs = seen[1].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url);
  assert.deepEqual(imgs, ['data:image/jpeg;base64,REAL1', shots.front, shots.side, shots.oblique]);
  assert.match(seen[1].content[0].text, /真实参考照片/);
  assert.equal(r.pass, false);
  assert.match(r.problems[0], /挡风玻璃/);
  await A.judge3d({}, { title: '牵引车', category: '' }, '没有参考的任务', shots, ask);
  assert.equal(seen[1].content.filter((c) => c.type === 'image_url').length, 3);
  assert.ok(!/真实参考照片/.test(seen[1].content[0].text));
});

maybe('withRefImages：能看图的模型拿到图片，不能看图的模型只拿文字；没有照片原样返回文字', () => {
  const task = 'withRefImages-任务-' + Math.random();
  const deps = { MODELS: { eyes: { vision: true }, blind: {} } };
  assert.equal(A.withRefImages(deps, 'eyes', task, '正文'), '正文', '没有记住照片 → 原样返回');
  A.rememberRefImages(task, [{ name: '前脸', dataUrl: 'data:image/jpeg;base64,P1' }, { name: '侧面', dataUrl: 'data:image/jpeg;base64,P2' }]);
  const c = A.withRefImages(deps, 'eyes', task, '正文');
  assert.ok(Array.isArray(c));
  assert.equal(c.filter((x) => x.type === 'image_url').length, 2);
  assert.ok(c[0].text.startsWith('正文'));
  assert.equal(A.withRefImages(deps, 'blind', task, '正文'), '正文');
});

maybe('pickRefImagesForPart：按部件名挑最相关的照片，对不上就给前 2 张', () => {
  const imgs = [
    { name: '整体侧面', focus: '整体侧面：车身比例' },
    { name: '驾驶室', focus: '驾驶室：挡风玻璃倾角' },
    { name: '前脸下部', focus: '前脸下部：保险杠与大灯' },
    { name: '车轮', focus: '车轮：轮辋与螺栓' },
  ];
  const cab = A.pickRefImagesForPart(imgs, { id: 'cab', name: '驾驶室', brief: '挡风玻璃按参考倾斜' });
  assert.equal(cab[0].name, '驾驶室');
  assert.ok(cab.length <= 3);
  const none = A.pickRefImagesForPart(imgs, { id: 'zz', name: 'qqq', brief: 'xyz' });
  assert.deepEqual(none.map((x) => x.name), ['整体侧面', '驾驶室']);
  assert.deepEqual(A.pickRefImagesForPart([], { name: 'x' }), []);
});

// ---------- aegnt-agent：edit_html_page 整条路径（浏览器用假的）----------
const K3 = require('../aegnt/three-kit');
// 和线上一致：生成完成后三维库已经被内联进页面（CDN 的 script src 不再存在）
const THREE_HTML = (body) => K3.injectKit('<!DOCTYPE html><html><head><meta charset="utf-8"><title>t</title><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script></head><body><div id="ui">UI</div><script>\nconst scene = new THREE.Scene();\n' + body + '\nwindow.__ready = true;\n</script></body></html>');

function setupEdit(t, opts) {
  const BR = require('../aegnt/aegnt-browser');
  const old = { status: BR.status, run: BR.run, shootViews: BR.shootViews };
  BR.status = () => ({ installed: true });
  const shots = [];
  BR.run = async ({ url }) => {   // 普通单张截图 / 运行验收
    const m = /\/shot\/([a-z]+)\//.exec(String(url));
    const tag = m ? m[1] : 'plain';
    shots.push(tag);
    if (opts && opts.failShots) throw new Error('截图超时');
    return { ok: true, screenshots: [{ dataUrl: 'data:image/png;base64,' + tag }], pageErrors: [], consoleErrors: [], failedRequests: [], actionLog: [] };
  };
  // 多视角截图现在是「一次加载、页面内切视角」：一次 shootViews 调用拿到所有视角（每个视角记一条，便于数张数）
  BR.shootViews = async ({ views }) => {
    if (opts && opts.failShots) throw new Error('截图超时');
    const out = {};
    for (const v of views) { shots.push(v); out[v] = 'data:image/png;base64,' + v; }
    return { ok: true, switched: true, shots: out, errors: [] };
  };
  t.after(() => { BR.status = old.status; BR.run = old.run; BR.shootViews = old.shootViews; });
  const deps = {
    MODELS: {},   // 没有任何看图模型：看图一定判不了，用来验证「不假装看过」
    previewPut: (html) => {
      const m = /__BAILI_VIEW=("[a-z]+")/.exec(html);
      return 'http://t/shot/' + (m ? JSON.parse(m[1]) : 'plain') + '/x.html';
    },
  };
  return { deps, shots };
}

maybe('edit_html_page（3D，改了脚本）：截三视图；没有看图模型时如实标 skipped，并禁止说「完整」', async (t) => {
  const { deps, shots } = setupEdit(t);
  const art = { type: 'html', filename: 'truck-3d.html', content: THREE_HTML('const a = 1;'), quality: { passed: true } };
  const state = { artifacts: [art], owner: 'u1' };
  const out = JSON.parse(await A.executeTool(deps, 'm', 'edit_html_page', { filename: 'truck-3d.html', edits: [{ old_str: 'const a = 1;', new_str: 'const a = 2;' }] }, '做一个牵引车网页', () => {}, state));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.visual.status, 'skipped');
  assert.match(out.visual.reason, /看图|模型/);
  assert.match(out.note, /未经看图验收/);
  assert.match(out.note, /不许写「完整」/);
  // 基线补拍 3 张 + 新版 3 张，每个视角都有
  for (const v of ['front', 'side', 'oblique']) assert.ok(shots.filter((x) => x === v).length >= 2, '视角 ' + v + ' 应该拍了新旧两版');
  // 新版保存了三视图，下一次修改能直接比较
  const g = state.htmlGuard.files.get('truck-3d.html');
  assert.deepEqual(Object.keys(g.versions[g.best].views).sort(), ['front', 'oblique', 'side']);
  assert.ok(String(state.artifacts[state.artifacts.length - 1].content).includes('const a = 2;'));
});

maybe('edit_html_page（3D，只改了标记）：不重新验收模型，也不拿单张截图比出假差别', async (t) => {
  const { deps, shots } = setupEdit(t);
  const art = { type: 'html', filename: 'truck-3d.html', content: THREE_HTML('const a = 1;'), quality: { passed: true } };
  const state = { artifacts: [art], owner: 'u1' };
  const out = JSON.parse(await A.executeTool(deps, 'm', 'edit_html_page', { filename: 'truck-3d.html', edits: [{ old_str: '<div id="ui">UI</div>', new_str: '<div id="ui">UI 面板</div>' }] }, '做一个牵引车网页', () => {}, state));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.visual.status, 'not_needed');
  assert.match(out.note, /脚本没动/);
  assert.ok(!/未经看图验收/.test(out.note));
  assert.ok(!shots.includes('plain'), '没动脚本：新版不再单独开浏览器截图');
  assert.equal(shots.length, 3, '只有「旧页面补基线」拍了三视图');
});

maybe('edit_html_page（3D，截图失败）：如实说明原因，页面仍按「无法判断」保存，不报通过', async (t) => {
  const { deps } = setupEdit(t, { failShots: true });
  const art = { type: 'html', filename: 'truck-3d.html', content: THREE_HTML('const a = 1;'), quality: { passed: true } };
  const state = { artifacts: [art], owner: 'u1' };
  const out = JSON.parse(await A.executeTool(deps, 'm', 'edit_html_page', { filename: 'truck-3d.html', edits: [{ old_str: 'const a = 1;', new_str: 'const a = 3;' }] }, '做一个牵引车网页', () => {}, state));
  // 浏览器整体不可用时验收本身会给出环境超时/出错：只要求不假装看过
  if (out.ok) {
    assert.equal(out.visual.status, 'skipped');
    assert.match(out.visual.reason, /截图/);
    assert.match(out.note, /未经看图验收/);
  } else {
    assert.ok(out.error);
  }
});

maybe('visualEditCheck：能看图时对照验收清单与真实参考照片；返回三视图和判定', async (t) => {
  const { deps } = setupEdit(t);
  const task = 'visualEditCheck-任务-' + Math.random();
  A.rememberRefImages(task, [{ name: '驾驶室', dataUrl: 'data:image/jpeg;base64,CAB' }]);
  let seen = null;
  const ask = async (msgs) => { seen = msgs; return { text: '{"pass": true, "problems": []}', key: 'fake' }; };
  const r = await A.visualEditCheck(deps, { owner: 'u1' }, THREE_HTML('const a = 1;'), 'x-3d.html', task, ask);
  assert.deepEqual(Object.keys(r.views).sort(), ['front', 'oblique', 'side']);
  assert.equal(r.vis.checked, true);
  assert.equal(r.vis.pass, true);
  assert.equal(r.skip, '');
  assert.ok(seen[1].content.some((c) => c.type === 'image_url' && c.image_url.url === 'data:image/jpeg;base64,CAB'), '真实照片确实交给了看图模型');
});
