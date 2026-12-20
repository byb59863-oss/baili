'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ops = require('../aegnt/aegnt-server-ops');

test('普通账号不能通过 server_ops 执行命令', async () => {
  const r = JSON.parse(await ops.run({ action: 'run', args: { cmd: 'touch /tmp/baili-should-not-exist' } }, { developer: false }));
  assert.equal(r.ok, false);
  assert.match(r.error, /开发者账号/);
});


test('sudo 探测必须确认实际 EUID 为 0，不能把任意 sudo 成功误判为 root', () => {
  let seen = null;
  const fake = (bin, args) => { seen = { bin, args }; return { status: 0 }; };
  assert.equal(ops.probeRootSudo(fake, false), true);
  assert.equal(seen.bin, 'sudo');
  assert.match(seen.args.join(' '), /id -u/);
  const nonRoot = () => ({ status: 1 });
  assert.equal(ops.probeRootSudo(nonRoot, false), false);
  assert.equal(ops.probeRootSudo(() => { throw new Error('missing sudo'); }, false), false);
});

test('root 执行器在非 root 服务进程下必须显式走 sudo -n', () => {
  const spec = ops.spawnSpec('id -u');
  if (ops.IS_ROOT) {
    assert.equal(spec.command, 'bash');
    assert.equal(spec.args[0], '-lc');
  } else {
    assert.equal(spec.command, 'sudo');
    assert.deepEqual(spec.args.slice(0, 3), ['-n', 'bash', '-lc']);
  }
});

test('开发者权限必须是严格布尔值，不能用字符串伪造', async () => {
  const r = JSON.parse(await ops.run({ action: 'run', args: { cmd: 'touch /tmp/baili-should-not-exist-2' } }, { developer: 'true' }));
  assert.equal(r.ok, false);
  assert.match(r.error, /开发者账号/);
});

test('完成命令必须返回真实退出码，非零退出不能算成功', async () => {
  const r = JSON.parse(await ops.run({ action: 'run', args: { cmd: 'printf root-check; exit 7', timeout_sec: 5 } }, { developer: true, actor: 'test-dev' }));
  assert.equal(r.completed, true);
  assert.equal(r.success, false);
  assert.equal(r.exit_code, 7);
  assert.match(r.output, /root-check/);
});

test('后台命令先标记进行中，必须轮询到明确成功才算完成', async () => {
  const first = JSON.parse(await ops.run({ action: 'run', args: { cmd: 'sleep 2; echo async-done', timeout_sec: 1 } }, { developer: true, actor: 'test-dev' }));
  assert.equal(first.accepted, true);
  assert.equal(first.completed, false);
  assert.equal(first.success, null);
  assert.equal(first.running, true);
  let last = first;
  for (let i = 0; i < 20 && !last.completed; i++) {
    await new Promise((r) => setTimeout(r, 250));
    last = JSON.parse(await ops.run({ action: 'job', args: { id: first.job, tail: 10 } }, { developer: true, actor: 'test-dev' }));
  }
  assert.equal(last.completed, true);
  assert.equal(last.success, true);
  assert.equal(last.exit_code, 0);
  assert.match(last.output, /async-done/);
});

test('（开启 SERVER_OPS_PROTECT_SRC=1 后）用户明确保护 SRC 时，运维层拦截写入源码目录和会递归进入源码的命令', () => {
  process.env.SERVER_OPS_PROTECT_SRC = '1';   // 开发者 root 默认不设限；这道拦截现在是可选项
  try { return body(); } finally { delete process.env.SERVER_OPS_PROTECT_SRC; }
  function body() {
  const protect = '清理多余项目备份 ZIP，但不要动 SRC 目录';
  const src = ops.SRC_DIR;
  const project = require('node:path').dirname(src);
  assert.equal(ops.blocksProtectedSrcMutation('rm -rf ' + src, project, protect), true);
  assert.equal(ops.blocksProtectedSrcMutation('rm -f old.zip', src, protect), true);
  assert.equal(ops.blocksProtectedSrcMutation("find " + project + " -type f -name '*.zip' -delete", project, protect), true);
  assert.equal(ops.blocksProtectedSrcMutation("find " + project + " -maxdepth 1 -type f -name '*.zip' -delete", project, protect), false);
  assert.equal(ops.blocksProtectedSrcMutation('df -h', project, protect), false);
  assert.equal(ops.blocksProtectedSrcMutation('rm -rf /tmp/old-cache', '/tmp', '清理 /tmp 缓存'), false);
  }
});
