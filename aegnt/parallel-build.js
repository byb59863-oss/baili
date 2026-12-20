'use strict';
/**
 * 并行分部件建模（3D 网页）
 *
 * 旧方式：一次 generate 要模型从头写完整车、几百个部件，输出一长就截断、思考十几分钟、一个环节超时整单失败。
 * 新方式：
 *   1. 规划：一次调用产出「部件清单」（每个部件的名字、尺寸、位置、材质要点），格式固定为 JSON；
 *   2. 外壳：一次调用写出页面骨架（场景、相机、灯光、渲染循环、UI），在骨架里留一个标记 /*@@PARTS@@*\/；
 *   3. 部件：每个部件一个独立调用，同一个模型并发写（并发数有上限），每段只输出一个函数表达式；
 *   4. 拼装：校验每段能编译，单段失败只重试一次，仍失败就跳过该部件（页面依然可用，并如实记录）；
 *      把通过的部件按顺序填进标记位置，每段包一层 try/catch，一个部件报错不会拖垮整个场景。
 *
 * 部件契约：部件代码必须是一个函数表达式 function(THREE, scene, K) { ... }，只往 scene（或它的子 Group）里加对象。
 * 外壳契约：脚本里已经有全局 THREE、变量 scene，且在标记之后才启动渲染循环。
 */

const PART_MARK = '/*@@PARTS@@*/';
// 部件数不设上限：物体需要几个就几个（整车可以几千上万个零件）。0 = 不限；要给个保险丝可设 AEGNT_MAX_PARTS=数字。
// 一次规划不可能把几千个零件列完（输出会被截断），所以大物体走「分层拆分」：整体 → 总成 → 子总成 → 零件，每层并行展开（见 expandPlan）。
const MAX_PARTS = Math.max(0, Number(process.env.AEGNT_MAX_PARTS) || 0);
const MIN_PARTS = 3;
const MAX_DEPTH = Math.max(1, Math.min(5, Number(process.env.AEGNT_PLAN_DEPTH) || 3));   // 分层拆分最多几层
const DB = require('./detail-budget');
const JR = require('./json-repair');   // 模型 JSON 的通用修复器

