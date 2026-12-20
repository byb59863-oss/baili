'use strict';
// phone_control 工具层测试：用假的 phone-bridge，不需要真机
const test = require('node:test');
const assert = require('node:assert');
const bridge = require('../aegnt/phone-bridge');
const tool = require('../aegnt/aegnt-phone-tool');

const DEV = { developer: true };
let sent;
function mock(handler) {
  sent = [];
  bridge.getDevices = () => [{ id: 'd1', state: 'running' }];
  bridge.getDevice = () => ({ id: 'd1', state: 'running' });
  bridge.sendCommand = async (action, args, o) => { sent.push({ action, args, o }); return handler(action, args, o); };
}
const parse = (s) => JSON.parse(s);

test('非开发者不能用', async () => {
  const r = parse(await tool.run({ action: 'screen' }, {}));
  assert.strictEqual(r.code, 'FORBIDDEN');
});

test('tap 没有 text / node / 坐标 → BAD_ARGS，不下发', async () => {
  mock(() => ({}));
  const r = parse(await tool.run({ action: 'tap', args: {} }, DEV));
  assert.strictEqual(r.code, 'BAD_ARGS');
  assert.strictEqual(sent.length, 0);
});

test('tap 按文字：下发并按 text 查找的等待时间放宽超时', async () => {
  mock(() => ({ via: 'text', screen: 'x' }));
  await tool.run({ action: 'tap', args: { text: '发送', scroll: 'up' } }, DEV);
  assert.strictEqual(sent[0].action, 'tap');
  assert.ok(sent[0].o.timeout >= 10000 + 2000 + 15000);
});

test('batch：平铺参数 / args 是 JSON 字符串 / actions 在顶层，都规整成 {action,args}', async () => {
  mock(() => ({ done: 3, total: 3, screen: 's' }));
  const r = parse(await tool.run({
    actions: [
      { action: 'open_app', name: '微信' },
      { action: 'tap', args: '{"text":"搜索"}' },
      { action: 'input_text', args: { text: '张三' } },
    ],
  }, DEV));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].action, 'batch');
  assert.deepStrictEqual(sent[0].args.actions, [
    { action: 'open_app', args: { name: '微信' } },
    { action: 'tap', args: { text: '搜索' } },
    { action: 'input_text', args: { text: '张三' } },
  ]);
  assert.ok(sent[0].o.timeout > 15000);
});

test('batch：第 2 步起用 node 被提前拦截，不下发', async () => {
  mock(() => ({}));
  const r = parse(await tool.run({ action: 'batch', actions: [
    { action: 'tap', args: { node: 1 } },
    { action: 'tap', args: { node: 2 } },
  ] }, DEV));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'BAD_ARGS');
  assert.match(r.error, /第 2 步/);
  assert.strictEqual(sent.length, 0);
});

test('batch：第 1 步可以用 node', async () => {
  mock(() => ({ done: 2, total: 2 }));
  const r = parse(await tool.run({ action: 'batch', actions: [
    { action: 'tap', args: { node: 3 } },
    { action: 'tap', args: { text: '确定' } },
  ] }, DEV));
  assert.strictEqual(r.ok, true);
});

test('batch：超过上限 / 嵌套 / 空 / 未知动作 都被拒绝', async () => {
  mock(() => ({}));
  const many = Array.from({ length: tool.MAX_BATCH + 1 }, () => ({ action: 'key', args: { name: 'back' } }));
  assert.match(parse(await tool.run({ action: 'batch', actions: many }, DEV)).error, /最多/);
  assert.match(parse(await tool.run({ action: 'batch', actions: [{ action: 'batch', args: {} }] }, DEV)).error, /嵌套/);
  assert.strictEqual(parse(await tool.run({ action: 'batch', actions: [] }, DEV)).code, 'BAD_ARGS');
  assert.strictEqual(parse(await tool.run({ action: 'batch', actions: [{ action: 'fly' }] }, DEV)).code, 'UNKNOWN_ACTION');
  assert.strictEqual(sent.length, 0);
});

