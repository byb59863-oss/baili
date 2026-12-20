/* 滑块 / 拼图验证码（「拖动箭头填充拼图」这一类）：
 *   1. 在页面里认出：背景大图（带缺口）、滑块小图（带透明通道的拼图块）、拖动手柄；
 *   2. 找缺口：滑块只能水平移动，所以缺口一定和拼图块在「同一行」——图上另有一个形状相似、但不在这一行的暗色缺口是干扰项，直接排除；
 *   3. 闭环拖动：按住手柄 → 边拖边读拼图块的真实位置 → 修正比例 → 对准后松手（不靠「手柄距离 = 拼图距离」的猜测）；
 *   4. 松手后判断过没过。
 * 纯函数（findGap / buildMask）不依赖浏览器，tests/slider-captcha.test.js 里有测试。
 */
'use strict';
const { sleep } = require('../core/util');
const rnd = (a, b) => a + Math.random() * (b - a);

// ───────────────────────── 已知站点的选择器（京东的是从真实页面 DOM 里确认过的；其余是常见写法，没在真实页面上验证过） ─────────────────────────
const PRESETS = [
  { name: 'jd', box: '.captcha_body', bg: '#main_img', piece: '#slot_img', handle: '.move-img', track: '.slideTip', dismiss: '#captcha_modal' },
  { name: 'geetest3', box: '.geetest_widget', bg: 'canvas.geetest_canvas_bg', piece: 'canvas.geetest_canvas_slice', handle: '.geetest_slider_button', track: '.geetest_slider' },
  { name: 'yidun', box: '.yidun_panel', bg: '.yidun_bg-img', piece: '.yidun_jigsaw', handle: '.yidun_slider', track: '.yidun_control' },
];
const HANDLE_RE = /slider|slide|drag|handle|knob|move|btn|button|thumb/i;

// ───────────────────────── 页面里：定位 / 取图 ─────────────────────────
/** 在页面里找出验证码各部件。返回 { found, preset, box, bg, piece, handle, track } 或 { found:false } */
async function locate(page, opt = {}) {
  return page.evaluate((presets, o, handleReStr) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05;
    };
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
    const nat = (el) => (el.tagName === 'IMG' ? { w: el.naturalWidth, h: el.naturalHeight } : el.tagName === 'CANVAS' ? { w: el.width, h: el.height } : { w: 0, h: 0 });
    const q = (s) => { try { return s ? document.querySelector(s) : null; } catch (e) { return null; } };
    const part = (el, sel) => (el ? Object.assign({ sel, tag: el.tagName }, rect(el), { nat: nat(el) }) : null);
    // 1) 调用方指定了选择器
    if (o.bg || o.piece || o.handle) {
      const bg = q(o.bg), pc = q(o.piece), hd = q(o.handle), tr = q(o.track);
      if (bg && vis(bg) && hd && vis(hd)) return { found: true, preset: 'custom', bg: part(bg, o.bg), piece: part(pc, o.piece), handle: part(hd, o.handle), track: part(tr, o.track) };
    }
    // 2) 已知站点
    for (const p of presets) {
      const bg = q(p.bg), hd = q(p.handle);
      if (bg && vis(bg) && hd && vis(hd)) {
        const pc = q(p.piece), tr = q(p.track), box = q(p.box);
        return { found: true, preset: p.name, box: box ? part(box, p.box) : null, bg: part(bg, p.bg), piece: pc ? part(pc, p.piece) : null, handle: part(hd, p.handle), track: tr ? part(tr, p.track) : null };
      }
    }
    // 3) 通用：找「文字里有 拖动/滑动 + 拼图/滑块/验证」且含大图的可见容器
    const TXT = /(拖动|滑动|拖拽).{0,8}(箭头|滑块|拼图|完成)|向右滑动|drag.{0,12}(slider|puzzle)|slide to/i;
    const all = Array.from(document.querySelectorAll('div,section,form')).filter((e) => vis(e) && TXT.test(e.innerText || '') && (e.innerText || '').length < 200);
    all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    const hre = new RegExp(handleReStr, 'i');
    for (const c of all) {
      const media = Array.from(c.querySelectorAll('img,canvas')).filter(vis);
      const big = media.filter((m) => m.getBoundingClientRect().width >= 150).sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
      if (!big) continue;
      const br = big.getBoundingClientRect();
      const rest = media.filter((m) => m !== big);
      const pc = rest.filter((m) => { const r = m.getBoundingClientRect(); return r.width < br.width * 0.45 && r.height >= 25 && !(r.width <= 70 && r.height <= 70 && r.top > br.bottom - 2); })[0] || null;
      const cand = Array.from(c.querySelectorAll('*')).filter((e) => { if (!vis(e)) return false; const r = e.getBoundingClientRect(); return r.width >= 24 && r.width <= 80 && r.height >= 24 && r.height <= 80 && r.top >= br.bottom - 4 && (hre.test(String(e.className) + ' ' + e.id) || e.tagName === 'IMG'); })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0];
      if (cand) return { found: true, preset: 'generic', box: part(c, ''), bg: part(big, ''), piece: pc ? part(pc, '') : null, handle: part(cand, ''), track: null, _generic: true };
    }
    return { found: false };
  }, PRESETS, opt, HANDLE_RE.source);
}

