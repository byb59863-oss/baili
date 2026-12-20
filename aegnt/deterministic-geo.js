'use strict';
/**
 * P1-确定性几何检查（不调模型）：对每个部件和拼装后的整体做
 * 悬空 / 出界 / 重叠 / NaN / 超包围盒 五类检查。
 *
 * 与 spatial-check.js 的区别：
 *   - spatial-check 只在渲染后读 stats 做 E_GROUND / E_CAMERA_INSIDE / W_OVERLAP；
 *   - 本模块在「规格校验后、编译前」和「拼装后、交付前」两个时机都能跑，
 *     且覆盖部件级包围盒上限、挂接点距离、NaN/Infinity 等 dream3d 式确定性规则。
 *
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const EPS = 1e-4;

const num = (v) => typeof v === 'number' && isFinite(v);
const v3 = (a) => Array.isArray(a) && a.length === 3 && a.every(num);
const box6 = (a) => Array.isArray(a) && a.length === 6 && a.every(num);

/** 从 parts 规格里估算每个零件的轴对齐包围盒（未展开阵列/镜像）。 */
function estimatePartBox(p) {
  if (!p || typeof p !== 'object') return null;
  const pos = v3(p.position) ? p.position : [0, 0, 0];
  let hx = 0, hy = 0, hz = 0;
  switch (p.kind) {
    case 'roundedBox': {
      if (!v3(p.size)) return null;
      hx = p.size[0] / 2; hy = p.size[1] / 2; hz = p.size[2] / 2;
      break;
    }
    case 'cylinder':
    case 'cone': {
      if (!num(p.radius) || !num(p.height)) return null;
      hx = hz = p.radius; hy = p.height / 2;
      break;
    }
    case 'sphere': {
      if (!num(p.radius)) return null;
      hx = hy = hz = p.radius;
      break;
    }
    case 'capsule': {
      if (!num(p.radius)) return null;
      const len = num(p.length) ? p.length : 0;
      hx = hz = p.radius; hy = len / 2 + p.radius;
      break;
    }
    case 'torus': {
      if (!num(p.radius) || !num(p.tube)) return null;
      hx = hy = p.radius + p.tube; hz = p.tube;
      break;
    }
    case 'lathe': {
      if (!Array.isArray(p.profile) || !p.profile.length) return null;
      let maxR = 0, minY = Infinity, maxY = -Infinity;
      for (const pt of p.profile) {
        if (!Array.isArray(pt) || !num(pt[0]) || !num(pt[1])) continue;
        if (pt[0] > maxR) maxR = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
      if (!(maxR > 0) || !(maxY > minY)) return null;
      hx = hz = maxR; hy = (maxY - minY) / 2;
      // lathe 居中后 y 中心在 (minY+maxY)/2，这里简化为以原点为中心
      break;
    }
    case 'extrude': {
      if (!Array.isArray(p.outline) || !p.outline.length || !num(p.depth)) return null;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const pt of p.outline) {
        if (!Array.isArray(pt) || !num(pt[0]) || !num(pt[1])) continue;
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
      if (!(maxX > minX) || !(maxY > minY)) return null;
      hx = (maxX - minX) / 2; hy = (maxY - minY) / 2; hz = p.depth / 2;
      break;
    }
    case 'tube': {
      if (!Array.isArray(p.path) || p.path.length < 2) return null;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const pt of p.path) {
        if (!v3(pt)) continue;
        if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
        if (pt[2] < minZ) minZ = pt[2]; if (pt[2] > maxZ) maxZ = pt[2];
      }
      if (!(maxX > minX)) return null;
      const rad = Array.isArray(p.radius) ? Math.max(...p.radius.filter(num)) : (num(p.radius) ? p.radius : 0);
      if (!(rad > 0)) return null;
      hx = (maxX - minX) / 2 + rad; hy = (maxY - minY) / 2 + rad; hz = (maxZ - minZ) / 2 + rad;
      break;
    }
    default: return null;
  }
  return [pos[0] - hx, pos[1] - hy, pos[2] - hz, pos[0] + hx, pos[1] + hy, pos[2] + hz];
}

