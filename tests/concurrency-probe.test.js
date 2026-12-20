'use strict';
// 并发探测 + 动态分路：用模拟服务商验证
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { probe } = require('../chat/concurrency-probe');

// 内存里的模拟服务商：同时在途超过 cap 就 429；queue 模式不拒绝，而是越挤越慢
function fakeProvider({ cap, mode = 'reject', holdMs = 100 }) {
  let active = 0;
  return async () => {
    const t0 = Date.now();
    active++;
    try {
      if (mode === 'reject' && active > cap) return { ok: false, status: 429, ms: 1 };
      const slow = mode === 'queue' ? Math.max(1, Math.ceil(active / cap)) : 1;
      await new Promise((r) => setTimeout(r, holdMs * slow));
      return { ok: true, status: 200, ms: Date.now() - t0 };
    } finally { active--; }
  };
}
const quick = { cooldownMs: 0, restMs: 0, sleep: () => Promise.resolve() };

test('探测：硬上限 10 → 找到 10 附近，安全值 = 80%', async () => {
  const r = await probe(Object.assign({ fire: fakeProvider({ cap: 10 }), max: 64 }, quick));
  assert.ok(r.limit >= 9 && r.limit <= 10, '实测极限 ' + r.limit);
  assert.equal(r.safe, Math.floor(r.limit * 0.8));
  assert.equal(r.capped, false);
});

test('探测：服务商不拒绝只排队（越挤越慢）也能识别', async () => {
  const r = await probe(Object.assign({ fire: fakeProvider({ cap: 8, mode: 'queue', holdMs: 60 }), max: 64, slowMinMs: 20 }, quick));
  assert.ok(r.limit >= 8 && r.limit <= 12, '排队型实测 ' + r.limit + '（真实 8）');
});

test('探测：一直没撞线 → capped，limit = 探测上限', async () => {
  const r = await probe(Object.assign({ fire: fakeProvider({ cap: 1000, holdMs: 5 }), max: 24 }, quick));
  assert.equal(r.capped, true);
  assert.equal(r.limit, 24);
});

test('探测：只在「每分钟窗口」里偶发 429，原样重试通过就不算撞线', async () => {
  let n = 0;
  const fire = async () => { n++; return n === 5 ? { ok: false, status: 429, ms: 1 } : { ok: true, status: 200, ms: 10 }; };
  const r = await probe(Object.assign({ fire, max: 8 }, quick));
  assert.equal(r.limit, 8, '偶发的一次 429 不应该把上限压低');
});

test('探测：欠费/密钥错（fatal）立刻中止，不继续烧请求', async () => {
  let calls = 0;
  await assert.rejects(probe(Object.assign({ fire: async () => { calls++; return { ok: false, status: 402, ms: 1, fatal: true, error: '余额不足' }; }, max: 64 }, quick)), /余额不足/);
  assert.equal(calls, 1);
});

test('探测：请求数上限保护——不丢结果，返回已确认通过的保守下限', async () => {
  const r = await probe(Object.assign({ fire: fakeProvider({ cap: 1000, holdMs: 1 }), max: 128, maxRequests: 30 }, quick));
  assert.equal(r.incomplete, true);
  assert.equal(r.capped, false);
  assert.ok(r.limit >= 1 && r.limit <= 12, '只测到已通过的档位 ' + r.limit);
  assert.ok(r.requests <= 30);
});

// ---------- 分路：单任务开满，多任务让路 ----------
function freshLimiter(cap) {
  process.env.PROBETEST_MAX_CONCURRENT = String(cap);
  process.env.CONCURRENCY_LIMITS_FILE = path.join(os.tmpdir(), 'no-such-limits-' + process.pid + '.json');
  delete require.cache[require.resolve('../chat/provider-limiter')];
  delete require.cache[require.resolve('../chat/limit-store')];
  return require('../chat/provider-limiter');
}

test('分路：只有一个任务 → 开满（保留给聊天的 1/4 除外）', () => {
  const PL = freshLimiter(16);
  const a = PL.join('probetest', 'm1', 'A');
  assert.equal(a.share(100), 12, '16 路 − 预留 4 = 12');
  assert.equal(a.share(5), 5, '不超过自己想要的');
  a.leave();
});

test('分路：两个任务同时开工 → 各一半，不会都想起满；一个走了另一个开满', async () => {
  const PL = freshLimiter(16);
  const A = PL.join('probetest', 'm1', 'A'), B = PL.join('probetest', 'm1', 'B');
  assert.equal(A.share(100), 6);
  assert.equal(B.share(100), 6);
  A.leave();
  assert.equal(B.share(100), 12, 'A 走了，B 自动开满');
  B.leave();
});

