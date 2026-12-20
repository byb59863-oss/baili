'use strict';
// 通用手势引擎：用假的 page / CDP 记录派发出去的输入事件，核对「AI 想做的手势」真的被原样做出来
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const G = require('../aegnt/browser-gesture');
const B = require('../aegnt/aegnt-browser');

function mockPage({ touch = true, w = 390, h = 844, failAfter = Infinity } = {}) {
  const log = [];
  let n = 0;
  const kb = [];
  const page = {
    log, kb,
    viewport: () => ({ width: w, height: h, hasTouch: touch, isMobile: touch }),
    createCDPSession: async () => ({
      send: async (method, params) => { if (++n > failAfter) throw new Error('boom'); log.push({ method, t: Date.now(), ...params }); },
      detach: async () => { log.push({ method: 'detach' }); },
    }),
    keyboard: { down: async (k) => kb.push('down ' + k), up: async (k) => kb.push('up ' + k) },
  };
  return page;
}
const noElem = { elemAt: async () => 'div#x' };
const touchEvents = (p) => p.log.filter((e) => e.method === 'Input.dispatchTouchEvent');
const mouseEvents = (p) => p.log.filter((e) => e.method === 'Input.dispatchMouseEvent');

describe('长按 / 按住', () => {
  test('触摸：touchStart → 等够时间 → touchEnd，位置不动', async () => {
    const p = mockPage();
    const msg = await G.perform(p, { type: 'long_press', x: 200, y: 600, duration: 300 }, 'long_press', noElem);
    const ev = touchEvents(p);
    assert.equal(ev[0].type, 'touchStart');
    assert.deepEqual(ev[0].touchPoints.map((q) => [q.x, q.y]), [[200, 600]]);
    assert.equal(ev[ev.length - 1].type, 'touchEnd');
    assert.ok(ev[ev.length - 1].t - ev[0].t >= 290, '按住时间应 ≥ 300ms，实际 ' + (ev[ev.length - 1].t - ev[0].t));
    assert.ok(!ev.some((e) => e.type === 'touchMove'), '长按不应该有移动事件');
    assert.match(msg, /原地没动/);
  });
  test('电脑画面：mousePressed → mouseReleased', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'hold', x: 100, y: 100, duration: 200 }, 'hold', noElem);
    const ev = mouseEvents(p).map((e) => e.type);
    assert.deepEqual(ev, ['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
  test('0~1 比例坐标按视口换算；超出视口夹到边缘', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'long_press', x: 0.5, y: 0.5, duration: 60 }, 'long_press', noElem);
    assert.deepEqual(touchEvents(p)[0].touchPoints.map((q) => [q.x, q.y]), [[195, 422]]);
    const p2 = mockPage();
    await G.perform(p2, { type: 'long_press', x: 9999, y: 50, duration: 60 }, 'long_press', noElem);
    assert.equal(touchEvents(p2)[0].touchPoints[0].x, 390);
  });
});

