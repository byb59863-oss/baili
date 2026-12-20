'use strict';
/**
 * 3D 建模「规划 → 校验 → 编译」（替代让模型手写 Three.js 代码）。
 * 依据：scottstts 的 threejs skill「设计规划与网格生成分离」；CADSmith（arXiv 2603.26512）「程序化校验给精确数值」；
 * P3D-Bench「参数化程序比任意代码稳定」；Google ADK ReflectRetryToolPlugin「工具出错→给出原因→换参数重试」。
 *
 * 模型只提交一份小 JSON 规格，本模块：
 *   1) validateSpec：每个参数对照范围，超出就给出具体数值；用 realSizeCm 校验比例；
 *   2) compileSpec：把合法规格编译成 Three.js 页面（只用 KIT 工具库，不让模型碰底层代码）；页面把模型放到地面上；
 *   3) checkStats：页面渲染后读回几何数据（三角面、包围盒、网格数、零件包围盒、相机位置），
 *      和规格对照：数量、比例、贴地、相机是否在模型里（空间检查见 spatial-check.js）。
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const { partInstances, expectedMeshes, ownerLabels, normHex, ARRAY_MAX, INSTANCE_MAX } = require('./model-parts');
const SPATIAL = require('./spatial-check');
const SPINE = require('./spine');

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;   // #rrggbb；#rgb 也接受（编译前展开）
const KINDS = ['roundedBox', 'cylinder', 'sphere', 'cone', 'capsule', 'torus', 'lathe', 'extrude', 'tube'];
const MIRROR_AXES = ['x', 'z'];
const MATERIALS = {
  metal:   { metalness: 1,    roughness: 0.3 },
  plastic: { metalness: 0,    roughness: 0.45 },
  rubber:  { metalness: 0,    roughness: 0.9,  env: 0.25 },   // env：环境反射强度；橡胶在摄影棚环境里不压低会发灰
  wood:    { metalness: 0,    roughness: 0.7 },
  ceramic: { metalness: 0,    roughness: 0.3 },
  glass:   { metalness: 0,    roughness: 0.05, opacity: 0.35 },
  fabric:  { metalness: 0,    roughness: 0.95, env: 0.4 },
};
const LIM = {
  axisMin: 0.5, axisMax: 3, ratioMax: 3,             // 团块主体 body 三轴的绝对范围与长短轴比上限（更细长的形体请用 tube / 零件）
  noiseLow: 0.15, noiseMid: 0.04,                     // 位移幅度占主体半径的比例上限
  pitCount: [0, 20], pitRadius: [0.02, 0.06],         // 芽眼数量、半径（占主体半径）
  pitDepth: 0.015,                                    // 芽眼深度上限：主体半径的 1.5%（超过就是陨石坑）
  rough: [0.5, 1],
  partMax: 40,                                        // 声明的零件数（阵列展开前）
  instanceMax: INSTANCE_MAX,                          // 展开后的网格数
  arrayMax: ARRAY_MAX,
  size: [0.01, 10],
  pos: 10,
  realCm: [0.1, 500],
  outlineMax: 64, profileMax: 40,
};
const TARGET = [0, 0.55, 0];   // 相机注视点（与 KIT.setup 的 target 一致，页面里也用它算相机距离）
const CAM = [3.4, 2.0, 3.8];   // 相机初始位置

const num = (v) => typeof v === 'number' && isFinite(v);
const inRange = (v, a, b) => num(v) && v >= a && v <= b;
const isHex = (v) => typeof v === 'string' && HEX.test(v);
const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(num);
const hexNum = (h) => '0x' + normHex(h).slice(1).toLowerCase();
const rgb01 = (h) => { const n = parseInt(normHex(h).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => +(v / 255).toFixed(4)); };
const fmt = (v) => String(+Number(v).toFixed(4));

function validateBody(b, issues) {
  const P = 'body';
  if (!vec3(b.axes)) { issues.push(`${P}.axes 必须是 [长, 宽, 高] 三个数`); return; }
  const mn = Math.min(...b.axes), mx = Math.max(...b.axes);
  if (mn < LIM.axisMin || mx > LIM.axisMax) issues.push(`${P}.axes 每个值必须在 ${LIM.axisMin}～${LIM.axisMax} 之间，当前 [${b.axes.join(', ')}]`);
  const r = mx / Math.max(mn, 1e-9);
  if (r > LIM.ratioMax) {
    issues.push(`${P}.axes 长短轴比 ${r.toFixed(2)} 超过 ${LIM.ratioMax}：body 只用于团块状主体，细长或弯曲的形体请用 parts 里的 kind:\"tube\"`);
  }
  if (b.noise) {
    if (!inRange(b.noise.low, 0, LIM.noiseLow)) issues.push(`${P}.noise.low ${b.noise.low} 超出 0～${LIM.noiseLow}（主体半径的比例）`);
    if (!inRange(b.noise.mid, 0, LIM.noiseMid)) issues.push(`${P}.noise.mid ${b.noise.mid} 超出 0～${LIM.noiseMid}`);
  }
  if (b.pits) {
    const p = b.pits;
    if (!inRange(p.count, LIM.pitCount[0], LIM.pitCount[1])) issues.push(`${P}.pits.count ${p.count} 超出 ${LIM.pitCount[0]}～${LIM.pitCount[1]}`);
    if (!inRange(p.radius, LIM.pitRadius[0], LIM.pitRadius[1])) issues.push(`${P}.pits.radius ${p.radius} 超出 ${LIM.pitRadius[0]}～${LIM.pitRadius[1]}`);
    if (!inRange(p.depth, 0, LIM.pitDepth)) issues.push(`${P}.pits.depth ${p.depth} 超过上限 ${LIM.pitDepth}（主体半径的 1.5%）：超过就会变成陨石坑，请减小`);
  }
  if (b.color) for (const k of ['base', 'spot', 'pit']) if (b.color[k] !== undefined && !isHex(b.color[k])) issues.push(`${P}.color.${k} 必须是 #rrggbb 格式，当前 ${b.color[k]}`);
  if (b.roughness !== undefined && !inRange(b.roughness, LIM.rough[0], LIM.rough[1])) issues.push(`${P}.roughness ${b.roughness} 超出 ${LIM.rough[0]}～${LIM.rough[1]}`);
}

/** 真实尺寸（厘米）：品类的常见范围 + 与 axes 比例是否一致（以真实尺寸为准）。 */
function validateReal(s, issues) {
  if (s.realSizeCm === undefined) return;
  const rs = s.realSizeCm;
  if (!vec3(rs) || rs.some((v) => !inRange(v, LIM.realCm[0], LIM.realCm[1]))) {
    issues.push(`realSizeCm 必须是 [长, 宽, 高] 三个厘米数，每个在 ${LIM.realCm[0]}～${LIM.realCm[1]} 之间`);
    return;
  }
  if (s.body && vec3(s.body.axes)) {
    const real = Math.max(...rs) / Math.min(...rs);
    const model = Math.max(...s.body.axes) / Math.min(...s.body.axes);
    const dev = Math.abs(model - real) / real;
    if (dev > 0.25) issues.push(`body.axes 的长短轴比 ${model.toFixed(2)} 与 realSizeCm 的比 ${real.toFixed(2)} 相差 ${Math.round(dev * 100)}%（上限 25%）：以真实尺寸为准，请调整 axes`);
  }
}