/** 轻量检测：页面上现在有没有滑块 / 拼图验证码。返回 null 或 { preset, rect:{x,y,w,h} }（rect 是整个验证码框，截特写用） */
async function detect(page) {
  try {
    return await page.evaluate((presets) => {
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05; };
      for (const p of presets) {
        let bg = null; try { bg = document.querySelector(p.bg); } catch (e) { bg = null; }
        if (!bg || !vis(bg)) continue;
        let box = null; try { box = (p.dismiss && document.querySelector(p.dismiss)) || (p.box && document.querySelector(p.box)); } catch (e) { box = null; }
        const el = box && vis(box) ? box : bg;
        const r = el.getBoundingClientRect();
        return { preset: p.name, rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
      }
      const TXT = /(拖动|滑动|拖拽).{0,8}(箭头|滑块|拼图)|向右滑动完成|拖动滑块/;
      const cands = Array.from(document.querySelectorAll('div')).filter((e) => vis(e) && TXT.test(e.innerText || '') && (e.innerText || '').length < 80 && e.querySelector('img,canvas'));
      if (cands.length) { cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height); const r = cands[0].getBoundingClientRect(); return { preset: 'generic', rect: { x: r.left, y: r.top, w: r.width, h: r.height } }; }
      return null;
    }, PRESETS);
  } catch (_) { return null; }
}

/** 给验证码框拍一张放大的特写（JPEG dataUrl）：整页截图里验证码只有一小块，模型看不清缺口。失败返回 null */
async function closeup(page, d) {
  try {
    d = d || await detect(page);
    if (!d) return null;
    const vp = page.viewport() || { width: 1280, height: 800 };
    const pad = 8;
    const x = Math.max(0, d.rect.x - pad), y = Math.max(0, d.rect.y - pad);
    const w = Math.min(vp.width - x, d.rect.w + pad * 2), h = Math.min(vp.height - y, d.rect.h + pad * 2);
    if (w < 40 || h < 40) return null;
    const scale = Math.max(1, Math.min(3, 900 / w));
    const buf = await page.screenshot({ type: 'jpeg', quality: 85, clip: { x, y, width: w, height: h, scale } });
    return 'data:image/jpeg;base64,' + Buffer.from(buf).toString('base64');
  } catch (_) { return null; }
}

/** 把页面里一张 img / canvas 读成 RGBA。读不出来（跨域污染）返回 null */
async function readImage(page, sel) {
  const r = await page.evaluate((s) => {
    try {
      const el = document.querySelector(s);
      if (!el) return { err: '没找到 ' + s };
      const w = el.tagName === 'IMG' ? el.naturalWidth : el.width, h = el.tagName === 'IMG' ? el.naturalHeight : el.height;
      if (!w || !h) return { err: '图片还没加载完' };
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(el, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let bin = ''; for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
      return { w, h, b64: btoa(bin) };
    } catch (e) { return { err: String(e && e.message || e).slice(0, 120) }; }
  }, sel);
  if (!r || r.err) return { img: null, err: (r && r.err) || '读图失败' };
  return { img: { w: r.w, h: r.h, data: Buffer.from(r.b64, 'base64') } };
}

/** 页面里要选择器才能 querySelector：locate 返回的 part.sel 为空（通用识别）时，临时给元素打个标记属性 */
async function tagParts(page, loc) {
  // 通用识别没有选择器：按位置重新找到元素并打 data-aegnt-slider 标记
  const want = { bg: loc.bg, piece: loc.piece, handle: loc.handle };
  return page.evaluate((w) => {
    const out = {};
    for (const k of Object.keys(w)) {
      const p = w[k]; if (!p) continue;
      if (p.sel) { out[k] = p.sel; continue; }
      const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
      const stack = document.elementsFromPoint(cx, cy);
      const el = stack.find((e) => { const r = e.getBoundingClientRect(); return Math.abs(r.left - p.x) < 2 && Math.abs(r.top - p.y) < 2 && Math.abs(r.width - p.w) < 2; }) || stack[0];
      if (el) { el.setAttribute('data-aegnt-slider', k); out[k] = '[data-aegnt-slider="' + k + '"]'; }
    }
    return out;
  }, want);
}

async function rectOf(page, sel) {
  return page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }, sel);
}

