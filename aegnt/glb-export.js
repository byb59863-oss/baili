'use strict';
/**
 * 3D 规格 → .glb（glTF 2.0 二进制）（P1-6）。
 *
 * 为什么不用浏览器导出：three.js 的 GLTFExporter 在 examples 里（r187 的自建 IIFE 包虽然带了它，但那是给浏览器页面用的），服务器端导出 GLB 不依赖浏览器，所以这里自己写 GLB 编码。
 * 所以这里在服务器上用同一份规格重新生成几何，直接写出 glb。
 *
 * 和网页的对应关系（诚实的近似，不是逐点相同）：
 *   - 有机主体：沿用 KIT 的噪声函数（fbm / cell / smooth，同一份代码，加载在 vm 里），同样的位移与芽眼公式；
 *     网格分段较粗（96×64，网页是 192×128），法线用椭球梯度近似；附着物（泥土）不导出。
 *   - 圆角盒 roundedBox 导出为直角盒（圆角忽略）；挤出 extrude 忽略倒角（bevel）。
 *   - 曲线管 tube（香蕉、法棍）与网页用同一份网格数据（spine.js），切口也一并导出。
 *   - 阵列、镜像展开为独立网格（与网页一致）；旋转按 three 的 XYZ 欧拉顺序烘焙进顶点。
 *   - 颜色：有机体用顶点色 COLOR_0；硬质零件用材质 baseColorFactor；透明度写入 alphaMode BLEND。
 *   - 模型放到地面上（底边 y=0），与网页一致。
 *
 * 纯逻辑模块：不依赖 three.js、浏览器、网络。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { partInstances, DEFAULT_COLOR, polarMatrix } = require('./model-parts');
const { capsuleProfile } = require('./model3d');
const { tubeMeshes } = require('./spine');

// ---------- KIT 噪声（同一份源码，只取纯数学部分）----------
let KIT = null;
function kit() {
  if (KIT) return KIT;
  const src = fs.readFileSync(path.join(__dirname, 'three-kit.browser.js'), 'utf8');
  class Color { constructor(r) { this.r = r; } convertSRGBToLinear() { return this; } }
  class BufferAttribute { constructor(a, n) { this.array = a; this.itemSize = n; this.count = a.length / n; } }
  const win = { innerWidth: 800, innerHeight: 600 };
  vm.runInContext(src, vm.createContext({ window: win, THREE: { Color, BufferAttribute }, Math, Object, Uint8Array, Float32Array, Array, document: {}, performance: { now: () => 0 }, requestAnimationFrame() {} }));
  KIT = win.KIT;
  return KIT;
}

// ---------- 颜色 ----------
const hex01 = (h) => { const x = h.length === 4 ? '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3] : h; const n = parseInt(x.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255); };
const s2l = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));   // sRGB → 线性（glTF 的颜色是线性的）
const lin = (h) => hex01(h).map(s2l);

// ---------- 小矩阵工具（3×3，行优先）----------
function rotXYZ(e) {   // three 的 'XYZ' 欧拉：M = Rx · Ry · Rz
  const [a, b, c] = e;
  const Rx = [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
  const Ry = [[Math.cos(b), 0, Math.sin(b)], [0, 1, 0], [-Math.sin(b), 0, Math.cos(b)]];
  const Rz = [[Math.cos(c), -Math.sin(c), 0], [Math.sin(c), Math.cos(c), 0], [0, 0, 1]];
  return mul3(mul3(Rx, Ry), Rz);
}
function mul3(A, B) { return A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j])); }
const apply3 = (M, v) => [M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2], M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2], M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2]];
const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

// ---------- 几何生成：每个函数返回 { pos:[x,y,z,...], nor:[...], idx:[...] }（局部坐标）----------
class Geo {
  constructor() { this.pos = []; this.nor = []; this.idx = []; }
  vert(p, n) { this.pos.push(p[0], p[1], p[2]); this.nor.push(n[0], n[1], n[2]); return this.pos.length / 3 - 1; }
  tri(a, b, c) { this.idx.push(a, b, c); }
}

function boxGeo(w, h, d) {
  const g = new Geo(), x = w / 2, y = h / 2, z = d / 2;
  const faces = [
    [[0, 0, 1], [[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]]],
    [[0, 0, -1], [[x, -y, -z], [-x, -y, -z], [-x, y, -z], [x, y, -z]]],
    [[1, 0, 0], [[x, -y, z], [x, -y, -z], [x, y, -z], [x, y, z]]],
    [[-1, 0, 0], [[-x, -y, -z], [-x, -y, z], [-x, y, z], [-x, y, -z]]],
    [[0, 1, 0], [[-x, y, z], [x, y, z], [x, y, -z], [-x, y, -z]]],
    [[0, -1, 0], [[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]]],
  ];
  for (const [n, ps] of faces) { const b = ps.map((p) => g.vert(p, n)); g.tri(b[0], b[1], b[2]); g.tri(b[0], b[2], b[3]); }
  return g;
}

/** 旋转体（母线点列 [半径, 高度] 从下往上）。法线由母线切向求得；端点半径为 0 时自然闭合。 */
function latheGeo(profile, seg) {
  const g = new Geo(), n = profile.length;
  const nrm = profile.map((p, j) => {
    const a = profile[Math.max(0, j - 1)], b = profile[Math.min(n - 1, j + 1)];
    const dr = b[0] - a[0], dy = b[1] - a[1];
    return norm([dy, -dr]);   // 切向 (dr,dy) 旋转 90° → 指向外侧
  });
  const rows = [];
  for (let i = 0; i <= seg; i++) {
    const t = (i / seg) * Math.PI * 2, row = [];
    profile.forEach((p, j) => {
      const r = p[0], y = p[1], nr = nrm[j][0], ny = nrm[j][1];
      row.push(g.vert([r * Math.cos(t), y, -r * Math.sin(t)], [nr * Math.cos(t), ny, -nr * Math.sin(t)]));
    });
    rows.push(row);
  }
  for (let i = 0; i < seg; i++) for (let j = 0; j < n - 1; j++) {
    const a = rows[i][j], b = rows[i + 1][j], c = rows[i + 1][j + 1], d = rows[i][j + 1];
    g.tri(a, b, c); g.tri(a, c, d);
  }
  return g;
}

