'use strict';
/* 通用手势引擎（给 aegnt-browser 用）
 *
 * 目标：AI 想做什么手势就做什么，不再只有「点 / 滑」两种写死的动作。
 * 核心只有一个原语：gesture —— 一条时间线上的若干根「手指 / 鼠标」，每根有关键帧 {x,y,t}：
 *   第一个关键帧 = 按下，最后一个关键帧 = 抬起，中间按时间线性（或缓动）插值移动。
 * 长按 = 两个关键帧位置相同、时间差 3000；滑动 = 位置不同；捏合 = 两根手指；任意轨迹 = 多个关键帧。
 * 另外还提供 steps 写法（down / move / up / wait 一步一步写）和一批简写（long_press / double_tap / drag / path / pinch / rotate / wheel ...），
 * 简写全部是编译成同一套时间线，再由同一个执行器播放。
 *
 * 触摸视口（手机画面）发真触摸（CDP Input.dispatchTouchEvent，多指一次发出所有活动的触点），
 * 电脑画面发真鼠标（Input.dispatchMouseEvent，支持左 / 中 / 右键、clickCount、修饰键）。
 * 出错时一定把按着的手指 / 鼠标键松开，不会让页面卡在「按下」状态。
 */

const { sleep } = require('../core/util');
const clampN = (n, a, b) => Math.max(a, Math.min(b, n));

const MAX_DURATION_MS = 30000;   // 单个手势最长 30 秒（长按 / 慢拖都够用；一次 browser 调用总上限约 85 秒）
const MAX_POINTERS = 5;
const TICK_MS = 16;
const MAX_MOVE_EVENTS = 1200;
const TAP_MS = 50;
const MAX_SNAPS = 4;

const TYPE_SRC = [
  'gesture', 'gestures',
  'long_press', 'longpress', 'long_tap', 'long_click', 'hold', 'press_hold', 'press_and_hold',
  'double_tap', 'double_click', 'triple_tap', 'triple_click',
  'right_click', 'context_click', 'middle_click',
  'drag', 'drag_drop', 'drag_and_drop',
  'path', 'trace', 'draw',
  'pinch', 'zoom', 'rotate', 'two_finger_tap',
  'wheel', 'mouse_move',
  'pointer_down', 'pointer_move', 'pointer_up', 'pointer_release',
  'mouse_down', 'mouse_up', 'touch_start', 'touch_move', 'touch_end',
  'key_down', 'key_up',
].join('|');
const TYPE_RE = new RegExp('^(' + TYPE_SRC + ')$', 'i');
const isGestureType = (t) => TYPE_RE.test(String(t || ''));

const MOD_BITS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, shift: 8 };
const BTN = { left: { name: 'left', mask: 1 }, right: { name: 'right', mask: 2 }, middle: { name: 'middle', mask: 4 } };
const EASE = {
  linear: (t) => t,
  ease: (t) => t * t * (3 - 2 * t),
  'ease-in': (t) => t * t,
  'ease-out': (t) => 1 - (1 - t) * (1 - t),
  'ease-in-out': (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
};

function modsOf(a) {
  let m = a && (a.modifiers != null ? a.modifiers : a.modifier != null ? a.modifier : a.keys);
  if (m == null) return 0;
  if (typeof m === 'string') m = m.split(/[+,\s]+/);
  if (!Array.isArray(m)) return 0;
  let bits = 0;
  m.forEach((k) => { bits |= MOD_BITS[String(k).toLowerCase()] || 0; });
  return bits;
}
function btnOf(v) { return BTN[String(v || 'left').toLowerCase()] || BTN.left; }
function viewportOf(page) { return (page.viewport && page.viewport()) || { width: 390, height: 844 }; }

/* ───────── 坐标 / 元素定位 ───────── */
// 视口像素；x、y 都在 0~1 之间当比例。超出视口的夹到边缘（手势经常故意滑出屏幕边缘）
function softPoint(vp, x, y) {
  x = Number(x); y = Number(y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('坐标必须是数字（x、y）');
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) { x *= vp.width; y *= vp.height; }
  const cx = clampN(x, 0, vp.width), cy = clampN(y, 0, vp.height);
  return { x: cx, y: cy, clamped: cx !== x || cy !== y };
}
async function centerOf(el) {
  try { await el.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'center' })); } catch (_) { /* 滚不动也继续取位置 */ }
  const b = await el.boundingBox();
  if (!b || !(b.width > 0 || b.height > 0)) throw new Error('元素没有可见位置（被隐藏或在屏幕外）');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
