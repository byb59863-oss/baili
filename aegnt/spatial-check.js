'use strict';
/**
 * 空间检查（P1-4）：页面渲染后读回的位置数据 → 带错误码的问题列表。
 *
 *   E_*（错误）：会让建模失败、退回重试。
 *   W_*（警告）：只提示，随结果返回给模型，不挡交付（有意的嵌入、细小的贴合都可能触发）。
 *
 * 读不到数据（stats 里没有对应字段）时跳过该项，不误判——和 checkStats 的约定一样。
 * 需要的字段由 model3d.compileSpec 页面里写出：minY、bboxMin/bboxMax、cam、dist、fov、parts（每个网格的包围盒）。
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const EPS = 1e-3;           // 包围盒重叠的最小厚度：小于它视为贴合而不是穿模
const OVERLAP_WARN = 0.5;   // 重叠体积占较小一方的比例超过它才警告
const FRAME_WARN = 0.9;     // 模型最大尺寸超过画面高度的这个比例就警告

const num = (v) => typeof v === 'number' && isFinite(v);
const v3 = (a) => Array.isArray(a) && a.length === 3 && a.every(num);
const box6 = (a) => Array.isArray(a) && a.length === 6 && a.every(num);

function inside(p, mn, mx) {
  return p[0] > mn[0] && p[0] < mx[0] && p[1] > mn[1] && p[1] < mx[1] && p[2] > mn[2] && p[2] < mx[2];
}

/** 两个包围盒 [minx,miny,minz,maxx,maxy,maxz] 的重叠：返回重叠体积占较小一方的比例；不重叠返回 0。 */
function overlapRatio(a, b) {
  const ext = [0, 1, 2].map((k) => Math.min(a[k + 3], b[k + 3]) - Math.max(a[k], b[k]));
  if (ext.some((e) => !(e > EPS))) return 0;
  const va = [0, 1, 2].reduce((m, k) => m * (a[k + 3] - a[k]), 1);
  const vb = [0, 1, 2].reduce((m, k) => m * (b[k + 3] - b[k]), 1);
  const vo = ext[0] * ext[1] * ext[2];
  const small = Math.min(va, vb);
  return small > 0 ? vo / small : 0;
}

/** 错误：贴地、相机在模型里面。 */
function errors(spec, stats) {
  const out = [];
  if (!stats || typeof stats !== 'object') return out;
  if (num(stats.minY) && Math.abs(stats.minY) > 0.01) {
    out.push(`[E_GROUND] 模型没有贴地：最低点 y=${stats.minY}，应为 0（页面放置逻辑被改坏了？）`);
  }
  if (v3(stats.cam) && v3(stats.bboxMin) && v3(stats.bboxMax) && inside(stats.cam, stats.bboxMin, stats.bboxMax)) {
    out.push(`[E_CAMERA_INSIDE] 相机 [${stats.cam.join(', ')}] 位于模型内部（包围盒 [${stats.bboxMin.join(', ')}]～[${stats.bboxMax.join(', ')}]）：模型太大，请把尺寸缩到 3 单位以内，或把零件拉近原点`);
  }
  return out;
}

/** 警告：零件互相穿模、模型可能超出初始画面。labels 与 stats.parts 一一对应（见 model-parts.ownerLabels）。 */
function warnings(spec, stats, labels) {
  const out = [];
  if (!stats || typeof stats !== 'object') return out;
  const boxes = Array.isArray(stats.parts) ? stats.parts : null;
  if (boxes && Array.isArray(labels) && boxes.length === labels.length && boxes.every(box6)) {
    let n = 0;
    for (let i = 0; i < boxes.length && n < 3; i++) {
      for (let j = i + 1; j < boxes.length && n < 3; j++) {
        if (labels[i] === labels[j]) continue;   // 同一个零件内部（管身与它上面的切口）不算穿模
        const r = overlapRatio(boxes[i], boxes[j]);
        if (r > OVERLAP_WARN) {
          n++;
          out.push(`[W_OVERLAP] ${labels[i]} 与 ${labels[j]} 重叠约 ${Math.round(r * 100)}%：穿模？如果是有意嵌入（例如镜头嵌进机身）可以忽略`);
        }
      }
    }
  }
  if (num(stats.dist) && num(stats.fov) && v3(stats.bboxMin) && v3(stats.bboxMax)) {
    const h = 2 * stats.dist * Math.tan((stats.fov * Math.PI / 180) / 2);   // 注视点处的可见画面高度
    const big = Math.max(...[0, 1, 2].map((k) => stats.bboxMax[k] - stats.bboxMin[k]));
    if (h > 0 && big > FRAME_WARN * h) {
      out.push(`[W_FRAME] 模型最大尺寸 ${big.toFixed(2)} 已超过初始画面高度的 ${Math.round(FRAME_WARN * 100)}%（约 ${h.toFixed(2)}），初始视角可能切掉边缘，可以拖拽或缩放查看`);
    }
  }
  return out.slice(0, 4);
}

module.exports = { errors, warnings, overlapRatio, inside };
