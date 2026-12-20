'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../public/muse-tasks.js'), 'utf8');
const start = source.indexOf('  // 用户可见日志只显示实际操作');
const end = source.indexOf('  /** 已执行多久', start);
if (start < 0 || end < 0) throw new Error('无法定位任务日志渲染模块');
const body = source.slice(start, end);
function makeRenderer(state) {
  return new Function('ACTIVE', 'S', 'esc', 'clip', 'pad2', 'stepIcon', body + '\nreturn { flow };')(
    ['queued', 'running', 'waiting'], state,
    (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    (v, n) => { const s = String(v || '').replace(/【[^】]*】/g, '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; },
    (n) => (n < 10 ? '0' : '') + n,
    (step) => '<i data-status="' + step.status + '"></i>'
  );
}

test('代码任务日志：使用 OpenHands 官方事件类型展示 Action / Observation / Message', () => {
  const state = { flag: { 'log:task-1:0:0': true } };
  const { flow } = makeRenderer(state);
  const html = flow({
    id: 'task-1', title: '修复代码', prompt: '修复项目代码中的异常', status: 'done',
    steps: [{ idx: 0, status: 'done', actions: [
      { kind: 'openhands', tool: 'openhands_event', eventKind: 'ActionEvent', toolName: 'terminal', event: { kind: 'ActionEvent', id: 'a-1', tool_name: 'terminal', action: { kind: 'TerminalAction', command: 'npm test' } }, ok: undefined },
      { kind: 'openhands', tool: 'openhands_event', eventKind: 'ObservationEvent', toolName: 'terminal', event: { kind: 'ObservationEvent', id: 'o-1', tool_name: 'terminal', observation: { content: 'tests passed', exit_code: 0 } }, ok: true, out: 'tests passed' },
      { kind: 'openhands', tool: 'openhands_event', eventKind: 'MessageEvent', event: { kind: 'MessageEvent', id: 'm-1', message: '任务已完成' } },
      { kind: 'model', tool: '__model', model: 'private-model', log: { result: '模型内部调用' } },
    ] }]
  });
  assert.match(html, /OpenHands · Action · terminal/);
  assert.match(html, /OpenHands · Observation · terminal/);
  assert.match(html, /OpenHands · Message/);
  assert.match(html, /步骤 01 · 执行记录/);
  assert.doesNotMatch(html, /MAIN|SUBAGENT|private-model|模型内部调用/);
  assert.match(html, /npm test/);
  assert.match(html, /tests passed/);
});

test('普通任务日志保留任务步骤，但不再错误标成 SUBAGENT，也不显示原始服务器命令', () => {
  const { flow } = makeRenderer({ flag: {} });
  const html = flow({
    id: 'task-2', title: '开通邮箱 API 权限', prompt: '开通 QQ 邮箱 API 申请权限', status: 'done',
    steps: [{ idx: 0, title: '检查服务器状态', status: 'done', actions: [
      { tool: 'server_ops', args: JSON.stringify({ action: 'run', args: { cmd: 'ps aux | grep -i node' } }), ok: true, out: '{"completed":true,"success":true,"exit_code":0}' },
    ] }]
  });
  assert.match(html, /MAIN/);
  assert.match(html, /服务器操作 · 检查服务进程/);
  assert.match(html, /步骤 01 · 操作记录/);
  assert.doesNotMatch(html, /SUBAGENT|ps aux|grep -i node/);
});
