'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const PF = require('../task/preflight');

const mk = (have) => PF.create({ countKind: async (owner, kind) => (have[kind] || 0) });

test('文件库里没有视频：挑视频发给我 → 拦下并说明', async () => {
  const r = await mk({}).check('从文件库随机挑一个视频文件，以原文件形式直接发给用户', { developer: false, owner: 'u1' });
  assert.equal(r && r.code, 'empty-library');
  assert.match(r.say, /没有视频/);
});

test('文件库里有视频：放行', async () => {
  assert.equal(await mk({ video: 3 }).check('文件库随机发一个视频给我', { owner: 'u1' }), null);
});

test('只说发视频、没说文件库：不拦（可能是网上的 / 刚生成的）', async () => {
  assert.equal(await mk({}).check('发一个猫的视频给我', { owner: 'u1' }), null);
});

test('生成 / 下载 / 转码类：不拦，哪怕库里没有', async () => {
  const pf = mk({});
  assert.equal(await pf.check('生成一个视频保存到文件库发给我', { owner: 'u1' }), null);
  assert.equal(await pf.check('把文件库里的视频转成mp4再发给我', { owner: 'u1' }), null);
});

test('定时任务：到点时库里可能已经有了，不拦', async () => {
  assert.equal(await mk({}).check('每天从文件库挑一张图片发给我', { owner: 'u1', schedule: true }), null);
});

test('多种类型：只要有一种有就放行', async () => {
  assert.equal(await mk({ image: 2 }).check('从文件库挑一个图片或视频发给我', { owner: 'u1' }), null);
});

test('计数出错：放行（宁可放过不误拦）', async () => {
  const pf = PF.create({ countKind: async () => { throw new Error('db down'); } });
  assert.equal(await pf.check('文件库随机发一个视频给我', { owner: 'u1' }), null);
});

test('非开发者要 root / 服务器操作：拦下；开发者放行', async () => {
  const pf = mk({});
  for (const t of ['用root权限重启nginx', '帮我ssh上服务器看一下磁盘', '修改server.js里的端口', '重启一下服务器']) {
    const r = await pf.check(t, { developer: false, owner: 'u1' });
    assert.equal(r && r.code, 'no-permission', t);
    assert.equal(await pf.check(t, { developer: true, owner: 'u1' }), null, t);
  }
});

test('普通任务不误拦', async () => {
  const pf = mk({});
  for (const t of ['帮我搜一下今天的天气', '生成一张写实汉服美人像', '把这个网页部署到我的站点', '总结一下这篇文章']) {
    assert.equal(await pf.check(t, { developer: false, owner: 'u1' }), null, t);
  }
});
