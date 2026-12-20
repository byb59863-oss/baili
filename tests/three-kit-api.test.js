'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadKit() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js'), 'utf8');
  const body = { style: {}, children: [] };
  const doc = {
    body: { appendChild() {}, setAttribute() {} },
    createElement() { return { style: {}, appendChild() {}, set textContent(v) {}, get textContent() { return ''; }, set innerHTML(v) {}, get innerHTML() { return ''; } }; },
    getElementById() { return null; },
  };
  const queue = [];
  const sandbox = {
    window: {}, document: doc, THREE: {}, console,
    performance: { now: () => 0 },
    requestAnimationFrame: (cb) => { queue.push(cb); return queue.length; },
  };
  sandbox.__flush = (n) => { for (let i = 0; i < n; i++) { const cbs = queue.splice(0); cbs.forEach((f) => f(0)); } };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const KIT = sandbox.KIT || sandbox.window.KIT;
  KIT.__flush = sandbox.__flush;
  return KIT;
}

test('KIT.boot / KIT.run / KIT.ui 返回 Promise，模型写 .catch()/.then() 不再报错', async () => {
  const KIT = loadKit();
  assert.ok(KIT, 'KIT 必须挂到全局');
  const b = KIT.boot(function () {});
  const r = KIT.run(function () {});
  const u = KIT.ui('标题', '提示');
  for (const p of [b, r, u]) {
    assert.equal(typeof p.then, 'function', '必须是 thenable');
    assert.equal(typeof p.catch, 'function', '必须有 .catch');
  }
  KIT.__flush(2);   // 手动推进两轮 rAF，boot 才会执行 fn
  assert.equal(await b, true, 'boot 正常完成 resolve(true)');
});

test('KIT.boot 里 fn 抛错：不 reject，resolve(false)，错误显示在页面上', async () => {
  const KIT = loadKit();
  const p = KIT.boot(function () { throw new Error('boom'); });
  KIT.__flush(2);
  assert.equal(await p, false);
});

test('KIT.setup 返回值里带 lights 数组（模型常写 S.lights[0]）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js'), 'utf8');
  assert.match(src, /lights:\s*\[key,\s*fill,\s*rim\]/);
});
