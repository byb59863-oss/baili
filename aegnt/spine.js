'use strict';
/**
 * 曲线管（P2-修复：细长弯曲物体）。纯数学，网页和 glb 共用同一份网格数据，保证两边形状一致。
 *
 * 规格：kind:"tube"，path 给中心线控制点（2～32 个 [x,y,z]），radius 给粗细（一个数，或与 path 等长的数组，沿线性插值）。
 * scores（可选）：沿表面压出的几道斜切口（法棍的刀口），写成与管身贴合的深色补丁，不是后贴的方块。
 *
 * 输出：tubeMeshes(part) → [{ name, pos, nor, idx, color }]，坐标是局部坐标（中心线起点附近），由 model3d 的放置逻辑统一抬到地面。
 */

const CACHE = new Map();
const CACHE_MAX = 64;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const r4 = (v) => +v.toFixed(4);

/** 均匀 Catmull-Rom 样条：返回密集点列，以及每个点对应的控制点参数 u（0 … n-1）。 */
function catmull(P, perSeg) {
  const n = P.length, pts = [], u = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(n - 1, i + 2)];
    for (let k = 0; k < perSeg; k++) {
      const t = k / perSeg, t2 = t * t, t3 = t2 * t;
      pts.push([0, 1, 2].map((c) => 0.5 * ((2 * p1[c]) + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3)));
      u.push(i + t);
    }
  }
  pts.push(P[n - 1].slice()); u.push(n - 1);
  return { pts, u };
}

