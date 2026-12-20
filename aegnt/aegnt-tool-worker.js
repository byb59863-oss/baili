/* Baili Aegnt — 工具执行线程（Tool Forge / 内置工具的唯一执行入口）
 *
 * 安全模型（修复 v3.3 的沙箱逃逸）：
 *  - 沙箱全局对象是 Object.create(null)，里面不注入任何宿主 realm 的对象或函数。
 *    之前把 Object / Promise / console / module 等宿主对象直接放进 vm 上下文，
 *    通过 Object.constructor 就能拿到宿主 Function，从而访问宿主 process。
 *  - codeGeneration.strings = false：沙箱里 eval / Function(字符串) 直接报错。
 *  - ctx 的每个方法都是沙箱内的包装函数，调用经 postMessage 转发给宿主执行；
 *    宿主返回值一律 JSON 往返，沙箱拿到的永远是沙箱自己 realm 的普通对象。
 *  - 沙箱内的错误在沙箱里重建为字符串，宿主不读取沙箱对象的属性。
 *  - 运行进程的 env 为空，主线程超时直接 terminate()，同步死循环也能被强杀。
 */
'use strict';
const { parentPort, workerData } = require('worker_threads');
const vm = require('vm');

let seq = 0;
const pending = new Map();
parentPort.on('message', (m) => {
  if (!m || m.type !== 'reply') return;
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.error) p.rej(new Error(String(m.error))); else p.res(m.result);
});

// 宿主代理：只接收字符串参数、只返回字符串（JSON）。沙箱里拿不到这个函数本身。
const hostCall = (method, argsJson) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  parentPort.postMessage({ type: 'call', id, method, args: JSON.parse(argsJson) });
}).then((r) => JSON.stringify(r === undefined ? null : r));

// 沙箱全局：只有空对象，所有内置类型（Object/Array/Map/JSON...）由 vm 在沙箱自己的 realm 里创建
const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });

// 第一步：在沙箱里定义 module / exports / console（全部是沙箱对象）
vm.runInContext(
  'var module = { exports: {} }; var exports = module.exports;' +
  'var console = { log() {}, warn() {}, error() {}, info() {}, debug() {} };',
  context, { timeout: 1000 }
);

// 第二步：在沙箱里构造 ctx。hostCall 作为参数传入，沙箱代码无法再取到它的引用。
const makeCtx = vm.runInContext(`(function (hostCall, cfgJson) {
  'use strict';
  var cfg = JSON.parse(cfgJson);
  var ctx = {};
  var wrap = function (method) {
    return async function () {
      var raw;
      try { raw = await hostCall(method, JSON.stringify(Array.prototype.slice.call(arguments))); }
      catch (e) { throw new Error(String((e && e.message) || e)); }
      return JSON.parse(raw);
    };
  };
  for (var i = 0; i < cfg.methods.length; i++) ctx[cfg.methods[i]] = wrap(cfg.methods[i]);
  ctx.median = function (arr) {
    var b = (Array.isArray(arr) ? arr : []).map(Number).filter(Number.isFinite).sort(function (x, y) { return x - y; });
    if (!b.length) return 0;
    var m = Math.floor(b.length / 2);
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  };
  ctx.mapLimit = async function (list, limit, fn) {
    list = Array.isArray(list) ? list : [];
    var out = new Array(list.length), next = 0;
    var worker = async function () {
      while (true) {
        var i = next++;
        if (i >= list.length) return;
        try { out[i] = await fn(list[i], i); }
        catch (e) { out[i] = { item: list[i], error: String((e && e.message) || e) }; }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit || 4, list.length)) }, worker));
    return out;
  };
  ctx.defaultInterval = cfg.defaultInterval;
  ctx.AEGNT_DATASETS = new Map(cfg.datasets || []);
  return ctx;
})`, context, { timeout: 1000 });

// 第三步：执行入口。整个调用在沙箱里完成，返回值只有字符串。
const execRun = vm.runInContext(`(async function (ctx, argsJson, wantDatasets) {
  var fin;
  try {
    var out = await module.exports.run(ctx, JSON.parse(argsJson));
    fin = {
      ok: true,
      undef: out === undefined,
      json: out === undefined ? null : JSON.stringify(out),
      ds: wantDatasets ? JSON.stringify(Array.from(ctx.AEGNT_DATASETS.entries())) : null,
    };
  } catch (e) {
    var st = String((e && e.stack) || '');
    var m = st.match(/aegnt-generated-tool\\.js:(\\d+)/);
    fin = { ok: false, message: String((e && e.message) || e), line: m ? Number(m[1]) : 0 };
  }
  return JSON.stringify(fin);
})`, context, { timeout: 1000 });

const { mode, source, argsJson, cfgJson, wantDatasets } = workerData;

(async () => {
  try {
    const ctx = makeCtx(hostCall, cfgJson);
    new vm.Script(String(source), { filename: 'aegnt-generated-tool.js' }).runInContext(context, { timeout: 3000 });
    const hasRun = vm.runInContext('typeof module.exports.run === "function"', context, { timeout: 1000 });
    if (!hasRun) throw new Error('工具没有导出 run(ctx,args)');
    if (mode === 'load') { parentPort.postMessage({ type: 'loaded' }); return; }
    const fin = JSON.parse(await execRun(ctx, String(argsJson || '{}'), !!wantDatasets));
    if (!fin.ok) parentPort.postMessage({ type: 'fail', message: fin.message, line: fin.line });
    else parentPort.postMessage({ type: 'done', undef: fin.undef, json: fin.json, datasets: fin.ds });
  } catch (e) {
    parentPort.postMessage({ type: 'fail', message: String((e && e.message) || e), line: 0 });
  }
})();
