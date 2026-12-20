'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runHedgedCall } = require('../aegnt/hedged-call');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('hedged call aborts the slower request after a valid winner returns', async () => {
  let loserAborted = false;
  const result = await runHedgedCall((signal, attempt) => {
    if (attempt === 2) return delay(10).then(() => ({ ok: true, value: 'winner' }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: false, value: 'late' }), 500);
      signal.addEventListener('abort', () => {
        loserAborted = true;
        clearTimeout(timer);
        reject(Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ERR_CANCELED' }));
      }, { once: true });
    });
  }, { delayMs: 5, isGood: (x) => x && x.ok === true });
  assert.deepEqual(result, { ok: true, value: 'winner' });
  assert.equal(loserAborted, true);
});

test('parent cancellation aborts all speculative requests and rejects immediately', async () => {
  const parent = new AbortController();
  let requestAborted = false;
  const promise = runHedgedCall((signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      requestAborted = true;
      reject(Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ERR_CANCELED' }));
    }, { once: true });
  }), { delayMs: 1000, signal: parent.signal });
  await delay(5);
  parent.abort();
  await assert.rejects(promise, (e) => e && e.cancelled === true);
  assert.equal(requestAborted, true);
});

test('invalid values do not win early; first value is returned after all attempts finish', async () => {
  let attempts = 0;
  const result = await runHedgedCall(async (_signal, attempt) => {
    attempts++;
    await delay(attempt === 1 ? 2 : 8);
    return { ok: false, attempt };
  }, { delayMs: 1, isGood: (x) => x.ok === true });
  assert.equal(attempts, 2);
  assert.deepEqual(result, { ok: false, attempt: 1 });
});

test('pre-aborted parent signal prevents launching any request', async () => {
  const parent = new AbortController(); parent.abort();
  let called = false;
  await assert.rejects(runHedgedCall(async () => { called = true; }, { delayMs: 10, signal: parent.signal }), (e) => e.cancelled === true);
  assert.equal(called, false);
});
