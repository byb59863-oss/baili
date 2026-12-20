'use strict';
// [P9] 停止原因记录：上次没正常退出要能被发现并写出原因
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function fresh() {
  delete require.cache[require.resolve('../core/crash-log')];
  return require('../core/crash-log');
}

test('第一次启动：写「启动」，不报异常；正常退出标记 clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crk-'));
  const C = fresh();
  const prev = C.init({ dataDir: dir, install: false, beatMs: 60000 });
  assert.strictEqual(prev, null);
  const tail = C.readTail(10).join('\n');
  assert.match(tail, /\[启动\]/);
  assert.doesNotMatch(tail, /上次未正常退出/);
  C.writeState({ clean: true, exitReason: '测试正常退出' });
  C.stop();
  const C2 = fresh();
  const prev2 = C2.init({ dataDir: dir, install: false, beatMs: 60000 });
  assert.ok(prev2 && prev2.clean);
  assert.match(C2.readTail(10).join('\n'), /上次正常退出/);
  C2.stop();
});

test('上次没留下 clean（被 SIGKILL / OOM）→ 下次启动记「上次未正常退出」并带最后状态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crk-'));
  const C = fresh();
  C.init({ dataDir: dir, install: false, beatMs: 60000, getExtra: () => ({ jobs: [{ id: 'abcd', forever: true, runMin: 123 }], phones: 1 }) });
  C.writeState();   // clean=false：模拟被硬杀前最后一次心跳
  C.stop();
  const C2 = fresh();
  const prev = C2.init({ dataDir: dir, install: false, beatMs: 60000 });
  assert.ok(prev && prev.clean === false);
  const tail = C2.readTail(20).join('\n');
  assert.match(tail, /上次未正常退出/);
  assert.match(tail, /硬杀/);
  assert.match(tail, /abcd\[永不结束\] 已跑123分钟/);
  assert.match(tail, /当时在线手机 1 台/);
  C2.stop();
});

test('record 同时写文件；paths 指向 DATA_DIR/.baili', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crk-'));
  const C = fresh();
  C.init({ dataDir: dir, install: false, beatMs: 60000 });
  C.record('测试', '原因 XYZ');
  assert.match(fs.readFileSync(C.paths().log, 'utf8'), /\[测试\].*原因 XYZ/);
  assert.ok(C.paths().log.startsWith(path.join(dir, '.baili')));
  C.stop();
});
