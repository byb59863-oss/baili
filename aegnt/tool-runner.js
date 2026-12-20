/* Baili Aegnt — 工具执行的宿主侧入口
 *
 * 所有 LLM 生成的工具（Tool Forge、修复、内置工具）都经这里执行：
 *  - 代码只在 aegnt-tool-worker.js 的独立线程里跑，沙箱里没有任何宿主对象（见该文件的安全说明）
 *  - ctx 方法有白名单，只能调用下面列出的宿主能力
 *  - 超时直接 terminate 整个线程
 *  - 静态检查（FORBIDDEN）只是早期提示、给模型的反馈，不是安全边界；真正的边界在 worker
 */
'use strict';
const path = require('path');
const vm = require('vm');
const { Worker } = require('worker_threads');

// 静态提示：区分大小写、只保留真正有意义的标识符。
// 误杀过的 function / self / top / path / fs / exec 等已移除（它们不是能力，只是普通名字）。
const FORBIDDEN = /\b(require|process|child_process|eval|Function|WebSocket|spawn|fork|__dirname|__filename|globalThis|global|__proto__)\b|\bimport\s*\(|\.constructor\b|\bprototype\s*\[|\breturn\s+this\b/;

// 工具可以调用的宿主能力（与 server.js 的 aegntToolCtx 对应）。其它名字一律拒绝。
const TOOL_HOST_METHODS = [
  'binanceGet', 'getBinancePerpetualSymbols', 'klineRows', 'summarizeKlines',
  'webSearch', 'fetchPublicPage', 'httpGet', 'downloadBinanceKlinesFallback', 'cryptoRandomId',
];

function stripLiterals(source) {
  let out = '';
  const s = String(source || '');
  let i = 0;
  while (i < s.length) {
    const c = s[i], two = s.slice(i, i + 2);
    if (two === '//') { const e = s.indexOf('\n', i); i = e === -1 ? s.length : e; continue; }
    if (two === '/*') { const e = s.indexOf('*/', i + 2); i = e === -1 ? s.length : e + 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < s.length && s[i] !== c) { if (s[i] === '\\') { i += 2; continue; } i++; }
      if (i < s.length) i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}

function checkForbidden(source) {
  const hit = stripLiterals(source).match(FORBIDDEN);
  return hit ? hit[0] : null;
}

// 只编译、不执行（new vm.Script 不会运行任何代码）
function compileCheck(source) {
  new vm.Script(String(source || ''), { filename: 'aegnt-generated-tool.js' });
  return true;
}

function execInWorker({ source, mode, ctx, args, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const src = String(source || '');
    const ds = ctx && ctx.AEGNT_DATASETS instanceof Map && /\bAEGNT_DATASETS\b/.test(src) ? ctx.AEGNT_DATASETS : null;
    const methods = ctx ? TOOL_HOST_METHODS.filter((m) => typeof ctx[m] === 'function') : [];
    const cfg = {
      methods,
      defaultInterval: ctx && typeof ctx.defaultInterval === 'string' ? ctx.defaultInterval : '1d',
      datasets: ds ? [...ds.entries()] : [],
    };
    let worker = null, done = false, timer = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { worker && worker.terminate(); } catch (_) { /* [P0] 故意忽略：aegnt/tool-runner 辅助操作失败不影响主流程 */ }
      fn(v);
    };
    timer = setTimeout(() => finish(reject, new Error('工具执行超时（超过 ' + Math.round(timeoutMs / 1000) + ' 秒），已强制终止')), timeoutMs);
    try {
      worker = new Worker(path.join(__dirname, 'aegnt-tool-worker.js'), {
        workerData: {
          source: src,
          mode,
          argsJson: JSON.stringify(args || {}),
          cfgJson: JSON.stringify(cfg),
          wantDatasets: !!ds,
        },
        resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
        env: {},
      });
    } catch (e) { return finish(reject, e); }

    worker.on('message', async (m) => {
      if (!m || done) return;
      if (m.type === 'call') {
        try {
          if (!ctx || !methods.includes(m.method)) throw new Error('ctx.' + m.method + ' 不可用，只能用：' + methods.join(' / '));
          const r = await ctx[m.method](...(Array.isArray(m.args) ? m.args : []));
          if (!done) worker.postMessage({ type: 'reply', id: m.id, result: r === undefined ? null : JSON.parse(JSON.stringify(r)) });
        } catch (e) {
          if (!done) worker.postMessage({ type: 'reply', id: m.id, error: String((e && e.message) || e) });
        }
      } else if (m.type === 'loaded') {
        finish(resolve, { loaded: true });
      } else if (m.type === 'done') {
        if (ds && m.datasets) {
          const entries = JSON.parse(m.datasets);
          ds.clear();
          for (const [k, v] of entries) ds.set(k, v);
        }
        finish(resolve, m.undef ? undefined : JSON.parse(m.json));
      } else if (m.type === 'fail') {
        finish(reject, new Error(m.message + (m.line ? '（出错位置：第 ' + Math.max(1, m.line - 1) + ' 行附近）' : '')));
      }
    });
    worker.on('error', (e) => finish(reject, new Error('工具执行线程出错：' + ((e && e.message) || e))));
    worker.on('exit', () => finish(reject, new Error('工具执行线程异常退出（可能内存超限）')));
  });
}

/** 装载检查：编译 + 确认导出了 run。不调用 run。 */
async function verifyLoad(source) {
  compileCheck(source);
  return execInWorker({ source, mode: 'load', ctx: null, args: {}, timeoutMs: 5000 });
}

/** 真正执行一次工具 */
async function runTool(source, ctx, args, timeoutMs) {
  compileCheck(source);
  return execInWorker({ source, mode: 'run', ctx, args: args || {}, timeoutMs: timeoutMs || 45000 });
}

module.exports = { FORBIDDEN, TOOL_HOST_METHODS, checkForbidden, compileCheck, verifyLoad, runTool };
