'use strict';
// P5-fix：强制 r187 / 标签归一 / 提示词净化 / 下载文件名不误报 / smoothNormals 容错 / 预检画布桩 / 交付说明 / server_ops 提示
const test = require('node:test');
const assert = require('node:assert/strict');
const K3 = require('../aegnt/three-kit');
const agent = require('../aegnt/aegnt-agent');
const HDG = require('../chat/html-deliver-gate');
const OPS = require('../aegnt/aegnt-server-ops');
const { precheckParts } = require('../aegnt/part-precheck');

const OLD_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8">'
  + '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"></script>\n'
  + '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js"></script></head>'
  + '<body><script>var s=new THREE.Scene();</script></body></html>';

test('normalizeThreeTags：r128 本体标签改成 r187，外部 OrbitControls 删除，幂等', () => {
  const r = K3.normalizeThreeTags(OLD_PAGE);
  assert.ok(!/0\.128|r128/.test(r.html));
  assert.ok(r.html.includes(K3.THREE_CDN_TAG));
  assert.ok(!/OrbitControls\.js/.test(r.html));
  assert.equal(r.changed.length, 2);
  const r2 = K3.normalizeThreeTags(r.html);
  assert.equal(r2.html, r.html);
  assert.equal(r2.changed.length, 0);
});

test('normalizeThreeTags：重复的 three 标签只留一个；没有 three 的页面不动', () => {
  const dup = '<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>1</script>';
  const r = K3.normalizeThreeTags(dup);
  assert.equal((r.html.match(/three\.min\.js/g) || []).length, 1);
  const plain = '<html><body><script>var a=1</script></body></html>';
  assert.equal(K3.normalizeThreeTags(plain).html, plain);
});

test('injectKit：交给它 r128 页面，出来的是内联 r187（没有 r128 标签、没有外部 OrbitControls）', { skip: !K3.threeAvailable() }, () => {
  const h = K3.injectKit(OLD_PAGE);
  assert.ok(K3.hasInlineThree(h));
  assert.ok(!/three@0\.128|three\.js\/r128/.test(h));
  assert.ok(!/<script src="[^"]*OrbitControls/.test(h));
});

test('sanitizeThreePrompt：把 0.128.0 / 「不要用 r15x 以后的新 API」改掉并追加 r187 强制说明', () => {
  const raw = '必须用 https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js 和 https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js，走全局 THREE，绝对不要用 ES module import、不要用 three r15x 以后的新 API（不要用 outputColorSpace、不要用 importmap）。';
  const out = K3.sanitizeThreePrompt(raw);
  assert.ok(!/0\.128|r128|r15x/.test(out.split('【three.js 版本')[0]), '前半段不能再有旧版本号');
  assert.ok(out.includes('r187'));
  assert.ok(out.includes('【three.js 版本（服务器强制'));
  assert.equal(K3.sanitizeThreePrompt(out), out, '幂等');
  assert.equal(K3.sanitizeThreePrompt('写一首诗'), '写一首诗', '和 3D 无关的描述原样返回');
});

test('verifyHtmlRuntime：下载文件名 a.download = "x.png" 不再误报「相对路径图片」', () => {
  const html = '<!DOCTYPE html><html><body><script>'
    + 'var a=document.createElement("a");a.href="#";a.download = \'trailer-6x2-chassis.png\';'
    + 'a.setAttribute("download","shot.jpg");var o={download:"x.webp"};'
    + '</script></body></html>';
  const r = agent.verifyHtmlRuntime(html);
  assert.ok(!(r.issues || []).some((x) => /相对路径/.test(x)), JSON.stringify(r.issues));
});

test('verifyHtmlRuntime：真正的相对路径图片仍然拦', () => {
  const html = '<!DOCTYPE html><html><body><img src="pic.png"><script>var x=1;</script></body></html>';
  const r = agent.verifyHtmlRuntime(html);
  assert.ok((r.issues || []).some((x) => /相对路径/.test(x)));
  const html2 = '<!DOCTYPE html><html><body><script>var u="tex/wood.png"; var i=new Image(); i.src=u;</script></body></html>';
  assert.ok((agent.verifyHtmlRuntime(html2).issues || []).some((x) => /相对路径/.test(x)));
});

test('KIT.smoothNormals：传 Mesh / Group / 数组 / undefined 都不抛错', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const sb = { console: { log() {}, warn() {}, error() {} } };
  sb.window = sb; sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(K3.THREE_VENDOR_PATH(), 'utf8'), sb);
  vm.runInContext(K3.KIT_SRC, sb);
  const r = vm.runInContext(`(function(){
    var m = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshBasicMaterial());
    var g = new THREE.Group(); g.add(m.clone());
    KIT.smoothNormals(m); KIT.smoothNormals(g); KIT.smoothNormals([m.geometry]); KIT.smoothNormals(undefined); KIT.smoothNormals({});
    return KIT.smoothNormals(new THREE.BoxGeometry(1,1,1)).attributes.normal.count;
  })()`, sb);
  assert.equal(r, 24);
}, { skip: !K3.threeAvailable() });

test('部件预检：canvas 程序贴图（createImageData）不再被当成运行错误；真错误仍然报', { skip: !K3.threeAvailable() }, () => {
  const ok = { id: 'rails', code: 'function(THREE,g,K){var c=document.createElement("canvas");c.width=64;c.height=64;var x=c.getContext("2d");var im=x.createImageData(64,64);x.putImageData(im,0,0);var t=new THREE.CanvasTexture(c);g.add(new THREE.Mesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshStandardMaterial({map:t})));}' };
  const bad = { id: 'boom', code: 'function(THREE,g){ null.x = 1; }' };
  const r = precheckParts([ok, bad], {});
  assert.ok(!r.skipped);
  assert.ok(!r.errors.some((e) => /rails/.test(e)), JSON.stringify(r.errors));
  assert.ok(r.errors.some((e) => /boom/.test(e)));
});

test('交付说明：带着未通过项交付时回复里如实写出原因；通过的页面没有说明', () => {
  const failed = { type: 'html', filename: 'a.html', content: 'x', quality: { passed: false, issues: ['[E_RUNTIME] 部件 crossmembers 运行报错'] } };
  const passed = { type: 'html', filename: 'b.html', content: 'x', quality: { passed: true, issues: [] } };
  assert.match(HDG.softFailNote([failed]), /没有完全通过自检.*crossmembers/);
  assert.equal(HDG.softFailNote([passed]), '');
  assert.equal(HDG.softFailNote([]), '');
});

test('server_ops：往 public 写 .html 会被识别并提醒（不拦截）；普通命令不提醒', () => {
  assert.ok(OPS.writesHtmlToPublic("cat > /www/wwwroot/baili.bond/src/public/trailer.html << 'EOF'\n<html>\nEOF"));
  assert.ok(OPS.writesHtmlToPublic('cp /tmp/a.html /www/wwwroot/x/src/public/a.html'));
  assert.ok(!OPS.writesHtmlToPublic('ls /www/wwwroot/baili.bond/src'));
  assert.ok(!OPS.writesHtmlToPublic('cat /tmp/x.html'));
});