function cylinderGeo(rTop, rBot, h, seg) {   // 与 three 的 CylinderGeometry 一致：顶部在 +h/2
  const profile = [[rBot, -h / 2], [rTop, h / 2]];
  const g = latheGeo(profile, seg);
  // 加底面和顶面（three 的 CylinderGeometry 默认有盖）
  for (const [r, y, ny] of [[rBot, -h / 2, -1], [rTop, h / 2, 1]]) {
    if (r <= 0) continue;
    const c = g.vert([0, y, 0], [0, ny, 0]);
    const ring = [];
    for (let i = 0; i <= seg; i++) { const t = (i / seg) * Math.PI * 2; ring.push(g.vert([r * Math.cos(t), y, -r * Math.sin(t)], [0, ny, 0])); }
    for (let i = 0; i < seg; i++) (ny > 0 ? g.tri(c, ring[i], ring[i + 1]) : g.tri(c, ring[i + 1], ring[i]));
  }
  return g;
}

function sphereGeo(r, seg, rings) {
  const g = new Geo(), grid = [];
  for (let i = 0; i <= rings; i++) {
    const v = i / rings, phi = v * Math.PI, row = [];
    for (let j = 0; j <= seg; j++) {
      const u = j / seg, th = u * Math.PI * 2;
      const n = [-Math.cos(th) * Math.sin(phi), Math.cos(phi), Math.sin(th) * Math.sin(phi)];
      row.push(g.vert([r * n[0], r * n[1], r * n[2]], n));
    }
    grid.push(row);
  }
  for (let i = 0; i < rings; i++) for (let j = 0; j < seg; j++) {
    const a = grid[i][j], b = grid[i + 1][j], c = grid[i + 1][j + 1], d = grid[i][j + 1];
    if (i !== 0) g.tri(a, b, d);
    if (i !== rings - 1) g.tri(b, c, d);
  }
  return g;
}