test('失败时保留手机返回的屏幕和已完成步骤，模型不用再单独读屏', async () => {
  mock(() => {
    const e = new Error('第 2 步 tap 失败：屏幕上找不到「发送」');
    e.code = 'NO_MATCH';
    e.data = { steps: [{ i: 1, action: 'open_app', ok: true }], done: 1, total: 2, screen: '[1] Button "取消" [click]' };
    throw e;
  });
  const r = parse(await tool.run({ action: 'batch', actions: [
    { action: 'open_app', args: { name: '微信' } }, { action: 'tap', args: { text: '发送' } },
  ] }, DEV));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NO_MATCH');
  assert.strictEqual(r.data.done, 1);
  assert.match(r.data.screen, /取消/);
});

test('屏幕文本不再被截到 8000：12000 以内原样返回，超过才截', async () => {
  mock(() => ({ screen: 'a'.repeat(11000) }));
  assert.strictEqual(parse(await tool.run({ action: 'screen' }, DEV)).data.screen.length, 11000);
  mock(() => ({ screen: 'a'.repeat(13000) }));
  assert.match(parse(await tool.run({ action: 'screen' }, DEV)).data.screen, /已截断，共 13000/);
});

test('工具定义：带 batch / actions；长手册不放描述里，第一次调用时附在返回里', () => {
  const d = tool.getFunctionDef().function;
  assert.ok(d.parameters.properties.action.enum.includes('batch'));
  assert.strictEqual(d.parameters.properties.actions.type, 'array');
  assert.ok(d.parameters.properties.actions.items.properties.action.enum.every((x) => x !== 'batch'));
  assert.match(d.description, /batch/);
  assert.ok(d.description.length < 1000, '描述应保持简短，手册靠 attachManual 首次调用时给');
  const st = {};
  const r1 = JSON.parse(tool.attachManual('{"ok":true}', st));
  assert.match(r1.manual, /text/);
  assert.match(r1.manual, /batch/);
  assert.strictEqual(JSON.parse(tool.attachManual('{"ok":true}', st)).manual, undefined);
  let r30; for (let i = 3; i <= 30; i++) r30 = JSON.parse(tool.attachManual('{"ok":true}', st));
  assert.ok(r30.manual, '每 30 次再附一遍');
});

// ---------- screenshot / 看图 ----------
test('screenshot：截图不进给模型的文本，交给 onShot；超时放宽', async () => {
  mock(() => ({ pkg: 'com.x', screen: 's', size: '1080x2340', shot: 'QUJD', shot_w: 720, shot_h: 1560, shot_ms: 300 }));
  let got = null;
  const r = parse(await tool.run({ action: 'screenshot' }, { developer: true, canSee: true, onShot: (url, meta) => { got = { url, meta }; } }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.shot, undefined);
  assert.ok(/已附在下一条消息/.test(r.data.shot_note));
  assert.strictEqual(got.url, 'data:image/jpeg;base64,QUJD');
  assert.strictEqual(got.meta.w, 720);
  assert.ok(sent[0].o.timeout >= 25000);
});

test('screenshot：模型看不了图 → 不调用 onShot，只留说明', async () => {
  mock(() => ({ screen: 's', shot: 'QUJD', shot_w: 720, shot_h: 1560 }));
  let called = false;
  const r = parse(await tool.run({ action: 'screenshot' }, { developer: true, canSee: false, onShot: () => { called = true; } }));
  assert.strictEqual(called, false);
  assert.strictEqual(r.data.shot, undefined);
  assert.ok(/看不了图/.test(r.data.shot_note));
});

test('shot:true 跟着动作下发（args 里 / 顶层 / batch），并放宽超时', async () => {
  mock(() => ({ screen: 's' }));
  await tool.run({ action: 'tap', args: { text: '发送', shot: true } }, DEV);
  assert.strictEqual(sent[0].args.shot, true);
  assert.ok(sent[0].o.timeout >= 10000 + 2000 + 15000);
  await tool.run({ action: 'key', args: { name: 'back' }, shot: true }, DEV);
  assert.strictEqual(sent[1].args.shot, true);
  await tool.run({ action: 'batch', shot: true, actions: [{ action: 'key', args: { name: 'back' } }] }, DEV);
  assert.strictEqual(sent[2].args.shot, true);
  assert.strictEqual(sent[2].args.actions.length, 1);
});

test('失败时手机带回的截图也会被取走（不把 base64 塞进模型文本）', async () => {
  mock(() => { const e = new Error('NO_MATCH'); e.code = 'NO_MATCH'; e.data = { screen: 's', shot: 'QUJD', shot_w: 720, shot_h: 1560 }; throw e; });
  let url = '';
  const r = parse(await tool.run({ action: 'tap', args: { text: 'zzz', shot: true } }, { developer: true, canSee: true, onShot: (u) => { url = u; } }));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.data.shot, undefined);
  assert.ok(url.startsWith('data:image/jpeg;base64,'));
});