/** 检查单个部件规格的确定性几何问题。返回 issues 数组。 */
function checkPartGeometry(part, idx, contract) {
  const out = [];
  const label = part && (part.id || part.name || `parts[${idx}]`) || `parts[${idx}]`;
  if (!part || typeof part !== 'object') return out;

  // NaN / Infinity 扫描
  const nums = [];
  const walk = (v) => {
    if (typeof v === 'number') nums.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(part);
  if (nums.some((n) => !isFinite(n))) {
    out.push(`[E_NAN] ${label} 含 NaN/Infinity 数值`);
  }

  // 包围盒上限
  const bounds = contract && contract.bounds && contract.bounds[part.id];
  const box = estimatePartBox(part);
  if (bounds && box) {
    const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
    for (let k = 0; k < 3; k++) {
      if (size[k] > bounds.size[k] + EPS) {
        out.push(`[E_BOUNDS] ${label} 第${k}维尺寸 ${size[k].toFixed(4)} 超过契约上限 ${bounds.size[k]}`);
      }
    }
    if (v3(bounds.center)) {
      const center = [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2];
      const drift = Math.hypot(center[0] - bounds.center[0], center[1] - bounds.center[1], center[2] - bounds.center[2]);
      const tol = Math.max(...bounds.size) * 0.5;
      if (drift > tol) {
        out.push(`[E_BOUNDS_CENTER] ${label} 中心偏移 ${drift.toFixed(4)} 超过容差 ${tol.toFixed(4)}`);
      }
    }
  }

  // 注意：不在这里判「低于地面 / 悬空」。部件坐标是相对整体的，整体由外壳统一抬到贴地；
  // 单个部件 y<0 很正常（以原点为中心的果形、车轮），按部件判会把几乎每个部件都误报。
  // 悬空 / 穿模改由运行时读回的包围盒做（checkPartBoxes）。

  return out;
}
// ---------------------------------------------------------------------------
// 运行时检查：读回每个部件的真实包围盒（parallel-build 的探针写在 data-part-boxes），做五类确定性检查。
// 不调模型。读不到数据（浏览器不可用 / 探针没跑）时返回空数组，不误判。
//
// partBoxes: { [partId]: { meshes:number, tris:number, box:[minx,miny,minz,maxx,maxy,maxz]|null, bad?:boolean } }
// 返回: [{ partId, code, severity: 'error'|'warn', msg }]，错误在前，最多 limit 条
// ---------------------------------------------------------------------------
const sizeOf = (b) => [b[3] - b[0], b[4] - b[1], b[5] - b[2]];
const volOf = (b) => { const s = sizeOf(b); return Math.max(0, s[0]) * Math.max(0, s[1]) * Math.max(0, s[2]); };
/** 两个包围盒之间的最近距离（相交 / 接触为 0）。 */
function boxGap(a, b) {
  let d2 = 0;
  for (let k = 0; k < 3; k++) {
    const gap = Math.max(a[k] - b[k + 3], b[k] - a[k + 3], 0);
    d2 += gap * gap;
  }
  return Math.sqrt(d2);
}
function overlapVolRatio(a, b) {
  const ext = [0, 1, 2].map((k) => Math.min(a[k + 3], b[k + 3]) - Math.max(a[k], b[k]));
  if (ext.some((e) => !(e > EPS))) return 0;
  const small = Math.min(volOf(a), volOf(b));
  return small > 0 ? (ext[0] * ext[1] * ext[2]) / small : 0;
}

function checkPartBoxes(partBoxes, contract, opts) {
  const o = opts || {};
  const limit = o.limit || 8;
  const out = [];
  if (!partBoxes || typeof partBoxes !== 'object') return out;
  const ids = Object.keys(partBoxes);
  if (!ids.length) return out;
  const bounds = (contract && contract.bounds) || {};
  const live = [];   // 有有效包围盒的部件

  for (const id of ids) {
    const p = partBoxes[id] || {};
    if (p.bad || (p.box && !box6(p.box))) { out.push({ partId: id, code: 'E_NAN', severity: 'error', msg: `[E_NAN] 部件 ${id} 的包围盒含 NaN/Infinity（几何数据坏了，常见原因：除以 0、曲线点重合、半径为负）` }); continue; }
    // [fix] 灯光 / HUD / 粒子 / 天空 / 雾 这类部件本来就可能不产出网格或初始体积为 0，不能当「空部件」报错，否则会反复触发无意义的重写。
    if (/^(lights?|lighting|lamps?|hud|ui|overlay|sky|skybox|env|environment|fog|camera|particles?|dust|sparks?|chips?|woodchips|sawdust|debris|fx|effects?|vfx)$|light|hud|particle|chips|dust|spark|debris/i.test(String(id)) && (!(p.meshes > 0) || !p.box || (p.box && sizeOf(p.box).every((v) => v <= EPS)))) continue;
    if (!(p.meshes > 0) || !p.box) { out.push({ partId: id, code: 'E_EMPTY', severity: 'error', msg: `[E_EMPTY] 部件 ${id} 没有产出任何网格（函数没有 scene.add，或提前返回 / 报错）` }); continue; }
    const sz = sizeOf(p.box);
    if (sz.every((v) => v <= EPS)) { out.push({ partId: id, code: 'E_EMPTY', severity: 'error', msg: `[E_EMPTY] 部件 ${id} 的包围盒体积为 0（所有网格都重合成一点）` }); continue; }
    live.push({ id, box: p.box, size: sz });

    const b = bounds[id];
    // 明显不可能的尺寸，不能当「契约估得不准」放过（实测：表盘 917 单位、整表才 4 单位 → 一块巨大深色平面挡在镜头前，整页全黑；
    // 因为这类全被当 [W_BOUNDS] 提示忽略，修复循环 4 轮都「没有问题能定位到部件」）。
    // E_SCALE：部件任一维超过全部契约上限里最大尺寸的 30 倍 = 单位 / 像素 / 倍率写错，必修。（倍数取 30：契约估得不准通常差 2~16 倍，已有测试覆盖「6 轮写成单轮」；像素当尺寸用是几百倍）
    // 刻意不做「朝向」判断：半开的表盖、打开的车门本来就会在薄的那一维上伸得很长，自动判错会把对的改坏。
    const maxLimit = Math.max(0, ...Object.entries(bounds).filter(([kk, bb]) => kk !== '__global__' && bb && v3(bb.size)).flatMap(([, bb]) => bb.size));
    const gLimit = bounds.__global__ && v3(bounds.__global__.size) ? Math.max(...bounds.__global__.size) : 0;
    const scaleRef = Math.max(maxLimit, gLimit / 2);
    if (scaleRef > 0 && Math.max(...sz) > 30 * scaleRef) {
      out.push({ partId: id, code: 'E_SCALE', severity: 'error', msg: `[E_SCALE] 部件 ${id} 最大尺寸 ${Math.max(...sz).toFixed(3)}，是整件物体最大部件上限 ${scaleRef} 的 ${(Math.max(...sz) / scaleRef).toFixed(0)} 倍：单位 / 像素 / 倍率写错了（常见：把 canvas 贴图的像素数当几何尺寸用）。尺寸必须取自尺寸表 D` });
      live.pop();   // 尺寸本身就是错的：不参与悬空 / 穿模判断，免得一个错部件牵出一串假警告
      continue;
    }
    if (b && v3(b.size)) {
      for (let k = 0; k < 3; k++) {
        const ratio = sz[k] / b.size[k];
        // 契约里的上限是规划员估的，实测出现过「6 个轮子的部件被写成单个轮子的尺寸」（差 16 倍）：部件没错、契约错了。
        // 所以只提示，不判失败，更不能触发「修复」去改一个本来没毛病的部件。
        if (ratio > 1.15 + EPS) out.push({ partId: id, code: 'W_BOUNDS', severity: 'warn', msg: `[W_BOUNDS] 部件 ${id} 第${'XYZ'[k]}维 ${sz[k].toFixed(3)} 是契约上限 ${b.size[k]} 的 ${ratio.toFixed(1)} 倍（上限是规划时估的，可能不准；若部件确实该这么大可忽略）` });
      }
    }
  }

  // 整体出界
  if (live.length && bounds.__global__ && v3(bounds.__global__.size)) {
    const all = live.reduce((m, p) => [Math.min(m[0], p.box[0]), Math.min(m[1], p.box[1]), Math.min(m[2], p.box[2]), Math.max(m[3], p.box[3]), Math.max(m[4], p.box[4]), Math.max(m[5], p.box[5])], [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    const sz = sizeOf(all);
    for (let k = 0; k < 3; k++) {
      if (sz[k] > bounds.__global__.size[k] * 1.25) out.push({ partId: undefined, code: 'W_GLOBAL_BOUNDS', severity: 'warn', msg: `[W_GLOBAL_BOUNDS] 整体第${'XYZ'[k]}维 ${sz[k].toFixed(3)} 超过全局上限 ${bounds.__global__.size[k]} 的 1.25 倍` });
    }
  }

  // 悬空：和其余任何部件的最近距离都大于容差（至少 3 个部件才判，两三个零件的小物体各自分开是正常的）
  // 注意：只给 warn。整体会由外壳统一抬到贴地，所以「离地」不是判据，「与别的部件断开」才是。
  const BIG = live.length > 2500;   // 部件不设上限后可能有几千个：两两比较是 O(n²)，太多时只做不会悬空 / 穿模误报的检查（NaN / 空 / 出界仍全查）
  if (live.length >= 3 && !BIG) {
    for (const p of live) {
      const diag = Math.hypot(p.size[0], p.size[1], p.size[2]);
      const tol = Math.max(0.02 * diag, 0.005);
      let nearest = Infinity, near = '';
      for (const q of live) { if (q === p) continue; const g = boxGap(p.box, q.box); if (g < nearest) { nearest = g; near = q.id; } }
      if (nearest > Math.max(tol, 0.03 * diag)) out.push({ partId: p.id, code: 'W_FLOAT', severity: 'warn', msg: `[W_FLOAT] 部件 ${p.id} 和最近的部件 ${near} 之间有 ${nearest.toFixed(3)} 的空隙，可能悬空（该贴着谁请看契约的挂接点 M）` });
    }
  }

  // 穿模：体积重叠占较小一方 > 85%（几乎整个吞进另一个）。有意嵌入（轮子进翼子板）会触发，所以只给 warn
  for (let i = 0; i < live.length && !BIG; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const r = overlapVolRatio(live[i].box, live[j].box);
      if (r > 0.85) out.push({ partId: live[i].id, code: 'W_OVERLAP', severity: 'warn', msg: `[W_OVERLAP] 部件 ${live[i].id} 与 ${live[j].id} 的包围盒重叠 ${Math.round(r * 100)}%（几乎整个吞进对方）；有意嵌入可忽略` });
    }
  }

  out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  return out.slice(0, limit);
}

module.exports = { checkPartGeometry, estimatePartBox, checkPartBoxes, boxGap };
