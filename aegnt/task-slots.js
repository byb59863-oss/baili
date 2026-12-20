'use strict';
/* 后台任务的浏览器窗口租约。
 * 窗口采用“按需申请”：纯规划、查资料等不调用 browser 的步骤不占窗口；真调用 browser 时 FIFO 等待空闲窗口。
 * 一个任务持有独立窗口直到任务结束，绝不让并发任务共用同一页面。 */

const TTL_MS = 60 * 60 * 1000;

function create({ maxSlot, now = Date.now, waitMs = 4 * 60 * 1000, pollMs = 250 } = {}) {
  const owners = new Map();       // owner -> Map(slot -> { taskId, at })
  const queues = new Map();       // owner -> FIFO waiters
  const table = (owner) => { let m = owners.get(owner); if (!m) { m = new Map(); owners.set(owner, m); } return m; };
  const sweep = (m) => { const t = now(); for (const [slot, v] of m) if (t - v.at > TTL_MS) m.delete(slot); };
  const findFree = (m) => { for (let s = 2; s <= maxSlot; s++) if (!m.has(s)) return s; return -1; };

  /** 同步兼容旧调用：返回 ≥2 的窗口号；无空位返回 -1；只开放聊天窗口时返回 0。 */
  function lease(owner, taskId) {
    owner = String(owner || ''); taskId = String(taskId || '');
    if (maxSlot < 2) return 0;
    if (!taskId) return 2;
    const m = table(owner); sweep(m);
    for (const [slot, v] of m) if (v.taskId === taskId) { v.at = now(); return slot; }
    if ((queues.get(owner) || []).some((w) => !w.done)) return -1;   // 有人在 FIFO 排队：同步申请不许插队抢空位
    const slot = findFree(m);
    if (slot < 0) return -1;   // 满员绝不抢别人的租约（抢了会把正在结账的窗口带走）；等的人走 leaseAsync 排队
    m.set(slot, { taskId, at: now() });
    return slot;
  }

  function settle(owner, waiter, value) {
    if (!waiter || waiter.done) return;
    waiter.done = true;
    clearTimeout(waiter.timeout); clearInterval(waiter.poll);
    const q = queues.get(owner);
    if (q) {
      const i = q.indexOf(waiter); if (i >= 0) q.splice(i, 1);
      if (!q.length) queues.delete(owner);
    }
    waiter.resolve(value);
  }

  function pump(owner) {
    const q = queues.get(owner); if (!q || !q.length) return;
    const m = table(owner); sweep(m);
    while (q.length) {
      const waiter = q[0];
      if (waiter.done) { q.shift(); continue; }
      let stopped = false;
      try { stopped = !!(waiter.shouldStop && waiter.shouldStop()); } catch (_) { stopped = true; }
      if (stopped) { settle(owner, waiter, -1); continue; }
      const slot = findFree(m);
      if (slot < 0) break;
      m.set(slot, { taskId: waiter.taskId, at: now() });
      settle(owner, waiter, slot);
    }
  }

  /** 真正需要打开网页时才调用；FIFO 排队，任务停止 / 超时后释放等待，不会立即失败再无限重试。 */
  function leaseAsync(owner, taskId, options = {}) {
    owner = String(owner || ''); taskId = String(taskId || '');
    if (maxSlot < 2) return Promise.resolve(0);
    if (!taskId) return Promise.resolve(lease(owner, ''));
    let stopped = false;
    try { stopped = !!(options.shouldStop && options.shouldStop()); } catch (_) { stopped = true; }
    if (stopped) return Promise.resolve(-1);
    const held = slotOf(owner, taskId);
    if (held > 0) { const m = table(owner); const v = m.get(held); if (v) v.at = now(); return Promise.resolve(held); }
    // 队列为空才尝试直接拿；队列里有人就老实排后面（真 FIFO，不插队）
    if (!(queues.get(owner) || []).some((w) => !w.done)) {
      const existing = lease(owner, taskId);
      if (existing > 0) return Promise.resolve(existing);
    }

    const q = queues.get(owner) || [];
    const duplicate = q.find((w) => w.taskId === taskId && !w.done);
    if (duplicate) return duplicate.promise;

    const duration = Math.max(1000, Number(options.waitMs) || waitMs);
    return new Promise((resolve) => {
      const waiter = { taskId, resolve, shouldStop: options.shouldStop, done: false, promise: null };
      waiter.promise = new Promise((r) => { waiter.resolve = r; });
      // 外层 promise 由内部 waiter.promise 统一 resolve，确保同任务并发请求只排队一次。
      q.push(waiter); queues.set(owner, q);
      waiter.timeout = setTimeout(() => settle(owner, waiter, -1), duration);
      waiter.poll = setInterval(() => {
        let cancel = false;
        try { cancel = !!(waiter.shouldStop && waiter.shouldStop()); } catch (_) { cancel = true; }
        if (cancel) settle(owner, waiter, -1);
        else pump(owner);
      }, Math.max(50, Number(options.pollMs) || pollMs));
      // 用这个 Promise 作为调用返回值，队列里的同任务后续调用也能 await 它。
      waiter.promise.then(resolve);
      pump(owner);
    });
  }

  /** 这个任务占的窗口号，没有返回 0 */
  function slotOf(owner, taskId) {
    const m = owners.get(String(owner || '')); if (!m) return 0;
    for (const [slot, v] of m) if (v.taskId === String(taskId || '')) return slot;
    return 0;
  }

  /** 归还：触发队列中的下一个任务接手。 */
  function release(owner, taskId) {
    owner = String(owner || '');
    const m = owners.get(owner); if (!m) return 0;
    let slot = 0;
    for (const [s, v] of m) if (v.taskId === String(taskId || '')) { slot = s; m.delete(s); break; }
    if (!m.size) owners.delete(owner);
    if (slot) pump(owner);
    return slot;
  }

  /** 把一个已存在的窗口（包括聊天窗口 1）租给任务：同站复用时用。
   *  该窗口已被别的任务租着返回 -1（不抢）；任务原来租着别的窗口则迁移过来并释放旧的。 */
  function adopt(owner, taskId, slot) {
    owner = String(owner || ''); taskId = String(taskId || '');
    slot = Math.floor(Number(slot));
    if (!taskId || !(slot >= 1 && slot <= maxSlot)) return -1;
    const m = table(owner); sweep(m);
    const cur = m.get(slot);
    if (cur && cur.taskId !== taskId) return -1;
    let moved = false;
    for (const [s2, v] of [...m]) if (v.taskId === taskId && s2 !== slot) { m.delete(s2); moved = true; }
    m.set(slot, { taskId, at: now() });
    if (moved) pump(owner);
    return slot;
  }

  return { lease, leaseAsync, adopt, slotOf, release, waiting: (owner) => (queues.get(String(owner || '')) || []).length };
}

module.exports = { create, TTL_MS };