describe('gesture 通用原语', () => {
  test('关键帧：任意轨迹（先停 100ms 再滑到右边）', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'gesture', pointers: [{ points: [{ x: 50, y: 300, t: 0 }, { x: 50, y: 300, t: 100 }, { x: 300, y: 300, t: 300 }] }] }, 'gesture', noElem);
    const ev = touchEvents(p);
    const moves = ev.filter((e) => e.type === 'touchMove');
    assert.ok(moves.length >= 5, '应有多次插值移动，实际 ' + moves.length);
    assert.equal(moves[moves.length - 1].touchPoints[0].x, 300);
    // 前 100ms 位置不动：第一个 move 的 x 应该还很接近 50~
    assert.ok(moves[0].touchPoints[0].x >= 50 && moves[0].touchPoints[0].x < 120);
    assert.equal(ev[ev.length - 1].type, 'touchEnd');
  });
  test('两根手指张开：touchStart 带 2 个触点，move 一直带 2 个，最后 touchEnd', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'gesture', pointers: [
      { points: [{ x: 150, y: 400, t: 0 }, { x: 80, y: 400, t: 200 }] },
      { points: [{ x: 250, y: 400, t: 0 }, { x: 320, y: 400, t: 200 }] },
    ] }, 'gesture', noElem);
    const ev = touchEvents(p);
    assert.equal(ev[0].type, 'touchStart');
    assert.equal(ev[0].touchPoints.length, 2);
    assert.notEqual(ev[0].touchPoints[0].id, ev[0].touchPoints[1].id);
    const moves = ev.filter((e) => e.type === 'touchMove');
    assert.ok(moves.length > 3 && moves.every((m) => m.touchPoints.length === 2));
    const last = moves[moves.length - 1].touchPoints;
    assert.deepEqual(last.map((q) => q.x).sort((a, b) => a - b), [80, 320]);
    assert.equal(ev[ev.length - 1].type, 'touchEnd');
  });
  test('两根手指先后抬起：第一根抬起时发带剩余触点的 touchMove', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'gesture', pointers: [
      { points: [{ x: 100, y: 300, t: 0 }, { x: 100, y: 300, t: 80 }] },
      { points: [{ x: 250, y: 300, t: 0 }, { x: 250, y: 300, t: 200 }] },
    ] }, 'gesture', noElem);
    const ev = touchEvents(p);
    const afterFirstUp = ev.find((e, i) => i > 0 && e.type === 'touchMove' && e.touchPoints.length === 1);
    assert.ok(afterFirstUp, '应有只剩一个触点的 touchMove（= 另一根抬起）');
    assert.equal(ev[ev.length - 1].type, 'touchEnd');
  });
  test('steps 写法：down → wait → move → up', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'gesture', steps: [
      { do: 'down', x: 100, y: 500 }, { do: 'wait', ms: 150 }, { do: 'move', x: 100, y: 200, ms: 200 }, { do: 'up' },
    ] }, 'gesture', noElem);
    const ev = touchEvents(p);
    assert.equal(ev[0].type, 'touchStart');
    const firstMove = ev.find((e) => e.type === 'touchMove');
    assert.ok(firstMove.t - ev[0].t >= 140, '等待 150ms 后才开始移动');
    assert.equal(ev.filter((e) => e.type === 'touchMove').pop().touchPoints[0].y, 200);
  });
  test('steps：move 在 wait 之后不会从旧位置「漂移」（保持关键帧）', () => {
    return G._strokesFromSteps(mockPage(), { steps: [{ do: 'down', x: 10, y: 10 }, { do: 'wait', ms: 500 }, { do: 'move', x: 110, y: 10, ms: 100 }, { do: 'up' }] }, {}).then((st) => {
      const pts = st[0].points;
      assert.deepEqual(pts.map((q) => [q.x, q.t]), [[10, 0], [10, 500], [110, 600]]);
    });
  });
  test('缺少 pointers / steps 给出能照着改的示例', async () => {
    await assert.rejects(() => G.perform(mockPage(), { type: 'gesture' }, 'gesture', noElem), /pointers|steps/);
  });
  test('修饰键：modifiers 变成位掩码（Shift=8, Ctrl=2）', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'long_press', x: 10, y: 10, duration: 60, modifiers: ['Shift', 'ctrl'] }, 'long_press', noElem);
    assert.ok(mouseEvents(p).every((e) => e.modifiers === 10));
  });
});

describe('鼠标专属', () => {
  test('右键：mousePressed button=right；触摸画面里也走鼠标事件', async () => {
    for (const touch of [false, true]) {
      const p = mockPage({ touch });
      await G.perform(p, { type: 'right_click', x: 120, y: 220 }, 'right_click', noElem);
      const pr = mouseEvents(p).find((e) => e.type === 'mousePressed');
      assert.equal(pr.button, 'right'); assert.equal(pr.buttons, 2);
      assert.equal(touchEvents(p).length, 0);
    }
  });
  test('双击：第二次 mousePressed 的 clickCount = 2；三连击到 3', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'double_click', x: 100, y: 100 }, 'double_click', noElem);
    assert.deepEqual(mouseEvents(p).filter((e) => e.type === 'mousePressed').map((e) => e.clickCount), [1, 2]);
    const p3 = mockPage({ touch: false });
    await G.perform(p3, { type: 'triple_click', x: 100, y: 100 }, 'triple_click', noElem);
    assert.deepEqual(mouseEvents(p3).filter((e) => e.type === 'mousePressed').map((e) => e.clickCount), [1, 2, 3]);
  });
  test('触摸双击：两次 touchStart / touchEnd', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'double_tap', x: 100, y: 100 }, 'double_tap', noElem);
    assert.equal(touchEvents(p).filter((e) => e.type === 'touchStart').length, 2);
    assert.equal(touchEvents(p).filter((e) => e.type === 'touchEnd').length, 2);
  });
  test('鼠标不能多指：明确报错并告诉怎么办', async () => {
    const p = mockPage({ touch: false });
    await assert.rejects(() => G.perform(p, { type: 'gesture', device: 'mouse', pointers: [{ points: [[1, 1, 0], [2, 2, 100]] }, { points: [[5, 5, 0], [6, 6, 100]] }] }, 'gesture', noElem), /device:"touch"/);
  });
  test('电脑画面里多指手势自动改用触摸事件', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'pinch', x: 200, y: 400, scale: 0.5, duration: 120 }, 'pinch', noElem);
    assert.ok(touchEvents(p).length > 2 && mouseEvents(p).length === 0);
  });
  test('hover 悬停（mouse_move）只发 mouseMoved，不按键', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'mouse_move', x: 50, y: 60 }, 'mouse_move', noElem);
    const ev = mouseEvents(p);
    assert.ok(ev.length >= 1 && ev.every((e) => e.type === 'mouseMoved'));
  });
  test('wheel：ctrl+滚轮带 modifiers，分步发出', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'wheel', x: 200, y: 300, dy: -360, modifiers: ['ctrl'] }, 'wheel', noElem);
    const ev = mouseEvents(p);
    assert.equal(ev.length, 3);
    assert.ok(ev.every((e) => e.type === 'mouseWheel' && e.modifiers === 2 && e.deltaY === -120));
  });
});

