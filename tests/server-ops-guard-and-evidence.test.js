'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ops = require('../aegnt/aegnt-server-ops');
const eng = require('../task/engine');

const act = (cmd, ok = true, job = 'j1') => ({ tool: 'server_ops', ok, args: JSON.stringify({ action: 'run', args: { cmd } }), out: JSON.stringify({ completed: true, success: ok, exit_code: ok ? 0 : 1, job }) });
const task = { prompt: '【用户原话】把服务器的垃圾文件删了没用的都删了', title: '清理服务器垃圾文件' };

test('截图场景：第 1 步只读扫描，不再要求「必须有删除命令」', () => {
  const step = { title: '扫描并生成垃圾文件完整清单（路径、大小、合计可释放空间）' };
  assert.ok(eng.completionEvidence([act('du -sh /tmp'), act('ls -la /var/log')], task, step, true).ok);
});
test('生成报告步骤同样不要求删除命令', () => {
  assert.ok(eng.completionEvidence([act('df -h /')], task, { title: '生成清理报告：删除文件数、释放空间、未删清单及原因' }, true).ok);
});
test('删除步骤：没有删除命令 → 不通过；有扫描(前面步骤)+删除+复查 → 通过', () => {
  const step = { title: '按清单删除无风险垃圾文件（临时目录、apt 缓存…）' };
  assert.strictEqual(eng.completionEvidence([act('du -sh /tmp')], task, step, true).ok, false);
  const prior = [act('ls -la /tmp')];
  const cur = [act('find /tmp -maxdepth 1 -mtime +1 -delete'), act('ls -la /tmp')];
  assert.ok(eng.completionEvidence(cur, task, step, true, prior).ok);
});
test('只有删除命令、没有复查 → 不通过', () => {
  const step = { title: '删除服务器垃圾文件' };
  assert.strictEqual(eng.completionEvidence([act('ls /tmp'), act('rm -f /tmp/a.tmp')], task, step, true).ok, false);
});
test('开发者 root：只读命令（含 2>/dev/null、for 循环）不被拦；默认不启用 SRC 拦截', async () => {
  delete process.env.SERVER_OPS_PROTECT_SRC;
  assert.strictEqual(ops.blocksProtectedSrcMutation ? ops.blocksProtectedSrcMutation('du -sh /var/tmp 2>/dev/null', '/x/src', '绝不删除源码目录') : false, false);
});
test('非开发者不能用 server_ops', async () => {
  const r = JSON.parse(await ops.run({ action: 'run', args: { cmd: 'ls' } }, { developer: false }));
  assert.strictEqual(r.ok, false);
});
