// 滑块验证码：缺口识别（含「不在同一行的干扰缺口」）+ 闭环拖动
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const SC = require('../aegnt/slider-captcha');

// ── 合成一张和京东那种很像的图：竹子竖条纹背景 + 一个带凸起的拼图形状 ──
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function pieceShape(x, y) {   // (x,y) 相对拼图块左上角，38×36：方块 + 左右凸起 + 底部凹口
  const inBody = x >= 6 && x < 32 && y >= 4 && y < 30;
  const bumpL = (x - 4) ** 2 + (y - 16) ** 2 < 25, bumpR = (x - 33) ** 2 + (y - 16) ** 2 < 25;
  const notch = (x - 19) ** 2 + (y - 30) ** 2 < 16;
  return (inBody || bumpL || bumpR) && !notch;
}
function makeCaptcha({ W = 275, H = 170, gapX = 130, gapY = 111, decoyX = 190, decoyY = 40, pieceX = 14, seed = 7, noise = 6 } = {}) {
  const r = rng(seed), data = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const stripe = Math.floor(x / 22) % 2, base = stripe ? [190, 120, 60] : [170, 140, 80];
    const leaf = Math.sin(x / 9 + y / 14) > 0.85 ? -35 : 0;
    const p = (y * W + x) * 4;
    for (let c = 0; c < 3; c++) data[p + c] = Math.max(0, Math.min(255, base[c] + leaf + (r() - 0.5) * noise * 2));
    data[p + 3] = 255;
  }
  const hole = (hx, hy) => {
    for (let y = 0; y < 36; y++) for (let x = 0; x < 38; x++) {
      if (!pieceShape(x, y)) continue;
      const p = ((hy + y) * W + hx + x) * 4, edge = !pieceShape(x - 1, y) || !pieceShape(x + 1, y) || !pieceShape(x, y - 1) || !pieceShape(x, y + 1);
      for (let c = 0; c < 3; c++) data[p + c] = edge ? 245 : data[p + c] * 0.35;
    }
  };
  hole(gapX, gapY); hole(decoyX, decoyY);
  // 滑块小图：65×170 的透明条，拼图块在 (pieceX, gapY)
  const sw = 65, slot = Buffer.alloc(sw * H * 4);
  for (let y = 0; y < 36; y++) for (let x = 0; x < 38; x++) {
    if (!pieceShape(x, y)) continue;
    const p = ((gapY + y) * sw + pieceX + x) * 4; slot[p] = 220; slot[p + 1] = 170; slot[p + 2] = 110; slot[p + 3] = 255;
  }
  return { bg: { w: W, h: H, data }, slot: { w: sw, h: H, data: slot }, gapX, gapY };
}

describe('buildMask', () => {
  test('带透明通道的拼图块：得到形状和 bbox', () => {
    const c = makeCaptcha();
    const pm = SC.buildMask(c.slot);
    assert.ok(pm);
    assert.equal(pm.bbox.y0, c.gapY + 4);   // 形状最上面是方块顶边（y=4）
    assert.ok(pm.bbox.w >= 36 && pm.bbox.w <= 40, 'bbox 宽 ' + pm.bbox.w);
    assert.equal(pm.bbox.x0 >= 14, true);
  });
  test('整张不透明的图不是拼图块', () => {
    const d = Buffer.alloc(40 * 40 * 4, 255);
    assert.equal(SC.buildMask({ w: 40, h: 40, data: d }), null);
  });
});