describe('drag / path / pinch / rotate', () => {
  test('drag：先按住 hold_ms 再拖，终点准确', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'drag', from: { x: 100, y: 500 }, to: { x: 100, y: 200 }, hold_ms: 150, duration: 200 }, 'drag', noElem);
    const ev = touchEvents(p);
    const mv = ev.filter((e) => e.type === 'touchMove');
    assert.ok(mv[0].t - ev[0].t >= 140);
    assert.deepEqual([mv[mv.length - 1].touchPoints[0].x, mv[mv.length - 1].touchPoints[0].y], [100, 200]);
  });
  test('drag：x1,y1,x2,y2 和 via 途经点', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'drag', x1: 50, y1: 50, x2: 300, y2: 50, via: [{ x: 50, y: 400 }], duration: 200, settle_ms: 0 }, 'drag', noElem);
    const ys = touchEvents(p).filter((e) => e.type === 'touchMove').map((e) => e.touchPoints[0].y);
    assert.ok(Math.max(...ys) >= 399, '应经过途经点 y=400');
  });
  test('path：九宫格式折线，依次经过每个点', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'path', points: [[50, 50], [200, 50], [200, 200], [50, 200]], duration: 400 }, 'path', noElem);
    const mv = touchEvents(p).filter((e) => e.type === 'touchMove').map((e) => [e.touchPoints[0].x, e.touchPoints[0].y]);
    assert.ok(mv.some(([x, y]) => x === 200 && y === 50), '拐点 (200,50)');
    assert.ok(mv.some(([x, y]) => x === 200 && y === 200), '拐点 (200,200)');
    assert.deepEqual(mv[mv.length - 1], [50, 200]);
  });
  test('pinch 缩小：两指间距变小；zoom 放大：变大', async () => {
    const dist = (e) => Math.hypot(e.touchPoints[0].x - e.touchPoints[1].x, e.touchPoints[0].y - e.touchPoints[1].y);
    const a = mockPage(); await G.perform(a, { type: 'pinch', x: 195, y: 400, scale: 0.4, duration: 150 }, 'pinch', noElem);
    const ea = touchEvents(a).filter((e) => e.touchPoints.length === 2);
    assert.ok(dist(ea[ea.length - 1]) < dist(ea[0]) * 0.5);
    const b = mockPage(); await G.perform(b, { type: 'zoom', x: 195, y: 400, duration: 150 }, 'zoom', noElem);
    const eb = touchEvents(b).filter((e) => e.touchPoints.length === 2);
    assert.ok(dist(eb[eb.length - 1]) > dist(eb[0]) * 1.5);
  });
  test('rotate 90°：两指连线角度变化约 90°', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'rotate', x: 195, y: 400, rotate: 90, duration: 200 }, 'rotate', noElem);
    const e2 = touchEvents(p).filter((e) => e.touchPoints.length === 2);
    const ang = (e) => Math.atan2(e.touchPoints[1].y - e.touchPoints[0].y, e.touchPoints[1].x - e.touchPoints[0].x) * 180 / Math.PI;
    assert.ok(Math.abs(Math.abs(ang(e2[e2.length - 1]) - ang(e2[0])) - 90) < 2);
  });
});

