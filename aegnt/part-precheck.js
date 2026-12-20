'use strict';
/**
 * [P4] 服务器侧部件预检：浏览器验收之前，先在 Node 的 vm 里把每个部件真跑一遍（three + KIT，无 DOM / 无渲染），
 * 拿到每个部件的真实包围盒（含 InstancedMesh 的每个实例）、顶点 NaN、运行时报错，再交给 deterministic-geo.checkPartBoxes 判定。
 * 有硬错误就直接带部件 id 进「只修有问题的部件」，不用先开一次浏览器。
 * 取不到 three 本体（没装 vendor）、或 vm 里加载失败时返回 { skipped: true }，不挡后面的流程。
 */
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const GEO = require('./deterministic-geo');

const PART_TIMEOUT_MS = Math.max(500, Number(process.env.AEGNT_PRECHECK_PART_MS) || 20000);
const MAX_VERTS_SCAN = 400000;

function loadSources(opts) {
  const o = opts || {};
  let three = o.threeSrc, kit = o.kitSrc;
  if (!three) {
    try { const K3 = require('./three-kit'); const p = K3.THREE_VENDOR_PATH(); if (fs.existsSync(p)) three = fs.readFileSync(p, 'utf8'); } catch (_) { /* 没有就跳过 */ }
  }
  if (!kit) { try { kit = fs.readFileSync(path.join(__dirname, 'three-kit.browser.js'), 'utf8'); } catch (_) { /* 同上 */ } }
  return { three, kit };
}

const CANVAS_STUB_SRC = `(function () {
  var NOOPS = ['fillRect', 'clearRect', 'strokeRect', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'arcTo', 'ellipse', 'rect', 'roundRect', 'fill', 'stroke', 'clip',
    'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform', 'fillText', 'strokeText', 'drawImage', 'putImageData',
    'quadraticCurveTo', 'bezierCurveTo', 'setLineDash'];
  function mkImageData(w, h) { if (w && typeof w === 'object') { h = w.height; w = w.width; } w = Math.max(0, w | 0); h = Math.max(0, h | 0); return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
  function mkCtx(canvas) {
    var c = { canvas: canvas, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, globalAlpha: 1, font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic', globalCompositeOperation: 'source-over' };
    NOOPS.forEach(function (n) { c[n] = function () {}; });
    c.createImageData = mkImageData;
    c.getImageData = function (x, y, w, h) { return mkImageData(w, h); };
    c.createLinearGradient = c.createRadialGradient = c.createConicGradient = function () { return { addColorStop: function () {} }; };
    c.createPattern = function () { return {}; };
    c.measureText = function (t) { return { width: String(t == null ? '' : t).length * 6 }; };
    c.getLineDash = function () { return []; };
    c.isPointInPath = function () { return false; };
    return c;
  }
  function el(tag) {
    var e = { tagName: String(tag).toUpperCase(), style: {}, width: 300, height: 150, children: [], setAttribute: function () {}, getAttribute: function () { return null; }, addEventListener: function () {}, removeEventListener: function () {}, appendChild: function (c) { return c; }, remove: function () {} };
    if (/^canvas$/i.test(tag)) {
      e.getContext = function (t) { return t === '2d' ? (e.__c2d || (e.__c2d = mkCtx(e))) : null; };
      e.toDataURL = function () { return 'data:image/png;base64,'; };
    }
    return e;
  }
  window.document.createElement = el;
  window.document.createElementNS = function (ns, tag) { return el(tag); };
  window.OffscreenCanvas = function (w, h) { var e = el('canvas'); e.width = w | 0; e.height = h | 0; return e; };
})();`;