// 部件 id 归一规则（parsePlan、契约的 bounds / mounts.part 共用同一套，否则规划员写 "Case-Main"，部件 id 是 case_main，契约对不上被整条丢掉）
function normId(x) {
  return String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// 一个部件条目的标准化（顶层规划和「总成展开」共用）。
// kind: 'assembly' = 还要再拆（整体 → 总成 → 子总成）；'part' = 叶子，直接写代码。
// tier: 细节档位 hero / major / minor / micro（见 detail-budget.js）；dynamic: 运行时会动（轮子转、门开合），不参与自动合批。
function normPart(p, id, parentId) {
  const kindRaw = String(p.kind || p.type || '').toLowerCase();
  const isAsm = p.assembly === true || p.expand === true || /^(assembly|group|subassembly|总成|组)/.test(kindRaw);
  const out = {
    id,
    name: String(p.name || id).slice(0, 40),
    brief: String(p.brief || p.spec || p.name || '').slice(0, isAsm ? 3000 : 1500),
    kind: isAsm ? 'assembly' : 'part',
    tier: DB.normalizeTier(p.tier, 'major'),
    dynamic: p.dynamic === true || p.animated === true,
  };
  if (p.detail && typeof p.detail === 'object' && !Array.isArray(p.detail)) out.detail = p.detail;
  const n = Number(p.estParts || p.est_parts || p.count);
  if (isAsm && isFinite(n) && n > 0) out.estParts = Math.round(n);
  if (parentId) out.parent = parentId;
  return out;
}

// ---------- 1. 计划解析 ----------
// 接受：纯 JSON、被 ``` 包住的 JSON、前后带了几句废话的 JSON（取第一个 { 到最后一个 } ）
// 宽松 JSON：模型常写尾逗号、// 注释、单位后缀；先原样解析，不行再清理一次。
function parseJsonLenient(txt) {
  try { return JSON.parse(txt); } catch (_) { /* 继续清理 */ }
  try {
    const c = String(txt).replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(c);
  } catch (_) { /* 继续用通用修复器 */ }
  try { return require('./json-repair').repairJson(txt); } catch (_) { return null; }   // 通用修复：行尾注释 / 字符串里的英文引号 / 真实换行 / 带单位的数字 / 被截断 …
}
// 规划失败时说明原因（写进日志，不再只说"没有有效清单"）
function diagnosePlan(text) {
  const t = String(text || '').trim();
  if (!t) return '模型返回为空（可能思考把输出额度用完了）';
  const a = t.indexOf('{');
  if (a < 0) return '返回里没有 JSON（前 60 字：' + t.slice(0, 60).replace(/\s+/g, ' ') + '）';
  const o = parseJsonLenient(t.slice(a));
  if (!o) return 'JSON 格式错误，通用修复后仍解析不了（共 ' + t.length + ' 字）';
  const arr = JR.findPartsArray(o);
  if (!arr) return 'JSON 里找不到部件数组（顶层键：' + Object.keys(o).slice(0, 8).join('、') + '）';
  return '部件数 ' + arr.length + ' 少于 ' + MIN_PARTS + '，拆分没有意义';
}
function parsePlan(text) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const a = s.search(/[{[]/);
  if (a < 0) return null;
  let obj = parseJsonLenient(s.slice(a));   // 不再要求有收尾的 }：被截断的输出也交给修复器补全
  if (Array.isArray(obj)) obj = { parts: obj };
  const partsArr = obj && typeof obj === 'object' ? JR.findPartsArray(obj) : null;
  if (!partsArr) return null;
  if (!Array.isArray(obj.parts)) obj.parts = partsArr;
  const seen = new Set();
  const parts = [];
  for (const p of obj.parts) {
    if (!p || typeof p !== 'object') continue;
    let id = normId(p.id || p.name);
    if (!id) id = 'part' + (parts.length + 1);
    if (/^\d/.test(id)) id = 'p_' + id;
    let base = id, k = 2;
    while (seen.has(id)) id = base + '_' + (k++);
    seen.add(id);
    parts.push(normPart(p, id));
    if (MAX_PARTS > 0 && parts.length >= MAX_PARTS) break;
  }
  if (parts.length < MIN_PARTS) return null;   // 部件太少，拆分没有意义，走原来的一次生成
  const rescale = rescaleTinyPlan(obj);   // 规划员按真实米数写（怀表 0.05）→ 整体等比放大到 2~4 个场景单位，否则几何过小，法线合并/阴影/相机近平面都会出问题
  // dims：尺寸表（名字 → 数字，单位米）。各部件并发写、互相看不到对方，唯一能对齐的就是这张表。只收有限数字，名字限制成合法标识符。
  const dims = {};
  if (obj.dims && typeof obj.dims === 'object' && !Array.isArray(obj.dims)) {
    for (const [k, v] of Object.entries(obj.dims)) {
      if (Object.keys(dims).length >= 60) break;
      if (/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(k) && typeof v === 'number' && isFinite(v)) dims[k] = +v.toFixed(5);
    }
  }
  const plan = {
    dims,
    units: String(obj.units || '场景单位'),
    rescale,
    axes: String(obj.axes || 'X 为长度方向，Y 向上，Z 为宽度方向，地面 y=0'),
    shared: String(obj.shared || ''),   // 所有部件共用的尺寸基准、材质约定、颜色
    parts,
  };
  // 原始 JSON 对象：契约增强（palette / mounts / bounds）要从里面取；不可枚举，不影响 JSON.stringify 和 deepEqual
  Object.defineProperty(plan, 'raw', { value: obj, enumerable: false });
  return plan;
}

// 非长度的数字（角度、个数、倍率、粗糙度…）不参与缩放
const NON_LENGTH_RE = /(deg|angle|count|scale|ratio|seg|speed|opacity|rough|metal|teeth|tooth|ior|intensity|fov)/i;
/**
 * 规划员常按「真实米数」写尺寸：手表 0.05、螺丝 0.001。而 KIT 的相机 / 阴影 / 法线合并都按 1~5 个单位的物体调好，
 * 太小会糊、出 NaN、阴影糊成一团。这里发现最大的长度类尺寸 < 0.3 时，把 dims / 包围盒 / 挂接点整体等比放大 10 的整数次幂，
 * 使主体最长边落在 2~4 之间。原地修改 obj，返回放大倍数（没放大返回 1）。
 */
function rescaleTinyPlan(obj) {
  if (!obj || typeof obj !== 'object' || !obj.dims || typeof obj.dims !== 'object' || Array.isArray(obj.dims)) return 1;
  let max = 0;
  for (const [k, v] of Object.entries(obj.dims)) if (typeof v === 'number' && isFinite(v) && !NON_LENGTH_RE.test(k)) max = Math.max(max, Math.abs(v));
  if (!(max > 0) || max >= 0.3) return 1;
  const f = Math.min(1e4, Math.pow(10, Math.round(Math.log10(2.5 / max))));
  if (!(f >= 10)) return 1;
  const sc = (v) => +(v * f).toPrecision(8);
  for (const [k, v] of Object.entries(obj.dims)) if (typeof v === 'number' && isFinite(v) && !NON_LENGTH_RE.test(k)) obj.dims[k] = sc(v);
  if (obj.bounds && typeof obj.bounds === 'object') for (const b of Object.values(obj.bounds)) if (b && Array.isArray(b.size)) b.size = b.size.map((x) => (typeof x === 'number' ? sc(x) : x));
  if (obj.mounts && typeof obj.mounts === 'object') for (const m of Object.values(obj.mounts)) if (m && Array.isArray(m.position)) m.position = m.position.map((x) => (typeof x === 'number' ? sc(x) : x));
  obj.units = '场景单位（真实尺寸已整体放大 ×' + f + '，比例不变）';
  return f;
}

// ---------- 2. 部件代码校验 ----------
// 把模型输出清理成一个函数表达式字符串；返回 { ok, code, error }
function extractPartCode(text) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  // 去掉开头的注释（块注释 / 行注释）：模型常在函数前写一行 /* part: x */ 或 // 说明
  for (let guard = 0; guard < 20; guard++) {
    const before = s;
    s = s.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '').replace(/^\s*\/\/[^\n]*(?:\n|$)\s*/, '');
    if (s === before) break;
  }
  // 去掉可能的 `const x =` / `window.part =` 前缀，只保留右侧表达式
  s = s.replace(/^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*/, '').replace(/;\s*$/, '').trim();
  // 前面若有一句解释（"好的，下面是……"），从真正的 function(THREE …) 开始截取
  if (!/^(function\b|\(|async\s+function\b)/.test(s)) {
    const m = s.match(/(?:^|\n)\s*((?:async\s+)?function\s*\(\s*THREE\b)/);
    if (m) s = s.slice(s.indexOf(m[1]));
  }
  if (!/^(function\b|\(|async\s+function\b)/.test(s)) {
    return { ok: false, error: '部件输出不是函数表达式（应以 function(THREE, scene, K) 开头）' };
  }
  return { ok: true, code: s };
}
// 只编译、不执行：new Function 只做语法解析，不会运行部件代码
function compileCheck(code) {
  try {
    // eslint-disable-next-line no-new-func
    new Function('return (' + code + ');');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}


// 试跑：把部件函数放进一个带「万能替身」的 vm 里跑一遍，只抓 ReferenceError（用了没声明的变量，例如把 D 写成 d）。
// 语法检查（compileCheck）抓不到这类错；它要等到浏览器里执行才暴露，那时部件整个变成空的（E_EMPTY），一轮验收 25~90 秒。
// 其他异常（替身不是真 THREE，TypeError 很多）一律放过，不误杀；死循环靠超时放过。
function referenceCheck(code) {
  let vm; try { vm = require('vm'); } catch (_) { return { ok: true, skipped: true }; }
  try {
const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext('console={log:function(){},warn:function(){},error:function(){}};__a=(function(){var px=new Proxy(function(){},{get:function(_,k){if(k===Symbol.toPrimitive)return function(){return 1};if(k===Symbol.iterator)return function*(){};if(k==="then")return undefined;if(k==="length")return 1;return px},set:function(){return true},apply:function(){return px},construct:function(){return px},has:function(){return true}});return px})();', ctx);
    // 定义和调用放在同一段脚本里：timeout 才管得到函数体里的死循环（只给「定义」加超时没用）
    vm.runInContext('var __f = (' + code + '); if (typeof __f !== "function") throw new Error("__NOTFN__"); __f(__a, __a, __a, __a, __a, __a)', ctx, { timeout: 500 });
    return { ok: true };
  } catch (e) {
    const name = e && e.name, msg = String((e && e.message) || e);
    if (msg === '__NOTFN__') return { ok: false, error: '部件必须是函数表达式 function(THREE, scene, K, D, C, M){…}，不能写成立即执行的 (function(){…})()' };
    if (name === 'ReferenceError' || /^ReferenceError/.test(msg)) {
      // window / document 在真实页面里存在，这里没有：别因为它们误杀
      if (/^(window|document|navigator|devicePixelRatio|requestAnimationFrame|performance|Image|OffscreenCanvas|THREE|self|globalThis) is not defined/.test(msg)) return { ok: true, skipped: true };
      return { ok: false, error: msg.slice(0, 200) };
    }
    return { ok: true, skipped: true };
  }
}

// ---------- 3. 并发调度 ----------
// 最多 limit 个任务同时跑；保持结果顺序；单个任务失败不影响其他任务（返回 {error} 占位）
// limit 可以是数字，也可以是函数（每次要起新的一路之前重新问一遍：返回当前允许的同时路数）。
// 用函数时：已经在跑的不会被打断，只是「新的一路」要等 running < limit() 才起——别的任务进来时自然让路，别的任务走了又自动补满。
// maxLanes：函数模式下最多预先挂起多少条等待的 lane（默认 64）。
async function runPool(items, limit, worker, maxLanes, signal) {
  const n = items.length;
  const abortError = () => Object.assign(new Error('并行任务已取消'), { name: 'AbortError', code: 'ERR_CANCELED', cancelled: true });
  const out = new Array(n);
  let next = 0, running = 0;
  const dyn = typeof limit === 'function';
  const cur = () => { let v = 1; try { v = Math.floor(Number(limit()) || 1); } catch (_) { v = 1; } return Math.max(1, v); };
  const lanes = dyn ? Math.max(1, Math.min(maxLanes || 64, n || 1)) : Math.max(1, Math.min(limit || 1, n || 1));
  const waiters = [];
  const wake = () => { const w = waiters.splice(0); w.forEach((f) => f()); };
  async function lane() {
    while (next < n) {
      if (signal && signal.aborted) break;
      if (dyn && running >= cur()) {   // 超过当前份额：等别人收工（有路结束会唤醒）或每 300ms 重新看一眼份额（别的任务离开后份额会变大）
        await new Promise((r) => { const t = setTimeout(r, 300); waiters.push(() => { clearTimeout(t); r(); }); });
        continue;
      }
      const i = next++;
      running++;
      try { out[i] = { ok: true, value: await worker(items[i], i) }; }
      catch (e) {
        if (signal && signal.aborted) { out[i] = { ok: false, error: 'cancelled' }; }
        else out[i] = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
      }
      finally { running--; wake(); }
      if (signal && signal.aborted) break;
    }
    wake();
  }
  await Promise.all(Array.from({ length: lanes }, lane));
  if (signal && signal.aborted) throw abortError();
  return out;
}

// ---------- 4. 安全包裹 + 拼装 ----------
// 每个部件：一个块级作用域 + 一个以部件 id 命名的子 Group + 单独 try/catch。
//   · 子 Group：部件里的 scene.add(...) 实际加进这个子组，运行时可以按部件读回包围盒（确定性几何检查用），
//     也方便单独隐藏 / 高亮某个部件；部件里的世界坐标不变（子组在原点、无旋转缩放）。
//   · 头尾各有一行标记注释，「只换这一个部件」（part-patch.js）靠标记定位，不靠括号配对。
//   · 报错写入 window.__partErrors，页面其余部分照常渲染。
const PART_END = (id) => '/* /part: ' + id + ' */';
function wrapPart(part, code) {
  const id = part.id;
  return [
    '/* part: ' + id + ' (' + String(part.name || id).replace(/\*\//g, '') + ') */',
    '{',
    '  let __pb_' + id + ' = null;',
    '  try { __pb_' + id + ' = (\n' + code + '\n); } catch (e) { (window.__partErrors = window.__partErrors || []).push({ id: "' + id + '", msg: "定义阶段出错：" + String(e && e.message || e).slice(0, 180) }); console.error("[part ' + id + ' define] " + String(e && (e.stack || e.message) || e).slice(0, 300)); __pb_' + id + ' = false; }   // 部件代码若在定义时就执行（立即执行函数）并出错，只让这一个部件变空，不拖垮整个模型',
    '  const __pg_' + id + ' = (typeof THREE.Group === "function") ? new THREE.Group() : null;   // 没有 THREE.Group（测试桩）时直接用 scene',
    '  if (__pg_' + id + ') { __pg_' + id + '.name = "' + id + '"; (typeof __PARTROOT !== "undefined" && __PARTROOT ? __PARTROOT : scene).add(__pg_' + id + '); (window.__partRoots = window.__partRoots || {})["' + id + '"] = __pg_' + id + '; }',
    '  try { if (__pb_' + id + ' !== false) { if (typeof __pb_' + id + ' !== "function") throw new Error("部件不是函数表达式（不能写成立即执行）"); } if (__pb_' + id + ' !== false) __pb_' + id + '(THREE, __pg_' + id + ' || scene, window.KIT || {}, window.__DIM || {}, window.__C || {}, window.__M || {}); }',
    '  catch (e) { (window.__partErrors = window.__partErrors || []).push({ id: "' + id + '", msg: String(e && e.message || e).slice(0, 200) }); console.error("[part ' + id + '] " + String(e && (e.stack || e.message) || e).slice(0, 300)); }',
    '}',
    PART_END(id),
  ].join('\n');
}

// ---------- 浏览器内探针（以真函数写，再 toString 注入页面：好写、好测，不用转义） ----------
// 探针 1（包围盒）：所有部件之后运行一次，把每个部件的包围盒 / 网格数写到 window.__PART_BOXES__ 和 body 属性 data-part-boxes。
//   浏览器验收读回它，交给 deterministic-geo 做确定性检查（NaN / 空部件 / 出界 / 悬空 / 穿模）。
//   部件很多（> 1500）时只带「有问题的 + 体积最大的 300 个」：以前的 eval 读回上限只有 40000 字符，几百个部件就被截断、JSON 解析失败、检查整体静默跳过。
function boxProbe() {
  try {
    var roots = window.__partRoots || {}, out = {}, list = [];
    Object.keys(roots).forEach(function (id) {
      var g = roots[id], n = 0, tri = 0, nanV = 0;
      g.traverse(function (o) {
        if (!(o.isMesh || o.isLine || o.isPoints)) return;
        n++;
        var gm = o.geometry; if (!gm) return;
        var pa = gm.attributes && gm.attributes.position;
        tri += gm.index ? gm.index.count / 3 : (pa ? pa.count / 3 : 0);
        try { if (pa && pa.array && !nanV) { var arr = pa.array; for (var q = 0; q < arr.length; q++) { var v = arr[q]; if (v !== v || v === Infinity || v === -Infinity) { nanV++; break; } } } } catch (e) { /* 读不到顶点就不判 NaN */ }
      });
      g.updateMatrixWorld(true);
      var b = new THREE.Box3().setFromObject(g);
      var ok = n > 0 && isFinite(b.min.x + b.min.y + b.min.z + b.max.x + b.max.y + b.max.z);
      var r = { meshes: n, tris: Math.round(tri), box: ok ? [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map(function (v) { return +v.toFixed(3); }) : null, bad: n > 0 && (!ok || nanV > 0) };
      list.push({ id: id, r: r, vol: ok ? (b.max.x - b.min.x) * (b.max.y - b.min.y) * (b.max.z - b.min.z) : 0 });
    });
    if (list.length > 1500) {
      var must = list.filter(function (x) { return x.r.bad || !x.r.meshes || !x.r.box; });
      var rest = list.filter(function (x) { return !(x.r.bad || !x.r.meshes || !x.r.box); }).sort(function (a, b) { return b.vol - a.vol; }).slice(0, 300);
      list = must.concat(rest);
    }
    list.forEach(function (x) { out[x.id] = x.r; });
    window.__PART_BOXES__ = out;
    var put = function () { try { document.body && document.body.setAttribute('data-part-boxes', JSON.stringify(out)); } catch (e) { /* 属性写不进去就算了 */ } };
    if (document.body) put(); else document.addEventListener('DOMContentLoaded', put);
  } catch (e) { console.error('[part-probe] ' + String(e && e.message || e).slice(0, 200)); }
}

// 探针 2（近景体检）：只在验收截图页（window.__BAILI_SHOT）里跑，不拖慢用户自己打开的页面。
//   读回每个部件放大后才暴露的问题：曲面棱面感（相邻面夹角，按面积加权的 90 分位）、圆周段数、逐面着色、贴图太小 / 像素噪点、共面闪烁、高光颗粒。
//   指标 → 问题的翻译在 detail-budget.checkDetailReport（同一张预算表）。有总时间预算，超了就标 partial，按档位从 hero 往 micro 做。
function detailProbe() {
  try {
    if (!window.__BAILI_SHOT) return;
    var T0 = performance.now(), BUDGET_MS = window.__DETAIL_BUDGET_MS || 7000;
    var roots = window.__partRoots || {}, tiers = window.__TIERS || {}, rank = { hero: 0, major: 1, minor: 2, micro: 3 };
    var ids = Object.keys(roots).sort(function (a, b) { return (rank[tiers[a]] == null ? 1 : rank[tiers[a]]) - (rank[tiers[b]] == null ? 1 : rank[tiers[b]]); });
    var texCache = {}, out = {}, partial = false, facetTotal = 0;
    function texNoise(t) {
      if (texCache[t.uuid] !== undefined) return texCache[t.uuid];
      var r = 0;
      try {
        var img = t.image, w = img && (img.width || img.naturalWidth), h = img && (img.height || img.naturalHeight);
        if (img && w >= 32 && h >= 32 && w <= 4096) {
          var S = Math.min(96, w, h), c = document.createElement('canvas'); c.width = S; c.height = S;
          var cx = c.getContext('2d'); cx.drawImage(img, Math.floor((w - S) / 2), Math.floor((h - S) / 2), S, S, 0, 0, S, S);
          var d = cx.getImageData(0, 0, S, S).data, L = new Float32Array(S * S), m = 0, i, x, y;
          for (i = 0; i < S * S; i++) { L[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; m += L[i]; }
          m /= S * S; var v = 0; for (i = 0; i < S * S; i++) v += (L[i] - m) * (L[i] - m);
          var sd = Math.sqrt(v / (S * S));
          if (sd > 2) { var hf = 0, cnt = 0; for (y = 1; y < S - 1; y++) for (x = 1; x < S - 1; x++) { var k = y * S + x; hf += Math.abs(L[k] - (L[k - 1] + L[k + 1] + L[k - S] + L[k + S]) / 4); cnt++; } r = Math.min(1, (hf / cnt) / (sd * 1.1)); }
        }
      } catch (e) { r = 0; }
      texCache[t.uuid] = r; return r;
    }
    function facets(geo, acc) {   // 返回 [角度, 权重] 对：同一曲面上相邻面的夹角（≥ 40° 的当成有意的硬边，不算）
      var pa = geo.attributes.position, pos = pa.array, N = pa.count, idx = geo.index ? geo.index.array : null, nt = idx ? idx.length / 3 : N / 3;
      var key = {}, vid = new Int32Array(N), nv = 0, j, k;
      for (j = 0; j < N; j++) { k = Math.round(pos[j * 3] * 1e4) + '|' + Math.round(pos[j * 3 + 1] * 1e4) + '|' + Math.round(pos[j * 3 + 2] * 1e4); if (key[k] === undefined) key[k] = nv++; vid[j] = key[k]; }
      var fn = new Float32Array(nt * 3), fa = new Float32Array(nt), edges = {}, t, e, a, b, c, ux, uy, uz, vx, vy, vz, nx, ny, nz, ln;
      for (t = 0; t < nt; t++) {
        a = idx ? idx[t * 3] : t * 3; b = idx ? idx[t * 3 + 1] : t * 3 + 1; c = idx ? idx[t * 3 + 2] : t * 3 + 2;
        ux = pos[b * 3] - pos[a * 3]; uy = pos[b * 3 + 1] - pos[a * 3 + 1]; uz = pos[b * 3 + 2] - pos[a * 3 + 2];
        vx = pos[c * 3] - pos[a * 3]; vy = pos[c * 3 + 1] - pos[a * 3 + 1]; vz = pos[c * 3 + 2] - pos[a * 3 + 2];
        nx = uy * vz - uz * vy; ny = uz * vx - ux * vz; nz = ux * vy - uy * vx; ln = Math.sqrt(nx * nx + ny * ny + nz * nz);
        fa[t] = ln / 2; if (ln < 1e-12) { fa[t] = 0; continue; }
        fn[t * 3] = nx / ln; fn[t * 3 + 1] = ny / ln; fn[t * 3 + 2] = nz / ln;
        var va = vid[a], vb = vid[b], vc = vid[c], pairs = [[va, vb], [vb, vc], [vc, va]];
        for (e = 0; e < 3; e++) {
          var p0 = pairs[e][0], p1 = pairs[e][1]; if (p0 === p1) continue;
          var ek = p0 < p1 ? p0 + '_' + p1 : p1 + '_' + p0, prev = edges[ek];
          if (prev === undefined) edges[ek] = t;
          else if (prev >= 0) {
            var dot = fn[prev * 3] * fn[t * 3] + fn[prev * 3 + 1] * fn[t * 3 + 1] + fn[prev * 3 + 2] * fn[t * 3 + 2];
            var ang = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
            if (ang < 40 && fa[prev] > 0) acc.push([ang, fa[prev] + fa[t]]);
            edges[ek] = -1;
          }
        }
      }
    }
    ids.forEach(function (id) {
      if (performance.now() - T0 > BUDGET_MS) { partial = true; return; }
      var g = roots[id], acc = { meshes: 0, tris: 0, flatTris: 0, minRadial: 0 }, tex = {}, angles = [], planes = [], glitter = 0;
      g.updateMatrixWorld(true);
      g.traverse(function (m) {
        if (!m.isMesh || m.isInstancedMesh) return;
        var geo = m.geometry; if (!geo || !geo.attributes || !geo.attributes.position) return;
        var nt = geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
        acc.meshes++; acc.tris += nt;
        var p = geo.parameters || {}, seg = 0, ty = geo.type;
        if (ty === 'CylinderGeometry' || ty === 'ConeGeometry') seg = p.radialSegments; else if (ty === 'SphereGeometry') seg = p.widthSegments;
        else if (ty === 'TorusGeometry') seg = Math.min(p.radialSegments || 999, p.tubularSegments || 999); else if (ty === 'LatheGeometry') seg = p.segments;
        else if (ty === 'CircleGeometry') seg = p.segments; else if (ty === 'RingGeometry') seg = p.thetaSegments;
        if (seg >= 9 && (!acc.minRadial || seg < acc.minRadial)) acc.minRadial = seg;   // ≤ 8 段多半是有意的六角 / 八角，不算低面数
        if (nt <= 60000 && facetTotal < 400000) { try { facets(geo, angles); facetTotal += nt; } catch (e) { /* 这个网格不测 */ } }
        if ((ty === 'PlaneGeometry' || ty === 'CircleGeometry' || ty === 'RingGeometry') && planes.length < 200) {
          var me = m.matrixWorld.elements, nx = me[8], ny = me[9], nz = me[10], ln = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1; nx /= ln; ny /= ln; nz /= ln;
          var cx = me[12], cy = me[13], cz = me[14];
          geo.computeBoundingSphere(); var sc = Math.max(Math.sqrt(me[0] * me[0] + me[1] * me[1] + me[2] * me[2]), 1e-6);
          planes.push({ n: [nx, ny, nz], c: [cx, cy, cz], d: nx * cx + ny * cy + nz * cz, r: (geo.boundingSphere ? geo.boundingSphere.radius : 0) * sc });
        }
        (Array.isArray(m.material) ? m.material : [m.material]).forEach(function (mt) {
          if (!mt) return;
          if (mt.flatShading) acc.flatTris += nt;
          ['map', 'roughnessMap', 'bumpMap', 'metalnessMap'].forEach(function (kk) {
            var t = mt[kk]; if (!t || !t.isTexture || !t.image || tex[t.uuid]) return;
            var w = t.image.width || t.image.naturalWidth || 0, h = t.image.height || t.image.naturalHeight || 0;
            tex[t.uuid] = { kind: kk, w: w, h: h, noise: +texNoise(t).toFixed(2), aniso: t.anisotropy || 1 };
          });
          if (mt.isMeshStandardMaterial && mt.roughness < 0.25 && mt.metalness > 0.3 && ((mt.normalMap && mt.normalScale && mt.normalScale.x >= 0.5) || (mt.bumpMap && mt.bumpScale > 0.1))) glitter = 1;
        });
      });
      if (!acc.meshes) return;
      var r = { meshes: acc.meshes, tris: Math.round(acc.tris) };
      if (angles.length >= 12) {   // 面积加权的 90 分位
        angles.sort(function (a, b) { return a[0] - b[0]; });
        var tot = 0, i2; for (i2 = 0; i2 < angles.length; i2++) tot += angles[i2][1];
        var run = 0, p90 = angles[angles.length - 1][0]; for (i2 = 0; i2 < angles.length; i2++) { run += angles[i2][1]; if (run >= tot * 0.9) { p90 = angles[i2][0]; break; } }
        r.facetP90 = +p90.toFixed(1);
      }
      if (acc.minRadial) r.minRadial = acc.minRadial;
      if (acc.flatTris && acc.tris) r.flat = +(acc.flatTris / acc.tris).toFixed(2);
      var tl = Object.keys(tex).map(function (k) { return tex[k]; }); if (tl.length) r.tex = tl.slice(0, 8);
      var zf = 0, a, b; for (a = 0; a < planes.length; a++) for (b = a + 1; b < planes.length; b++) {
        var A = planes[a], B = planes[b], dn = Math.abs(A.n[0] * B.n[0] + A.n[1] * B.n[1] + A.n[2] * B.n[2]);
        if (dn > 0.999 && Math.abs(A.d - (A.n[0] * B.n[0] + A.n[1] * B.n[1] + A.n[2] * B.n[2] >= 0 ? B.d : -B.d)) < 0.0008 && Math.hypot(A.c[0] - B.c[0], A.c[1] - B.c[1], A.c[2] - B.c[2]) < A.r + B.r) zf++;
      }
      if (zf) r.zf = zf; if (glitter) r.glitter = 1;
      var sus = (r.facetP90 > 6) || (r.minRadial && r.minRadial < 32) || r.flat > 0.5 || r.zf || r.glitter || (r.tex || []).some(function (t) { return (t.kind === 'map' && Math.max(t.w, t.h) < 512) || t.noise > 0.5; });
      if (sus) out[id] = r;
    });
    var keys = Object.keys(out);
    if (keys.length > 1500) { keys.sort(function (a, b) { return (out[b].facetP90 || 0) - (out[a].facetP90 || 0); }); var keep = {}; keys.slice(0, 1500).forEach(function (k) { keep[k] = out[k]; }); out = keep; }
    window.__DETAIL__ = { parts: out, partial: partial, ms: Math.round(performance.now() - T0) };
    var put = function () { try { document.body && document.body.setAttribute('data-detail-report', JSON.stringify(window.__DETAIL__)); } catch (e) { /* 属性写不进去就算了 */ } };
    if (document.body) put(); else document.addEventListener('DOMContentLoaded', put);
  } catch (e) { console.error('[detail-probe] ' + String(e && e.message || e).slice(0, 200)); }
}
// 探针 3（自动合批）：部件很多时，把「不会动」的部件里材质相同的网格并成大网格，绘制调用从几千降到几十（KIT.mergeStatic，见 three-kit.browser.js）。
function mergeStep() {
  try { if (window.KIT && typeof window.KIT.mergeStatic === 'function' && !window.__NO_MERGE) window.KIT.mergeStatic(window.__partRoots || {}, { dynamic: window.__DYN || {}, asm: window.__ASM || {}, minMeshes: window.__MERGE_MIN || 400 }); }
  catch (e) { console.error('[merge-static] ' + String(e && e.message || e).slice(0, 200)); }
}
const PROBE_CODE = ['/* part-probe */', '(' + boxProbe.toString() + ')();', '(' + detailProbe.toString() + ')();', '(' + mergeStep.toString() + ')();'].join('\n');

// 把通过的部件拼进骨架；骨架里没有标记 = 不能拼，返回 null（调用方回退到整页生成）
// contract（可选）：{ palette, mounts } 写成 window.__C / window.__M，部件函数的第 5、6 个参数
function assemble(shellHtml, partEntries, dims, contract) {
  const shell = String(shellHtml || '');
  if (shell.indexOf(PART_MARK) < 0) return null;
  const dimLine = dims && Object.keys(dims).length ? 'window.__DIM = ' + JSON.stringify(dims) + ';\n' : '';   // 部件的第 4 个参数 D：同一张尺寸表
  const c = contract && typeof contract === 'object' ? contract : {};
  const palLine = c.palette && Object.keys(c.palette).length ? 'window.__C = ' + JSON.stringify(c.palette) + ';\n' : '';   // 第 5 个参数 C：材质色板
  const mntLine = c.mounts && Object.keys(c.mounts).length ? 'window.__M = ' + JSON.stringify(c.mounts) + ';\n' : '';       // 第 6 个参数 M：挂接点
  // 部件元数据：档位（近景体检按档位排序）、运行时会动的部件（不参与自动合批）、所属总成（按总成合批，保证视锥剔除仍有效）
  const tiers = {}, dyn = {}, asm = {};
  partEntries.forEach((p) => { if (p.tier) tiers[p.id] = p.tier; if (p.dynamic) dyn[p.id] = 1; if (p.asm) asm[p.id] = p.asm; });
  const metaLine = (Object.keys(tiers).length ? 'window.__TIERS = ' + JSON.stringify(tiers) + ';\n' : '') + (Object.keys(dyn).length ? 'window.__DYN = ' + JSON.stringify(dyn) + ';\n' : '') + (Object.keys(asm).length ? 'window.__ASM = ' + JSON.stringify(asm) + ';\n' : '');
  // 外壳的 KIT.boot 是 async 时，部件之间插入 await KIT.progress(...)：几百个部件分片执行，加载提示显示进度，手机不再一口气卡死。
  // 模型自己写的外壳（非 async）不插，否则 await 是语法错误。
  const asyncBoot = /KIT\.boot\(\s*async\s+function/.test(shell);
  const n = partEntries.length;
  const partsCode = partEntries.map((p, i) => wrapPart(p, p.code) + (asyncBoot && n > 8 ? '\nawait (window.KIT && KIT.progress ? KIT.progress("正在生成模型 ' + (i + 1) + '/' + n + '") : undefined);' : '')).join('\n');
  const body = dimLine + palLine + mntLine + metaLine + partsCode + '\n' + PROBE_CODE;
  return shell.replace(PART_MARK, () => body + '\n');   // 函数替换：避免部件代码里的 $& 被当成特殊符号
}

// [P4] 顶层规划整理：默认（不展开）走「总成级」路线——总成直接当一个部件写，顶层最多 max 项；
// expandOn=true（AEGNT_FORCE_EXPAND=1 或 AEGNT_PLAN_DEPTH>1）才保留 assembly 交给 expandPlan。返回 { parts, expand, trimmed }。
function normalizeTopPlan(parts, opts) {
  const o = opts || {};
  const max = Math.max(3, Number(o.max) || 15);
  const list = Array.isArray(parts) ? parts.map((x) => Object.assign({}, x)) : [];
  if (o.expandOn) return { parts: list, expand: list.some((x) => x.kind === 'assembly'), trimmed: 0 };
  list.forEach((x) => { if (x.kind === 'assembly') x.kind = 'part'; });
  const trimmed = Math.max(0, list.length - max);
  return { parts: trimmed ? list.slice(0, max) : list, expand: false, trimmed };
}

// 部件清单 → 给模型看的说明（统一单位与坐标约定，保证各段能对上）
function describePlan(plan) {
  const lines = ['单位：' + plan.units + '；坐标：' + plan.axes];
  if (plan.shared) lines.push('共用约定：' + plan.shared);
  if (plan.dims && Object.keys(plan.dims).length) {
    lines.push('尺寸表 D（单位 ' + plan.units + '，所有部件共用同一份；代码里直接用 D.名字，不要自己另算、不要换一套数字）：');
    lines.push(Object.entries(plan.dims).map(([k, v]) => k + '=' + v).join('，'));
  }
  lines.push('部件清单（你只负责其中一项，其余部件由别的调用同时完成，不要重复做）：');
  plan.parts.forEach((p, i) => lines.push((i + 1) + '. [' + p.id + '] ' + p.name + '：' + p.brief));
  return lines.join('\n');
}


// ---------- 5. 分层拆分（不限部件数的关键） ----------
// 一次规划不可能把整车几千个零件列完（输出会被截断）。顶层规划只列「总成」（kind:'assembly'，可带 estParts 估计零件数），
// 每个总成再由一次独立调用展开成子总成 / 零件，子总成还很大就继续展开，最多 MAX_DEPTH 层；展开失败的总成退化成单个部件，保证整体仍能出图。
// 叶子部件的 id = 父 id + '_' + 子 id，保证全局唯一；每个叶子记下 asm（顶层总成 id，合批用）和 path（中文路径，给人看）。
const PLAN_HARD = Math.max(100, Number(process.env.AEGNT_PLAN_HARD) || 20000);   // 防失控：叶子总数的保险丝（不是业务上限，调大即可）
function parseSubPlan(text, parent) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const a = s.indexOf('{');
  if (a < 0) return null;
  let obj = parseJsonLenient(s.slice(a));   // 子总成展开也走通用修复（之前这里是严格 JSON.parse，一个引号就整个总成展开失败）
  if (obj && !Array.isArray(obj.parts)) { const arr = JR.findPartsArray(obj); if (arr) obj.parts = arr; }
  if (!obj || !Array.isArray(obj.parts) || !obj.parts.length) return null;
  const seen = new Set(), parts = [];
  for (const p of obj.parts) {
    if (!p || typeof p !== 'object') continue;
    let cid = normId(p.id || p.name) || 'p' + (parts.length + 1);
    if (/^\d/.test(cid)) cid = 'p_' + cid;
    let id = parent.id + '_' + cid, k = 2; const base = id;
    while (seen.has(id)) id = base + '_' + (k++);
    seen.add(id);
    parts.push(normPart(p, id, parent.id));
  }
  const dims = {};
  if (obj.dims && typeof obj.dims === 'object' && !Array.isArray(obj.dims)) {
    for (const [k, v] of Object.entries(obj.dims)) if (/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(k) && typeof v === 'number' && isFinite(v)) dims[k] = +v.toFixed(5);
  }
  return { parts, dims };
}

/**
 * 展开计划。planAssembly(part, ctx) → Promise<string>（模型返回的 JSON 文本）；本函数只做调度和合并，不碰模型。
 * 返回 { parts, assemblies, dimsBy, stats }：parts 是展平后的叶子（含 asm / path / depth）。
 */
async function expandPlan(plan, planAssembly, opts) {
  const o = opts || {};
  const signal = o.signal || null;
  const throwIfAborted = () => { if (signal && signal.aborted) throw Object.assign(new Error('总成拆分已取消'), { name: 'AbortError', code: 'ERR_CANCELED', cancelled: true }); };
  const log = o.log || (() => {});
  const conc = Math.max(1, Math.min(32, o.concurrency || 8));
  const assemblies = {};        // id → { id, name, parent, brief, depth }
  const dimsBy = {};            // 总成 id → 它新增的尺寸名
  const stats = { assemblies: 0, expanded: 0, failed: 0, leaves: 0, depth: 1 };
  const topOf = (id) => { let cur = assemblies[id]; while (cur && cur.parent && assemblies[cur.parent]) cur = assemblies[cur.parent]; return cur ? cur.id : id; };

  async function expandNode(node, depth, pathCN) {
    throwIfAborted();
    if (node.kind !== 'assembly') return [Object.assign({}, node, { depth, path: pathCN.concat(node.name).join(' / ') })];
    assemblies[node.id] = { id: node.id, name: node.name, parent: node.parent || '', brief: node.brief, depth };
    stats.assemblies++;
    if (depth >= MAX_DEPTH || typeof planAssembly !== 'function') {   // 到最大层数：当叶子写
      stats.failed += depth >= MAX_DEPTH ? 0 : 1;
      return [Object.assign({}, node, { kind: 'part', depth, path: pathCN.concat(node.name).join(' / ') })];
    }
    let sub = null;
    for (let attempt = 0; attempt < 2 && !sub; attempt++) {
      try { sub = parseSubPlan(await planAssembly(node, { depth, path: pathCN, attempt, plan }), node); }
      catch (e) { if (signal && signal.aborted || e && (e.cancelled || e.code === 'ERR_CANCELED' || e.name === 'AbortError')) throw e; sub = null; }
    }
    if (!sub || !sub.parts.length || (sub.parts.length === 1 && sub.parts[0].kind === 'assembly' && sub.parts[0].name === node.name)) {
      stats.failed++; log('总成「' + node.name + '」展开失败，作为单个部件处理');
      return [Object.assign({}, node, { kind: 'part', depth, path: pathCN.concat(node.name).join(' / ') })];
    }
    stats.expanded++; stats.depth = Math.max(stats.depth, depth + 1);
    const added = []; Object.keys(sub.dims).forEach((k) => { if (!(plan.dims && k in plan.dims)) { plan.dims[k] = sub.dims[k]; added.push(k); } });
    if (added.length) dimsBy[node.id] = added;
    const kids = await PBpool(sub.parts, conc, (c) => expandNode(c, depth + 1, pathCN.concat(node.name)));
    return kids;
  }
  async function PBpool(items, limit, fn) {
    throwIfAborted();
    const res = await runPool(items, limit, fn, undefined, signal);
    throwIfAborted();
    const out = [];
    res.forEach((r, i) => { if (r.ok) out.push(...r.value); else { const it = items[i]; out.push(Object.assign({}, it, { kind: 'part' })); stats.failed++; } });
    return out;
  }
  const leaves = await PBpool(plan.parts, conc, (n) => expandNode(n, 1, []));
  throwIfAborted();
  if (leaves.length > PLAN_HARD) { log('叶子部件 ' + leaves.length + ' 个超过保险丝 ' + PLAN_HARD + '（AEGNT_PLAN_HARD 可调大），只取前 ' + PLAN_HARD + ' 个'); leaves.length = PLAN_HARD; }
  const seen = new Set();
  leaves.forEach((l) => {   // 展开中偶发的 id 重名：补后缀，保证全局唯一
    let id = l.id, k = 2; while (seen.has(id)) id = l.id + '_' + (k++); seen.add(id); l.id = id;
    l.asm = l.parent ? topOf(l.parent) : l.id;
  });
  stats.leaves = leaves.length;
  return { parts: leaves, assemblies, dimsBy, stats };
}

// 给「展开某个总成」那次调用用的提示（调用方拼进 system / user）
function describeAssemblyTask(plan, node, ctx) {
  const path = (ctx && ctx.path || []).concat(node.name).join(' / ');
  const lines = [
    '单位：' + plan.units + '；坐标：' + plan.axes,
  ];
  if (plan.shared) lines.push('共用约定：' + plan.shared);
  if (plan.dims && Object.keys(plan.dims).length) lines.push('全局尺寸表 D：' + Object.entries(plan.dims).slice(0, 80).map(([k, v]) => k + '=' + v).join('，'));
  lines.push('整体的总成清单：' + plan.parts.map((p) => '[' + p.id + '] ' + p.name).join('；'));
  lines.push('你现在要展开的总成：[' + node.id + '] ' + path + '（预计约 ' + (node.estParts || '若干') + ' 个零件）');
  lines.push('它的说明：' + node.brief);
  return lines.join('\n');
}

// ---------- 6. 部件作者的提示：大计划时只给自己需要的那一部分 ----------
// 几千个部件时，把整份清单塞给每个作者会撑爆上下文（每个作者一份 × 几千次）。小计划（≤ 40）保持原样。
function describePlanFor(plan, part, meta) {
  if (!meta || (plan.parts.length <= 40 && !Object.keys(meta.assemblies || {}).length)) return describePlan(plan);
  const asmMap = meta.assemblies || {};
  const lines = ['单位：' + plan.units + '；坐标：' + plan.axes];
  if (plan.shared) lines.push('共用约定：' + plan.shared);
  const keys = new Set(Object.keys(plan.dims || {}));
  // 作用域：全局 dims + 祖先总成新增的 dims（别的总成的局部尺寸不给，省上下文）
  const scoped = [];
  let anc = part && part.parent;
  const chain = new Set(); while (anc && !chain.has(anc)) { chain.add(anc); anc = (asmMap[anc] || {}).parent; }
  const owned = new Set(); Object.entries(meta.dimsBy || {}).forEach(([aid, ks]) => ks.forEach((k) => owned.add(k)));
  keys.forEach((k) => { if (!owned.has(k)) scoped.push(k); });
  chain.forEach((aid) => (meta.dimsBy && meta.dimsBy[aid] || []).forEach((k) => scoped.push(k)));
  if (scoped.length) lines.push('尺寸表 D（单位 ' + plan.units + '，同一份；代码里直接用 D.名字，不要另算）：' + scoped.slice(0, 120).map((k) => k + '=' + plan.dims[k]).join('，'));
  const tops = Object.values(asmMap).filter((a) => !a.parent);
  if (tops.length) lines.push('整体由这些总成组成（别的总成由别人同时完成，不要重复做）：' + tops.map((a) => '[' + a.id + '] ' + a.name).join('；'));
  const sibs = plan.parts.filter((p) => p.parent === (part && part.parent)).slice(0, 60);
  if (sibs.length) lines.push('同一总成里的兄弟部件（相邻关系、谁贴着谁看这里）：\n' + sibs.map((p, i) => (i + 1) + '. [' + p.id + '] ' + p.name + '：' + String(p.brief).slice(0, 160)).join('\n'));
  return lines.join('\n');
}

// ---------- 7. 小件成批写（时间线性增长的解药） ----------
// 几千个零件若一个零件一次调用，按 8 路并发要几个小时。同一总成里的 minor / micro 小件按「字数预算」分成批，一次调用写一批；
// hero / major 大件仍然单独一次调用（它们值得独占一次完整的思考和篇幅）。
function batchParts(parts, o) {
  const opt = o || {};
  const maxN = Math.max(1, opt.maxPerBatch || 6), maxChars = opt.maxChars || 6000;
  const batches = []; let cur = null;
  const flush = () => { if (cur && cur.length) batches.push(cur); cur = null; };
  for (const p of parts) {
    const big = p.tier === 'hero' || p.tier === 'major';
    if (big || p.dynamic) { flush(); batches.push([p]); continue; }
    const same = cur && cur[0].parent === p.parent;
    const chars = cur ? cur.reduce((n, x) => n + String(x.brief).length, 0) : 0;
    if (!cur || !same || cur.length >= maxN || chars + String(p.brief).length > maxChars) { flush(); cur = []; }
    cur.push(p);
  }
  flush();
  return batches;
}
const BATCH_MARK_RE = /^[ \t]*\/\/\s*={2,}\s*part:\s*([A-Za-z0-9_]+)\s*={2,}[ \t]*$/gim;
/** 批量输出：每个函数前一行 `//=== part: <id> ===`。返回 Map<id,{ok,code,error}>；没写的 id 记错误。 */
function extractMultiPartCode(text, ids) {
  const src = String(text || '');
  const out = new Map();
  const marks = []; let m; BATCH_MARK_RE.lastIndex = 0;
  while ((m = BATCH_MARK_RE.exec(src))) marks.push({ id: m[1], start: m.index, end: m.index + m[0].length });
  if (!marks.length && ids.length === 1) { out.set(ids[0], extractPartCode(src)); return out; }
  marks.forEach((mk, i) => {
    const body = src.slice(mk.end, i + 1 < marks.length ? marks[i + 1].start : src.length);
    const id = ids.find((x) => x === mk.id) || ids.find((x) => x.toLowerCase() === mk.id.toLowerCase());
    if (id && !out.has(id)) out.set(id, extractPartCode(body));
  });
  ids.forEach((id) => { if (!out.has(id)) out.set(id, { ok: false, error: '批量输出里没有找到部件 ' + id + '（每个函数前要有一行 //=== part: ' + id + ' ===）' }); });
  return out;
}

module.exports = {
  parseJsonLenient, diagnosePlan,
  PART_MARK, MAX_PARTS, MIN_PARTS, PART_END, PROBE_CODE,
  parsePlan, normId, normPart, rescaleTinyPlan, extractPartCode, compileCheck, referenceCheck, runPool, wrapPart, assemble, describePlan,
  MAX_DEPTH, normalizeTopPlan, parseSubPlan, expandPlan, describeAssemblyTask, describePlanFor, batchParts, extractMultiPartCode,
};
