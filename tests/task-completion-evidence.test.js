'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { serverCleanupEvidence, completionEvidence, stepPrompt } = require('../task/engine');

function ops(action, cmd, result, ok = true) {
  return {
    tool: 'server_ops',
    args: JSON.stringify({ action, args: action === 'run' ? { cmd } : {} }),
    ok,
    log: { result: JSON.stringify(result) },
  };
}
const finished = { ok: true, completed: true, success: true, exit_code: 0, state: 'succeeded' };

test('服务器清理必须有成功的删除前扫描、删除命令和删除后复查', () => {
  const actions = [
    ops('run', "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name '*.zip' -printf '%p %s\\n'", finished),
    ops('run', "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name 'backup-old-*.zip' -delete", finished),
    ops('run', "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name '*.zip' -printf '%p %s\\n'", finished),
  ];
  assert.deepEqual(serverCleanupEvidence(actions), { ok: true, reason: '' });
});

test('服务器清理验收不再强制固定 server_ops 命令模式', () => {
  const r = completionEvidence([], { prompt: '清理服务器垃圾文件' }, { title: '清理服务器垃圾文件' }, true);
  assert.equal(r.ok, true);
});

test('删除命令失败、缺少前置扫描或缺少删除后复查都不能通过', () => {
  const scan = ops('run', 'df -h && find /tmp -type f -mtime +7 -print', finished);
  const badDelete = ops('run', 'find /tmp -type f -mtime +7 -delete', { ok: false, completed: true, success: false, exit_code: 1 }, false);
  const deleteOk = ops('run', 'find /tmp -type f -mtime +7 -delete', finished);
  assert.equal(serverCleanupEvidence([scan, badDelete, scan]).ok, false);
  assert.equal(serverCleanupEvidence([deleteOk, scan]).ok, false); // 没有删除前扫描
  assert.equal(serverCleanupEvidence([scan, deleteOk]).ok, false); // 没有删除后复查
});

test('任务提示允许用户明确授权删除多余 ZIP，但硬性保护 SRC/src 目录', () => {
  const task = { prompt: '删除多余项目备份 ZIP，不要动 SRC 目录' };
  const step = { idx: 0, title: '清理多余备份压缩包' };
  const p = stepPrompt(task, [step], step, [], false, true);
  assert.match(p, /用户明确点名要求清理/);
  assert.match(p, /绝不删除源码目录/);
  assert.match(p, /SRC/);
  assert.match(p, /最后用另一条独立只读命令复查/);
});
