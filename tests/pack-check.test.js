'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'pack-check.js');
function run(dir, flag) {
  const args = [script];
  if (flag) args.push(flag);
  args.push(dir);
  return cp.spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('发布包检查默认拒绝 .env 和 config.json；私有备份模式可保留这两个文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baili-pack-check-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=not-printed');
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    fs.writeFileSync(path.join(dir, '.env.example'), 'SECRET=');
    assert.notEqual(run(dir).status, 0, '公开发布包必须拒绝真实配置');
    const privateRun = run(dir, '--private-backup');
    assert.equal(privateRun.status, 0, privateRun.stderr + privateRun.stdout);
    assert.doesNotMatch(privateRun.stdout + privateRun.stderr, /not-printed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('私有备份模式仍拒绝额外环境文件和私钥', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baili-pack-check-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), '');
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    fs.writeFileSync(path.join(dir, '.env.production'), 'x');
    assert.notEqual(run(dir, '--private-backup').status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