// 一个「点」可以写成 [x,y] / [x,y,t] / {x,y,t} / {ref|selector|text, offset:{x,y}, t}；没写位置返回 null
async function resolvePt(page, s, deps) {
  if (Array.isArray(s)) s = { x: s[0], y: s[1], t: s[2] };
  if (!s || typeof s !== 'object') return null;
  const vp = viewportOf(page);
  let c = null, via = '';
  if (s.ref != null && deps.elByRef) { c = await centerOf(await deps.elByRef(page, s.ref)); via = 'ref ' + s.ref; }
  else if (s.selector && deps.findInFrames) { c = await centerOf(await deps.findInFrames(page, String(s.selector), 3000)); via = String(s.selector); }
  else if (s.text && deps.findByText) { c = await centerOf(await deps.findByText(page, String(s.text))); via = '「' + String(s.text).slice(0, 12) + '」'; }
  else if (s.x != null && s.y != null) { const p = softPoint(vp, s.x, s.y); c = { x: p.x, y: p.y }; if (p.clamped) via = '（超出视口，已夹到边缘）'; }
  else return null;
  const off = s.offset || {};
  const ox = Number(off.x != null ? off.x : s.dx) || 0, oy = Number(off.y != null ? off.y : s.dy) || 0;
  const x = clampN(c.x + ox, 0, vp.width), y = clampN(c.y + oy, 0, vp.height);
  return { x, y, t: s.t != null ? Number(s.t) : undefined, via };
}

/* ───────── 规格 → 笔画（stroke）：{ pid, button, force, hover, points:[{x,y,t}] } ───────── */
async function strokesFromPointers(page, a, deps) {
  const list = Array.isArray(a.pointers) ? a.pointers : Array.isArray(a.fingers) ? a.fingers : null;
  if (!list || !list.length) return null;
  if (list.length > MAX_POINTERS) throw new Error('gesture 最多同时 ' + MAX_POINTERS + ' 根手指');
  const dur = a.duration != null ? clampN(Number(a.duration) || 0, 0, MAX_DURATION_MS) : null;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i] || {};
    const raw = Array.isArray(p) ? p : (p.points || p.path || p.keyframes);
    if (!Array.isArray(raw) || !raw.length) throw new Error('gesture.pointers[' + i + '] 需要 points（关键帧数组，如 [{"x":100,"y":200,"t":0},{"x":100,"y":200,"t":3000}]）');
    const pts = [];
    for (let k = 0; k < raw.length; k++) {
      const r = await resolvePt(page, raw[k], deps);
      if (!r) throw new Error('gesture.pointers[' + i + '].points[' + k + '] 没有位置（要 x,y 或 ref / selector / text）');
      pts.push(r);
    }
    // 没写 t：按 duration（默认 400ms）平均分布；写了一部分的：缺的用前一个 t 补上
    const total = dur != null ? dur : 400;
    const anyT = raw.some((q) => (Array.isArray(q) ? q[2] : (q && q.t)) != null);
    pts.forEach((r, k) => {
      if (r.t != null && Number.isFinite(r.t)) return;
      r.t = anyT ? (k === 0 ? 0 : pts[k - 1].t) : (pts.length === 1 ? 0 : total * k / (pts.length - 1));
    });
    out.push({ pid: p.id != null ? p.id : i, button: p.button || a.button || 'left', force: p.force != null ? p.force : a.force, hover: !!(p.hover || a.hover), points: pts });
  }
  return out;
}
// steps 写法：[{do:"down",x,y,id?},{do:"wait",ms:3000},{do:"move",x,y,ms:300},{do:"up"}]。move 可用 moves:[{id,x,y},...] 让多根手指同时动
async function strokesFromSteps(page, a, deps) {
  const steps = Array.isArray(a.steps) ? a.steps : null;
  if (!steps || !steps.length) return null;
  let cur = 0;
  const open = new Map();   // pid -> 正在按着的笔画
  const done = [];
  const hold = (st) => { const lp = st.points[st.points.length - 1]; if (lp.t < cur) st.points.push({ x: lp.x, y: lp.y, t: cur }); };
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] || {};
    const op = String(s.do || s.op || s.type || s.action || '').toLowerCase();
    const pid = s.id != null ? s.id : 0;
    if (op === 'wait' || op === 'sleep' || op === 'pause') { cur += clampN(Number(s.ms != null ? s.ms : s.duration) || 0, 0, MAX_DURATION_MS); continue; }
    if (op === 'down' || op === 'press' || op === 'start') {
      const r = await resolvePt(page, s, deps);
      if (!r) throw new Error('steps[' + i + '] down 需要位置（x,y 或 ref / selector / text）');
      if (open.has(pid)) throw new Error('steps[' + i + ']：手指 ' + pid + ' 已经按着了，先 up');
      if (open.size >= MAX_POINTERS) throw new Error('gesture 最多同时 ' + MAX_POINTERS + ' 根手指');
      const st = { pid, button: s.button || a.button || 'left', force: s.force != null ? s.force : a.force, hover: false, points: [{ x: r.x, y: r.y, t: cur }] };
      open.set(pid, st); done.push(st); continue;
    }
    if (op === 'move' || op === 'drag') {
      const ms = clampN(Number(s.ms != null ? s.ms : s.duration) || 0, 0, MAX_DURATION_MS);
      const targets = Array.isArray(s.moves) ? s.moves : [Object.assign({ id: pid }, s)];
      for (const m of targets) {
        const mp = m.id != null ? m.id : 0;
        const st = open.get(mp);
        if (!st) throw new Error('steps[' + i + ']：手指 ' + mp + ' 没有按下，move 之前要先 down');
        const r = await resolvePt(page, m, deps);
        if (!r) throw new Error('steps[' + i + '] move 需要位置');
        hold(st);
        st.points.push({ x: r.x, y: r.y, t: cur + ms });
      }
      cur += ms; continue;
    }
    if (op === 'up' || op === 'release' || op === 'end') {
      const ids = s.id != null ? [pid] : [...open.keys()];
      for (const k of ids) { const st = open.get(k); if (!st) continue; hold(st); open.delete(k); }
      continue;
    }
    throw new Error('steps[' + i + '] 不认识的 do：' + op + '（down / move / up / wait）');
  }
  // 没写 up 的：在时间线末尾松开
  for (const st of open.values()) { hold(st); }
  return done;
}