test('分路：先到的占满了，后到的从 1 路起步，随先到的收工逐步补到一半', async () => {
  const PL = freshLimiter(16);
  const A = PL.join('probetest', 'm1', 'A');
  const gates = Array.from({ length: 12 }, () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; });
  const hold = gates.map((g) => A.run(() => g.p, { low: true }));
  await new Promise((r) => setImmediate(r));
  const B = PL.join('probetest', 'm1', 'B');
  assert.equal(A.share(100), 6, 'B 来了，A 不再补新的一路，直到降到平均份额');
  assert.equal(B.share(100), 1, 'A 还占着 12 路，B 先拿 1 路起步');
  gates.slice(0, 6).forEach((g) => g.open());   // A 收工 6 路
  await new Promise((r) => setImmediate(r));
  assert.equal(B.share(100), 6, 'A 降到 6 路，B 补到 6');
  gates.slice(6).forEach((g) => g.open()); await Promise.all(hold);
  A.leave(); B.leave();
});

test('分路：普通聊天占着的名额，批量任务会让出来', async () => {
  const PL = freshLimiter(8);
  const T = PL.join('probetest', 'm1', 'T');
  assert.equal(T.share(100), 6, '上限 8，预留 2 → 批量最多 6');
  let open; const gate = new Promise((r) => { open = r; });
  const chats = [PL.run('probetest', () => gate, { model: 'm1' }), PL.run('probetest', () => gate, { model: 'm1' })];   // 2 个普通聊天
  await new Promise((r) => setImmediate(r));
  assert.equal(T.share(100), 4, '聊天占着 2 路 → 批量只剩 4');
  open(); await Promise.all(chats); T.leave();
});

test('分路：任务异常退出没 leave() → 过了保险时间不再占份额', () => {
  const PL = freshLimiter(16);
  const ghost = PL.join('probetest', 'm1', 'ghost'), B = PL.join('probetest', 'm1', 'B');
  assert.equal(B.share(100), 6, '幽灵还在登记期内，先给它留一半');
  const st = PL._state('probetest', 'm1'); st.tasks.get('ghost').last = Date.now() - 121000;   // 模拟 2 分钟没动静
  assert.equal(B.share(100), 12, '幽灵被清掉，B 开满');
  B.leave(); void ghost;
});

test('分路：scope 内发起的请求自动算到任务头上（不用传参）', async () => {
  const PL = freshLimiter(16);
  const A = PL.join('probetest', 'm1', 'A');
  let open; const gate = new Promise((r) => { open = r; });
  const ps = Array.from({ length: 5 }, () => A.scope(() => PL.run('probetest', () => gate, { low: true, model: 'm1' })));
  await new Promise((r) => setImmediate(r));
  assert.equal(PL._state('probetest', 'm1').tasks.get('A').inflight, 5);
  assert.equal(A.share(100), 12, '自己的在途请求不会被算成「别人」而把自己限流');
  open(); await Promise.all(ps);
  assert.equal(PL._state('probetest', 'm1').tasks.get('A').inflight, 0);
  A.leave();
});

test('分路：上限未知（没探测、没配置）→ 原样返回 want，不限制', () => {
  delete process.env.NOCAP_MAX_CONCURRENT;
  const PL = freshLimiter(1);
  const T = PL.join('nocap', 'x', 'T');
  assert.equal(PL.hasLimit('nocap', 'x'), false);
  assert.equal(T.share(12), 12);
  T.leave();
});

test('分路：探测结果文件优先于环境变量，写入后立刻对齐新上限', () => {
  const f = path.join(os.tmpdir(), 'limits-' + process.pid + '-' + Date.now() + '.json');
  process.env.CONCURRENCY_LIMITS_FILE = f;
  process.env.LRN_MAX_CONCURRENT = '4';
  delete require.cache[require.resolve('../chat/provider-limiter')];
  delete require.cache[require.resolve('../chat/limit-store')];
  const LS = require('../chat/limit-store'), PL = require('../chat/provider-limiter');
  assert.equal(PL.capOf('lrn', 'mm'), 4);
  LS.save('lrn', 'mm', { limit: 40, safe: 32 });
  assert.equal(PL.capOf('lrn', 'mm'), 32, '探测值优先');
  assert.equal(PL.capOf('lrn', 'other'), 4, '别的模型不受影响，仍用环境变量');
  assert.equal(PL.currentCap('lrn', 'mm'), 32);
  fs.rmSync(f, { force: true });
});

test('runPool：函数式宽度——份额缩小后新起的路变少，放大后补满', async () => {
  const PB = require('../aegnt/parallel-build');
  let width = 6, running = 0, peak = 0, peakAfter = 0, done = 0;
  const items = Array.from({ length: 40 }, (_, i) => i);
  const out = await PB.runPool(items, () => width, async () => {
    running++; peak = Math.max(peak, running);
    if (done >= 12) peakAfter = Math.max(peakAfter, running);
    await new Promise((r) => setTimeout(r, 15)); running--; done++;
    if (done === 12) width = 2;
  });
  assert.equal(out.length, 40);
  assert.ok(out.every((x) => x.ok));
  assert.ok(peak <= 6, '峰值 ' + peak);
  assert.ok(peakAfter <= 6, '收缩后有在途的老请求，但不会继续涨');
  assert.equal(done, 40);
});