/** 曲线管的比例与真实尺寸一致：长度 / 直径 与 realSizeCm 的 最长边 / 次长边 相差不超过 25%。 */
function validateTubeReal(s, issues) {
  if (!vec3(s.realSizeCm)) return;
  const tube = (Array.isArray(s.parts) ? s.parts : []).find((p) => p && p.kind === 'tube');
  if (!tube || !Array.isArray(tube.path) || tube.path.length < 2) return;
  let m;
  try { m = SPINE.tubeMetrics(tube); } catch (_) { return; }   // 路径非法已在 validatePart 报错
  if (!(m.diameter > 0) || !(m.length > 0)) return;
  const sorted = s.realSizeCm.slice().sort((a, b) => b - a);
  const real = sorted[0] / sorted[1];
  const model = m.length / m.diameter;
  const dev = Math.abs(model - real) / real;
  if (dev > 0.25) issues.push(`曲线管的长度 ${m.length.toFixed(2)} ÷ 直径 ${m.diameter.toFixed(2)} = ${model.toFixed(2)}，与 realSizeCm 的 最长边 ÷ 次长边 = ${real.toFixed(2)} 相差 ${Math.round(dev * 100)}%（上限 25%）：以真实尺寸为准，请调整 path 或 radius`);
}

function validatePart(p, i, issues) {
  const P = `parts[${i}]`;
  if (!p || !KINDS.includes(p.kind)) { issues.push(`${P}.kind 必须是 ${KINDS.join(' / ')} 之一`); return; }
  if (p.kind === 'roundedBox') {
    if (!vec3(p.size) || p.size.some((v) => !inRange(v, LIM.size[0], LIM.size[1]))) issues.push(`${P}.size 每个值必须在 ${LIM.size[0]}～${LIM.size[1]} 之间`);
    else if (p.radius !== undefined && (!num(p.radius) || p.radius < 0 || p.radius > 0.5 * Math.min(...p.size))) issues.push(`${P}.radius ${p.radius} 超过最短边一半 ${(0.5 * Math.min(...p.size)).toFixed(3)}`);
  }
  if (p.kind === 'cylinder') {
    if (!inRange(p.radius, LIM.size[0] / 2, LIM.size[1]) || !inRange(p.height, LIM.size[0], LIM.size[1])) issues.push(`${P} 圆柱的 radius / height 超出合法范围`);
    if (p.seg !== undefined && !inRange(p.seg, 8, 128)) issues.push(`${P}.seg ${p.seg} 超出 8～128`);
  }
  if (p.kind === 'cone') {
    if (!inRange(p.radius, LIM.size[0] / 2, LIM.size[1]) || !inRange(p.height, LIM.size[0], LIM.size[1])) issues.push(`${P} 圆锥的 radius（底面半径）/ height 超出合法范围`);
    if (p.seg !== undefined && !inRange(p.seg, 8, 128)) issues.push(`${P}.seg ${p.seg} 超出 8～128`);
  }
  if (p.kind === 'sphere' && !inRange(p.radius, LIM.size[0] / 2, LIM.size[1])) issues.push(`${P}.radius ${p.radius} 超出合法范围`);
  if (p.kind === 'capsule') {
    if (!inRange(p.radius, LIM.size[0] / 2, 5)) issues.push(`${P}.radius ${p.radius} 超出 ${LIM.size[0] / 2}～5`);
    if (!inRange(p.length, 0, 10)) issues.push(`${P}.length（两端半球之间的直段长度）${p.length} 超出 0～10；0 就是球`);
  }
  if (p.kind === 'torus') {
    if (!inRange(p.radius, 0.01, 10)) issues.push(`${P}.radius（环的半径）${p.radius} 超出 0.01～10`);
    if (!inRange(p.tube, 0.001, p.radius)) issues.push(`${P}.tube（管半径）${p.tube} 必须在 0.001 到 radius 之间，否则环会自己穿过自己。torus 默认轴向是 z，平放用 rotation [1.5708,0,0]`);
  }
  if (p.kind === 'lathe') {
    const pr = p.profile;
    if (!Array.isArray(pr) || pr.length < 2 || pr.length > LIM.profileMax || !pr.every((q) => vec3([q && q[0], q && q[1], 0]))) {
      issues.push(`${P}.profile 必须是 2～${LIM.profileMax} 个 [半径, 高度] 点`);
    } else {
      if (pr.some((q) => !inRange(q[0], 0, 10) || !inRange(q[1], -10, 10))) issues.push(`${P}.profile 每个点的半径在 0～10、高度在 -10～10 之间`);
      else if (pr.some((q, j) => j > 0 && q[1] < pr[j - 1][1])) issues.push(`${P}.profile 的高度必须从下往上不减（否则旋转出来会翻折）`);
    }
    if (p.seg !== undefined && !inRange(p.seg, 8, 128)) issues.push(`${P}.seg ${p.seg} 超出 8～128`);
  }
  if (p.kind === 'extrude') {
    const o = p.outline;
    if (!Array.isArray(o) || o.length < 3 || o.length > LIM.outlineMax || !o.every((q) => vec3([q && q[0], q && q[1], 0]))) {
      issues.push(`${P}.outline 必须是 3～${LIM.outlineMax} 个 [x, y] 点（按顺序围成一圈，不能自相交）`);
    } else if (o.some((q) => !inRange(q[0], -10, 10) || !inRange(q[1], -10, 10))) {
      issues.push(`${P}.outline 每个点的坐标在 -10～10 之间`);
    }
    if (!inRange(p.depth, 0.005, 10)) issues.push(`${P}.depth ${p.depth} 超出 0.005～10`);
    if (p.bevel !== undefined && !(inRange(p.bevel, 0, 0.5) && (!num(p.depth) || p.bevel <= p.depth / 2))) issues.push(`${P}.bevel 必须在 0～0.5 之间，且不超过 depth 的一半`);
  }
  if (p.kind === 'tube') {
    const pa = p.path;
    if (!Array.isArray(pa) || pa.length < 2 || pa.length > 32 || !pa.every((q) => vec3(q) && q.every((v) => inRange(v, -10, 10)))) {
      issues.push(`${P}.path 必须是 2～32 个 [x, y, z] 点（中心线，每个坐标在 ±10 之间）`);
    } else {
      let L = 0, short = -1;
      for (let j = 1; j < pa.length; j++) {
        const d = Math.hypot(pa[j][0] - pa[j - 1][0], pa[j][1] - pa[j - 1][1], pa[j][2] - pa[j - 1][2]);
        if (d < 0.01 && short < 0) short = j;
        L += d;
      }
      if (short >= 0) issues.push(`${P}.path 第 ${short} 点和第 ${short + 1} 点重合（间距至少 0.01）`);
      if (L > 30) issues.push(`${P}.path 总长 ${L.toFixed(1)} 超过 30`);
      const rad = p.radius;
      if (typeof rad === 'number') {
        if (!inRange(rad, 0.01, 2)) issues.push(`${P}.radius ${rad} 超出 0.01～2`);
      } else if (!Array.isArray(rad) || rad.length !== pa.length || !rad.every((v) => inRange(v, 0.005, 2))) {
        issues.push(`${P}.radius 必须是一个数，或与 path 等长的数组（每个值 0.005～2）`);
      }
    }
    if (p.seg !== undefined && !inRange(p.seg, 8, 48)) issues.push(`${P}.seg ${p.seg} 超出 8～48`);
    if (p.scores !== undefined) {
      const sc = p.scores;
      if (!sc || !Number.isInteger(sc.count) || sc.count < 0 || sc.count > 12) issues.push(`${P}.scores.count 必须是 0～12 的整数（切口条数）`);
      if (sc && sc.width !== undefined && !inRange(sc.width, 0.02, 1)) issues.push(`${P}.scores.width ${sc.width} 超出 0.02～1（切口长度，单位同 path）`);
      if (sc && sc.color !== undefined && !isHex(sc.color)) issues.push(`${P}.scores.color 必须是 #rrggbb 格式`);
    }
    if (p.array !== undefined || p.mirror !== undefined) issues.push(`${P}：曲线管不支持 array / mirror，多条管请写成多个 tube 零件`);
  }
  if (p.position !== undefined && (!vec3(p.position) || p.position.some((v) => !inRange(v, -LIM.pos, LIM.pos)))) issues.push(`${P}.position 每个值必须在 ±${LIM.pos} 之间`);
  if (p.color !== undefined && !isHex(p.color)) issues.push(`${P}.color 必须是 #rrggbb 格式，当前 ${p.color}`);
  if (p.material !== undefined && !Object.prototype.hasOwnProperty.call(MATERIALS, p.material)) issues.push(`${P}.material 必须是 ${Object.keys(MATERIALS).join(' / ')} 之一，当前 ${p.material}`);
  if (p.metalness !== undefined && !inRange(p.metalness, 0, 1)) issues.push(`${P}.metalness ${p.metalness} 超出 0～1`);
  if (p.roughness !== undefined && !inRange(p.roughness, 0, 1)) issues.push(`${P}.roughness ${p.roughness} 超出 0～1`);
  if (p.opacity !== undefined && !inRange(p.opacity, 0.05, 1)) issues.push(`${P}.opacity ${p.opacity} 超出 0.05～1`);
  if (p.mirror !== undefined && !MIRROR_AXES.includes(p.mirror)) issues.push(`${P}.mirror 只能是 ${MIRROR_AXES.join(' / ')}（镜像面的法线方向），当前 ${p.mirror}`);
  if (p.array !== undefined) {
    const a = p.array;
    if (!a || !Number.isInteger(a.count) || a.count < 1 || a.count > LIM.arrayMax) issues.push(`${P}.array.count 必须是 1～${LIM.arrayMax} 的整数`);
    if (a && a.step !== undefined && (!vec3(a.step) || a.step.some((v) => !inRange(v, -LIM.pos, LIM.pos)))) issues.push(`${P}.array.step 必须是 [dx, dy, dz]，每个值在 ±${LIM.pos} 之间`);
    if (a && a.alt !== undefined && !isHex(a.alt)) issues.push(`${P}.array.alt 必须是 #rrggbb 格式`);
    if (a && a.polar !== undefined) {
      const po = a.polar;
      if (!po || typeof po !== 'object' || Array.isArray(po)) issues.push(`${P}.array.polar 必须是对象，例如 {"axis":"z","startDeg":0,"spanDeg":360}`);
      else {
        if (po.axis !== undefined && !['x', 'y', 'z'].includes(po.axis)) issues.push(`${P}.array.polar.axis 只能是 x / y / z，当前 ${po.axis}`);
        if (po.startDeg !== undefined && !inRange(po.startDeg, -360, 360)) issues.push(`${P}.array.polar.startDeg ${po.startDeg} 超出 ±360`);
        if (po.spanDeg !== undefined && !inRange(po.spanDeg, 1, 360)) issues.push(`${P}.array.polar.spanDeg ${po.spanDeg} 超出 1～360（360=均分一圈）`);
      }
      if (a.step !== undefined) issues.push(`${P}：array.polar 和 array.step 不能同时用（环形阵列按角度排列，不用 step）`);
      if (p.mirror !== undefined) issues.push(`${P}：array.polar 和 mirror 不能同时用`);
    }
  }
}