function torusGeo(R, tube, rs, ts) {
  const g = new Geo(), grid = [];
  for (let i = 0; i <= rs; i++) {
    const row = [];
    for (let j = 0; j <= ts; j++) {
      const u = (j / ts) * Math.PI * 2, v = (i / rs) * Math.PI * 2;
      const n = [Math.cos(v) * Math.cos(u), Math.cos(v) * Math.sin(u), Math.sin(v)];
      row.push(g.vert([(R + tube * Math.cos(v)) * Math.cos(u), (R + tube * Math.cos(v)) * Math.sin(u), tube * Math.sin(v)], n));
    }
    grid.push(row);
  }
  for (let i = 0; i < rs; i++) for (let j = 0; j < ts; j++) {
    const a = grid[i][j], b = grid[i + 1][j], c = grid[i + 1][j + 1], d = grid[i][j + 1];
    g.tri(a, d, b); g.tri(b, d, c);   // 绕序与外法线一致
  }
  return g;
}

/** 耳切法三角化（简单多边形，逆时针）。返回三角形索引（相对 poly 的下标）。 */
function earClip(poly) {
  const idx = poly.map((_, i) => i), tris = [];
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inside = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const ia = idx[(k + idx.length - 1) % idx.length], ib = idx[k], ic = idx[(k + 1) % idx.length];
      const a = poly[ia], b = poly[ib], c = poly[ic];
      if (cross(a, b, c) <= 1e-12) continue;   // 凹点
      if (idx.some((j) => j !== ia && j !== ib && j !== ic && inside(poly[j], a, b, c))) continue;
      tris.push([ia, ib, ic]); idx.splice(k, 1); clipped = true; break;
    }
    if (!clipped) break;   // 退化多边形：停止，剩余忽略
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

function extrudeGeo(outline, depth) {
  const g = new Geo();
  let area = 0;
  outline.forEach((p, i) => { const q = outline[(i + 1) % outline.length]; area += p[0] * q[1] - q[0] * p[1]; });
  const pts = area < 0 ? outline.slice().reverse() : outline.slice();   // 统一逆时针：正面法线朝 +z
  const z = depth / 2, tris = earClip(pts);
  const front = pts.map((p) => g.vert([p[0], p[1], z], [0, 0, 1]));
  const back = pts.map((p) => g.vert([p[0], p[1], -z], [0, 0, -1]));
  for (const [a, b, c] of tris) { g.tri(front[a], front[b], front[c]); g.tri(back[a], back[c], back[b]); }
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length, e = [pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]];
    const n = norm([e[1], -e[0], 0]);   // 逆时针多边形的外法线
    const a = g.vert([pts[i][0], pts[i][1], z], n), b = g.vert([pts[j][0], pts[j][1], z], n);
    const c = g.vert([pts[j][0], pts[j][1], -z], n), d = g.vert([pts[i][0], pts[i][1], -z], n);
    g.tri(a, d, c); g.tri(a, c, b);
  }
  return g;
}

