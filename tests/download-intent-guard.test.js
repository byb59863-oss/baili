'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../core/download-intent');

test('用户要求下载电子书/安装包给自己时，拒绝 shell curl/wget 与 sleep 轮询', () => {
  const prompt = '【任务】下载傲慢与偏见电子书给我\n【当前步骤】找到 EPUB 并发送';
  assert.equal(D.isUserFacingDownloadTask(prompt), true);
  assert.equal(D.shouldBlockServerShellDownload(prompt, { action: 'run', args: { cmd: 'curl -L https://example.org/book.epub -o book.epub' } }), true);
  assert.equal(D.shouldBlockServerShellDownload(prompt, { action: 'run', args: { cmd: 'sleep 240; ls /tmp' } }), true);
});

test('开发部署/服务器维护不被普通文件下载规则误伤', () => {
  const prompt = '【任务】在服务器部署服务并安装项目依赖';
  assert.equal(D.isUserFacingDownloadTask(prompt), false);
  assert.equal(D.shouldBlockServerShellDownload(prompt, { action: 'run', args: { cmd: 'curl -L https://nodejs.org/dist/index.json' } }), false);
});

test('非 shell 动作与无关 shell 命令不拦截', () => {
  const prompt = '【任务】下载 Telegram APK 给我';
  assert.equal(D.shouldBlockServerShellDownload(prompt, { action: 'status', job_id: 'abc' }), false);
  assert.equal(D.shouldBlockServerShellDownload(prompt, { action: 'run', args: { cmd: 'df -h && id -u' } }), false);
});


test('电子书下载有更短的总时限，避免一个小 EPUB 等待十分钟', () => {
  const P = require('../core/download-policy');
  assert.equal(P.totalTimeoutForName('Pride_and_Prejudice.epub'), 180000);
  assert.equal(P.totalTimeoutForName('book.mobi'), 180000);
  assert.equal(P.totalTimeoutForName('manual.pdf'), 300000);
  assert.equal(P.totalTimeoutForName('telegram.apk'), 600000);
});
