'use strict';
/**
 * 零件展开：阵列（array）和镜像（mirror）在这里统一展开成「一个个网格实例」。
 * 编译（model3d.compileSpec）和计数（expectedMeshes、checkStats）共用这一份，避免两边算出不同的网格数。
 * 纯逻辑模块，不依赖浏览器和模型。
 */

const { tubeMeshes } = require('./spine');

const DEFAULT_COLOR = '#bfc4cc';
const ARRAY_MAX = 64;          // 单个零件的阵列数量上限
const INSTANCE_MAX = 256;      // 展开后的网格总数上限（渲染成本的粗略上限）

const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && isFinite(x));
const isHex = (v) => typeof v === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v);
/** #rgb → #rrggbb（模型常写 #eee、#a33；CSS 合法，展开后再用）。 */
const normHex = (h) => (typeof h === 'string' && h.length === 4 ? '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3] : h);

const POLAR_AXES = ['x', 'y', 'z'];
/** 绕 axis 轴转 angle 弧度的 3×3 旋转矩阵（行主序，作用在列向量上；与 three 的 rotateOnWorldAxis 一致）。 */
function polarMatrix(axis, a) {
  const c = Math.cos(a), s = Math.sin(a);
  if (axis === 'x') return [[1, 0, 0], [0, c, -s], [0, s, c]];
  if (axis === 'y') return [[c, 0, s], [0, 1, 0], [-s, 0, c]];
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}
function polarPoint(axis, a, p) {
  const M = polarMatrix(axis, a);
  return [M[0][0] * p[0] + M[0][1] * p[1] + M[0][2] * p[2], M[1][0] * p[0] + M[1][1] * p[1] + M[1][2] * p[2], M[2][0] * p[0] + M[2][1] * p[1] + M[2][2] * p[2]];
}
/** 环形阵列配置：array.polar = { axis:'z', startDeg:0, spanDeg:360 }；没写 polar 返回 null。 */
function polarOf(p) {
  const po = p && p.array && p.array.polar;
  if (!po || typeof po !== 'object') return null;
  const axis = POLAR_AXES.includes(po.axis) ? po.axis : 'z';
  const startDeg = typeof po.startDeg === 'number' && isFinite(po.startDeg) ? po.startDeg : 0;
  const spanDeg = typeof po.spanDeg === 'number' && isFinite(po.spanDeg) && po.spanDeg > 0 ? Math.min(360, po.spanDeg) : 360;
  return { axis, startDeg, spanDeg };
}

/** 阵列数量：非法值按 1 处理（校验会单独报错，这里只保证不会展开出几十万个）。 */
function arrayCount(p) {
  const c = p && p.array ? p.array.count : undefined;
  return Number.isInteger(c) && c >= 1 && c <= ARRAY_MAX ? c : 1;
}

/**
 * 返回零件的全部实例：[{ position:[x,y,z], color:'#rrggbb' }, ...]
 * - array：沿 step 逐个排列；array.alt 给奇数个实例上色（棋盘格、间隔色）
 *   array.polar={axis,startDeg,spanDeg}：改为绕原点的 axis 轴环形排列（轮辐、螺栓、叶片、齿），位置和朝向一起转；此时不用 step。
 *   spanDeg=360 时均分一圈（间隔 360/count），小于 360 时首尾都放（间隔 span/(count-1)）。
 * - mirror：'x' 或 'z' 时在对称面另放一份（位于对称面上的不重复放，避免两份完全重合）
 *   注意：镜像只复制位置，不翻转旋转；对称零件（耳朵、轮子、腿）适用。
 */
function partInstances(p) {
  // 曲线管：每个网格（管身、切口）就是一个实例，位置已经在网格里，不再额外平移
  if (p && p.kind === 'tube') {
    let meshes;
    try { meshes = tubeMeshes(p); } catch (_) { return [{ position: [0, 0, 0], color: DEFAULT_COLOR }]; }   // 非法路径由校验报错，这里只保证计数不崩
    return meshes.map((m) => ({ position: [0, 0, 0], color: m.color }));
  }
  const base = p && vec3(p.position) ? p.position : [0, 0, 0];
  const n = arrayCount(p);
  const step = p && p.array && vec3(p.array.step) ? p.array.step : [0, 0, 0];
  const alt = p && p.array && isHex(p.array.alt) ? normHex(p.array.alt) : null;
  const color = p && isHex(p.color) ? normHex(p.color) : DEFAULT_COLOR;
  const mirrorAxis = p && p.mirror === 'x' ? 0 : (p && p.mirror === 'z' ? 2 : -1);
  const out = [];
  const po = polarOf(p);
  for (let k = 0; k < n; k++) {
    if (po) {
      const stepDeg = po.spanDeg >= 360 ? 360 / n : (n > 1 ? po.spanDeg / (n - 1) : 0);
      const angle = (po.startDeg + stepDeg * k) * Math.PI / 180;
      out.push({ position: polarPoint(po.axis, angle, base), color: alt && k % 2 === 1 ? alt : color, polar: { axis: po.axis, angle } });
      continue;
    }
    const pos = [base[0] + step[0] * k, base[1] + step[1] * k, base[2] + step[2] * k];
    const col = alt && k % 2 === 1 ? alt : color;
    out.push({ position: pos, color: col });
    if (mirrorAxis >= 0 && Math.abs(pos[mirrorAxis]) > 1e-6) {
      const m = pos.slice();
      m[mirrorAxis] = -m[mirrorAxis];
      out.push({ position: m, color: col });
    }
  }
  return out;
}

/** 规格展开后应有的网格数（主体 1 个 + 每个零件的实例数）。 */
function expectedMeshes(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const parts = Array.isArray(s.parts) ? s.parts : [];
  return (s.body ? 1 : 0) + parts.reduce((n, p) => n + partInstances(p).length, 0);
}

/**
 * 网格的归属说明，和页面里 group.children 的顺序一一对应（主体在前，然后按零件顺序、每个零件的实例顺序）。
 * 用于把「第 3 个网格和第 1 个网格重叠」翻译成「零件 #2 与主体重叠」这样的可读信息。
 */
function ownerLabels(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const parts = Array.isArray(s.parts) ? s.parts : [];
  const out = [];
  if (s.body) out.push('主体');
  parts.forEach((p, i) => {
    partInstances(p).forEach(() => out.push(`零件 #${i + 1}`));
  });
  return out;
}

module.exports = { normHex, isHex, DEFAULT_COLOR, ARRAY_MAX, INSTANCE_MAX, arrayCount, partInstances, expectedMeshes, ownerLabels, polarMatrix, polarPoint, polarOf, POLAR_AXES };