// ───────────────────────── 纯函数：拼图块掩码 / 找缺口 ─────────────────────────
/** 由滑块小图的透明通道得到拼图块形状。没有透明（整张不透明）返回 null */
function buildMask(slot, alphaThr = 128) {
  const { w, h, data } = slot;
  const m = new Uint8Array(w * h);
  let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1, transparent = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = data[(y * w + x) * 4 + 3];
    if (a < 250) transparent++;
    if (a >= alphaThr) { m[y * w + x] = 1; n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (!n || transparent < w * h * 0.15) return null;   // 一张不透明的图：不是「带透明通道的拼图块」
  return { w, h, mask: m, area: n, bbox: { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 } };
}

function lumOf(img) {
  const { w, h, data } = img; const L = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) L[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  return L;
}
function sobelOf(L, w, h) {
  const G = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const gx = -L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1] + L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1];
    const gy = -L[i - w - 1] - 2 * L[i - w] - L[i - w + 1] + L[i + w - 1] + 2 * L[i + w] + L[i + w + 1];
    G[i] = Math.sqrt(gx * gx + gy * gy);
  }
  return G;
}

/** 以拼图块 bbox 左上角为原点，算出：内部点 / 内部（腐蚀 2px 后，躲开白描边）/ 外圈（外 3~6px）/ 边界点 */
function shapeSets(pm) {
  const { bbox } = pm; const PAD = 8;
  const W = bbox.w + PAD * 2, H = bbox.h + PAD * 2;
  const inM = new Uint8Array(W * H);
  for (let y = 0; y < bbox.h; y++) for (let x = 0; x < bbox.w; x++) if (pm.mask[(bbox.y0 + y) * pm.w + bbox.x0 + x]) inM[(y + PAD) * W + x + PAD] = 1;
  // 到「内/外」的城市距离：多轮 4 邻域膨胀
  const dist = (src, maxD) => { const d = new Int8Array(W * H).fill(-1); let fr = []; for (let i = 0; i < W * H; i++) if (src[i]) { d[i] = 0; fr.push(i); } for (let k = 1; k <= maxD; k++) { const nx = []; for (const i of fr) { const x = i % W, y = (i / W) | 0; for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const j = yy * W + xx; if (d[j] < 0) { d[j] = k; nx.push(j); } } } fr = nx; } return d; };
  const outside = inM.map((v) => 1 - v);
  const dOut = dist(inM, 6);      // 每个外部点到拼图块的距离
  const dIn = dist(outside, 3);   // 每个内部点到外部的距离
  const inside = [], core = [], ring = [], edge = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, ox = x - PAD, oy = y - PAD;
    if (inM[i]) { inside.push(ox, oy); if (dIn[i] >= 3 || dIn[i] < 0) core.push(ox, oy); if (dIn[i] === 1) edge.push(ox, oy); }
    else if (dOut[i] >= 3 && dOut[i] <= 6) ring.push(ox, oy);
  }
  return { inside, core, ring, edge, bw: bbox.w, bh: bbox.h };
}

/**
 * 在背景图里找缺口。
 *   bg：{w,h,data(RGBA)}；pm：buildMask() 的结果；
 *   opt.row：拼图块 bbox 顶边在背景图里的 y（缺口必须在这一行，±rowTol）；不给就用 pm.bbox.y0（滑块小图和背景图等高时）
 * 返回 { ok, x（缺口 bbox 左边，背景图像素）, y, score, conf, candidates:[{x,score}] }
 */