/* ───────── 简写 → 笔画 ───────── */
function seg(from, to, t0, t1) { return [{ x: from.x, y: from.y, t: t0 }, { x: to.x, y: to.y, t: t1 }]; }
async function targetOf(page, a, deps, what) {
  const r = await resolvePt(page, a, deps);
  if (!r) throw new Error(what + ' 需要位置：x、y（视口像素，或 0~1 比例），或 ref / selector / text');
  return r;
}
async function fromTo(page, a, deps, what) {
  const f = a.from != null ? await resolvePt(page, a.from, deps) : await resolvePt(page, { x: a.x1, y: a.y1, ref: a.ref, selector: a.selector, text: a.text }, deps);
  const t = a.to != null ? await resolvePt(page, a.to, deps) : await resolvePt(page, { x: a.x2, y: a.y2, ref: a.to_ref, selector: a.to_selector, text: a.to_text }, deps);
  if (!f || !t) throw new Error(what + ' 需要起点和终点：{"from":{x,y 或 ref/selector/text},"to":{...}}，或 x1,y1,x2,y2');
  return { f, t };
}
const durOf = (a, def, min, max) => clampN(Number(a.duration != null ? a.duration : a.ms != null ? a.ms : a.hold_ms != null ? a.hold_ms : def) || def, min == null ? 0 : min, max == null ? MAX_DURATION_MS : max);