test('screenshot 带 send:true：图放进聊天（模型看不了图也一样），并告诉模型已发出', async () => {
  mock(() => ({ screen: 's', shot: 'QUJD', shot_w: 720, shot_h: 1560 }));
  let sentUrl = '';
  const r = parse(await tool.run({ action: 'screenshot', args: { send: true } }, { developer: true, canSee: false, onUserShot: (u) => { sentUrl = u; } }));
  assert.strictEqual(r.ok, true);
  assert.ok(sentUrl.startsWith('data:image/jpeg;base64,'));
  assert.strictEqual(r.data.sent_to_user, true);
  assert.strictEqual(sent[sent.length - 1].args.send, undefined);   // send 只在服务器用，不下发手机
});

test('没写 send 的 screenshot 不会发给用户', async () => {
  mock(() => ({ screen: 's', shot: 'QUJD' }));
  let called = false;
  const r = parse(await tool.run({ action: 'screenshot', args: {} }, { developer: true, canSee: true, onShot: () => {}, onUserShot: () => { called = true; } }));
  assert.strictEqual(called, false);
  assert.strictEqual(r.data.sent_to_user, undefined);
});

test('rel 坐标写成 0~1 小数：自动 ×1000 再下发（不会点到左上角）', async () => {
  mock(() => ({}));
  const r = parse(await tool.run({ action: 'tap', args: { x: 0.5, y: 0.055, rel: true } }, DEV));
  assert.strictEqual(sent[sent.length - 1].args.x, 500);
  assert.strictEqual(sent[sent.length - 1].args.y, 55);
  assert.ok(r.rel_fixed);
  await tool.run({ action: 'tap', args: { x: 500, y: 300, rel: true } }, DEV);   // 正常整数不动
  assert.strictEqual(sent[sent.length - 1].args.x, 500);
});

test('note：记下来之后每次返回都带 task_notes，clear 后消失', async () => {
  tool._resetGuard();
  mock(() => ({ screen: 'ok' }));
  const n = parse(await tool.run({ action: 'note', args: { text: '任务979794402 共4步' } }, DEV));
  assert.strictEqual(n.ok, true);
  const r = parse(await tool.run({ action: 'screen' }, DEV));
  assert.ok(String(r.task_notes).includes('979794402'));
  await tool.run({ action: 'note', args: { op: 'clear' } }, DEV);
  const r2 = parse(await tool.run({ action: 'screen' }, DEV));
  assert.strictEqual(r2.task_notes, undefined);
});

