// [P8] 浏览器截图仓库 + upload source=screenshot 的测试
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { ShotStore } = require('../aegnt/shot-store');

const B = (s) => Buffer.from(s);

describe('ShotStore', () => {
  test('不写 name：优先取最近一张主动截图，其次自动图', () => {
    const st = new ShotStore();
    st.put('u1', { buf: B('auto1'), label: '最终状态', kept: false });
    assert.equal(st.pick('u1').buf.toString(), 'auto1');
    st.put('u1', { buf: B('kept1'), label: 'xhs', kept: true });
    st.put('u1', { buf: B('auto2'), label: '最终状态', kept: false });   // 之后又自动拍了一张，不能把主动截的挤掉
    assert.equal(st.pick('u1').buf.toString(), 'kept1');
  });

  test('按 name（label 包含，不分大小写）取，最新的优先', () => {
    const st = new ShotStore();
    st.put('u1', { buf: B('a'), label: 'XHS-home', kept: true });
    st.put('u1', { buf: B('b'), label: 'other', kept: true });
    st.put('u1', { buf: B('c'), label: 'xhs-home', kept: true });
    assert.equal(st.pick('u1', 'xhs').buf.toString(), 'c');
    assert.equal(st.pick('u1', 'other').buf.toString(), 'b');
    assert.equal(st.pick('u1', '不存在'), null);
  });

  test('账号之间互相隔离', () => {
    const st = new ShotStore();
    st.put('u1', { buf: B('mine'), label: 'x', kept: true });
    assert.equal(st.pick('u2'), null);
  });

  test('主动截图最多留 4 张，最旧的被丢', () => {
    const st = new ShotStore();
    for (let i = 1; i <= 6; i++) st.put('u1', { buf: B('s' + i), label: 'L' + i, kept: true });
    assert.equal(st.pick('u1', 'L1'), null);
    assert.equal(st.pick('u1', 'L2'), null);
    assert.equal(st.pick('u1', 'L3').buf.toString(), 's3');
    assert.equal(st.labels('u1').length, 4);
  });

  test('30 分钟后过期', () => {
    let t = 1000;
    const st = new ShotStore({ now: () => t, ttlMs: 30 * 60000 });
    st.put('u1', { buf: B('x'), label: 'a', kept: true });
    t += 29 * 60000;
    assert.ok(st.pick('u1'));
    t += 2 * 60000;
    assert.equal(st.pick('u1'), null);
  });

  test('空数据 / 过大数据拒收', () => {
    const st = new ShotStore();
    assert.equal(st.put('u1', { buf: Buffer.alloc(0) }), false);
    assert.equal(st.put('u1', { buf: Buffer.alloc(9 * 1024 * 1024) }), false);
    assert.equal(st.put('u1', null), false);
  });
});

describe('browser upload source=screenshot', () => {
  const br = require('../aegnt/aegnt-browser');
  const { SEND_ALS } = br._send;
  const noWait = async () => {};
  // 假页面：screenshot 返回固定字节；$ 返回一个 file input，uploadFile 时把文件内容读出来留证
  function fakePage(pngBytes) {
    const seen = { files: [] };
    const handle = {
      evaluate: async () => true,
      uploadFile: async (p) => { seen.files.push({ path: p, bytes: fs.readFileSync(p) }); },
    };
    return {
      seen,
      screenshot: async () => pngBytes,
      $: async () => handle,
      evaluate: async () => [],
      click: async () => {},
    };
  }

  test('先 screenshot（带 label）再 upload，文件内容就是那张图，不需要 IMG_RESOLVER', async () => {
    const bytes = Buffer.from('FAKE-JPEG-BYTES-1234567890');
    const page = fakePage(bytes);
    await SEND_ALS.run({ owner: 'tester-A' }, async () => {
      await br._takeShot(page, true, 'xhs-home', true);
      const msg = await br._doAction(page, { type: 'upload', source: 'screenshot', name: 'xhs-home', selector: 'input[type=file]' }, [], [], noWait, false);
      assert.match(String(msg), /已上传/);
      assert.match(String(msg), /来源 screenshot/);
    });
    assert.equal(page.seen.files.length, 1);
    assert.deepEqual(page.seen.files[0].bytes, bytes);
    assert.match(page.seen.files[0].path, /\.jpg$/);
  });

  test('之后又自动拍了别的页面，不写 name 仍然取主动截的那张', async () => {
    const first = Buffer.from('HOME-PAGE-SHOT');
    const page1 = fakePage(first);
    const page2 = fakePage(Buffer.from('AI-CHAT-PAGE-AUTO'));
    await SEND_ALS.run({ owner: 'tester-B' }, async () => {
      await br._takeShot(page1, true, '步骤1', true);
      await br._takeShot(page2, false, '最终状态', false);
      await br._doAction(page2, { type: 'upload', source: 'screenshot', selector: 'input[type=file]' }, [], [], noWait, false);
    });
    assert.deepEqual(page2.seen.files[0].bytes, first);
  });

  test('没有截图时报错，并告诉模型怎么办、不许编网址', async () => {
    const page = fakePage(Buffer.from('x'));
    await SEND_ALS.run({ owner: 'tester-C' }, async () => {
      await assert.rejects(
        () => br._doAction(page, { type: 'upload', source: 'screenshot', selector: 'input[type=file]' }, [], [], noWait, false),
        (e) => /没有可用的浏览器截图/.test(e.message) && /screenshot/.test(e.message) && /不要编造图片网址/.test(e.message)
      );
    });
  });

  test('别的账号拿不到我的截图', async () => {
    const page = fakePage(Buffer.from('SECRET-SHOT'));
    await SEND_ALS.run({ owner: 'tester-D1' }, async () => { await br._takeShot(page, false, 'mine', true); });
    await SEND_ALS.run({ owner: 'tester-D2' }, async () => {
      await assert.rejects(() => br._doAction(page, { type: 'upload', source: 'screenshot', name: 'mine', selector: 'input[type=file]' }, [], [], noWait, false), /没有可用的浏览器截图/);
    });
  });

  test('其他 source 仍然走原来的 IMG_RESOLVER 路径（没开放时报原错误）', async () => {
    const page = fakePage(Buffer.from('x'));
    await SEND_ALS.run({ owner: 'tester-E' }, async () => {
      await assert.rejects(() => br._doAction(page, { type: 'upload', source: 'generated', selector: 'input[type=file]' }, [], [], noWait, false), /服务器没有开放上传文件功能|没有找到可上传的文件/);
    });
  });
});