async function compileShorthand(page, a, type, deps) {
  const vp = viewportOf(page);
  const btn = a.button || 'left';
  const base = { button: btn, force: a.force, hover: false };
  if (/^(long_press|longpress|long_tap|long_click|hold|press_hold|press_and_hold)$/.test(type)) {
    const p = await targetOf(page, a, deps, type);
    const d = durOf(a, 800, 50);
    return { strokes: [Object.assign({ pid: 0, points: seg(p, p, 0, d) }, base)], note: '按住 ' + d + 'ms 后松开', first: p };
  }
  if (/^(double_tap|double_click|triple_tap|triple_click)$/.test(type)) {
    const p = await targetOf(page, a, deps, type);
    const n = /^triple/.test(type) ? 3 : clampN(parseInt(a.count, 10) || 2, 2, 5);
    const gap = clampN(Number(a.gap) || 90, 30, 400);
    const strokes = [];
    for (let k = 0; k < n; k++) strokes.push(Object.assign({ pid: 0, points: seg(p, p, k * (TAP_MS + gap), k * (TAP_MS + gap) + TAP_MS) }, base));
    return { strokes, note: n + ' 连击', first: p };
  }
  if (/^(right_click|context_click|middle_click)$/.test(type)) {
    const p = await targetOf(page, a, deps, type);
    const b = type === 'middle_click' ? 'middle' : 'right';
    return { strokes: [{ pid: 0, button: b, force: a.force, hover: false, points: seg(p, p, 0, TAP_MS) }], note: (b === 'middle' ? '中键' : '右键') + '点击', first: p, device: 'mouse' };
  }
  if (/^(drag|drag_drop|drag_and_drop)$/.test(type)) {
    const { f, t } = await fromTo(page, a, deps, type);
    const holdMs = clampN(Number(a.hold_ms != null ? a.hold_ms : a.press_ms) || 0, 0, 10000);   // 先按住不动多久再开始拖（列表排序这类要长按才能拿起）
    const move = clampN(Number(a.duration) || 600, 50, MAX_DURATION_MS);
    const settle = clampN(Number(a.settle_ms) || 80, 0, 5000);   // 到位后先停一下再松手
    const via = [];
    for (const v of (Array.isArray(a.via) ? a.via : [])) { const r = await resolvePt(page, v, deps); if (r) via.push(r); }
    const pts = [{ x: f.x, y: f.y, t: 0 }];
    if (holdMs > 0) pts.push({ x: f.x, y: f.y, t: holdMs });
    const wp = via.concat([t]);
    wp.forEach((r, k) => pts.push({ x: r.x, y: r.y, t: holdMs + move * (k + 1) / wp.length }));
    if (settle > 0) pts.push({ x: t.x, y: t.y, t: holdMs + move + settle });
    return { strokes: [Object.assign({ pid: 0, points: pts }, base)], note: '拖动' + (holdMs ? '（先按住 ' + holdMs + 'ms）' : ''), first: f, easing: a.easing || 'ease-in-out' };
  }
  if (/^(path|trace|draw)$/.test(type)) {
    const raw = Array.isArray(a.points) ? a.points : Array.isArray(a.path) ? a.path : null;
    if (!raw || raw.length < 2) throw new Error(type + ' 需要 points（至少 2 个点，如 [[100,200],[200,300],[100,400]]，或 {x,y} / {ref} / {text} 的数组）');
    const pts = [];
    for (let k = 0; k < raw.length; k++) { const r = await resolvePt(page, raw[k], deps); if (!r) throw new Error(type + '.points[' + k + '] 没有位置'); pts.push(r); }
    let len = 0; const cum = [0];
    for (let k = 1; k < pts.length; k++) { len += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y); cum.push(len); }
    const total = a.duration != null ? clampN(Number(a.duration) || 0, 50, MAX_DURATION_MS) : clampN(Math.round(len / 0.5), 300, 6000);   // 默认 0.5 像素 / 毫秒，匀速走完
    const holdMs = clampN(Number(a.hold_ms) || 0, 0, 10000);
    const kf = [];
    if (holdMs > 0) kf.push({ x: pts[0].x, y: pts[0].y, t: 0 });
    pts.forEach((r, k) => kf.push({ x: r.x, y: r.y, t: holdMs + (len > 0 ? total * cum[k] / len : total * k / (pts.length - 1)) }));
    return { strokes: [Object.assign({ pid: 0, points: kf }, base)], note: '沿 ' + pts.length + ' 个点的轨迹走 ' + Math.round(total) + 'ms', first: pts[0], easing: 'linear' };
  }
  if (/^(pinch|zoom|rotate|two_finger_tap)$/.test(type)) {
    const c = (await resolvePt(page, a.center || a, deps)) || { x: vp.width / 2, y: vp.height / 2 };
    if (type === 'two_finger_tap') {
      const gapPx = clampN(Number(a.distance) || 60, 20, Math.min(vp.width, vp.height));
      const p1 = { x: clampN(c.x - gapPx / 2, 0, vp.width), y: c.y }, p2 = { x: clampN(c.x + gapPx / 2, 0, vp.width), y: c.y };
      return { strokes: [{ pid: 0, points: seg(p1, p1, 0, TAP_MS * 2), force: a.force }, { pid: 1, points: seg(p2, p2, 0, TAP_MS * 2), force: a.force }], note: '双指点按', first: c, device: 'touch' };
    }
    const d0 = clampN(Number(a.distance) || Math.min(vp.width, vp.height) * 0.3, 20, Math.max(vp.width, vp.height));   // 两指起始间距（像素）
    const scale = a.scale != null ? Number(a.scale) : (type === 'rotate' ? 1 : type === 'zoom' ? 2 : 0.5);
    if (!(scale > 0)) throw new Error(type + ' 的 scale 必须 > 0（>1 两指张开 = 放大，<1 两指合拢 = 缩小）');
    const rot = a.rotate != null ? Number(a.rotate) : (type === 'rotate' ? 90 : 0);   // 总共转多少度（顺时针为正）
    const ang0 = (Number(a.angle) || 0) * Math.PI / 180;
    const dur = durOf(a, 500, 80);
    const n = Math.max(2, Math.ceil(Math.abs(rot) / 15) + 1);
    const A = [], B = [];
    for (let k = 0; k < n; k++) {
      const u = k / (n - 1), d = d0 + (d0 * scale - d0) * u, ang = ang0 + (rot * Math.PI / 180) * u;
      const dx = Math.cos(ang) * d / 2, dy = Math.sin(ang) * d / 2, t = dur * u;
      A.push({ x: clampN(c.x - dx, 0, vp.width), y: clampN(c.y - dy, 0, vp.height), t });
      B.push({ x: clampN(c.x + dx, 0, vp.width), y: clampN(c.y + dy, 0, vp.height), t });
    }
    return { strokes: [{ pid: 0, points: A, force: a.force }, { pid: 1, points: B, force: a.force }], note: (rot ? '旋转 ' + rot + '°' : '') + (scale !== 1 ? (rot ? '，' : '') + '缩放 ×' + scale : ''), first: c, device: 'touch', easing: a.easing || 'ease-out' };
  }
  if (type === 'mouse_move') {
    const raw = Array.isArray(a.points) ? a.points : null;
    const pts = [];
    for (const r0 of (raw || [a])) { const r = await resolvePt(page, r0, deps); if (r) pts.push(r); }
    if (!pts.length) throw new Error('mouse_move 需要位置：x、y，或 ref / selector / text，或 points 数组');
    const d = durOf(a, 250, 0, 10000);
    const kf = pts.length === 1 ? [{ x: pts[0].x, y: pts[0].y, t: 0 }, { x: pts[0].x, y: pts[0].y, t: Math.min(d, 60) }] : pts.map((r, k) => ({ x: r.x, y: r.y, t: d * k / (pts.length - 1) }));
    return { strokes: [{ pid: 0, button: 'left', hover: true, points: kf }], note: '鼠标移动（悬停）', first: pts[0], device: 'mouse', easing: 'linear' };
  }
  throw new Error('不认识的手势：' + type);
}

