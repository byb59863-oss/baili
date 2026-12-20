'use strict';

/**
 * Cancellable speculative request (hedged call).
 * The first acceptable result wins; every losing request is aborted. If all
 * requests finish without an acceptable value, the first value is returned so
 * the caller can apply its normal validation/retry policy.
 */
function runHedgedCall(fn, options) {
  if (typeof fn !== 'function') return Promise.reject(new TypeError('fn must be a function'));
  const o = options || {};
  const delayMs = Math.max(0, Number(o.delayMs) || 0);
  const parentSignal = o.signal || null;
  const isGood = typeof o.isGood === 'function' ? o.isGood : () => true;
  const onHedge = typeof o.onHedge === 'function' ? o.onHedge : () => {};
  const onCancel = typeof o.onCancel === 'function' ? o.onCancel : () => {};
  const makeAbortError = () => {
    const e = new Error('请求已取消');
    e.name = 'AbortError'; e.code = 'ERR_CANCELED'; e.cancelled = true;
    return e;
  };
  if (parentSignal && parentSignal.aborted) return Promise.reject(makeAbortError());
  if (!delayMs) return Promise.resolve().then(() => fn(parentSignal, 1));

  return new Promise((resolve, reject) => {
    let settled = false, timer = null, firstError = null, firstValue, hasValue = false;
    const attempts = [];
    const abortLosers = (winner) => {
      for (const a of attempts) {
        if (a === winner || a.done || a.controller.signal.aborted) continue;
        try { a.controller.abort(makeAbortError()); onCancel(a.index); } catch (_) { /* abort is best-effort */ }
      }
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    };
    const finish = (ok, value, winner) => {
      if (settled) return;
      settled = true; cleanup();
      if (winner) abortLosers(winner);
      else if (!ok) abortLosers(null);
      ok ? resolve(value) : reject(value);
    };
    const allDone = () => attempts.length > 0 && attempts.every((a) => a.done);
    const onParentAbort = () => finish(false, makeAbortError());
    const launch = () => {
      const controller = new AbortController();
      const index = attempts.length + 1;
      const signal = parentSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
      const attempt = { controller, signal, index, done: false };
      attempts.push(attempt);
      Promise.resolve().then(() => fn(signal, index)).then((value) => {
        attempt.done = true;
        if (!hasValue) { firstValue = value; hasValue = true; }
        let good = false;
        try { good = !!isGood(value); } catch (_) { good = false; }
        if (good) return finish(true, value, attempt);
        if (allDone()) return finish(true, firstValue);
      }, (error) => {
        attempt.done = true;
        if (!firstError) firstError = error;
        if (allDone()) {
          if (hasValue) finish(true, firstValue);
          else finish(false, firstError || error);
        }
      });
    };
    if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });
    launch();
    timer = setTimeout(() => {
      if (settled || parentSignal && parentSignal.aborted) return;
      try { onHedge(); } catch (_) { /* logging must not affect request */ }
      launch();
    }, delayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

module.exports = { runHedgedCall };