/**
 * 厘米规格归一化：模型常直接写真实厘米（如 50cm 轮毂的半径写 18.6），但校验范围按「模型单位」（约 0.01～10）。
 * 当绝对数值超出范围、且给了 realSizeCm 时，按最长真实边把所有绝对尺寸等比缩放到最长边 CM_TARGET 个单位。
 * 只改绝对尺寸（半径、高度、尺寸、位置、路径等）；比例字段（body.axes、noise 等）不动。返回 { spec, scaled, factor }。
 */
const CM_TARGET = 5;
const ABS_KEYS = ['radius', 'height', 'size', 'tube', 'depth', 'bevel', 'length', 'profile', 'outline', 'position', 'path'];
function _walkNums(v, out) {
  if (typeof v === 'number') out.push(Math.abs(v));
  else if (Array.isArray(v)) v.forEach((x) => _walkNums(x, out));
  return out;
}
function _scaleDeep(v, k) {
  if (typeof v === 'number') return v * k;
  if (Array.isArray(v)) return v.map((x) => _scaleDeep(x, k));
  return v;
}
function normalizeRealCm(spec) {
  const none = { spec, scaled: false, factor: 1 };
  if (!spec || typeof spec !== 'object' || !vec3(spec.realSizeCm)) return none;
  const parts = Array.isArray(spec.parts) ? spec.parts : [];
  const nums = [];
  for (const p of parts) if (p && typeof p === 'object') for (const k of ABS_KEYS) _walkNums(p[k], nums);
  if (!(Math.max(0, ...nums) > LIM.size[1])) return none;   // 已经在模型单位范围内：不动
  const maxCm = Math.max(...spec.realSizeCm.map((x) => Math.abs(x)));
  if (!(maxCm > 0)) return none;
  const k = CM_TARGET / maxCm;
  const out = JSON.parse(JSON.stringify(spec));
  for (const p of (Array.isArray(out.parts) ? out.parts : [])) {
    if (!p || typeof p !== 'object') continue;
    for (const key of ABS_KEYS) if (p[key] !== undefined) p[key] = _scaleDeep(p[key], k);
    if (p.array && p.array.step !== undefined) p.array.step = _scaleDeep(p.array.step, k);
  }
  return { spec: out, scaled: true, factor: k };
}

