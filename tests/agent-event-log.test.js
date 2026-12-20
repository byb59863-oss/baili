'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../aegnt/agent-event-log');

test('callId 每次生成唯一且可作为并发工具关联 ID', () => {
  const ids = Array.from({ length: 100 }, () => E.callId());
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((x) => /^code_tool_[a-f0-9]{16}$/.test(x)));
});

test('日志参数过滤密钥并省略代码正文', () => {
  const safe = E.safeArgs({
    apiKey: 'sk-super-secret-value',
    access_token: 'abc123',
    path: 'src/app.js',
    file_text: 'very long source code',
    nested: { password: 'pwd', query: 'find user' },
  });
  assert.equal(safe.apiKey, '[REDACTED]');
  assert.equal(safe.access_token, '[REDACTED]');
  assert.deepEqual(safe.file_text, { omitted: true, chars: 21 });
  assert.equal(safe.nested.password, '[REDACTED]');
  assert.equal(safe.nested.query, 'find user');
});

test('日志正文移除常见 Token、Bearer 和私钥', () => {
  const text = E.redactText('Authorization: Bearer abc.def_123\napi_key=secretvalue\n-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----');
  assert.doesNotMatch(text, /abc\.def_123|secretvalue|private\n/);
  assert.match(text, /REDACTED/);
});

test('workspace diff 记录新增、修改、删除文件且不暴露环境密钥文件内容', () => {
  const before = new Map([
    ['src/app.js', { hash: 'old', content: Buffer.from('const n = 1;\n') }],
    ['src/remove.js', { hash: 'gone', content: Buffer.from('remove me\n') }],
    ['.env', { hash: 'secret-old', content: Buffer.from('API_KEY=old-secret\n') }],
  ]);
  const after = new Map([
    ['src/app.js', { hash: 'new', content: Buffer.from('const n = 2;\n') }],
    ['src/new.js', { hash: 'created', content: Buffer.from('module.exports = 1;\n') }],
    ['.env', { hash: 'secret-new', content: Buffer.from('API_KEY=new-secret\n') }],
  ]);
  const Workspace = { diffSnapshots(a, b) {
    const rows = [];
    for (const [path, v] of b) { const old = a.get(path); if (!old) rows.push({ path, status: 'added' }); else if (old.hash !== v.hash) rows.push({ path, status: 'modified' }); }
    for (const path of a.keys()) if (!b.has(path)) rows.push({ path, status: 'deleted' });
    return rows;
  } };
  const out = E.workspaceDiff(before, after, Workspace);
  assert.equal(out.totalFiles, 4);
  assert.deepEqual(out.files.map((f) => f.status), ['modified', 'added', 'modified', 'deleted']);
  const app = out.files.find((f) => f.path === 'src/app.js');
  assert.match(app.diff, /- const n = 1/);
  assert.match(app.diff, /\+ const n = 2/);
  const env = out.files.find((f) => f.path === '.env');
  assert.equal(env.hidden, true);
  assert.doesNotMatch(env.diff, /old-secret|new-secret/);
  assert.doesNotMatch(JSON.stringify(out), /old-secret|new-secret/);
});

test('大文件 Diff 明确标记内容不可见，不伪造空 Diff', () => {
  const before = new Map([['large.bin', { hash: 'old', content: null }]]);
  const after = new Map([['large.bin', { hash: 'new', content: null }]]);
  const Workspace = { diffSnapshots: () => [{ path: 'large.bin', status: 'modified' }] };
  const out = E.workspaceDiff(before, after, Workspace);
  assert.match(out.files[0].diff, /超出日志快照大小限制/);
});
