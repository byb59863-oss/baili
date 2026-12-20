'use strict';
/* 下载完成自动发主聊天：结果→卡片消息的纯函数测试（2026-12-18「下载好了为什么不发给我」） */
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../chat/download-deliver');

test('视频下好：带可播放卡片，优先文件库地址', () => {
  const r = D.replyOf({ state: 'done', job_id: 'abc123abc123', title: '本小姐才是你在废墟中', file: 'x.mp4', resolution: '1080p', size: '1.8 MB', size_bytes: 1862536, library_id: 'a'.repeat(24) });
  assert.match(r.text, /下好了/);
  assert.equal(r.atts.length, 1);
  assert.equal(r.atts[0].kind, 'video');
  assert.equal(r.atts[0].url, '/api/wenjian/file?id=' + 'a'.repeat(24) + '&orig=video');
});

test('没存进文件库时用下载任务播放地址兜底', () => {
  const r = D.replyOf({ state: 'done', job_id: 'abc123abc123', file: 'v.mp4' });
  assert.equal(r.atts[0].url, '/api/video/play/abc123abc123');
});

test('图文下好：每张图一张卡', () => {
  const r = D.replyOf({ state: 'done', kind: 'images', title: '图文', play_paths: ['/api/video/file/j/1.jpg', '/api/video/file/j/2.jpg'] });
  assert.equal(r.atts.length, 2);
  assert.equal(r.atts[0].kind, 'image');
});

test('失败也要发消息说明原因；下载中不发', () => {
  const f = D.replyOf({ state: 'failed', error: '站点拒绝了请求' });
  assert.match(f.text, /没下下来/);
  assert.equal(f.atts.length, 0);
  assert.equal(D.replyOf({ state: 'running' }), null);
  assert.equal(D.mainMessage({ state: 'running', job_id: 'x' }), null);
});

test('主聊天消息带 mid 去重键', () => {
  const m = D.mainMessage({ state: 'done', job_id: 'job42', file: 'v.mp4' }, 123);
  assert.equal(m.mid, 'dl-job42');
  assert.equal(m.role, 'assistant');
  assert.equal(m.t, 123);
  assert.equal(m.atts[0].kind, 'video');
});