/** 校验规格。返回 { ok, issues }；issues 每条都带具体数值，模型据此修正参数。 */
function validateSpec(spec) {
  const issues = [];
  const s = spec && typeof spec === 'object' ? spec : {};
  if (!s.title || typeof s.title !== 'string' || s.title.length > 40) issues.push('title 必须是 1～40 个字的字符串');
  const parts = Array.isArray(s.parts) ? s.parts : [];
  if (!s.body && !parts.length) issues.push('body 和 parts 至少要有一个：没有任何形体');
  if (parts.length > LIM.partMax) issues.push(`parts 有 ${parts.length} 个，超过上限 ${LIM.partMax}`);
  if (s.body) validateBody(s.body, issues);
  parts.forEach((p, i) => validatePart(p, i, issues));
  validateReal(s, issues);
  validateTubeReal(s, issues);
  if (!issues.length) {
    const total = expectedMeshes(s);
    if (total > LIM.instanceMax) issues.push(`阵列和镜像展开后共 ${total} 个网格，超过上限 ${LIM.instanceMax}：请减少 array.count，或改用更大的零件`);
  }
  if (s.soil) {
    if (!inRange(s.soil.coverage, 0, 1)) issues.push(`soil.coverage ${s.soil.coverage} 超出 0～1`);
    if (s.soil.color !== undefined && !isHex(s.soil.color)) issues.push(`soil.color 必须是 #rrggbb 格式，当前 ${s.soil.color}`);
  }
  return { ok: issues.length === 0, issues: issues.slice(0, 20) };
}

