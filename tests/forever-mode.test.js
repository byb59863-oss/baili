'use strict';
process.env.AEGNT_GOAL = '1';   // 这些模块现在默认关闭；本测试验证的是“开启后”的行为
// [P9] 永不结束模式：目标合同不会被改写成有终点、goal_done 永远打回；落盘 / 恢复；手机等待重连
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const GC = require('../aegnt/goal-contract');
const FJ = require('../core/forever-jobs');

const ctxOf = (reply) => ({ call: async () => reply, deps: {}, modelKey: 'x', timeoutMs: 500 });
const PROMPT = '操作我的手机打开快手极速版帮我赚钱，一直赚不能停止不能提现，遇到问题自己解决';

test('「一直赚不能停止」→ forever 合同；模型想改写成「金币到账」也不行', async () => {
  const g = await GC.extract({ prompt: PROMPT, previousContext: '' }, ctxOf('{"until_done":true,"goal":"快手赚钱","done_when":["金币到账"]}'));
  assert.ok(g && g.persistent && g.forever);
  assert.match(g.doneWhen.join(''), /用户主动喊停/);
  assert.match(GC.section(g), /永不结束任务/);
});

test('模型解析超时 / 乱说也是 forever', async () => {
  const g = await GC.extract({ prompt: PROMPT, previousContext: '' }, { call: async () => { throw new Error('boom'); }, deps: {}, modelKey: 'x', timeoutMs: 200 });
  assert.ok(g && g.forever);
});

test('有明确终点的不是 forever：直到卖出一单 / 赚到 100 元 / 出了一单再汇报', async () => {
  for (const t of ['一直帮我盯着这个店直到卖出一单', '帮我赚钱，不能停，赚到100元为止', '接管运营，出了一单再汇报']) {
    assert.strictEqual(GC.isForever(t, ''), false, t);
  }
});

test('goal_done 对 forever 无条件打回，不调用模型', async () => {
  const g = await GC.extract({ prompt: PROMPT, previousContext: '' }, ctxOf('x'));
  let called = false;
  const r = await GC.judge(g, { evidence: '金币到账 1234，订单号 99999999' }, '[]', { call: async () => { called = true; return '{"met":true}'; }, deps: {} });
  assert.strictEqual(r.met, false);
  assert.strictEqual(called, false);
});

test('恢复时的追问不被当成「在问你」而丢掉合同（resume 旁路）', async () => {
  const resumed = PROMPT + '\n\n【系统提示（用户看不到）：服务器刚重启过，进度备忘：已做3轮？】';
  const g = await GC.extract({ prompt: resumed, previousContext: '', resume: true }, ctxOf('x'));
  assert.ok(g && g.forever);
});

test('用户喊停不进入 forever', async () => {
  assert.strictEqual(await GC.extract({ prompt: '停', previousContext: PROMPT }, ctxOf('x')), null);
});

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'forever-')); }

test('落盘：去掉内部字段和图片；停止后删除；恢复提示带原话和备忘', () => {
  const dir = tmpDir(); FJ.init(dir);
  const id = 'a1b2c3d4e5f60718';
  const body = { messages: [{ role: 'user', content: PROMPT, images: ['data:image/png;base64,AAAA'] }], custom: true, __req: { secret: 1 }, __emit() {}, jobId: id, images: ['x'] };
  assert.ok(FJ.save(id, { owner: '1', session: { sub: '1', email: 'a@b.c' }, body: FJ.cleanBody(body), startedAt: 1, memo: '第3轮', seq: 7 }));
  const [rec] = FJ.list();
  assert.strictEqual(rec.id, id); assert.strictEqual(rec.seq, 7); assert.strictEqual(rec.memo, '第3轮');
  assert.ok(!('__req' in rec.body) && !('images' in rec.body) && !('jobId' in rec.body));
  assert.ok(!('images' in rec.body.messages[0]));
  FJ.save(id, { memo: '第4轮' });   // 再存只改备忘，其余保留
  assert.strictEqual(FJ.list()[0].memo, '第4轮'); assert.strictEqual(FJ.list()[0].owner, '1');
  const msgs = FJ.withResumeNote(rec.body.messages, '第4轮', 12);
  assert.match(msgs[0].content, /一直赚不能停止/); assert.match(msgs[0].content, /第4轮/);
  assert.ok(FJ.remove(id)); assert.strictEqual(FJ.list().length, 0);
  assert.strictEqual(FJ.save('../../etc/passwd', {}), false);   // 非法 id 不落盘
});

test('手机工具：forever 时断线会等重连，而不是直接报 NO_DEVICE', async () => {
  const bridge = require('../aegnt/phone-bridge');
  const realGet = bridge.getDevices;
  let calls = 0;
  bridge.getDevices = () => { calls++; return calls < 3 ? [] : [{ id: 'd', state: 'running' }]; };
  process.env.PHONE_FOREVER_WAIT_MS = '20000';
  try {
    const tool = require('../aegnt/aegnt-phone-tool');
    // 只验证「等待」这一步：设备 3 次轮询后就绪；之后的 sendCommand 由原有逻辑处理（这里没有真实设备，会失败但不是 NO_DEVICE / DEVICE_WAIT）
    const t0 = Date.now();
    const out = JSON.parse(await tool.run({ action: 'screen' }, { forever: true, developer: true }));
    assert.ok(calls >= 3, '应该轮询到设备出现');
    assert.notStrictEqual(out.code, 'DEVICE_WAIT');
    assert.ok(Date.now() - t0 >= 5000, '应该真的等过');
  } finally { bridge.getDevices = realGet; }
});

test('手机工具：用户已停止时 forever 等待立刻退出', async () => {
  const bridge = require('../aegnt/phone-bridge');
  const realGet = bridge.getDevices;
  bridge.getDevices = () => [];
  try {
    const tool = require('../aegnt/aegnt-phone-tool');
    const out = JSON.parse(await tool.run({ action: 'screen' }, { forever: true, developer: true, shouldStop: () => true }));
    assert.strictEqual(out.code, 'USER_STOP');
  } finally { bridge.getDevices = realGet; }
});
