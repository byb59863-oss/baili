'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

test('server refuses root before loading application dependencies', { skip: process.getuid?.() !== 0 }, () => {
  const r = spawnSync(process.execPath, [path.join(root, 'server.js')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Refusing to run Baili as root/);
});

test('server binds loopback and systemd runs as www with automatic restart', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const unit = fs.readFileSync(path.join(root, 'deploy', 'baili.service'), 'utf8');
  assert.match(server, /server\.listen\(PORT,\s*'127\.0\.0\.1'/);
  assert.doesNotMatch(server, /server\.listen\(PORT,\s*'0\.0\.0\.0'/);
  assert.match(unit, /^User=www$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^Environment=PORT=3000$/m);
});