function compileBody(b, soil) {
  const A = b.axes;
  const n = b.noise || {};
  const low = n.low || 0, mid = n.mid || 0;
  const pits = b.pits || null;
  const count = pits ? pits.count : 0;
  const pr = pits ? pits.radius : 0;
  const pd = pits ? pits.depth : 0;
  const K = Math.max(1, Math.sqrt(Math.max(count, 1)) * 1.6);   // 元胞频率：芽眼数量越多，间距越小
  const pitR = pr * K;                                            // 芽眼半径换算到元胞距离
  const c = b.color || {};
  const base = rgb01(c.base || '#c9a66b'), spot = rgb01(c.spot || '#6b4b2c'), pitC = rgb01(c.pit || '#4a3520');
  const rough = b.roughness !== undefined ? b.roughness : 0.85;
  const hasSoil = !!(soil && soil.coverage > 0);
  const soilC = soil ? rgb01(soil.color || '#4a3520') : [0, 0, 0];
  const cov = soil ? soil.coverage : 0;
  const pitDisp = pits
    ? `d -= ${pd} * (1 - KIT.smooth(0, ${pitR.toFixed(4)}, KIT.cell(nx * ${K.toFixed(3)} + 13, ny * ${K.toFixed(3)} - 4, nz * ${K.toFixed(3)} + 7)));`
    : '';
  const pitMask = pits
    ? `var pm = 1 - KIT.smooth(0, ${pitR.toFixed(4)}, KIT.cell(nx * ${K.toFixed(3)} + 13, ny * ${K.toFixed(3)} - 4, nz * ${K.toFixed(3)} + 7));
    col = [col[0] + (${pitC[0]} - col[0]) * pm * 0.8, col[1] + (${pitC[1]} - col[1]) * pm * 0.8, col[2] + (${pitC[2]} - col[2]) * pm * 0.8];`
    : '';
  const soilMix = hasSoil
    ? `var sm = Math.min(1, KIT.smooth(0.6, 0.85, 0.5 + 0.5 * KIT.fbm(nx * 5 + 3, ny * 5, nz * 5 - 2, 3)) * ${cov.toFixed(3)}${pits ? ' + pm * ' + cov.toFixed(3) : ''});
    col = [col[0] + (${soilC[0]} - col[0]) * sm, col[1] + (${soilC[1]} - col[1]) * sm, col[2] + (${soilC[2]} - col[2]) * sm];`
    : '';
  return `
  var BA = [${A.join(', ')}];
  var gBody = new THREE.SphereGeometry(1, 192, 128);
  gBody.scale(BA[0], BA[1], BA[2]);
  KIT.displace(gBody, function (x, y, z) {
    var ux = x / BA[0], uy = y / BA[1], uz = z / BA[2];
    var l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    var nx = ux / l, ny = uy / l, nz = uz / l;
    var d = KIT.fbm(nx * 1.6 + 3.1, ny * 1.6 - 1.7, nz * 1.6 + 2.2, 4) * ${low};
    d += KIT.fbm(nx * 4.2 - 2.3, ny * 4.2 + 3.9, nz * 4.2, 3) * ${mid};
    ${pitDisp}
    return d;
  });
  gBody.computeVertexNormals();
  KIT.vertexColor(gBody, function (x, y, z) {
    var ux = x / BA[0], uy = y / BA[1], uz = z / BA[2];
    var l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    var nx = ux / l, ny = uy / l, nz = uz / l;
    var k = KIT.smooth(0.55, 0.9, 0.5 + 0.5 * KIT.fbm(nx * 7.5 + 1, ny * 7.5, nz * 7.5, 2)) * 0.6;
    var col = [${base[0]} + (${spot[0]} - ${base[0]}) * k, ${base[1]} + (${spot[1]} - ${base[1]}) * k, ${base[2]} + (${spot[2]} - ${base[2]}) * k];
    ${pitMask}
    ${soilMix}
    return col;
  });
  add(gBody, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: ${rough}, metalness: 0 }));`;
}

