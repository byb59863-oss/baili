'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

// 假的 three 本体（够大、含 REVISION、里面带一个 '</script' 字符串，验证转义）。放在临时目录，用 BAILI_THREE_PATH 指过去。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'three-'));
const fake = path.join(tmp, 'three.fake.js');
const FAKE_SRC = 'var __FAKE_THREE__=1;var s="</script>";var REVISION="187";window.THREE={REVISION:REVISION};\n' + '/*' + 'x'.repeat(60000) + '*/';
const _prevThreePath = process.env.BAILI_THREE_PATH;   // 测试结束要还原，否则同一进程里后面的测试文件会读到这个假路径（审计 TEST-01）
process.env.BAILI_THREE_PATH = fake;
const K = require('../aegnt/three-kit');
const M = require('../aegnt/model3d');

const page = () => M.compileSpec({ title: 't', parts: [{ kind: 'sphere', radius: 1 }] });

test('本体不存在：injectKit 只注入 KIT，三方 CDN 标签保持不变（回退 CDN，页面照常能用）', () => {
  try { fs.unlinkSync(fake); } catch (_) { /* 本来就没有 */ }
  const h = K.injectKit(page());
  assert.ok(K.hasKit(h));
  assert.ok(!K.hasInlineThree(h));
  assert.ok(h.includes(K.THREE_CDN_TAG));
  assert.equal(K.threeAvailable(), false);
});

test('本体存在：CDN 标签和 document.write 兜底都被换成内联本体，页面不再引用外部脚本', () => {
  fs.writeFileSync(fake, FAKE_SRC);
  const h = K.injectKit(page());
  assert.ok(K.hasInlineThree(h));
  assert.ok(!/<script[^>]+\bsrc\s*=/i.test(h), '不应留下任何外部 <script src>');
  assert.ok(!/document\.write/.test(h.replace(/<script id="baili-three">[\s\S]*?<\/script>/, '')), 'document.write 兜底已移除');
  assert.ok(h.indexOf('baili-three') < h.indexOf('baili-kit'), '本体在 KIT 之前');
  assert.ok(h.indexOf('baili-kit') < h.indexOf('KIT.boot('), 'KIT 在页面脚本之前');
});