/** 有机主体：与页面 compileBody 相同的噪声与芽眼公式，网格较粗。返回 { geo, colors }。 */
function bodyGeo(b) {
  const K_ = kit();
  const A = b.axes, n = b.noise || {}, low = n.low || 0, mid = n.mid || 0;
  const pits = b.pits || null, count = pits ? pits.count : 0, pr = pits ? pits.radius : 0, pd = pits ? pits.depth : 0;
  const Kf = Math.max(1, Math.sqrt(Math.max(count, 1)) * 1.6), pitR = pr * Kf;
  const c = b.color || {};
  const base = lin(c.base || '#c9a66b'), spot = lin(c.spot || '#6b4b2c'), pitC = lin(c.pit || '#4a3520');
  const cell = (nx, ny, nz) => (pits ? K_.cell(nx * Kf + 13, ny * Kf - 4, nz * Kf + 7) : 0);
  const g = new Geo(), colors = [], SEG = 96, RINGS = 64;
  const grid = [];
  for (let i = 0; i <= RINGS; i++) {
    const phi = (i / RINGS) * Math.PI, row = [];
    for (let j = 0; j <= SEG; j++) {
      const th = (j / SEG) * Math.PI * 2;
      const u = [-Math.cos(th) * Math.sin(phi), Math.cos(phi), Math.sin(th) * Math.sin(phi)];   // 单位方向
      const nx = u[0], ny = u[1], nz = u[2];
      let d = K_.fbm(nx * 1.6 + 3.1, ny * 1.6 - 1.7, nz * 1.6 + 2.2, 4) * low;
      d += K_.fbm(nx * 4.2 - 2.3, ny * 4.2 + 3.9, nz * 4.2, 3) * mid;
      if (pits) d -= pd * (1 - K_.smooth(0, pitR, cell(nx, ny, nz)));
      const nrm = norm([nx / A[0], ny / A[1], nz / A[2]]);   // 椭球法线
      const pos = [nx * A[0] + nrm[0] * d, ny * A[1] + nrm[1] * d, nz * A[2] + nrm[2] * d];
      // 颜色：与页面 vertexColor 同一公式（不含附着物）
      const k = K_.smooth(0.55, 0.9, 0.5 + 0.5 * K_.fbm(nx * 7.5 + 1, ny * 7.5, nz * 7.5, 2)) * 0.6;
      let col = [0, 1, 2].map((q) => base[q] + (spot[q] - base[q]) * k);
      if (pits) {
        const pm = 1 - K_.smooth(0, pitR, cell(nx, ny, nz));
        col = col.map((v, q) => v + (pitC[q] - v) * pm * 0.8);
      }
      row.push(g.vert(pos, nrm)); colors.push(col);
    }
    grid.push(row);
  }
  for (let i = 0; i < RINGS; i++) for (let j = 0; j < SEG; j++) {
    const a = grid[i][j], b2 = grid[i + 1][j], c2 = grid[i + 1][j + 1], d2 = grid[i][j + 1];
    if (i !== 0) g.tri(a, b2, d2);
    if (i !== RINGS - 1) g.tri(b2, c2, d2);
  }
  return { geo: g, colors };
}

function partGeo(p) {
  switch (p.kind) {
    case 'roundedBox': return boxGeo(p.size[0], p.size[1], p.size[2]);
    case 'cylinder': return cylinderGeo(p.radius, p.radius, p.height, p.seg || 48);
    case 'cone': return cylinderGeo(0, p.radius, p.height, p.seg || 32);
    case 'capsule': return p.length > 0 ? latheGeo(capsuleProfile(p.radius, p.length), 48) : sphereGeo(p.radius, 48, 32);
    case 'torus': return torusGeo(p.radius, p.tube, 24, 96);
    case 'lathe': return latheGeo(p.profile, p.seg || 64);
    case 'extrude': return extrudeGeo(p.outline, p.depth);
    default: return sphereGeo(p.radius, 48, 32);
  }
}

// ---------- 规格 → 网格列表（烘焙变换，统一放到地面）----------
const MAT = { metal: { m: 1, r: 0.3 }, plastic: { m: 0, r: 0.45 }, rubber: { m: 0, r: 0.9 }, wood: { m: 0, r: 0.7 }, ceramic: { m: 0, r: 0.3 }, glass: { m: 0, r: 0.05, a: 0.35 }, fabric: { m: 0, r: 0.95 } };
function resolve(p) {
  const pre = (p.material && MAT[p.material]) || {};
  return {
    metal: p.metalness !== undefined ? p.metalness : (pre.m !== undefined ? pre.m : 0),
    rough: p.roughness !== undefined ? p.roughness : (pre.r !== undefined ? pre.r : 0.5),
    alpha: p.opacity !== undefined ? p.opacity : (pre.a !== undefined ? pre.a : 1),
  };
}