/* ───────── 笔画 → 事件时间线 ───────── */
function posAt(points, t, ease) {
  if (t <= points[0].t) return points[0];
  const last = points[points.length - 1];
  if (t >= last.t) return last;
  let i = 0;
  while (i < points.length - 2 && points[i + 1].t < t) i++;
  const p0 = points[i], p1 = points[i + 1], dt = p1.t - p0.t;
  if (dt <= 0) return p1;
  const u = ease((t - p0.t) / dt);
  return { x: p0.x + (p1.x - p0.x) * u, y: p0.y + (p1.y - p0.y) * u };
}
function normalizeStroke(st) {
  st.points = st.points.map((p) => ({ x: p.x, y: p.y, t: clampN(Math.round(p.t), 0, MAX_DURATION_MS) })).sort((a, b) => a.t - b.t);
  if (st.points.length === 1) st.points.push({ x: st.points[0].x, y: st.points[0].y, t: st.points[0].t + TAP_MS });
  if (st.points[st.points.length - 1].t === st.points[0].t && !st.hover) st.points[st.points.length - 1].t += TAP_MS;   // 按下和抬起不能同一毫秒：至少按 50ms，页面才认得出是一次点按
  return st;
}
function compileEvents(strokes, easeName) {
  const ease = EASE[String(easeName || 'linear').toLowerCase()] || EASE.linear;
  let tick = TICK_MS, events = [];
  for (let attempt = 0; attempt < 7; attempt++) {
    events = [];
    const times = new Set();
    let end = 0;
    strokes.forEach((s) => s.points.forEach((p) => { times.add(p.t); if (p.t > end) end = p.t; }));
    for (let t = 0; t <= end; t += tick) times.add(t);
    const sorted = [...times].sort((a, b) => a - b);
    strokes.forEach((s, idx) => {
      const t0 = s.points[0].t, t1 = s.points[s.points.length - 1].t;
      let lx = s.points[0].x, ly = s.points[0].y;
      events.push({ t: t0, kind: s.hover ? 'move' : 'down', idx, x: lx, y: ly });
      for (const tm of sorted) {
        if (tm <= t0 || tm >= t1) continue;
        const p = posAt(s.points, tm, ease);
        if (Math.abs(p.x - lx) < 0.01 && Math.abs(p.y - ly) < 0.01) continue;
        events.push({ t: tm, kind: 'move', idx, x: p.x, y: p.y }); lx = p.x; ly = p.y;
      }
      const pe = s.points[s.points.length - 1];
      if (Math.abs(pe.x - lx) >= 0.01 || Math.abs(pe.y - ly) >= 0.01) events.push({ t: t1, kind: 'move', idx, x: pe.x, y: pe.y });
      if (!s.hover) events.push({ t: t1, kind: 'up', idx, x: pe.x, y: pe.y });
    });
    if (events.filter((e) => e.kind === 'move').length <= MAX_MOVE_EVENTS) break;
    tick *= 2;   // 太长太密：放稀一点（长时间慢拖）
  }
  const ord = { down: 0, move: 1, up: 2 };
  events.sort((a, b) => a.t - b.t || ord[a.kind] - ord[b.kind] || a.idx - b.idx);
  return events;
}

/* ───────── 派发器：把「按下 / 移动 / 抬起」变成 CDP 输入事件 ───────── */
async function openCdp(page) {
  return typeof page.createCDPSession === 'function' ? await page.createCDPSession() : await page.target().createCDPSession();
}
class Dispatcher {
  constructor(cdp, device, mods) {
    this.c = cdp; this.device = device; this.mods = mods || 0;
    this.active = new Map();   // key -> { x, y, force, button }
    this.last = { t: 0, x: 0, y: 0, n: 0, btn: '' };
    this.cc = 1;
    this.pos = { x: 0, y: 0 };
    this.n = 0;                // 已派发的事件数
  }
  _send(method, params) { this.n++; return this.c.send(method, params); }
  _touchPts() { return [...this.active.entries()].map(([k, p], i) => { const o = { x: p.x, y: p.y, id: Number(p.tid) }; if (p.force != null && Number.isFinite(Number(p.force))) o.force = Number(p.force); return o; }); }
  async down(list) {
    if (this.device === 'touch') {
      for (const d of list) this.active.set(d.key, { x: d.x, y: d.y, force: d.force, tid: this.tidFor(d.key) });
      await this._send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: this._touchPts(), modifiers: this.mods });
    } else {
      const d = list[0], b = btnOf(d.button);
      if (list.length > 1 || this.active.size) throw new Error('鼠标一次只能按一个键；要多指请用触摸（device:"touch"）');
      if (this.pos.x !== d.x || this.pos.y !== d.y || !this.hovered) await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: d.x, y: d.y, button: 'none', buttons: 0, modifiers: this.mods });
      this.hovered = true;
      const now = Date.now();
      this.cc = (now - this.last.t < 500 && Math.hypot(d.x - this.last.x, d.y - this.last.y) < 10 && this.last.btn === b.name) ? this.last.n + 1 : 1;
      this.active.set(d.key, { x: d.x, y: d.y, button: b.name, mask: b.mask });
      this.pos = { x: d.x, y: d.y };
      await this._send('Input.dispatchMouseEvent', { type: 'mousePressed', x: d.x, y: d.y, button: b.name, buttons: b.mask, clickCount: this.cc, modifiers: this.mods });
    }
  }
  tidFor(key) { this._tid = this._tid || new Map(); if (!this._tid.has(key)) this._tid.set(key, this._tid.size + 1); return this._tid.get(key); }
  async move(list) {
    if (this.device === 'touch') {
      for (const d of list) { const p = this.active.get(d.key); if (p) { p.x = d.x; p.y = d.y; } }
      if (!this.active.size) return;
      await this._send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: this._touchPts(), modifiers: this.mods });
    } else {
      const d = list[list.length - 1], p = this.active.get(d.key);
      if (p) { p.x = d.x; p.y = d.y; }
      this.pos = { x: d.x, y: d.y }; this.hovered = true;
      const cur = [...this.active.values()][0];
      await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: d.x, y: d.y, button: cur ? cur.button : 'none', buttons: cur ? cur.mask : 0, modifiers: this.mods });
    }
  }
  async up(keys) {
    if (this.device === 'touch') {
      for (const k of keys) this.active.delete(k);
      if (this.active.size) await this._send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: this._touchPts(), modifiers: this.mods });   // 少了的触点 = 抬起
      else await this._send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers: this.mods });
    } else {
      for (const k of keys) {
        const p = this.active.get(k); if (!p) continue;
        this.active.delete(k);
        await this._send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: p.button, buttons: 0, clickCount: this.cc, modifiers: this.mods });
        this.last = { t: Date.now(), x: p.x, y: p.y, n: this.cc, btn: p.button };
      }
    }
  }
  async releaseAll() { const keys = [...this.active.keys()]; if (keys.length) await this.up(keys); }
}