function findGap(bg, pm, opt = {}) {
  const rowTol = opt.rowTol != null ? opt.rowTol : 3;
  const row = Math.round(opt.row != null ? opt.row : pm.bbox.y0);
  const S = shapeSets(pm);
  const L = lumOf(bg), G = sobelOf(L, bg.w, bg.h);
  let gAll = 0; for (let i = 0; i < G.length; i++) gAll += G[i]; gAll = gAll / G.length + 1e-3;
  const mean = (pts, gx, gy, arr) => { let s = 0, n = 0; for (let k = 0; k < pts.length; k += 2) { const x = gx + pts[k], y = gy + pts[k + 1]; if (x < 0 || y < 0 || x >= bg.w || y >= bg.h) continue; s += arr[y * bg.w + x]; n++; } return n ? s / n : NaN; };
  const best = [];   // 每个 x 取各 dy 里最好的
  const xMax = bg.w - S.bw;
  for (let gx = 0; gx <= xMax; gx++) {
    let bs = -1e9, by = row;
    for (let dy = -rowTol; dy <= rowTol; dy++) {
      const gy = row + dy; if (gy < 0 || gy + S.bh > bg.h) continue;
      const mi = mean(S.core, gx, gy, L), mr = mean(S.ring, gx, gy, L);
      if (!(mi === mi) || !(mr === mr)) continue;
      const dark = (mr - mi) / 255;                       // 缺口里面比周围暗
      const edge = mean(S.edge, gx, gy, G) / gAll;        // 轮廓线上有明显的明暗突变
      const sc = dark + 0.04 * Math.min(edge, 8);
      if (sc > bs) { bs = sc; by = gy; }
    }
    best.push({ x: gx, y: by, score: bs });
  }
  // 非极大值抑制：相距 < 拼图块宽度一半的只留最高的
  const sorted = best.slice().sort((a, b) => b.score - a.score);
  const picks = [];
  for (const c of sorted) { if (picks.every((p) => Math.abs(p.x - c.x) >= Math.max(6, S.bw / 2))) picks.push(c); if (picks.length >= 4) break; }
  if (!picks.length) return { ok: false, error: '背景图里没有可比对的位置' };
  const a = picks[0], b = picks[1] || { score: 0 };
  const conf = Math.max(0, Math.min(1, (a.score - Math.max(b.score, 0)) / (Math.abs(a.score) + 0.05)));
  return { ok: true, x: a.x, y: a.y, score: a.score, conf, candidates: picks.map((p) => ({ x: p.x, score: +p.score.toFixed(3) })), bw: S.bw, bh: S.bh };
}

// ───────────────────────── 拖动 ─────────────────────────
/** 闭环拖动：按住 → 边拖边读拼图块位置 → 对准 target 再松手。getPos()：拼图块 bbox 左边的屏幕 x；target：要到的屏幕 x */
async function dragLoop(page, handle, getPos, target, ratioGuess, log) {
  const cx = handle.x + handle.w / 2 + rnd(-handle.w * 0.15, handle.w * 0.15);
  const cy = handle.y + handle.h / 2 + rnd(-handle.h * 0.15, handle.h * 0.15);
  const p0 = await getPos();
  let k = ratioGuess > 0.3 && ratioGuess < 3 ? ratioGuess : 1;   // 拼图块移动 1px 需要手柄移动多少 px（先猜，拖起来再校准）
  await page.mouse.move(cx + rnd(-60, -20), cy + rnd(-30, 30), { steps: 4 });
  await sleep(rnd(120, 260));
  await page.mouse.move(cx, cy, { steps: 3 });
  await sleep(rnd(60, 140));
  await page.mouse.down();
  await sleep(rnd(90, 180));
  let hx = 0;   // 手柄已移动的距离
  const wob = () => cy + Math.sin(hx / 23) * 1.2 + rnd(-0.6, 0.6);
  const moveBy = async (delta, ms) => {   // 手柄再移动 delta px：先快后慢
    const steps = Math.max(3, Math.min(26, Math.round(Math.abs(delta) / 4)));
    const from = hx;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps, e = 1 - Math.pow(1 - t, 2.4);
      hx = from + delta * e;
      await page.mouse.move(cx + hx, wob());
      await sleep((ms / steps) * rnd(0.7, 1.35));
    }
  };
  // 第一段：先走约 40%，测出真实比例
  const d0 = (target - p0) * k;
  await moveBy(d0 * 0.4, rnd(260, 380));
  let pos = await getPos();
  if (pos != null && p0 != null && Math.abs(hx) > 10 && Math.abs(pos - p0) > 3) { k = Math.abs(hx / (pos - p0)); log && log('比例校准 k=' + k.toFixed(3)); }
  // 第二段：走到目标附近（略停一下，人手到快对准时会放慢）
  pos = await getPos();
  await moveBy((target - pos) * k * 0.92, rnd(300, 460));
  await sleep(rnd(40, 110));
  // 第三段：微调，最多 6 次
  let err = 0;
  for (let i = 0; i < 6; i++) {
    pos = await getPos(); err = target - pos;
    if (Math.abs(err) <= 1.2) break;
    const step = Math.abs(err * k) < 1 ? Math.sign(err) : err * k;
    await moveBy(step, rnd(70, 150));
    await sleep(rnd(50, 120));
  }
  pos = await getPos(); err = target - pos;
  await sleep(rnd(120, 300));
  await page.mouse.up();
  return { err, k, handleMoved: hx };
}