function makeSandbox(src) {
  const sb = Object.create(null); // null 原型：防 this.constructor.constructor 沙箱逃逸
  sb.window = sb; sb.self = sb;
  vm.createContext(sb, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext('console={log:function(){},warn:function(){},error:function(){}};performance={now:function(){return Date.now()}};requestAnimationFrame=function(){return 0};addEventListener=function(){};document={body:{appendChild:function(){},style:{}},addEventListener:function(){}};navigator={userAgent:""};setTimeout=function(){return 0};clearTimeout=function(){};', sb);
  // [P5-fix] 画布桩必须在沙箱自己的 realm 里创建，并带完整的 2D 上下文（createImageData / getImageData / 渐变 / drawImage …）：
  // 以前 getContext() 直接返回 null，凡是用 canvas 生成程序贴图的部件都报「Cannot read properties of null (reading 'createImageData')」——
  // 真浏览器里根本没这个错，却被当成硬错误拦住、触发无谓的部件修复。
  vm.runInContext(CANVAS_STUB_SRC, sb, { timeout: 2000 });
  vm.runInContext(src.three, sb, { timeout: 20000 });
  vm.runInContext(src.kit, sb, { timeout: 20000 });
  return sb;
}

// 在沙箱里量一个部件：返回 { box, meshes, bad } 或 { error }
const MEASURE = `(function (root) {
  var T = THREE, mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity], meshes = 0, bad = false, scanned = 0;
  var v = new T.Vector3(), bb = new T.Box3(), m4 = new T.Matrix4();
  function addBox(b, mat) {
    var xs = [b.min.x, b.max.x], ys = [b.min.y, b.max.y], zs = [b.min.z, b.max.z];
    for (var i = 0; i < 2; i++) for (var j = 0; j < 2; j++) for (var k = 0; k < 2; k++) {
      v.set(xs[i], ys[j], zs[k]).applyMatrix4(mat);
      if (!isFinite(v.x + v.y + v.z)) { bad = true; continue; }
      if (v.x < mn[0]) mn[0] = v.x; if (v.y < mn[1]) mn[1] = v.y; if (v.z < mn[2]) mn[2] = v.z;
      if (v.x > mx[0]) mx[0] = v.x; if (v.y > mx[1]) mx[1] = v.y; if (v.z > mx[2]) mx[2] = v.z;
    }
  }
  root.updateMatrixWorld(true);
  root.traverse(function (o) {
    if (!o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    meshes++;
    var pos = o.geometry.attributes.position.array;
    for (var i = 0; i < pos.length && scanned < ${MAX_VERTS_SCAN}; i++, scanned++) { if (!isFinite(pos[i])) { bad = true; break; } }
    if (bad) return;
    o.geometry.computeBoundingBox();
    bb.copy(o.geometry.boundingBox);
    if (o.isInstancedMesh && o.instanceMatrix) {
      var n = Math.min(o.count, 5000);
      for (var q = 0; q < n; q++) { o.getMatrixAt(q, m4); addBox(bb, m4.premultiply(o.matrixWorld)); }
    } else addBox(bb, o.matrixWorld);
  });
  return { box: meshes && isFinite(mn[0]) ? mn.concat(mx) : null, meshes: meshes, bad: bad };
})`;

/**
 * @param {{id:string,name?:string,code:string}[]} parts
 * @param {{dims?:object, contract?:object, threeSrc?:string, kitSrc?:string}} o
 * @returns {{skipped?:boolean, reason?:string, issues:string[], errors:string[], boxes:object}}
 */
function precheckParts(parts, o) {
  o = o || {};
  const src = loadSources(o);
  if (!src.three || !src.kit) return { skipped: true, reason: '没有 three 本体', issues: [], errors: [], boxes: {} };
  let sb;
  try { sb = makeSandbox(src); } catch (e) { return { skipped: true, reason: 'vm 加载失败：' + String((e && e.message) || e).slice(0, 100), issues: [], errors: [], boxes: {} }; }
  const contract = o.contract || {};
  const D = o.dims || {}, C = contract.palette || {}, M = contract.mounts || {};
  sb.__json = JSON.stringify({ D, C, M }); vm.runInContext('var __o=JSON.parse(__json);__D=__o.D;__C=__o.C;__M=__o.M;', sb);
  const measure = vm.runInContext(MEASURE, sb);
  const boxes = {}, errors = [];
  for (const p of parts || []) {
    let g;
    try {
      g = vm.runInContext('new THREE.Group()', sb);
      sb.__f = vm.runInContext('(' + String(p.code || '') + '\n)', sb, { timeout: PART_TIMEOUT_MS });
      if (typeof sb.__f !== 'function') throw new Error('部件不是函数表达式');
      sb.__g = g;
      vm.runInContext('__f(THREE, __g, KIT, __D, __C, __M)', sb, { timeout: PART_TIMEOUT_MS });
    } catch (e) {
      errors.push(`[E_RUNTIME] 部件 ${p.id} 在服务器预检里运行报错：${String((e && e.message) || e).slice(0, 160)}`);
      boxes[p.id] = { meshes: 0, box: null };
      continue;
    }
    try { boxes[p.id] = measure(g); } catch (e) { boxes[p.id] = { meshes: 0, box: null }; }
  }
  const runtimeIds = new Set(errors.map((m) => (m.match(/部件 ([a-z0-9_]+)/) || [])[1]));
  const geo = GEO.checkPartBoxes(boxes, contract).filter((x) => x.severity === 'error' && !runtimeIds.has(x.partId)).map((x) => x.msg);
  const all = errors.concat(geo);
  return { issues: all, errors: all, boxes };
}

module.exports = { precheckParts };