/* ───────── 播放 ───────── */
// 同一时刻最多有几根手指按着（先后两次点按 = 1，不是 2）
function maxConcurrent(strokes) {
  const ev = [];
  strokes.forEach((s) => { if (s.hover) return; ev.push([s.points[0].t, 1]); ev.push([s.points[s.points.length - 1].t, -1]); });
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);   // 同一毫秒先抬起再按下
  let cur = 0, mx = 0;
  ev.forEach(([, d]) => { cur += d; if (cur > mx) mx = cur; });
  return mx;
}
function pickDevice(page, a, strokes, forced) {
  const vp = viewportOf(page);
  const want = String(a.device || forced || '').toLowerCase();
  if (strokes.every((s) => s.hover)) return 'mouse';
  const multi = maxConcurrent(strokes) > 1;
  const nonLeft = strokes.some((s) => btnOf(s.button).name !== 'left');
  if (want === 'mouse' || want === 'touch') {
    if (want === 'mouse' && multi) throw new Error('鼠标只有一个指针；多指手势（捏合 / 双指）用 device:"touch"（手机画面默认就是触摸）');
    if (want === 'touch' && nonLeft) throw new Error('触摸没有右键 / 中键；用 device:"mouse"');
    return want;
  }
  if (nonLeft) return 'mouse';
  if (multi) return 'touch';
  return vp.hasTouch ? 'touch' : 'mouse';
}
const PERSIST = new WeakMap();   // page -> { cdp, D }：pointer_down / pointer_move / pointer_up 这类「跨动作保持按住」用
async function releasePersist(page) {
  const p = PERSIST.get(page);
  if (!p) return false;
  PERSIST.delete(page);
  try { await p.D.releaseAll(); } catch (_) { /* 页面可能已经没了 */ }
  try { await p.cdp.detach(); } catch (_) { /* 同上 */ }
  return true;
}
async function play(page, a, spec, deps) {
  const strokes = spec.strokes.map(normalizeStroke);
  if (maxConcurrent(strokes) > MAX_POINTERS) throw new Error('gesture 最多同时 ' + MAX_POINTERS + ' 根手指');
  const device = pickDevice(page, a, strokes, spec.device);
  const events = compileEvents(strokes, a.easing || spec.easing || 'linear');
  const total = events.length ? events[events.length - 1].t : 0;
  if (total > MAX_DURATION_MS) throw new Error('手势总时长 ' + total + 'ms 超过上限 ' + MAX_DURATION_MS + 'ms');
  const snaps = (Array.isArray(a.snap_at) ? a.snap_at : []).map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= total + 2000).slice(0, MAX_SNAPS);
  const groups = [];
  events.forEach((e) => { const g = groups[groups.length - 1]; if (g && g.t === e.t) g.ev.push(e); else groups.push({ t: e.t, ev: [e] }); });
  snaps.forEach((ms) => groups.push({ t: ms, snap: true, ev: [] }));
  groups.sort((x, y) => x.t - y.t || (x.snap ? 1 : 0) - (y.snap ? 1 : 0));   // 同一毫秒：先派发事件、再截图

  await releasePersist(page);   // 上次留下没松开的先松开
  const target = (deps.elemAt && spec.first) ? await deps.elemAt(page, spec.first.x, spec.first.y) : '';
  const cdp = await openCdp(page);
  const D = new Dispatcher(cdp, device, modsOf(a));
  const t0 = Date.now();
  let snapN = 0;
  try {
    for (const g of groups) {
      const wait = g.t - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      if (g.snap) { if (deps.snap) { snapN++; await deps.snap(page, '手势 ' + g.t + 'ms'); } continue; }
      const key = (e) => e.idx;
      const downs = g.ev.filter((e) => e.kind === 'down').map((e) => ({ key: key(e), x: e.x, y: e.y, button: strokes[e.idx].button, force: strokes[e.idx].force }));
      const moves = g.ev.filter((e) => e.kind === 'move').map((e) => ({ key: key(e), x: e.x, y: e.y }));
      const ups = g.ev.filter((e) => e.kind === 'up').map(key);
      if (downs.length) await D.down(downs);
      if (moves.length) await D.move(moves);
      if (ups.length) await D.up(ups);
    }
  } finally {
    try { await D.releaseAll(); } catch (_) { /* 出错也要把按着的松开 */ }
    try { await cdp.detach(); } catch (_) { /* 会话已断 */ }
  }
  const f = spec.first || strokes[0].points[0];
  const lp = strokes[0].points[strokes[0].points.length - 1];
  const moved = strokes.some((s) => s.points.some((p) => Math.hypot(p.x - s.points[0].x, p.y - s.points[0].y) > 2));
  return (device === 'touch' ? '触摸' : '鼠标') + (maxConcurrent(strokes) > 1 ? ' ' + maxConcurrent(strokes) + ' 指' : '') + (spec.note ? '：' + spec.note : '')
    + '；用时 ' + total + 'ms，' + D.n + ' 个输入事件；起点 (' + Math.round(f.x) + ',' + Math.round(f.y) + ')' + (target ? ' → ' + target : '')
    + (moved ? '，终点 (' + Math.round(lp.x) + ',' + Math.round(lp.y) + ')' : '，原地没动')
    + (snapN ? '；手势过程中截了 ' + snapN + ' 张图（附在回复里）' : '');
}