/** 点列 → THREE.Vector2 数组字面量（lathe / capsule 用）。 */
const pointsCode = (pts) => '[' + pts.map((q) => `new THREE.Vector2(${fmt(q[0])}, ${fmt(q[1])})`).join(', ') + ']';

/** 胶囊的母线：下半球 → 直段 → 上半球，y 从下往上不减（LatheGeometry 需要）。这里仍用车削而不是 CapsuleGeometry：规格编译出的页面代码与 GLB 导出（glb-export.js）保持同一套几何。 */
function capsuleProfile(r, len) {
  const pts = [], n = 12;
  for (let i = 0; i <= n; i++) { const a = -Math.PI / 2 + (Math.PI / 2) * i / n; pts.push([r * Math.cos(a), -len / 2 + r * Math.sin(a)]); }
  for (let i = 0; i <= n; i++) { const a = (Math.PI / 2) * i / n; pts.push([r * Math.cos(a), len / 2 + r * Math.sin(a)]); }
  return pts;
}

function extrudeCode(p) {
  const b = p.bevel || 0;
  const path = p.outline.map((q, i) => `${i ? 's.lineTo' : 's.moveTo'}(${fmt(q[0])}, ${fmt(q[1])});`).join(' ');
  return `(function () { var s = new THREE.Shape(); ${path} s.closePath(); `
    + `var g = new THREE.ExtrudeGeometry(s, { depth: ${fmt(p.depth)}, bevelEnabled: ${b > 0}, bevelThickness: ${fmt(b)}, bevelSize: ${fmt(b * 0.8)}, bevelSegments: 3, curveSegments: 8 }); `
    + `g.center(); return g; })()`;
}

/** 形体的几何体构造代码（JS 表达式）。 */
function geometryCode(p) {
  switch (p.kind) {
    case 'roundedBox': {
      const [w, h, d] = p.size;
      const r = Math.max(0.001, p.radius || 0);
      return `(function () { var g = KIT.roundedBox(${w}, ${h}, ${d}, ${r}, 4); g.center(); return g; })()`;
    }
    case 'cylinder': return `new THREE.CylinderGeometry(${p.radius}, ${p.radius}, ${p.height}, ${p.seg || 48})`;
    case 'cone': return `new THREE.CylinderGeometry(0, ${p.radius}, ${p.height}, ${p.seg || 32})`;   // 尖端朝上，底面在 -height/2
    case 'capsule':
      if (!(p.length > 0)) return `new THREE.SphereGeometry(${p.radius}, 48, 32)`;
      return `new THREE.LatheGeometry(${pointsCode(capsuleProfile(p.radius, p.length))}, 48)`;
    case 'torus': return `new THREE.TorusGeometry(${p.radius}, ${p.tube}, 24, 96)`;
    case 'lathe': return `new THREE.LatheGeometry(${pointsCode(p.profile)}, ${p.seg || 64})`;
    case 'extrude': return extrudeCode(p);
    default: return `new THREE.SphereGeometry(${p.radius}, 48, 32)`;   // sphere
  }
}

/** 零件的材质参数：显式字段优先，其次材质预设，最后是通用默认值。 */
function resolvePart(p) {
  const preset = (p.material && Object.prototype.hasOwnProperty.call(MATERIALS, p.material)) ? MATERIALS[p.material] : {};
  const pick = (own, pre, dflt) => (own !== undefined ? own : (pre !== undefined ? pre : dflt));
  return {
    metal: pick(p.metalness, preset.metalness, 0),
    rough: pick(p.roughness, preset.roughness, 0.5),
    opacity: pick(p.opacity, preset.opacity, 1),
    env: preset.env,
  };
}

/** 一行材质代码。透明材质关闭深度写入并双面渲染，瓶子、玻璃才看得到内侧。 */
function matCode(v, color, r, rough) {
  const alpha = r.opacity < 1 ? `, transparent: true, opacity: ${r.opacity}, depthWrite: false, side: THREE.DoubleSide` : '';
  const env = r.env !== undefined ? `, envMapIntensity: ${r.env}` : '';
  return `var ${v} = new THREE.MeshStandardMaterial({ color: ${hexNum(color)}, metalness: ${r.metal}, roughness: ${rough}${env}${alpha} });`;
}

/** 曲线管：管身与切口都直接写入顶点数据（和 glb 导出用的是同一份数据）。 */
function compileTube(p, i) {
  const r = resolvePart(p);
  const meshes = SPINE.tubeMeshes(p);
  let code = '';
  meshes.forEach((m, j) => {
    const groove = j > 0;
    code += `\n  var tg${i}_${j} = new THREE.BufferGeometry();`
      + `\n  tg${i}_${j}.setAttribute('position', new THREE.Float32BufferAttribute(${JSON.stringify(m.pos)}, 3));`
      + `\n  tg${i}_${j}.setAttribute('normal', new THREE.Float32BufferAttribute(${JSON.stringify(m.nor)}, 3));`
      + `\n  tg${i}_${j}.setIndex(${JSON.stringify(m.idx)});`
      + `\n  ${matCode(`tm${i}_${j}`, m.color, r, groove ? 0.9 : r.rough)}`
      + `\n  add(tg${i}_${j}, tm${i}_${j});`;
  });
  return code;
}

