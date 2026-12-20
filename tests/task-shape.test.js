'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyTask, countActions, requestText, relevantPolicies } = require('../task/task-shape');

test('单一、短、无依赖目标跳过额外规划调用', () => {
  for (const task of [
    '解释一下 TCP 和 UDP 的区别',
    '检查服务器当前负载',
    '请帮我下载 Windows 安装包',
    '清理服务器上的旧缓存',
    '总结这段文字',
  ]) {
    assert.equal(classifyTask(task).direct, true, task);
  }
});

test('存在多动作、依赖、条件或歧义时保留模型规划', () => {
  for (const task of [
    '制作网页，然后部署上线',
    '搜索资料并整理成报告',
    '把图片做成短视频并发给我',
    '先检查服务器，再清理旧缓存',
    '如果登录失败就换一个入口继续',
    '每天检查一次服务状态',
    '第一步搜索资料\n第二步整理报告',
    '【附件：report.pdf】文件内容',
    { prompt: '检查状态', type: 'goal', goal: '持续达到目标' },
    { prompt: '检查状态', type: 'schedule' },
    '请' + '详细'.repeat(100) + '解释这个问题',
    '制作一个网页',
    '做一个小游戏',
    '写一个 Python 脚本',
    '生成一个项目报告',
  ]) {
    assert.equal(classifyTask(task).direct, false, JSON.stringify(task));
  }
});

test('上下文历史不会污染当前任务结构判断', () => {
  const p = '解释一下 TCP 和 UDP 的区别【对话背景：之前先搜索，再制作网页】';
  assert.equal(requestText(p), '解释一下 TCP 和 UDP 的区别');
  assert.equal(classifyTask(p).direct, true);
});

test('相关提示词按任务内容开启，不相关任务不背负浏览器 / 下载 / 服务器指令', () => {
  const none = relevantPolicies('解释 TCP 是什么', '', false);
  assert.deepEqual(none, { browser: false, fileDelivery: false, artifact: false, existingPage: false, serverOps: false, serverCleanup: false });
  const browser = relevantPolicies('在微信给客户发送消息', '', false);
  assert.equal(browser.browser, true);
  const file = relevantPolicies('下载电子书并发给我', '', false);
  assert.equal(file.fileDelivery, true);
  const cleanup = relevantPolicies('清理服务器项目文件和垃圾备份', '', true);
  assert.equal(cleanup.fileDelivery, false, '提到项目文件不代表要下载或交付文件');
  assert.equal(cleanup.serverOps, true);
  assert.equal(cleanup.serverCleanup, true);
  const dev = relevantPolicies('清理服务器上的旧缓存', '', true);
  assert.equal(dev.serverOps, true);
  assert.equal(dev.serverCleanup, true);
});

test('安装包类型不被误判为第二个动作', () => {
  assert.equal(countActions('下载 Windows 安装包'), 1);
});
