'use strict';
// v34：手机视口真切换 / 部件并发默认值 / 浏览器并发按核数 / 截图链路接线（源码级检查，不依赖 axios、puppeteer）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('复用实时窗口时，viewport:mobile / desktop 与窗口模式不同会真的切换并核对，失败如实报错', () => {
  const s = rd('aegnt/aegnt-browser.js');
  assert.match(s, /wantVp === 'mobile' \|\| wantVp === 'desktop'\) && \(wantVp === 'mobile'\) !== !!LS\.touch/);
  assert.match(s, /applyView\(page, wantVp, LS,/);
  assert.match(s, /视口没有切到手机/);
  assert.match(s, /不能当作已在/);
});

test('部件并发默认 12、上限 32；浏览器并发按核数自动选', () => {
  const a = rd('aegnt/aegnt-agent.js');
  assert.match(a, /Math\.min\(32, Number\(process\.env\.AEGNT_PARTS_CONCURRENCY\) \|\| 12\)/);
  const b = rd('aegnt/aegnt-browser.js');
  assert.match(b, /AEGNT_BROWSER_CONC\) \|\| \(\(\(require\('os'\)\.cpus\(\) \|\| \[\]\)\.length >= 4\) \? 3 : 2\)/);
});

test('截图链路：一次加载切视角、暂停实时窗口、排队与运行分别计时、熔断', () => {
  const a = rd('aegnt/aegnt-agent.js');
  assert.match(a, /BR\.shootViews\(/);
  assert.match(a, /withLivePaused\(/);
  assert.match(a, /onAcquired/);
  assert.match(a, /VISUAL_FAIL_LIMIT/);
  const k = rd('aegnt/three-kit.browser.js');
  assert.match(k, /__BAILI_PAUSE/);
  assert.match(k, /__BAILI_VIEW/);
});