test('任务详情页还没「看图」就 open_app：拦一次；看过 2 次图或再试一次放行', async () => {
  tool._resetGuard();
  const page = '[1] TextView "任务编号 979794402"\n[2] TextView "任务步骤"\n[3] TextView "图文说明"';
  mock(() => ({ screen: page }));
  await tool.run({ action: 'screen' }, DEV);
  const r1 = parse(await tool.run({ action: 'open_app', args: { name: '微信' } }, DEV));
  assert.strictEqual(r1.code, 'NEED_EXAMPLES');
  mock(() => ({ screen: 'wx' }));
  const r2 = parse(await tool.run({ action: 'open_app', args: { name: '微信' } }, DEV));   // 第二次放行
  assert.strictEqual(r2.ok, true);
  // 看过两次图 → 第一次就放行
  tool._resetGuard();
  mock(() => ({ screen: page, shot: 'QUJD' }));
  await tool.run({ action: 'screenshot' }, { developer: true, canSee: true, onShot: () => {} });
  await tool.run({ action: 'screenshot' }, { developer: true, canSee: true, onShot: () => {} });
  mock(() => ({ screen: 'wx' }));
  const r3 = parse(await tool.run({ action: 'open_app', args: { name: '微信' } }, DEV));
  assert.strictEqual(r3.ok, true);
});

test('rel 坐标的 tap / swipe 能通过校验并原样下发', async () => {
  mock(() => ({}));
  await tool.run({ action: 'tap', args: { x: 500, y: 300, rel: true } }, DEV);
  assert.strictEqual(sent[0].args.rel, true);
  await tool.run({ action: 'swipe', args: { x1: 500, y1: 800, x2: 500, y2: 200, rel: true } }, DEV);
  assert.strictEqual(sent[1].args.rel, true);
});

// ---------- 护栏 / 手机号占位符 / 短信 ----------
test('input_text 里的 {{PHONE}} 在服务器替换成真实号码', async () => {
  process.env.AEGNT_PHONE = '10000000000';
  tool._resetGuard();
  mock(() => ({ screen: 'ok' }));
  await tool.run({ action: 'input_text', args: { text: '{{PHONE}}' } }, DEV);
  assert.strictEqual(sent[0].args.text, '10000000000');
  delete process.env.AEGNT_PHONE;
});

test('人机验证页：点击被拦（ABANDON），返回 / 读屏放行', async () => {
  tool._resetGuard();
  mock(() => ({ screen: '请完成安全验证 向右滑动完成拼图' }));
  const r1 = parse(await tool.run({ action: 'screen' }, DEV));
  assert.ok(r1.abandon_note);
  const r2 = parse(await tool.run({ action: 'tap', args: { text: '确定' } }, DEV));
  assert.strictEqual(r2.code, 'ABANDON');
  const before = sent.length;
  mock(() => ({ screen: '首页' }));
  const r3 = parse(await tool.run({ action: 'key', args: { name: 'back' } }, DEV));
  assert.strictEqual(r3.ok, true);
  const r4 = parse(await tool.run({ action: 'tap', args: { text: '确定' } }, DEV));
  assert.strictEqual(r4.ok, true);
});

test('支付 / 身份证页同样拦截', async () => {
  for (const scr of ['请输入支付密码', '请完成实名认证 人脸识别']) {
    tool._resetGuard();
    mock(() => ({ screen: scr }));
    await tool.run({ action: 'screen' }, DEV);
    const r = parse(await tool.run({ action: 'input_text', args: { text: '1' } }, DEV));
    assert.strictEqual(r.code, 'ABANDON');
  }
});

test('卸载默认被拦，不下发', async () => {
  tool._resetGuard();
  mock(() => ({ screen: '某应用 详情' }));
  const r = parse(await tool.run({ action: 'tap', args: { text: '卸载' } }, DEV));
  assert.strictEqual(r.code, 'UNINSTALL_BLOCKED');
  assert.strictEqual(sent.length, 0);
});

test('sms_code 收不到短信 → 失败返回，不下发手机', async () => {
  tool._resetGuard();
  mock(() => ({}));
  const r = parse(await tool.run({ action: 'sms_code', args: { wait_sec: 5 } }, DEV));
  assert.ok(r.ok === false);
  assert.ok(['NO_SMS', 'NO_SMS_RECEIVED'].includes(r.code));
  assert.strictEqual(sent.length, 0);
});