function specMeshes(spec) {
  const out = [];
  if (spec.body) {
    const { geo, colors } = bodyGeo(spec.body);
    const rr = spec.body.roughness !== undefined ? spec.body.roughness : 0.85;
    out.push({ name: '主体', geo, colors, mat: { base: [1, 1, 1], metal: 0, rough: rr, alpha: 1 }, pos: [0, 0, 0], R: null });
  }
  (Array.isArray(spec.parts) ? spec.parts : []).forEach((p, i) => {
    if (p.kind === 'tube') {   // 曲线管：与网页用同一份网格数据（spine.js）
      const r = resolve(p);
      tubeMeshes(p).forEach((m, j) => {
        const groove = j > 0;
        out.push({ name: `零件 #${i + 1}${groove ? ' 切口' : ''}`, geo: { pos: m.pos, nor: m.nor, idx: m.idx }, colors: null,
          mat: { base: lin(m.color), metal: r.metal, rough: groove ? 0.9 : r.rough, alpha: r.alpha }, pos: [0, 0, 0], R: null });
      });
      return;
    }
    const geo = partGeo(p), r = resolve(p);
    const R = p.rotation && Array.isArray(p.rotation) && p.rotation.length === 3 ? rotXYZ(p.rotation) : null;
    for (const it of partInstances(p)) {
      const Ri = it.polar ? mul3(polarMatrix(it.polar.axis, it.polar.angle), R || [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) : R;   // 环形阵列：整体绕轴转（与页面里 rotateOnWorldAxis 一致）
      out.push({ name: `零件 #${i + 1}`, geo, colors: null, mat: { base: lin(it.color), metal: r.metal, rough: r.rough, alpha: r.alpha }, pos: it.position, R: Ri });
    }
  });
  return out;
}

/** 把所有网格烘焙到世界坐标，并整体抬到地面（最低点 y=0）。 */
function bake(list) {
  let minY = Infinity;
  const baked = list.map((m) => {
    const pos = new Array(m.geo.pos.length), nor = new Array(m.geo.nor.length);
    for (let v = 0; v < m.geo.pos.length / 3; v++) {
      const p = [m.geo.pos[v * 3], m.geo.pos[v * 3 + 1], m.geo.pos[v * 3 + 2]], n = [m.geo.nor[v * 3], m.geo.nor[v * 3 + 1], m.geo.nor[v * 3 + 2]];
      const rp = m.R ? apply3(m.R, p) : p, rn = m.R ? apply3(m.R, n) : n;
      const wp = [rp[0] + m.pos[0], rp[1] + m.pos[1], rp[2] + m.pos[2]];
      pos[v * 3] = wp[0]; pos[v * 3 + 1] = wp[1]; pos[v * 3 + 2] = wp[2];
      nor[v * 3] = rn[0]; nor[v * 3 + 1] = rn[1]; nor[v * 3 + 2] = rn[2];
      if (wp[1] < minY) minY = wp[1];
    }
    return { name: m.name, pos, nor, idx: m.geo.idx, colors: m.colors, mat: m.mat };
  });
  if (!isFinite(minY)) minY = 0;
  for (const m of baked) for (let v = 1; v < m.pos.length; v += 3) m.pos[v] -= minY;
  return baked;
}

// ---------- glb 写出 ----------
function writeGlb(baked) {
  const bin = [];
  const views = [], accessors = [], meshes = [], nodes = [], materials = [], matKey = new Map();
  let off = 0;
  const pushBuf = (typed, target) => {
    const pad = (4 - (off % 4)) % 4; if (pad) { bin.push(Buffer.alloc(pad)); off += pad; }
    const buf = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    bin.push(buf); const bv = { buffer: 0, byteOffset: off, byteLength: buf.length };
    if (target) bv.target = target; views.push(bv); off += buf.length; return views.length - 1;
  };
  const acc = (typed, type, componentType, count, withMinMax) => {
    const view = pushBuf(typed, type === 'SCALAR' ? 34963 : 34962);
    const a = { bufferView: view, componentType, count, type };
    if (withMinMax) {
      const n = type === 'VEC3' ? 3 : 1, mn = new Array(n).fill(Infinity), mx = new Array(n).fill(-Infinity);
      for (let i = 0; i < count; i++) for (let k = 0; k < n; k++) { const v = typed[i * n + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
      a.min = mn; a.max = mx;
    }
    accessors.push(a); return accessors.length - 1;
  };
  let triangles = 0;
  for (const m of baked) {
    const key = JSON.stringify([m.mat.base.map((v) => +v.toFixed(5)), m.mat.metal, +m.mat.rough.toFixed(4), m.mat.alpha, !!m.colors]);
    if (!matKey.has(key)) {
      matKey.set(key, materials.length);
      const mat = { pbrMetallicRoughness: { baseColorFactor: [...m.mat.base, m.mat.alpha], metallicFactor: m.mat.metal, roughnessFactor: m.mat.rough }, doubleSided: true };
      if (m.mat.alpha < 1) mat.alphaMode = 'BLEND';
      materials.push(mat);
    }
    const posA = acc(Float32Array.from(m.pos), 'VEC3', 5126, m.pos.length / 3, true);
    const norA = acc(Float32Array.from(m.nor), 'VEC3', 5126, m.nor.length / 3, false);
    const attributes = { POSITION: posA, NORMAL: norA };
    if (m.colors) {
      const flat = new Float32Array(m.colors.length * 3);
      m.colors.forEach((c, i) => { flat[i * 3] = c[0]; flat[i * 3 + 1] = c[1]; flat[i * 3 + 2] = c[2]; });
      attributes.COLOR_0 = acc(flat, 'VEC3', 5126, m.colors.length, false);
    }
    const idxA = acc(Uint32Array.from(m.idx), 'SCALAR', 5125, m.idx.length, false);
    triangles += m.idx.length / 3;
    meshes.push({ name: m.name, primitives: [{ attributes, indices: idxA, material: matKey.get(key), mode: 4 }] });
    nodes.push({ mesh: meshes.length - 1, name: m.name });
  }
  const binBuf = Buffer.concat(bin.map((b) => Buffer.from(b)));
  const json = { asset: { version: '2.0', generator: 'baili-3d (glb-export.js)' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews: views, buffers: [{ byteLength: binBuf.length }] };
  let jbuf = Buffer.from(JSON.stringify(json), 'utf8');
  jbuf = Buffer.concat([jbuf, Buffer.alloc((4 - (jbuf.length % 4)) % 4, 0x20)]);
  const bpad = Buffer.alloc((4 - (binBuf.length % 4)) % 4, 0);
  const total = 12 + 8 + jbuf.length + 8 + binBuf.length + bpad.length;
  const head = Buffer.alloc(12); head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(jbuf.length, 0); jh.write('JSON', 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(binBuf.length + bpad.length, 0); bh.write('BIN\0', 4);
  return { buffer: Buffer.concat([head, jh, jbuf, bh, binBuf, bpad]), stats: { meshes: meshes.length, triangles, bytes: total } };
}

/** 规格 → glb（Buffer）。规格须已通过 validateSpec。 */
function specToGlb(spec) {
  return writeGlb(bake(specMeshes(spec)));
}

/** 读回 glb 的头和 JSON（测试与自检用）。格式不对就抛错。 */
function readGlb(buf) {
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF') throw new Error('不是 glb 文件');
  const version = buf.readUInt32LE(4), total = buf.readUInt32LE(8);
  if (version !== 2) throw new Error('glTF 版本不是 2');
  if (total !== buf.length) throw new Error(`文件长度 ${buf.length} 与头里的 ${total} 不一致`);
  const jlen = buf.readUInt32LE(12);
  if (buf.toString('ascii', 16, 20) !== 'JSON') throw new Error('第一个分块不是 JSON');
  const json = JSON.parse(buf.toString('utf8', 20, 20 + jlen));
  const binStart = 20 + jlen;
  const blen = buf.readUInt32LE(binStart);
  if (buf.toString('ascii', binStart + 4, binStart + 8) !== 'BIN\0') throw new Error('第二个分块不是 BIN');
  if (json.buffers[0].byteLength > blen) throw new Error('BIN 分块比 buffers 声明的还短');
  for (const v of json.bufferViews) if (v.byteOffset + v.byteLength > blen) throw new Error('bufferView 越界');
  for (const a of json.accessors) {
    const view = json.bufferViews[a.bufferView];
    const size = a.type === 'VEC3' ? 12 : 4;
    if (view.byteLength < a.count * size) throw new Error('accessor 比 bufferView 大');
  }
  return { json, binLength: blen };
}

// 测试用：几何生成器（局部坐标）。业务代码只用 specToGlb。
module.exports = { specToGlb, readGlb, earClip, rotXYZ, _geo: { boxGeo, latheGeo, cylinderGeo, sphereGeo, torusGeo, extrudeGeo, bodyGeo } };