describe('跨动作按住（pointer_down / pointer_up）与异常释放', () => {
  test('pointer_down 保持按住，之后 pointer_move，最后 pointer_up', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'pointer_down', x: 100, y: 100 }, 'pointer_down', noElem);
    assert.equal(touchEvents(p).length, 1);
    await G.perform(p, { type: 'pointer_move', x: 100, y: 300 }, 'pointer_move', noElem);
    assert.equal(touchEvents(p).pop().touchPoints[0].y, 300);
    await G.perform(p, { type: 'pointer_up' }, 'pointer_up', noElem);
    assert.equal(touchEvents(p).pop().type, 'touchEnd');
    await assert.rejects(() => G.perform(p, { type: 'pointer_move', x: 1, y: 1 }, 'pointer_move', noElem), /pointer_down/);
  });
  test('按着时来了新的手势：先把旧的松开', async () => {
    const p = mockPage();
    await G.perform(p, { type: 'pointer_down', x: 100, y: 100 }, 'pointer_down', noElem);
    await G.perform(p, { type: 'long_press', x: 10, y: 10, duration: 60 }, 'long_press', noElem);
    const types = touchEvents(p).map((e) => e.type);
    assert.equal(types[1], 'touchEnd');   // 第 2 个事件就是旧手指被松开
  });
  test('手势执行中途出错：一定把按着的手指松开', async () => {
    const p = mockPage({ failAfter: 3 });   // 第 4 个 CDP 调用开始报错
    await assert.rejects(() => G.perform(p, { type: 'drag', x1: 10, y1: 10, x2: 300, y2: 300, duration: 300 }, 'drag', noElem), /boom/);
    assert.ok(p.log.some((e) => e.method === 'detach'), '会话要关闭，不泄漏');
  });
  test('key_down / key_up', async () => {
    const p = mockPage({ touch: false });
    await G.perform(p, { type: 'key_down', key: 'Shift' }, 'key_down', noElem);
    await G.perform(p, { type: 'key_up', key: 'Shift' }, 'key_up', noElem);
    assert.deepEqual(p.kb, ['down Shift', 'up Shift']);
  });
});

describe('接入 aegnt-browser', () => {
  test('doAction 认识手势动作（不再报「不支持的动作」）并返回描述', async () => {
    const p = mockPage();
    p.evaluate = async () => 'div';
    const wait = async () => {};
    const msg = await B._doAction(p, { type: 'long_press', x: 100, y: 100, duration: 80 }, [], [], wait, false);
    assert.match(msg, /^long_press：触摸/);
    const msg2 = await B._doAction(p, { type: 'pinch', x: 195, y: 400, duration: 100 }, [], [], wait, false);
    assert.match(msg2, /2 指/);
  });
  test('hover 给坐标 = 鼠标移到那里', async () => {
    const p = mockPage({ touch: false }); p.evaluate = async () => 'a';
    const msg = await B._doAction(p, { type: 'hover', x: 80, y: 90 }, [], [], async () => {}, false);
    assert.match(msg, /^mouse_move：/);
  });
  test('snap_at：手势进行中截图，挂到 shots 上', async () => {
    const p = mockPage(); p.evaluate = async () => 'a';
    p.screenshot = async () => Buffer.from('fakejpeg');
    const shots = [];
    await B._doAction(p, { type: 'long_press', x: 100, y: 100, duration: 200, snap_at: [100] }, [], shots, async () => {}, false);
    assert.equal(shots.length, 1);
    assert.match(shots[0].dataUrl, /^data:image\/jpeg;base64,/);
  });
  test('relCoords：嵌套坐标也按 0~1000 换算', () => {
    const a = G.mapCoords({ type: 'gesture', pointers: [{ points: [{ x: 500, y: 500, t: 0 }, [250, 750, 300]] }], from: { x: 1000, y: 1000 } }, (x, y) => [x / 1000, y / 1000]);
    assert.deepEqual(a.pointers[0].points[0], { x: 0.5, y: 0.5, t: 0 });
    assert.deepEqual(a.pointers[0].points[1], [0.25, 0.75, 300]);
    assert.deepEqual(a.from, { x: 1, y: 1 });
  });
});