/* ───────── 滚轮 / 键盘 / 跨动作的低层指针 ───────── */
async function wheel(page, a, deps) {
  const vp = viewportOf(page);
  const p = (await resolvePt(page, a.at || a, deps)) || { x: vp.width / 2, y: vp.height / 2 };
  const dx = Number(a.dx) || 0, dy = Number(a.dy != null ? a.dy : a.delta) || 0;
  if (!dx && !dy) throw new Error('wheel 需要 dy（纵向，正数 = 内容往上走 / 页面往下）或 dx；加 modifiers:["ctrl"] 就是 ctrl+滚轮缩放（地图、图片查看器常用）');
  const n = clampN(parseInt(a.steps, 10) || Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 120), 1, 60);
  const cdp = await openCdp(page);
  try {
    for (let i = 0; i < n; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: dx / n, deltaY: dy / n, modifiers: modsOf(a) });
      if (i < n - 1) await sleep(clampN(Number(a.interval) || 16, 0, 500));
    }
  } finally { try { await cdp.detach(); } catch (_) { /* 会话已断 */ } }
  return '滚轮 (' + Math.round(p.x) + ',' + Math.round(p.y) + ') dx=' + dx + ' dy=' + dy + (modsOf(a) ? '（带修饰键）' : '');
}
async function keyOp(page, a, type) {
  const key = String(a.key || '');
  if (!key) throw new Error(type + ' 需要 key（如 "Shift"、"Control"、"a"）');
  if (type === 'key_down') await page.keyboard.down(key); else await page.keyboard.up(key);
  return type === 'key_down' ? '按住键 ' + key + '（记得用 key_up 松开）' : '松开键 ' + key;
}
async function pointerOp(page, a, type, deps) {
  if (/^(pointer_release)$/.test(type) || (/^(pointer_up|mouse_up|touch_end)$/.test(type) && a.all)) {
    const had = await releasePersist(page);
    return had ? '已松开所有按着的手指 / 鼠标键' : '当前没有按着的手指 / 鼠标键';
  }
  const key = a.id != null ? a.id : 0;
  let P = PERSIST.get(page);
  if (/^(pointer_down|mouse_down|touch_start)$/.test(type)) {
    const r = await resolvePt(page, a, deps);
    if (!r) throw new Error(type + ' 需要位置：x、y，或 ref / selector / text');
    const vp = viewportOf(page);
    const device = String(a.device || '').toLowerCase() || ((type === 'touch_start') ? 'touch' : (type === 'mouse_down') ? 'mouse' : (btnOf(a.button).name !== 'left' ? 'mouse' : (vp.hasTouch ? 'touch' : 'mouse')));
    if (P && P.D.device !== device) { await releasePersist(page); P = null; }
    if (!P) { P = { cdp: await openCdp(page) }; P.D = new Dispatcher(P.cdp, device, modsOf(a)); PERSIST.set(page, P); }
    if (P.D.active.has(key)) throw new Error('手指 ' + key + ' 已经按着了：先 pointer_up，或换一个 id');
    try { await P.D.down([{ key, x: r.x, y: r.y, button: a.button, force: a.force }]); } catch (e) { await releasePersist(page); throw e; }
    return (device === 'touch' ? '触摸' : '鼠标') + '按下（id ' + key + '）(' + Math.round(r.x) + ',' + Math.round(r.y) + ')，保持按住直到 pointer_up；按住期间可继续 pointer_move / screenshot / eval' + (deps.elemAt ? ' → ' + await deps.elemAt(page, r.x, r.y) : '');
  }
  if (!P) throw new Error('当前没有按着的手指 / 鼠标键：先 pointer_down');
  if (/^(pointer_move|touch_move)$/.test(type)) {
    const r = await resolvePt(page, a, deps);
    if (!r) throw new Error(type + ' 需要位置');
    if (!P.D.active.has(key)) throw new Error('手指 ' + key + ' 没有按着');
    const steps = clampN(parseInt(a.steps, 10) || 1, 1, 60), dur = clampN(Number(a.duration) || 0, 0, 10000);
    const from = P.D.active.get(key);
    for (let i = 1; i <= steps; i++) { await P.D.move([{ key, x: from.x + (r.x - from.x) * (i / steps) * 1, y: from.y + (r.y - from.y) * (i / steps) * 1 }]); if (steps > 1 && dur) await sleep(dur / steps); }
    return '移动到 (' + Math.round(r.x) + ',' + Math.round(r.y) + ')（仍按着）';
  }
  // pointer_up / mouse_up / touch_end
  const keys = a.id != null ? [key] : [...P.D.active.keys()];
  await P.D.up(keys);
  if (!P.D.active.size) await releasePersist(page);
  return '已抬起 ' + keys.length + ' 根（' + (P.D.device === 'touch' ? '触摸' : '鼠标') + '）';
}

