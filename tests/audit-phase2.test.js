'use strict';
// 审计整改：验收状态、服务端链路日志、会话快照隔离、规划器依赖、会话过期
process.env.BAILI_TRACE_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'baili-trace-'));
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), os = require('os');
const TRACE = require('../core/trace');
const VERIFY = require('../core/verification');
const SP = require('../aegnt/stability-patch');

test('验收状态：没核对成绝不算通过', () => {
  const d = (verdict, extra) => VERIFY.decide(Object.assign({ stopped: false, ok: true, verdict }, extra)).status;
  assert.strictEqual(d({ retry: false, checked: true, reason: 'PASS' }), 'passed');
  assert.strictEqual(d({ retry: false, checked: false, reason: '超时' }), 'unverified');
  assert.strictEqual(d(undefined), 'unverified');
  assert.strictEqual(d({ retry: true, checked: true, reason: '缺数据' }), 'partial');
  assert.strictEqual(d(undefined, { ok: false }), 'failed');
  assert.strictEqual(d(undefined, { stopped: true }), 'stopped');
});

test('链路日志：并发请求互不串，成败和耗时都记下，参数正文不落盘', async () => {
  const one = (owner, fail) => TRACE.run({ owner }, async (t) => {
    await TRACE.span('tool', 'web_search', async () => { await new Promise((r) => setTimeout(r, 5)); if (fail) throw new Error('工具执行超时'); }).catch(() => {});
    TRACE.record('verify', 'critic', 'unverified', 1, { reason: 'x'.repeat(500), obj: { secret: 'S3CRET' } });
    await t.flush();
    return t;
  });
  const [a, b] = await Promise.all([one('u1', false), one('u2', true)]);
  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(a.spans.length, 2);
  assert.strictEqual(b.summary().byStage.tool.failed, 1);
  assert.strictEqual(b.summary().problems[0].status, 'timeout');
  const day = fs.readdirSync(process.env.BAILI_TRACE_DIR)[0];
  const text = fs.readFileSync(path.join(process.env.BAILI_TRACE_DIR, day, b.id + '.jsonl'), 'utf8');
  assert.strictEqual(text.trim().split('\n').length, 2);
  assert.doesNotMatch(text, /S3CRET|u2"/);
  assert.strictEqual(TRACE.record('tool', 'outside', 'ok', 1), null);
});

test('会话快照：按账号隔离，别的任务结束删不掉我的断点', async () => {
  SP.CONFIG.snapshotFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'baili-snap-')), 'snap.json');
  const snap = (owner, runId, prompt) => ({ owner, runId, prompt, messages: [], steps: [], status: 'running' });
  await SP.saveSnapshot(snap('alice', 'r1', 'A'));
  await SP.saveSnapshot(snap('bob', 'r2', 'B'));
  assert.strictEqual(SP.loadSnapshot('alice').prompt, 'A');
  assert.strictEqual(SP.loadSnapshot('bob').prompt, 'B');
  assert.strictEqual(await SP.clearSnapshot('alice', 'other-run'), false);
  assert.ok(SP.hasSnapshot('alice'));
  await SP.clearSnapshot('bob', 'r2');
  assert.ok(!SP.hasSnapshot('bob') && SP.hasSnapshot('alice'));
  // 连续保存后立刻清除：顺序执行，不会被晚完成的写盘复活
  const writes = [SP.saveSnapshot(snap('alice', 'r1', 'A2')), SP.saveSnapshot(snap('alice', 'r1', 'A3'))];
  await Promise.all(writes.concat(SP.clearSnapshot('alice', 'r1')));
  assert.ok(!SP.hasSnapshot('alice'));
});

test('规划器：模型给字符串 id 时依赖关系不丢', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'adaptive-planner.js'), 'utf8');
  const toIds = new Function(src.match(/const toIds = [^\n]+/)[0] + ' return toIds;')();
  assert.deepStrictEqual(toIds(['1', 2, 'x', null]), [1, 2]);
});

test('登录会话：服务端过期，旧 Cookie 过渡期放行', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const cut = src.slice(src.indexOf('function fromB64u('), src.indexOf('function parseCookies('));
  const { b64u } = require('../core/util');
  const KEYS = require('../core/keys');
  KEYS.init('k');
  const api = new Function('b64u', 'SESSION_MAX_AGE', 'KEYS', 'SESSION_REVOKE_BEFORE', 'DEV_SESSION_MAX_AGE', 'isDevEmail', cut + 'return { signSession, verifySession };')(b64u, 100, KEYS, 0, 86400, () => false);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(api.verifySession(api.signSession({ sub: '1' })).iat >= now - 1);
  assert.strictEqual(api.verifySession(api.signSession({ sub: '1', iat: now - 101 })), null);
  const data = Buffer.from(JSON.stringify({ sub: '1' })).toString('base64url');
  const legacy = data + '.' + require('crypto').createHmac('sha256', 'k').update(data).digest('base64url');
  assert.strictEqual(api.verifySession(legacy).sub, '1');
});