/** 沿中心线的环：每个环有中心 c、切向 t、法向 n、副法向 b、半径 r，以及弧长比例 s。 */
function buildRings(part) {
  const P = part.path;
  const rad = part.radius;
  const { pts, u } = catmull(P, 12);
  const N = pts.length;
  // 每个密集点的半径（按控制点参数线性插值）
  const rOf = (uu) => {
    if (typeof rad === 'number') return rad;
    const i = Math.min(P.length - 2, Math.floor(uu)), f = uu - i;
    return rad[i] * (1 - f) + rad[Math.min(P.length - 1, i + 1)] * f;
  };
  const rDense = u.map(rOf);
  // 弧长
  const cum = [0];
  for (let i = 1; i < N; i++) cum.push(cum[i - 1] + len(sub(pts[i], pts[i - 1])));
  const L = cum[N - 1] || 1;
  // 切向（密集点上的中心差分）
  const T = pts.map((_, i) => unit(sub(pts[Math.min(N - 1, i + 1)], pts[Math.max(0, i - 1)])));
  // 均匀弧长采样成环；环数随长度变化，最少 12、最多 72
  const M = Math.max(12, Math.min(72, Math.round(L / 0.05)));
  const rings = [];
  let k = 0;
  for (let j = 0; j < M; j++) {
    const target = (j / (M - 1)) * L;
    while (k < N - 2 && cum[k + 1] < target) k++;
    const f = cum[k + 1] > cum[k] ? (target - cum[k]) / (cum[k + 1] - cum[k]) : 0;
    const c = add(scale(pts[k], 1 - f), scale(pts[k + 1], f));
    const t = unit(add(scale(T[k], 1 - f), scale(T[k + 1], f)));
    const r = Math.max(0.005, rDense[k] * (1 - f) + rDense[k + 1] * f);
    rings.push({ c, t, r, s: target / L });
  }
  // 平行移动标架：避免沿线扭转
  const ref = Math.abs(rings[0].t[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let n0 = unit(cross(cross(rings[0].t, ref), rings[0].t));
  rings.forEach((ring, j) => {
    if (j > 0) n0 = unit(sub(n0, scale(ring.t, dot(n0, ring.t))));
    ring.n = n0.slice();
    ring.b = unit(cross(ring.t, ring.n));
  });
  return { rings, L };
}

function tubeMesh(rings, seg, color) {
  const pos = [], nor = [], idx = [];
  const grid = [];
  rings.forEach((ring) => {
    const row = [];
    for (let k = 0; k <= seg; k++) {
      const th = (k / seg) * Math.PI * 2;
      const d = add(scale(ring.n, Math.cos(th)), scale(ring.b, Math.sin(th)));
      const p = add(ring.c, scale(d, ring.r));
      row.push(pos.length / 3);
      pos.push(p[0], p[1], p[2]); nor.push(d[0], d[1], d[2]);
    }
    grid.push(row);
  });
  for (let j = 0; j < rings.length - 1; j++) for (let k = 0; k < seg; k++) {
    const a = grid[j][k], b = grid[j + 1][k], c = grid[j + 1][k + 1], d = grid[j][k + 1];
    idx.push(a, d, b, b, d, c);
  }
  // 两端的平面端盖（扇形）
  const cap = (ring, sign, rowIdx) => {
    const center = pos.length / 3;
    pos.push(ring.c[0], ring.c[1], ring.c[2]);
    const nn = scale(ring.t, sign);
    nor.push(nn[0], nn[1], nn[2]);
    for (let k = 0; k < seg; k++) {
      const a = grid[rowIdx][k], b = grid[rowIdx][k + 1];
      if (sign > 0) idx.push(center, a, b); else idx.push(center, b, a);
    }
  };
  cap(rings[0], -1, 0);
  cap(rings[rings.length - 1], 1, rings.length - 1);
  return { name: '曲线管', pos: pos.map(r4), nor: nor.map(r4), idx, color };
}

/** 压在管身上的斜切口：沿中心线的一段表面，朝上（y 最大的一侧），略微抬起避免闪烁。 */
function grooveMesh(rings, s0, s1, color) {
  const seg = 6, lift = 1.006, half = 0.26;   // 半角（弧度），约 30°
  const sel = rings.filter((g) => g.s >= s0 && g.s <= s1);
  const use = sel.length >= 2 ? sel : [rings.reduce((best, g) => (Math.abs(g.s - (s0 + s1) / 2) < Math.abs(best.s - (s0 + s1) / 2) ? g : best), rings[0])];
  const pos = [], nor = [], idx = [];
  const grid = [];
  for (const ring of use) {
    const th0 = Math.atan2(ring.b[1], ring.n[1]);   // 指向 y 最大的方向
    const row = [];
    for (let k = 0; k <= seg; k++) {
      const th = th0 - half + (2 * half * k) / seg;
      const d = add(scale(ring.n, Math.cos(th)), scale(ring.b, Math.sin(th)));
      const p = add(ring.c, scale(d, ring.r * lift));
      row.push(pos.length / 3);
      pos.push(p[0], p[1], p[2]); nor.push(d[0], d[1], d[2]);
    }
    grid.push(row);
  }
  for (let j = 0; j < grid.length - 1; j++) for (let k = 0; k < seg; k++) {
    const a = grid[j][k], b = grid[j + 1][k], c = grid[j + 1][k + 1], d = grid[j][k + 1];
    idx.push(a, d, b, b, d, c);
  }
  return { name: '切口', pos: pos.map(r4), nor: nor.map(r4), idx, color };
}

function cacheKey(part) { return JSON.stringify([part.path, part.radius, part.seg, part.scores, part.color]); }

/** 曲线管零件的全部网格：管身 + 切口（如有）。结果有缓存（校验、编译、导出会多次调用）。 */
function tubeMeshes(part) {
  const key = cacheKey(part);
  if (CACHE.has(key)) return CACHE.get(key);
  const { rings, L } = buildRings(part);
  const seg = Math.max(8, Math.min(48, Math.round(part.seg || 18)));
  const color = part.color || '#bfc4cc';
  const out = [tubeMesh(rings, seg, color)];
  const sc = part.scores;
  if (sc && sc.count > 0) {
    const w = Math.min(0.9, (sc.width || 0.15) / L);   // 切口在弧长上的宽度占比
    const sc0 = sc.color || '#7a4a22';
    for (let g = 0; g < sc.count; g++) {
      const center = sc.count === 1 ? 0.5 : 0.15 + 0.7 * (g / (sc.count - 1));
      out.push(grooveMesh(rings, Math.max(0, center - w / 2), Math.min(1, center + w / 2), sc0));
    }
  }
  if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, out);
  return out;
}

/** 管身的弧长（用于校验真实比例）与最粗直径。 */
function tubeMetrics(part) {
  const { L } = buildRings(part);
  const rmax = typeof part.radius === 'number' ? part.radius : Math.max(...part.radius);
  return { length: L, diameter: 2 * rmax };
}

module.exports = { tubeMeshes, tubeMetrics, buildRings, catmull };
