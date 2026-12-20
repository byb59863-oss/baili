/* run_code 的执行线程：用户/模型写的代码在这里的 vm 沙箱里跑。
 * 为什么用 worker：vm 的 timeout 管不到 async 函数体里的死循环，一个 while(true){} 就能卡死整个服务器；
 * 放进 worker 后，主线程超时直接 worker.terminate() 强杀，网站不受影响。
 * 沙箱里没有 require/process/fetch/console；能联网的只有 ctx.binanceGet / webSearch / fetchPublicPage（经主线程代理）；ctx.klines / klineSymbols 读本机缓存K线（只读）。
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
// 宿主侧代理：返回宿主 realm 的 Promise，只在下面 bootstrap 里被包装后交给沙箱
const hostCall = (method, argsJson) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  parentPort.postMessage({ type: 'call', id, method, args: JSON.parse(argsJson) });
}).then((r) => JSON.stringify(r === undefined ? null : r));

// 关键：沙箱对象必须是空的。任何从宿主注入进去的对象/函数（Error、console、module、URL、args…）
// 都能通过 .constructor.constructor 拿到宿主 Function 从而逃逸；内置的 Promise/JSON/Math/Array 等
// 新 context 自己就有，不需要注入。module/console 也在 context 内部创建。
// Object.create(null)：堵住 this.constructor.constructor 这条经典逃逸（否则全局对象会沿原型链落到宿主 Object）
const sandbox = Object.create(null);
const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
vm.runInContext(`var module = { exports: {} }; var exports = module.exports;
var __logs = [];
var __push = function (a) { try { var t = Array.prototype.map.call(a, function (x) { return typeof x === 'string' ? x : JSON.stringify(x); }).join(' '); if (__logs.length < 200 && t.length) __logs.push(t.slice(0, 2000)); } catch (e) {} };
var console = { log() { __push(arguments); }, warn() { __push(arguments); }, error() { __push(arguments); }, info() { __push(arguments); }, debug() {} };`, context, { timeout: 1000 });
const readLogs = vm.runInContext('(function () { return JSON.stringify(__logs); })', context, { timeout: 1000 });
const parseInSandbox = vm.runInContext('(function (s) { return JSON.parse(s); })', context, { timeout: 1000 });

// bootstrap 在沙箱 realm 里创建 ctx：宿主函数只存在于闭包里，返回值一律 JSON 往返成沙箱 realm 的对象，
// 错误一律重建成沙箱 realm 的 Error，避免通过 .constructor.constructor 拿到宿主 Function。
const bootstrap = vm.runInContext(`(function (hostCall) {
  const wrap = (method) => async (...a) => {
    let raw;
    try { raw = await hostCall(method, JSON.stringify(a)); }
    catch (e) { throw new Error(String((e && e.message) || e)); }
    return JSON.parse(raw);
  };
  const median = (arr) => { const b = (Array.isArray(arr) ? arr : []).map(Number).filter(Number.isFinite).sort((x, y) => x - y); if (!b.length) return 0; const m = Math.floor(b.length / 2); return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
  const mapLimit = async (list, limit, fn) => {
    list = Array.isArray(list) ? list : [];
    const out = new Array(list.length); let next = 0;
    const worker = async () => { while (true) { const i = next++; if (i >= list.length) return; try { out[i] = await fn(list[i], i); } catch (e) { out[i] = { item: list[i], error: String((e && e.message) || e) }; } } };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit || 4, list.length)) }, worker));
    return out;
  };
  return { binanceGet: wrap('binanceGet'), webSearch: wrap('webSearch'), fetchPublicPage: wrap('fetchPublicPage'), klines: wrap('klines'), klineSymbols: wrap('klineSymbols'), sleep: wrap('sleep'), mapLimit, median };
})`, context, { timeout: 2000 });

(async () => {
  try {
    const ctx = bootstrap(hostCall);
    new vm.Script(String(workerData.wrapped), { filename: 'aegnt-generated-tool.js' }).runInContext(context, { timeout: 3000 });
    const run = vm.runInContext('module.exports.run', context, { timeout: 1000 });
    if (typeof run !== 'function') throw new Error('代码没有导出 run');
    const args = parseInSandbox(JSON.stringify(workerData.args || {}));
    const out = await run(ctx, args);
    if (out === undefined) {
      // 代码没写 return：如果用了 console.log，把输出当结果返回，而不是直接报错
      let logs = []; try { logs = JSON.parse(readLogs()); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-code-worker 辅助操作失败不影响主流程 */ }
      if (logs.length) { parentPort.postMessage({ type: 'done', json: JSON.stringify({ logs, note: '代码没有 return，已把 console 输出当作结果。请下次在最后 return 结果对象。' }).slice(0, 60000) }); return; }
      parentPort.postMessage({ type: 'done', undef: true }); return;
    }
    parentPort.postMessage({ type: 'done', json: JSON.stringify(out) });
  } catch (e) {
    const stack = String((e && e.stack) || '');
    const m = stack.match(/aegnt-generated-tool\.js:(\d+)/);
    parentPort.postMessage({ type: 'fail', message: String((e && e.message) || e), name: String((e && e.name) || 'Error'), line: m ? Number(m[1]) : 0 });
  }
})();