// ---------- 命令行端到端（本地模拟服务商，真实 HTTP）----------
test('CLI：对本地模拟服务（上限 6）跑完整探测并写入文件', async () => {
  let active = 0;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      active++;
      if (active > 6) { active--; res.writeHead(429, { 'retry-after': '0' }); return res.end('{"error":"rate limit"}'); }
      setTimeout(() => { active--; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"1 2 3"}}]}'); }, 120);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port, f = path.join(os.tmpdir(), 'cli-limits-' + process.pid + '.json');
  fs.rmSync(f, { force: true });
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'probe-concurrency.js'), '--model', 'scnet/fake-model', '--key', 'sk-test', '--yes', '--max', '24', '--cooldown', '0', '--rest', '0'],
      { env: Object.assign({}, process.env, { SCNET_BASE_URL: 'http://127.0.0.1:' + port, CONCURRENCY_LIMITS_FILE: f }) });
    let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('close', (code) => resolve({ code, o }));
  });
  srv.close();
  assert.equal(out.code, 0, out.o);
  const saved = JSON.parse(fs.readFileSync(f, 'utf8'))['scnet/fake-model'];
  assert.ok(saved.limit >= 5 && saved.limit <= 6, '实测 ' + saved.limit + '\n' + out.o);
  assert.equal(saved.safe, Math.floor(saved.limit * 0.8));
  assert.ok(!/sk-test/.test(out.o), '输出里不能出现密钥');
  fs.rmSync(f, { force: true });
});

// ---------- 端到端：真实的 runPool + 限流器，两个任务共用一个模型 ----------
test('端到端：单任务开满 → 第二个任务加入自动让路 → 先结束的走后另一个重新开满；全程不超服务商上限', async () => {
  const PL = freshLimiter(16);   // 服务商硬上限 16；批量任务最多占 12（留 4 给聊天）
  const PB = require('../aegnt/parallel-build');
  let total = 0, maxTotal = 0, over = 0; const per = { A: 0, B: 0 }, samples = [];
  const call = async (who) => { total++; per[who]++; maxTotal = Math.max(maxTotal, total); if (total > 16) over++; await new Promise((r) => setTimeout(r, 60)); total--; per[who]--; };
  const task = async (name, n) => {
    const lease = PL.join('probetest', 'm1');
    try { await PB.runPool(Array.from({ length: n }, (_, i) => i), () => lease.share(Math.min(64, n)), () => lease.scope(() => PL.run('probetest', () => call(name), { low: true, model: 'm1' })), 64); }
    finally { lease.leave(); }
  };
  const t0 = Date.now(), tick = setInterval(() => samples.push({ t: Date.now() - t0, A: per.A, B: per.B }), 20);
  const pa = task('A', 150);
  await new Promise((r) => setTimeout(r, 400));
  const pb = task('B', 150);
  await Promise.all([pa, pb]); clearInterval(tick);
  const win = (lo, hi) => samples.filter((x) => x.t >= lo && x.t < hi);
  const avg = (a, f) => a.reduce((x, y) => x + f(y), 0) / Math.max(1, a.length);
  const endA = samples.filter((x) => x.A > 0).slice(-1)[0].t;
  assert.ok(Math.max(...win(100, 400).map((x) => x.A)) >= 11, '只有 A：开满（≈12）');
  const mid = win(700, endA - 100);
  assert.ok(avg(mid, (x) => x.A) >= 4.5 && avg(mid, (x) => x.A) <= 7.5, 'B 加入后 A 让到一半左右：' + avg(mid, (x) => x.A));
  assert.ok(avg(mid, (x) => x.B) >= 4.5 && avg(mid, (x) => x.B) <= 7.5, 'B 拿到一半左右：' + avg(mid, (x) => x.B));
  assert.ok(Math.max(...win(endA + 100, 1e9).map((x) => x.B)) >= 11, 'A 结束后 B 重新开满');
  assert.equal(over, 0, '不能超过服务商硬上限');
  assert.ok(maxTotal <= 12, '批量任务合计不超过 12（给聊天留的 4 路没被占）：' + maxTotal);
});

test('[P3] 上限只有 2 的模型：批量任务不再被预留压成 1 路（否则 3D 分部件写作实际是串行）', () => {
  const PL = freshLimiter(2);
  const a = PL.join('probetest', 'm1', 'A');
  assert.equal(a.share(100), 2);
  a.leave();
});