/** 松手后判断结果：'passed'（验证码框消失）| 'failed'（拼图块弹回 / 提示失败）| 'unknown' */
async function judge(page, loc, piece0Left) {
  const t0 = Date.now(); let last = '';
  while (Date.now() - t0 < 3200) {
    await sleep(350);
    const st = await page.evaluate((hdSel, pcSel, boxSel) => {
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
      const hd = hdSel && document.querySelector(hdSel), pc = pcSel && document.querySelector(pcSel), bx = boxSel && document.querySelector(boxSel);
      const txt = ((bx || document.body).innerText || '').slice(0, 200);
      return { gone: !vis(hd) || (bx ? !vis(bx) : false), pcLeft: pc ? pc.getBoundingClientRect().left : null, txt };
    }, loc.sel.handle, loc.sel.piece, loc.sel.box);
    last = st.txt;
    if (st.gone) return { state: 'passed', txt: last };
    if (/验证通过|验证成功|成功/.test(st.txt) && !/失败|不成功/.test(st.txt)) return { state: 'passed', txt: last };
    if (/失败|重试|不正确|错误|再试/.test(st.txt)) return { state: 'failed', txt: last };
    if (piece0Left != null && st.pcLeft != null && Math.abs(st.pcLeft - piece0Left) < 2 && Date.now() - t0 > 900) return { state: 'failed', txt: last };   // 拼图块弹回起点
  }
  return { state: 'unknown', txt: last };
}

/**
 * 解一次滑块验证码。a: { gap_x?, gap_ratio?, bg_selector?, piece_selector?, handle_selector?, track_selector?, min_conf? }
 *   gap_x     缺口左边在「背景大图原始像素」里的 x（图特写里数出来的）
 *   gap_ratio 缺口左边占背景图宽度的比例 0~1（模型看特写估的）
 * 返回 { passed, state, text }；找不到验证码 / 识别不出来 → throw
 */