test('内联后每个 <script> 块语法完整（本体里的 </script 已转义，不会提前结束）', () => {
  const h = K.injectKit(page());
  const blocks = [...h.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(blocks.length >= 3);
  blocks.forEach((b, i) => assert.doesNotThrow(() => new vm.Script(b), 'block ' + i));
  assert.ok(h.includes('<\\/script>'), '转义后的 </script');
});

test('injectKit 幂等；stripKit 能无损换回标准 CDN 写法，再 inject 结果与第一次一致', () => {
  const once = K.injectKit(page());
  assert.equal(K.injectKit(once), once);
  const stripped = K.stripKit(once);
  assert.ok(!K.hasInlineThree(stripped) && !K.hasKit(stripped));
  assert.ok(stripped.includes(K.THREE_CDN_TAG) && stripped.includes(K.THREE_FALLBACK_TAG));
  assert.ok(stripped.length < 5000, '给模型看的源码里没有本体和 KIT');
  assert.equal(K.injectKit(stripped), once);
});

test('compileSpec 输出的 CDN 写法与 three-kit 里的标准写法一字不差（strip 后才能原样对上）', () => {
  const raw = page();
  assert.ok(raw.includes(K.THREE_CDN_TAG + '\n' + K.THREE_FALLBACK_TAG));
});

test('本体不合格（太小 / 不含 REVISION）：不内联，回退 CDN', () => {
  fs.writeFileSync(fake, 'window.THREE={}');
  assert.equal(K.threeAvailable(), false);
  assert.ok(!K.hasInlineThree(K.injectKit(page())));
  fs.writeFileSync(fake, 'x'.repeat(70000));
  assert.equal(K.threeAvailable(), false);
});

test('文件更新后缓存跟着变（按修改时间重读）', () => {
  fs.writeFileSync(fake, FAKE_SRC);
  assert.equal(K.threeAvailable(), true);
  fs.writeFileSync(fake, 'bad');
  const t = Date.now() / 1000 + 5; fs.utimesSync(fake, t, t);
  assert.equal(K.threeAvailable(), false);
});

test('验收：内联 three 的页面与 CDN 页面一样交给真实浏览器验收，不误报外部脚本 / 媒体路径', () => {
  fs.writeFileSync(fake, FAKE_SRC);
  const agent = require('../aegnt/aegnt-agent');
  const r = agent.verifyHtmlRuntime(K.injectKit(page()));
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.ok((r.issues || []).some((x) => /真实浏览器验收/.test(x)));
});

// [P5] 校验：必须是 REVISION=187 且带齐必需导出（minify 后源码里没有 REVISION 字面量，所以靠 vm 执行读出来）
function fakeBundle(rev, exportsList) {
  const body = 'var THREE=(function(){function f(){}; return {REVISION:' + JSON.stringify(rev) + ',' + exportsList.map((k) => k + ':f').join(',') + '};})();\n/*' + 'x'.repeat(310000) + '*/';
  return Buffer.from(body);
}
const ALL = ['OrbitControls', 'CapsuleGeometry', 'WebGLRenderer', 'GLTFExporter', 'RoundedBoxGeometry', 'mergeGeometries'];

test('three-vendor：校验（仓库真实 r187 包合格）', { skip: !K.threeAvailable() }, () => {
  const V = require('../aegnt/three-vendor');
  const real = fs.readFileSync(require('../aegnt/three-kit').THREE_VENDOR_PATH());
  assert.equal(V.validateThreeBuffer(real).ok, true, '仓库里的 r187 IIFE 包必须通过校验');
  assert.equal(V.probeThree(real.toString('utf8')).revision, '187');
});

test('three-vendor：校验（错误页 / 太小 / 版本不对 / 缺导出 / 执行报错都拒绝）', () => {
  const V = require('../aegnt/three-vendor');
  assert.equal(V.validateThreeBuffer(fakeBundle('187', ALL)).ok, true);
  const r128 = V.validateThreeBuffer(fakeBundle('128', ALL));
  assert.equal(r128.ok, false); assert.match(r128.reason, /r128/);
  assert.equal(V.validateThreeBuffer(fakeBundle('160', ALL)).ok, false);
  const miss = V.validateThreeBuffer(fakeBundle('187', ['WebGLRenderer']));
  assert.equal(miss.ok, false); assert.match(miss.reason, /OrbitControls/);
  assert.equal(V.validateThreeBuffer(Buffer.from('<html>404</html>' + ' '.repeat(310000))).ok, false);
  assert.equal(V.validateThreeBuffer(Buffer.from('var REVISION="187";')).ok, false, '太小');
  const boom = V.validateThreeBuffer(Buffer.from('throw new Error("x"); var REVISION="187";/*' + 'x'.repeat(310000) + '*/'));
  assert.equal(boom.ok, false);
});

test('three-vendor：没有可下载的官方单文件——ensureThree 只检查本地；installFromFile 先校验再安装', async () => {
  const V = require('../aegnt/three-vendor');
  try { fs.unlinkSync(fake); } catch (_) { /* 无 */ }
  const miss = await V.ensureThree();
  assert.equal(miss.ok, false); assert.match(miss.errors.join(''), /build-three-r187|vendor-three/);
  const src = path.join(tmp, 'bundle.js');
  fs.writeFileSync(src, fakeBundle('128', ALL));
  const bad = V.installFromFile(src);
  assert.equal(bad.ok, false, '旧版本不允许安装'); assert.equal(fs.existsSync(fake), false);
  fs.writeFileSync(src, fakeBundle('187', ALL));
  const good = V.installFromFile(src);
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(K.threeAvailable(), true);
  const again = await V.ensureThree();
  assert.equal(again.ok, true); assert.equal(again.skipped, true);
  fs.writeFileSync(fake, 'x'.repeat(70000));
  assert.equal((await V.ensureThree()).ok, false, '文件不合格不算就绪');
});

test.after(() => {
  if (_prevThreePath === undefined) delete process.env.BAILI_THREE_PATH; else process.env.BAILI_THREE_PATH = _prevThreePath;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 临时目录清不掉不影响结果 */ }
});
