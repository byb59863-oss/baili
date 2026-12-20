'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const capabilities = require('../aegnt/agent-capabilities');
const task = require('../task/engine');
const devAuth = require('../core/developer-auth');

const def = (name) => ({ type: 'function', function: { name } });

test('开发者能力事实承认 server_ops 可执行删除；普通用户没有 server_ops', () => {
  const dev = capabilities.capabilityFacts([def('server_ops')], {});
  const user = capabilities.capabilityFacts([def('file_library_list')], {});
  assert.match(dev, /具有删除\/高影响能力的工具：server_ops/);
  assert.doesNotMatch(user, /server_ops/);
  assert.match(user, /删除类工具：本轮没有提供/);
});

test('任务提示对开发者明确 root 能力与安全边界', () => {
  const base = { prompt: '把服务器垃圾文件清理掉', ask_before: 0 };
  const step = { idx: 0, title: '扫描并清理服务器垃圾文件' };
  const normal = task.stepPrompt(base, [step], step, [], false, false);
  const dev = task.stepPrompt(base, [step], step, [], false, true);
  assert.doesNotMatch(normal, /root\/sudo shell/);
  assert.match(dev, /开发者 = 服务器 root/);
  assert.match(dev, /server_ops/);
  assert.match(dev, /绝不删除源码目录/);
});

test('任务提示规定 task_files 自动附件，禁止用文件名冒充文件库 ID', () => {
  const p = task.stepPrompt({ prompt: '做一个贪吃蛇给我' }, [], { idx: 0, title: '制作游戏' }, [], false, false);
  assert.match(p, /任务系统自动作为附件卡片/);
  assert.match(p, /禁止把文件名直接填给 file_library_send/);
});


test('开发者身份必须同时匹配服务端登记 UID 和邮箱；缺失 / 伪造 UID 一律拒绝', () => {
  assert.equal(devAuth.isDeveloperSession({ email: 'Owner@Example.com', sub: 'uid-1' }, 'owner@example.com', 'uid-1'), true);
  assert.equal(devAuth.isDeveloperSession({ email: 'owner@example.com', sub: 'uid-2' }, 'owner@example.com', 'uid-1'), false);
  assert.equal(devAuth.isDeveloperSession({ email: 'other@example.com', sub: 'uid-1' }, 'owner@example.com', 'uid-1'), false);
  assert.equal(devAuth.isDeveloperSession({ email: 'owner@example.com', sub: 'uid-1', developer: true }, 'owner@example.com', ''), false);
});


test('所有服务器 / 项目管理工具仅能由服务器验证的开发者身份调用', () => {
  for (const name of capabilities.DEVELOPER_ONLY_TOOLS) {
    assert.equal(capabilities.canInvokeTool(name, true), true, name);
    assert.equal(capabilities.canInvokeTool(name, false), false, name);
    assert.equal(capabilities.canInvokeTool(name, 'true'), false, name);
  }
  assert.equal(capabilities.canInvokeTool('file_library_list', false), true);
  assert.equal(capabilities.canInvokeTool('web_search', false), true);
});
