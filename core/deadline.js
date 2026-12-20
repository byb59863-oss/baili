'use strict';
/**
 * 提速用的小工具：给「可有可无」的前置调用设一个等待上限。
 * 超时只是「不再等它」，不会取消它；它晚到的结果直接丢弃。
 * 定时器一定会清掉，不会残留。
 */

/** 等 p 最多 ms 毫秒；超时或出错都返回 fallback。onLate(result|err) 可选，用于记录迟到情况。 */
function raceDeadline(p, ms, fallback, label) {
  const limit = Number(ms);
  if (!Number.isFinite(limit) || limit <= 0) return Promise.resolve(p).catch(() => fallback);   // 0 / 非法 = 不设上限
  let timer;
  const t0 = Date.now();
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (label) console.log('[perf] ' + label + ' 超过 ' + limit + 'ms 仍未返回，先不等它');
      resolve(fallback);
    }, limit);
  });
  const guarded = Promise.resolve(p).then(
    (v) => { if (label) console.log('[perf] ' + label + ' ' + (Date.now() - t0) + 'ms'); return v; },
    () => fallback,
  );
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

/** 带超时的 Promise.race，超时抛错，且无论谁先到都会 clearTimeout。 */
function withTimeoutMs(p, ms, makeError) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(typeof makeError === 'function' ? makeError() : new Error('timeout')), ms);
  });
  return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(timer));
}

module.exports = { raceDeadline, withTimeoutMs };