function compilePart(p, i) {
  if (p.kind === 'tube') return compileTube(p, i);
  const r = resolvePart(p);
  const inst = partInstances(p);
  const colors = [...new Set(inst.map((x) => x.color))];
  const rot = p.rotation && vec3(p.rotation) ? p.rotation.join(', ') : '0, 0, 0';
  let code = `\n  var g${i} = ${geometryCode(p)};`;
  colors.forEach((c, j) => { code += `\n  ${matCode(`mat${i}_${j}`, c, r, r.rough)}`; });
  inst.forEach((it, k) => {
    code += `\n  var o${i}_${k} = add(g${i}, mat${i}_${colors.indexOf(it.color)}); o${i}_${k}.position.set(${it.position.map(fmt).join(', ')}); o${i}_${k}.rotation.set(${rot});`
      + (it.polar ? ` o${i}_${k}.rotateOnWorldAxis(new THREE.Vector3(${it.polar.axis === 'x' ? '1, 0, 0' : it.polar.axis === 'y' ? '0, 1, 0' : '0, 0, 1'}), ${fmt(it.polar.angle)});` : '');
  });
  return code;
}

/** 把已通过校验的规格编译成 Three.js 页面（HTML 字符串，含 <!--KIT--> 标记，由 injectKit 内联工具库）。 */
function compileSpec(spec) {
  const s = spec;
  const parts = Array.isArray(s.parts) ? s.parts : [];
  const bodyCode = s.body ? compileBody(s.body, s.soil) : '';
  const partsCode = parts.map((p, i) => compilePart(p, i)).join('\n');
  const title = String(s.title || '3D 模型');
  const titleHtml = title.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const js = `KIT.boot(function () {
  var S = KIT.setup({ bg: [0x2b2e35, 0x0e0f12], exposure: 1.0, fov: 34, camPos: ${JSON.stringify(CAM)}, target: ${JSON.stringify(TARGET)}, groundY: 0, shadowSize: 1024, aoSize: 1024 });
  var group = new THREE.Group();
  S.scene.add(group);
  var stats = { meshes: 0, triangles: 0 };
  function add(geo, mat) {
    var m = new THREE.Mesh(geo, mat);
    m.castShadow = true; m.receiveShadow = true;
    group.add(m); stats.meshes++;
    stats.triangles += geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
    return m;
  }
${bodyCode}
${partsCode}
  group.updateMatrixWorld(true);
  var lb = new THREE.Box3().setFromObject(group);
  group.position.y -= lb.min.y;   // 底边落在地面（groundY=0）上：有机主体以原点为中心，不放下来会有一半埋进地下
  group.updateMatrixWorld(true);
  var fb = new THREE.Box3().setFromObject(group);
  var sz = fb.getSize(new THREE.Vector3());
  var r3 = function (v) { return +v.toFixed(4); };
  // 自动取景：镜头对准模型中心，距离按模型大小算，保证整个模型都在画面里（台灯、瓶子不再被切掉）
  var cen = [(fb.min.x + fb.max.x) / 2, (fb.min.y + fb.max.y) / 2, (fb.min.z + fb.max.z) / 2];
  var rad = Math.max(sz.x, sz.y, sz.z) / 2;
  var dist = Math.max(1.8, rad / Math.sin(S.camera.fov * Math.PI / 360) * 1.25);
  if (S.controls && S.controls.frame) S.controls.frame(cen, dist);
  stats.bbox = [sz.x, sz.y, sz.z].map(r3);
  stats.bboxMin = [fb.min.x, fb.min.y, fb.min.z].map(r3);
  stats.bboxMax = [fb.max.x, fb.max.y, fb.max.z].map(r3);
  stats.minY = stats.bboxMin[1];
  stats.cam = [S.camera.position.x, S.camera.position.y, S.camera.position.z].map(r3);
  stats.dist = r3(S.camera.position.distanceTo(new THREE.Vector3(cen[0], cen[1], cen[2])));
  stats.fov = S.camera.fov;
  stats.parts = group.children.map(function (m) { var b = new THREE.Box3().setFromObject(m); return [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map(r3); });
  window.__MODEL_STATS__ = stats;
  document.body.setAttribute('data-model-stats', JSON.stringify(stats));
  KIT.ui(${JSON.stringify(title)}, '拖拽旋转 · 滚轮缩放');
});
KIT.run(function () {});`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${titleHtml}</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:#0e0f12}canvas{display:block;touch-action:none}</style>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>
<script>if(!window.THREE) document.write('<script src="https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.min.js"><\\/script>');</script>
<!--KIT-->
</head>
<body>
<script>
${js}
</script>
</body>
</html>`;
}

/**
 * 页面渲染后读回的统计与规格对照。返回错误列表（有错误就不交付、退回重试）。
 * stats 读不到（null）时不判错，避免环境问题误伤。
 */
function checkStats(spec, stats) {
  const issues = [];
  if (!stats || typeof stats !== 'object') return issues;
  if (!(stats.triangles > 0)) issues.push(`渲染后三角面数为 ${stats.triangles}：模型没有渲染出来（检查 KIT.boot 里的代码是否执行）`);
  if (Array.isArray(stats.bbox) && stats.bbox.some((v) => !(v > 0))) issues.push(`包围盒有维度为 0：${JSON.stringify(stats.bbox)}`);
  const parts = Array.isArray(spec.parts) ? spec.parts : [];
  const expect = expectedMeshes(spec);
  const expanded = parts.some((p) => p && p.array) || parts.some((p) => p && p.mirror);
  if (num(stats.meshes) && stats.meshes < expect) issues.push(`渲染出的网格 ${stats.meshes} 个，规格里有 ${expect} 个形体${expanded ? '（阵列、镜像已展开计数）' : ''}`);
  if (spec.body && !parts.length && Array.isArray(stats.bbox) && stats.bbox.every((v) => v > 0) && vec3(spec.body.axes)) {   // 包围盒有 0 维时已在上面报错，这里不再算比例
    const bb = stats.bbox.slice().sort((a, b) => b - a);
    const measured = bb[0] / Math.max(bb[2], 1e-9);
    const target = Math.max(...spec.body.axes) / Math.min(...spec.body.axes);
    if (Math.abs(measured - target) / target > 0.25) issues.push(`渲染后长短轴比 ${measured.toFixed(2)}，与规格 ${target.toFixed(2)} 相差超过 25%`);
  }
  issues.push(...SPATIAL.errors(spec, stats));
  return issues;
}

/** 通过验收但值得留意的问题（重叠、画面超出）。不挡交付，随结果一起返回给模型。 */
function checkWarnings(spec, stats) {
  return SPATIAL.warnings(spec, stats, ownerLabels(spec));
}

function toolDef() {
  return {
    type: 'function',
    function: {
      name: 'build_3d_model',
      description: '3D 建模（three.js）：提交一份 JSON 规格（零件、尺寸、位置、颜色、材质），服务器校验、编译、渲染，并对截图做视觉验收，通过后才保存。'
        + '仅在用户要求导出 glb 文件、或要在 Blender / Unity 等软件里导入时使用；普通 3D 页面请直接用 generate_html_page 写 three.js。'
        + '校验失败会返回具体数值（例如「芽眼深度 0.04 > 上限 0.015」）；视觉验收失败会返回以 [视觉] 开头的问题。按问题修正规格后再次调用。'
        + '零件的形状、比例、尺寸和颜色由你根据对象本身决定；realSizeCm=[长,宽,高]（真实厘米数）可选，给了就以它为准检查比例。'
        + '团块状主体用 body：axes=[长,宽,高]（单位为主体半径）；noise.low≤0.15、noise.mid≤0.04；pits 为浅凹点（depth≤0.015）；color 用 #rrggbb 或 #rgb；roughness 0.5~1。'
        + '细长或弯曲的形体用 kind:"tube"（不能用 body，长短轴比超过 3 会被拒绝）：path=[[x,y,z],…] 中心线（2～32 点），radius 为一个数或与 path 等长的数组；scores:{count,width,color} 为表面切口。'
        + '硬质形体用 parts：kind=roundedBox（size,radius）、cylinder（radius,height）、sphere（radius）、cone（radius 底面,height）、capsule（radius,length）、torus（radius,tube，默认轴向 z）、lathe（profile=[[半径,高度],…] 从下往上）、extrude（outline=[[x,y],…]，depth，bevel）。'
        + '每个零件可给 position、rotation（欧拉角，弧度）、color、material（metal/plastic/rubber/wood/ceramic/glass/fabric 预设）、metalness、roughness、opacity；重复零件用 array={count,step:[dx,dy,dz],alt}（alt 给奇数个上色）；左右对称用 mirror:"x"。'
        + '绕轴重复的零件用环形阵列 array={count, polar:{axis:"z", startDeg:0, spanDeg:360}}：先把零件放在角度 0 的位置，系统绕原点的 axis 轴复制 count 份（位置和朝向一起转）。'
        + '透明材质用 material:"glass"，否则会画成实心的。'
        + '需要 .glb 文件时在这一次调用里加 export_glb:true（建模完成后不能再补调用）。'
        + '回复里只能描述规格里确实有的形状；不要描述建模过程。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '页面标题（1～40 字）' },
          realSizeCm: { type: 'array', items: { type: 'number' }, description: '真实尺寸 [长,宽,高]，厘米（可选）' },
          body: { type: 'object', description: '团块状主体：axes, noise, pits, color, roughness（不能用于细长形体）' },
          parts: { type: 'array', items: { type: 'object' }, description: '零件列表：kind（含 tube）, 尺寸字段, path/radius/scores（tube）, position, rotation, color, material, opacity, array, mirror' },
          soil: { type: 'object', description: '附着物：coverage 0~1, color' },
          export_glb: { type: 'boolean', description: 'true 时同时导出 .glb 文件（标准 3D 格式，可在 Blender 等软件打开）。附着物不导出。' },
        },
        required: ['title'],
      },
    },
  };
}

/**
 * 是否「新做一个物体」类请求（此时隐藏 generate_html_page，强制走规格路径）。
 * 规则在 route3d.js：明确的 3D 词 + 不是游戏/网页/场景 + 不是维护类动作；不依赖物体名单。
 */
const { isModelTask } = require('./route3d');

module.exports = { LIM, MATERIALS, validateSpec, compileSpec, normalizeRealCm, checkStats, checkWarnings, toolDef, isModelTask, expectedMeshes, partInstances, capsuleProfile, CAM, TARGET };
