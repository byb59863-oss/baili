'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('context quantification demo reports separate character/token reductions', () => {
  const script = path.join(__dirname, '..', 'scripts', 'measure-context.js');
  const run = spawnSync(process.execPath, [script, '--demo'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.unfilteredSnapshot.toolCount, 35);
  assert.equal(result.unfilteredSnapshot.toolDefChars, 31400);
  assert.equal(result.baseline.system, 10300);
  assert.ok(result.baseline.toolCount > result.optimized.toolCount);
  assert.ok(result.optimized.totalChars < result.baseline.totalChars);
  assert.ok(result.optimized.estimatedTokens.total < result.baseline.estimatedTokens.total);
  assert.ok(result.reduction.charsPercent > 0);
  assert.ok(result.reduction.estimatedTokensPercent > 0);
  assert.match(result.methodology, /启发式估算/);
});