/* ───────── 总入口 ───────── */
async function perform(page, a, type, deps) {
  deps = deps || {};
  type = String(type || a.type || a.action || '').toLowerCase();
  if (type === 'wheel') return 'wheel：' + await wheel(page, a, deps);
  if (type === 'key_down' || type === 'key_up') return await keyOp(page, a, type);
  if (/^(pointer_down|pointer_up|pointer_release|mouse_down|mouse_up|touch_start|touch_move|touch_end)$/.test(type) || (type === 'pointer_move')) return await pointerOp(page, a, type, deps);
  if (type === 'mouse_move' && PERSIST.get(page)) return await pointerOp(page, a, 'pointer_move', deps);   // 鼠标键正按着时，mouse_move 就是「按着拖」
  let spec;
  if (type === 'gesture' || type === 'gestures') {
    let strokes = await strokesFromPointers(page, a, deps);
    if (!strokes) strokes = await strokesFromSteps(page, a, deps);
    if (!strokes) throw new Error('gesture 需要 pointers（每根手指一组关键帧）或 steps（down / move / up / wait 步骤）。例：长按 3 秒 {"type":"gesture","pointers":[{"points":[{"x":200,"y":600,"t":0},{"x":200,"y":600,"t":3000}]}]}；两指张开 {"type":"gesture","pointers":[{"points":[{"x":150,"y":400,"t":0},{"x":80,"y":400,"t":400}]},{"points":[{"x":250,"y":400,"t":0},{"x":320,"y":400,"t":400}]}]}');
    spec = { strokes, first: strokes[0].points[0], note: strokes.length > 1 ? '' : '', easing: a.easing };
  } else {
    spec = await compileShorthand(page, a, type, deps);
  }
  return type + '：' + await play(page, a, spec, deps);
}

// relCoords（千问这类按 0~1000 比例给坐标的模型）：把手势动作里嵌套的坐标也换算成像素；顶层 x/y/x1/y1/x2/y2 由原来的 relToPx 处理
function mapCoords(a, conv) {
  if (!a || typeof a !== 'object') return a;
  const pt = (p) => {
    if (Array.isArray(p)) { if (p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) { const r = conv(Number(p[0]), Number(p[1])); return [r[0], r[1]].concat(p.slice(2)); } return p; }
    if (p && typeof p === 'object') { if (p.x != null && p.y != null) { const r = conv(Number(p.x), Number(p.y)); return Object.assign({}, p, { x: r[0], y: r[1] }); } return p; }
    return p;
  };
  const b = Object.assign({}, a);
  ['from', 'to', 'at', 'center'].forEach((k) => { if (b[k] && typeof b[k] === 'object') b[k] = pt(b[k]); });
  ['points', 'path', 'via'].forEach((k) => { if (Array.isArray(b[k])) b[k] = b[k].map(pt); });
  ['pointers', 'fingers'].forEach((k) => {
    if (Array.isArray(b[k])) b[k] = b[k].map((p) => { if (!p || typeof p !== 'object' || Array.isArray(p)) return p; const q = Object.assign({}, p); ['points', 'path', 'keyframes'].forEach((kk) => { if (Array.isArray(q[kk])) q[kk] = q[kk].map(pt); }); return q; });
  });
  if (Array.isArray(b.steps)) b.steps = b.steps.map((s) => {
    if (!s || typeof s !== 'object') return s;
    const q = pt(s);
    if (Array.isArray(q.moves)) q.moves = q.moves.map(pt);
    return q;
  });
  return b;
}

module.exports = { perform, isGestureType, TYPE_SRC, TYPE_RE, mapCoords, releasePersist, _compileEvents: compileEvents, _Dispatcher: Dispatcher, _softPoint: softPoint, _strokesFromSteps: strokesFromSteps, _compileShorthand: compileShorthand };
