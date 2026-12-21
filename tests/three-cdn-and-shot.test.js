'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const agent = require('../aegnt/aegnt-agent');
const K3 = require('../aegnt/three-kit');

const page = (src) => '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>'
  + '<script src="' + src + '"></script><script>1</script></body></html>';

// [P5-fix] three.js 只允许 r187：CDN 标签只是占位（服务器内联 r187 本体），r128 及其他版本一律拒绝
test('CDN 白名单：只放行 r187（cdnjs / jsDelivr），r128 和其他版本、其他域名都拒绝', () => {
  const ok3 = agent.verifyHtmlRuntime(page('https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js'));
  const ok4 = agent.verifyHtmlRuntime(page('https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.min.js'));
  assert.ok(!(ok3.issues || []).some((x) => /外部脚本|three\.js 只能用/.test(x)), 'r187 cdnjs 应放行');
  assert.ok(!(ok4.issues || []).some((x) => /外部脚本|three\.js 只能用/.test(x)), 'r187 jsDelivr 应放行');
  const r128a = agent.verifyHtmlRuntime(page('https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js'));
  const r128b = agent.verifyHtmlRuntime(page('https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js'));
  assert.ok((r128a.issues || []).some((x) => /three\.js 只能用 r187/.test(x)), 'cdnjs r128 必须拒绝');
  assert.ok((r128b.issues || []).some((x) => /three\.js 只能用 r187/.test(x)), 'jsDelivr 0.128.0 必须拒绝');
  const bad = agent.verifyHtmlRuntime(page('https://unpkg.com/three@0.160.0/build/three.min.js'));
  assert.ok((bad.issues || []).some((x) => /外部脚本|three\.js 只能用/.test(x)), 'unpkg 仍然拒绝');
});

test('CDN 白名单：jsDelivr 换其他版本号（0.160.0）拒绝', () => {
  const bad = agent.verifyHtmlRuntime(page('https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js'));
  assert.ok((bad.issues || []).some((x) => /外部脚本|three\.js 只能用/.test(x)));
});

test('截图冻结标记只进截图副本，不改交付的页面', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf-8');
  assert.match(src, /function shotVariant\(/);
  assert.match(src, /previewPut\(shotVariant\(html\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'three-kit.browser.js'), 'utf-8'), /window\.__BAILI_SHOT/);
});

test('KIT 冲突：页面自己声明 const KIT 会被验收拦下；不声明则放行', () => {
  const K3 = require('../aegnt/three-kit');
  const head = '<!DOCTYPE html><html><head><meta charset="utf-8"><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>\n<!--KIT-->\n';
  const dup = K3.injectKit(head + '<script>const KIT = { setup(){} };</script></head><body></body></html>');
  const clean = K3.injectKit(head + '<script>KIT.boot(function(){});</script></head><body></body></html>');
  const r1 = agent.verifyHtmlRuntime(dup);
  const r2 = agent.verifyHtmlRuntime(clean);
  assert.ok((r1.issues || []).some((x) => /const\/var KIT/.test(x)), '重复声明必须报错');
  assert.ok(!(r2.issues || []).some((x) => /const\/var KIT/.test(x)), '正常用法不能误报');
});

test('r187 全局包没带的类（RoomEnvironment 等 examples 模块）在静态阶段拦下，并指给 KIT 的做法', () => {
  const K3 = require('../aegnt/three-kit');
  const head = '<!DOCTYPE html><html><head><meta charset="utf-8"><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>\n<!--KIT-->\n';
  const bad = K3.injectKit(head + '<script>const env = new THREE.RoomEnvironment(); const c = new THREE.EffectComposer(renderer);</script></head><body></body></html>');
  const good = K3.injectKit(head + '<script>KIT.boot(function(){ var S = KIT.setup({}); });</script></head><body></body></html>');
  const rb = agent.verifyHtmlRuntime(bad);
  const rg = agent.verifyHtmlRuntime(good);
  assert.ok((rb.issues || []).some((x) => /RoomEnvironment/.test(x) && /EffectComposer/.test(x) && /KIT/.test(x)), '必须拦下并指给 KIT');
  assert.ok(!(rg.issues || []).some((x) => /全局包里没有/.test(x)), '正常用法不能误报');
});

// [P5] 本体已内联（minify 后没有版本字面量）也不能把 OrbitControls / CapsuleGeometry 误拦
test('r187 页面使用 THREE.OrbitControls / CapsuleGeometry 不被拦截（IIFE 包已内置；本体已内联时也一样）', { skip: !K3.threeAvailable() }, () => {
  const K3 = require('../aegnt/three-kit');
  const head187 = '<!DOCTYPE html><html><head><meta charset="utf-8"><script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>\n<!--KIT-->\n';
  const ok = K3.injectKit(head187 + '<script>const c = new THREE.OrbitControls(camera, renderer.domElement); const g = new THREE.CapsuleGeometry(1, 2, 8, 16);</script></head><body></body></html>');
  assert.ok(K3.hasInlineThree(ok), '本机 vendor 有 r187 本体，页面应已内联');
  const r = agent.verifyHtmlRuntime(ok);
  assert.ok(!(r.issues || []).some((x) => /OrbitControls|CapsuleGeometry/.test(x)), 'r187 不应拦截 OrbitControls / CapsuleGeometry');
});