async function solve(page, a = {}, log = () => {}) {
  const loc = await locate(page, { bg: a.bg_selector, piece: a.piece_selector, handle: a.handle_selector, track: a.track_selector });
  if (!loc.found) throw new Error('solve_slider：页面上没找到滑块验证码（没有「背景大图 + 拖动手柄」）。先 screenshot 看看是不是验证码已经消失 / 还没弹出来；站点特殊的话用 bg_selector / piece_selector / handle_selector 指定');
  log('识别到验证码：' + loc.preset);
  const sel = await tagParts(page, loc);
  loc.sel = Object.assign({ box: loc.box && loc.box.sel }, sel);
  const bgR = await rectOf(page, loc.sel.bg), hdR = await rectOf(page, loc.sel.handle);
  const pcR = loc.sel.piece ? await rectOf(page, loc.sel.piece) : null;
  if (!bgR || !hdR) throw new Error('solve_slider：验证码元素刚刚消失了，重新 screenshot 确认');
  const bgNat = loc.bg.nat, scaleX = bgR.w / (bgNat.w || bgR.w), scaleY = bgR.h / (bgNat.h || bgR.h);

  // —— 缺口位置（背景图原始像素） ——
  let gapNat = null, how = '', info = {}, pieceMinX = 0;
  let pm = null;
  if (loc.sel.piece) {
    const sl = await readImage(page, loc.sel.piece);
    if (sl.img) pm = buildMask(sl.img);
  }
  if (pm) pieceMinX = pm.bbox.x0;
  if (a.gap_x != null && Number.isFinite(Number(a.gap_x))) { gapNat = Number(a.gap_x); how = '模型看图给的 gap_x'; }
  else if (a.gap_ratio != null && Number.isFinite(Number(a.gap_ratio))) { gapNat = Number(a.gap_ratio) * bgNat.w; how = '模型看图给的 gap_ratio'; }
  else {
    if (!pm) throw new Error('solve_slider：读不到滑块小图的透明通道，没法自动找缺口。看特写截图估一下缺口左边占背景图宽度的比例，用 {"type":"solve_slider","gap_ratio":0.46} 再调用一次');
    const bgImg = await readImage(page, loc.sel.bg);
    if (!bgImg.img) throw new Error('solve_slider：读不到背景图像素（' + bgImg.err + '）。看特写截图估一下缺口左边占背景图宽度的比例，用 gap_ratio 再调用');
    // 拼图块 bbox 顶边在背景图里的 y：滑块小图在页面里的位置 + 块在小图里的位置
    const pcScaleY = pcR ? pcR.h / pm.h : scaleY;
    const rowNat = pcR ? ((pcR.y - bgR.y) + pm.bbox.y0 * pcScaleY) / scaleY : pm.bbox.y0;
    const g = findGap(bgImg.img, pm, { row: rowNat });
    if (!g.ok) throw new Error('solve_slider：' + g.error);
    info = g;
    const minConf = a.min_conf != null ? Number(a.min_conf) : 0.12;
    log('缺口候选 ' + JSON.stringify(g.candidates) + ' 置信 ' + g.conf.toFixed(2));
    if (g.conf < minConf) throw new Error('solve_slider：缺口位置不确定（最佳候选 x=' + g.x + '，次优 x=' + (g.candidates[1] ? g.candidates[1].x : '无') + '，置信 ' + g.conf.toFixed(2) + '）。不要盲拖：看特写截图——缺口是和拼图块「同一水平线」上的那个暗色拼图形状（别的高度上形状相似的暗块是干扰项）——估出它左边占背景图宽度的比例，用 {"type":"solve_slider","gap_ratio":0.xx} 再调用');
    gapNat = g.x; how = '自动识别';
  }
  // —— 换算成屏幕坐标 ——
  const pcScaleX = pcR && pm ? pcR.w / pm.w : scaleX;
  const targetLeft = bgR.x + gapNat * scaleX;                                   // 拼图块左边要到的屏幕 x
  const getPos = async () => { const r = await rectOf(page, loc.sel.piece || loc.sel.handle); if (!r) return null; return loc.sel.piece ? r.x + pieceMinX * pcScaleX : r.x; };
  const piece0 = await getPos();
  if (!loc.sel.piece) throw new Error('solve_slider：没找到滑块小图（拼图块），没法闭环对准。用 piece_selector 指定，或看特写估 gap_ratio 后用 handle 手动 swipe');
  const trackR = loc.sel.track ? await rectOf(page, loc.sel.track) : null;
  const handleTravel = trackR ? trackR.w - hdR.w : bgR.w - hdR.w, pieceTravel = bgR.w - (pcR ? pcR.w : hdR.w);
  const ratioGuess = pieceTravel > 10 ? handleTravel / pieceTravel : 1;
  if (targetLeft - piece0 < 3) throw new Error('solve_slider：算出的缺口（屏幕 x=' + Math.round(targetLeft) + '）不在拼图块右边（x=' + Math.round(piece0) + '），识别可能错了；用 gap_ratio 手动指定，或先点验证码的「刷新」换一张');
  log('缺口 x=' + gapNat.toFixed(1) + '（' + how + '），屏幕目标 ' + targetLeft.toFixed(1) + '，拼图块现在 ' + piece0.toFixed(1));
  const dr = await dragLoop(page, hdR, getPos, targetLeft, ratioGuess, log);
  const res = await judge(page, loc, piece0);
  return { passed: res.state === 'passed', state: res.state, text: res.txt, gapX: gapNat, how, conf: info.conf, candidates: info.candidates, residualPx: +dr.err.toFixed(1), k: +dr.k.toFixed(3), preset: loc.preset };
}

module.exports = { PRESETS, locate, detect, closeup, readImage, buildMask, findGap, shapeSets, dragLoop, judge, solve };
