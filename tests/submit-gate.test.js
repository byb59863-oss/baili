/**
 * 手机任务「提交关卡」测试：点「提交任务」前必须 ①读到任务页底 ②写过全 ✅ 的核对笔记
 * 运行：node --test tests/submit-gate.test.js
 */
'use strict';
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const phone = require('../aegnt/aegnt-phone-tool');
const T = phone._test;

const SUBMIT = [{ action: 'tap', args: { text: '提交任务' } }];
const TASK_TOP = '[1] TextView "任务详情"\n[2] TextView "任务编号 924345408"\n[3] TextView "任务步骤"\n[4] TextView "图文说明"';
const TASK_BOTTOM = '[1] TextView "任务详情"\n[2] TextView "提交截图"\n[3] TextView "最多一张"';
const ALL_OK = '【提交前核对】\n1 下载登录 ✅ 师傅号对\n2 领新人红包 ✅ 明细有记录\n3 第3张 ✅ 已上传\n4 第4张 ✅ 已上传';

describe('提交关卡', () => {
  beforeEach(() => phone._resetGuard());

  it('不在任务详情页时不拦（比如别的应用里的「提交」）', () => {
    T.trackScreen({ screen: '[1] Button "提交"' });
    assert.equal(T.submitGate([{ action: 'tap', args: { text: '提交' } }]), null);
  });

  it('不是提交按钮不拦', () => {
    T.trackScreen({ screen: TASK_TOP });
    assert.equal(T.submitGate([{ action: 'tap', args: { text: '领取任务' } }]), null);
  });

  it('没读到底 + 没核对：拦，并说明两件事', () => {
    T.trackScreen({ screen: TASK_TOP });
    const g = T.submitGate(SUBMIT);
    assert.equal(g.code, 'SUBMIT_BLOCKED');
    assert.match(g.error, /读到底/);
    assert.match(g.error, /提交前核对/);
  });

  it('核对里有 ❌：仍然拦', () => {
    T.trackScreen({ screen: TASK_TOP });
    T.trackScreen({ screen: TASK_BOTTOM });
    const r = T.noteOp({ op: 'add', text: '【提交前核对】\n1 ✅\n2 领新人红包 ❌ 没领' });
    assert.match(r.submit_check, /❌/);
    const g = T.submitGate(SUBMIT);
    assert.equal(g.code, 'SUBMIT_BLOCKED');
    assert.match(g.error, /提交前逐项核对/);
  });

  it('只写「【提交前核对】」没有 ✅：不算通过', () => {
    T.trackScreen({ screen: TASK_TOP });
    T.trackScreen({ screen: TASK_BOTTOM });
    T.noteOp({ op: 'add', text: '【提交前核对】都看过了' });
    assert.equal(T.submitGate(SUBMIT).code, 'SUBMIT_BLOCKED');
  });

  it('读到底 + 全 ✅：放行', () => {
    T.trackScreen({ screen: TASK_TOP });
    T.trackScreen({ screen: TASK_BOTTOM });
    const r = T.noteOp({ op: 'add', text: ALL_OK });
    assert.match(r.submit_check, /通过/);
    assert.equal(T.submitGate(SUBMIT), null);
  });

  it('读屏拿不到底部文字，但在任务页滑了 3 次：算读到底（走 run() 真实入口）', async () => {
    const DEV = { developer: true };
    T.trackScreen({ screen: TASK_TOP });
    T.noteOp({ op: 'add', text: ALL_OK });
    const blocked = JSON.parse(await phone.run({ action: 'tap', args: { text: '提交任务' } }, DEV));
    assert.equal(blocked.code, 'SUBMIT_BLOCKED');
    for (let i = 0; i < 3; i++) await phone.run({ action: 'swipe', args: { dir: 'up' } }, DEV);   // 没连手机会返回 NO_DEVICE，但滑动次数已计入
    assert.equal(T.state().swipesOnTask, 3);
    const after = JSON.parse(await phone.run({ action: 'tap', args: { text: '提交任务' } }, DEV));
    assert.notEqual(after.code, 'SUBMIT_BLOCKED');   // 关卡放行（后面因为没连手机失败是另一回事）
  });

  it('run() 里点提交被拦时，返回 ok:false + SUBMIT_BLOCKED', async () => {
    T.trackScreen({ screen: TASK_TOP });
    const r = JSON.parse(await phone.run({ action: 'batch', actions: [{ action: 'key', args: { name: 'back' } }, { action: 'tap', args: { text: '提交任务' } }] }, { developer: true }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'SUBMIT_BLOCKED');
  });

  it('系统截屏之后，旧的核对作废', async () => {
    T.trackScreen({ screen: TASK_TOP });
    T.noteOp({ op: 'add', text: ALL_OK });
    assert.equal(T.state().submitChecked, true);
    await phone.run({ action: 'key', args: { name: 'take_screenshot' } }, { developer: true });
    assert.equal(T.state().submitChecked, false);
  });

  it('「没读到底」最多拦 2 次（防死锁），但「没核对」不放行', () => {
    T.trackScreen({ screen: TASK_TOP });
    assert.match(T.submitGate(SUBMIT).error, /读到底/);   // 第 1 次
    assert.match(T.submitGate(SUBMIT).error, /读到底/);   // 第 2 次
    const g3 = T.submitGate(SUBMIT);                      // 第 3 次：不再要求读到底，但仍要核对
    assert.doesNotMatch(g3.error, /读到底/);
    assert.match(g3.error, /提交前逐项核对/);
    T.noteOp({ op: 'add', text: ALL_OK });
    assert.equal(T.submitGate(SUBMIT), null);
  });

  it('回到列表再点进另一个任务：关卡重置', () => {
    T.trackScreen({ screen: TASK_TOP });
    T.trackScreen({ screen: TASK_BOTTOM });
    T.noteOp({ op: 'add', text: ALL_OK });
    assert.equal(T.submitGate(SUBMIT), null);
    T.trackScreen({ screen: '[1] TextView "任务大厅"\n[2] ListView id=list_view' });   // 回到大厅
    assert.equal(T.state().inTask, false);
    T.trackScreen({ screen: TASK_TOP });                                            // 点进下一个任务
    assert.equal(T.submitGate(SUBMIT).code, 'SUBMIT_BLOCKED');
  });

  it('真实日志里的绕法：点开示例大图（读不到「任务详情」）后 back + 点提交，仍然要拦', async () => {
    T.trackScreen({ screen: TASK_TOP, pkg: 'com.qiehz' });
    T.trackScreen({ screen: '[1] View id=photo_view [click] (0,55,1080,2258)\n（可读节点很少）', pkg: 'com.qiehz' });
    const r = JSON.parse(await phone.run({ action: 'batch', actions: [{ action: 'key', args: { name: 'back' } }, { action: 'tap', args: { text: '提交任务' } }] }, { developer: true }));
    assert.equal(r.code, 'SUBMIT_BLOCKED');
  });

  it('去别的应用做任务再回来：不重置；在别的应用里点「提交任务」不拦', () => {
    T.trackScreen({ screen: TASK_TOP, pkg: 'com.qiehz' });
    T.trackScreen({ screen: TASK_BOTTOM, pkg: 'com.qiehz' });
    T.noteOp({ op: 'add', text: ALL_OK });
    T.trackScreen({ screen: '[1] Button "提交任务"', pkg: 'cn.zhuanke.zhuankeAPP.one' });   // 在赚客里
    assert.equal(T.submitGate(SUBMIT), null);
    T.trackScreen({ screen: TASK_TOP, pkg: 'com.qiehz' });                                   // 回到任务页
    assert.equal(T.state().taskEndSeen, true);
    assert.equal(T.state().submitChecked, true);
    assert.equal(T.submitGate(SUBMIT), null);
  });

  it('note clear 之后重置', () => {
    T.trackScreen({ screen: TASK_TOP });
    T.trackScreen({ screen: TASK_BOTTOM });
    T.noteOp({ op: 'add', text: ALL_OK });
    T.noteOp({ op: 'clear' });
    assert.equal(T.state().submitChecked, false);
  });
});

describe('提示词与笔记说明', () => {
  it('提示词里有规则 23，note 说明里提到提交前核对', () => {
    assert.match(phone.PHONE_SYSTEM_PROMPT, /提交关卡/);
    assert.match(phone.ACTION_SCHEMAS.note.desc, /提交前核对/);
  });
});