describe('findGap', () => {
  for (const [gx, seed] of [[60, 1], [130, 2], [175, 3], [200, 4]]) {
    test('缺口在 x=' + gx + '：能找到，且不被别的高度上的干扰缺口带偏', () => {
      const dx = gx > 150 ? 70 : 190;   // 干扰缺口放在另一个高度、另一个位置
      const c = makeCaptcha({ gapX: gx, decoyX: dx, seed });
      const pm = SC.buildMask(c.slot);
      const g = SC.findGap(c.bg, pm, { row: pm.bbox.y0 });
      assert.ok(g.ok);
      // 拼图块 bbox 左边 = 形状里最左的有效像素（凸起最左在 x≈0），缺口 bbox 左边同理 = gx + 同一偏移
      const off = pm.bbox.x0 - 14;
      assert.ok(Math.abs(g.x - (gx + off)) <= 2, '期望 ' + (gx + off) + ' 实际 ' + g.x + ' ' + JSON.stringify(g.candidates));
      assert.ok(g.conf > 0.12, '置信度 ' + g.conf);
    });
  }
  test('干扰缺口的行：不指定正确行时会被带偏（说明「同一行」约束确实起作用）', () => {
    const c = makeCaptcha({ gapX: 130, decoyX: 190, decoyY: 40 });
    const pm = SC.buildMask(c.slot);
    const wrong = SC.findGap(c.bg, pm, { row: 40 });
    const right = SC.findGap(c.bg, pm, { row: pm.bbox.y0 });
    assert.ok(Math.abs(wrong.x - 190) <= 3);
    assert.ok(Math.abs(right.x - 130) <= 3);
  });
  test('完全没有缺口的图：置信度低，不会硬给答案', () => {
    const c = makeCaptcha({ gapX: 130 });
    const bg = { w: c.bg.w, h: c.bg.h, data: Buffer.from(c.bg.data) };
    const clean = makeCaptcha({ seed: 7 });
    // 用没有缺口的底图：把两个洞都抹掉（用同一随机种子生成无洞版本）
    const r = rng(7);
    for (let y = 0; y < bg.h; y++) for (let x = 0; x < bg.w; x++) {
      const stripe = Math.floor(x / 22) % 2, base = stripe ? [190, 120, 60] : [170, 140, 80], leaf = Math.sin(x / 9 + y / 14) > 0.85 ? -35 : 0, p = (y * bg.w + x) * 4;
      for (let k = 0; k < 3; k++) bg.data[p + k] = Math.max(0, Math.min(255, base[k] + leaf + (r() - 0.5) * 12));
    }
    const pm = SC.buildMask(clean.slot);
    const g = SC.findGap(bg, pm, { row: pm.bbox.y0 });
    assert.ok(g.conf < 0.12, '无缺口时置信度应当很低，实际 ' + g.conf);
  });
});

// ── 闭环拖动：假页面，拼图块位置 = 起点 + 手柄位移 / 真实比例（比例故意和猜的不一样） ──
function fakePage(realK, startPiece) {
  const st = { down: false, x: 0, x0: 0, ups: 0, moves: 0, ys: [] };
  const page = { mouse: {
    async move(x, y) { st.moves++; st.ys.push(y); if (!st.down) st.x0 = x; st.x = x; },
    async down() { st.down = true; st.x0 = st.x; },
    async up() { st.down = false; st.ups++; },
  } };
  const pos = () => startPiece + (st.down ? Math.max(0, st.x - st.x0) / realK : 0);
  return { page, st, getPos: async () => pos() };
}

describe('dragLoop', () => {
  for (const realK of [1.0, 1.095, 1.4]) {
    test('手柄/拼图真实比例 ' + realK + '（猜的是 1.095）：最终对准在 ±2px 内，只松手一次', async () => {
      const f = fakePage(realK, 520);
      const target = 520 + 118;
      const r = await SC.dragLoop(f.page, { x: 500, y: 490, w: 48, h: 48 }, f.getPos, target, 1.095);
      assert.equal(f.st.ups, 1);
      assert.ok(Math.abs(r.err) <= 2, '残差 ' + r.err);
      assert.ok(Math.abs(r.k - realK) < 0.15, '校准出的比例 ' + r.k);
    });
  }
  test('鼠标轨迹：不是一条直线（y 有轻微起伏）', async () => {
    const f = fakePage(1.1, 520);
    await SC.dragLoop(f.page, { x: 500, y: 490, w: 48, h: 48 }, f.getPos, 640, 1.1);
    const ys = f.st.ys.slice(-30);
    assert.ok(new Set(ys.map((v) => Math.round(v * 10))).size > 5);
  });
});
