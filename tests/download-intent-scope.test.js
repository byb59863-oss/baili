'use strict';
/* 「这是不是下载任务」只看用户这次的要求，不看任务说明里附带的【对话原文】（之前聊过的 zip / 清理服务器等不能把别的任务误判成下载任务） */
const test = require('node:test'); const assert = require('node:assert/strict');
const D = require('../core/download-intent');
const CONV = '\n\n【对话原文】\n助手：已把 baili_v110_full_fixed (1).zip 挪到 /tmp\n用户：使用muse做一个视频给我';
test('生成视频任务：对话原文里提过 zip，也不算下载任务，server_ops 的 curl 不被拦', () => {
  const p = '【用户原话】使用muse做一个视频给我\n用 Muse 生成一段短视频并发送给用户' + CONV;
  assert.equal(D.isUserFacingDownloadTask(p), false);
  assert.equal(D.shouldBlockServerShellDownload(p, { action: 'run', args: { cmd: 'curl -s https://baili.bond/' } }), false);
});
test('真正的下载任务仍然判定为下载任务', () => {
  assert.equal(D.isUserFacingDownloadTask('【用户原话】帮我下载一个 pdf 电子书' + CONV), true);
});
