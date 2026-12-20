'use strict';
// v40.8.16：聊天出口守卫（chat-guard.gateHtml）在校验前确定性修复 three.js 版本。
// 事故：模型在服务器上手写页面（three@0.128.0）→ 以文件标签交付 → 自检报「只能用 r187」→ 让模型整份重写 →
//       重写没拿到完整文件 → 「按现有版本交付」，用户拿到的还是 r128。
// 现在：校验前先 injectKit（任何版本标签 → r187 并内联本体），这类机械问题不再交给模型重写。
// 不调用模型、不联网。
const test = require('node:test');
const assert = require('node:assert/strict');
const K3 = require('../aegnt/three-kit');
const agent = require('../aegnt/aegnt-agent');
const guard = require('../chat/chat-guard');
const { extractFiles } = require('../chat/chat-text');

const TAG = 'baili-file-0a1b2c3d4e5f';
const HAS_THREE = K3.threeAvailable();

// 模型凭记忆手写的典型页面：three@0.128.0 + 外部 OrbitControls + 旧写法（sRGBEncoding）
const OLD_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>truck</title>'
  + '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"></script>\n'
  + '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js"></script></head>'
  + '<body><canvas id="c"></canvas><script>var T=THREE;var scene=new T.Scene();var tex=new T.CanvasTexture(document.createElement("canvas"));tex.encoding=T.sRGBEncoding;</script></body></html>';

const wrap = (name, html, pre) => (pre || '给你，这是一辆卡车。\n') + '<' + TAG + ' name="' + name + '">\n' + html + '\n</' + TAG + '>';
const fixer = (html) => K3.injectKit(html);
const stale = (s) => /three@0\.128|three\.js\/r128|0\.128\.0/.test(K3.stripKit(s));

test('fixHtmlFiles：r128 页面被修成 r187（内联本体、无旧标签），说明文字保留', { skip: !HAS_THREE }, () => {
  const r = guard.fixHtmlFiles(wrap('a.html', OLD_PAGE), TAG, extractFiles, fixer);
  assert.deepEqual(r.changed, ['a.html']);
  const { text, files } = extractFiles(r.raw, TAG);
  assert.equal(files.length, 1);
  assert.ok(K3.hasInlineThree(files[0].content), '本体已内联');
  assert.ok(!stale(files[0].content), '没有 r128 的残留');
  assert.ok(!/<script src="[^"]*OrbitControls/.test(files[0].content), '外部 OrbitControls 已删');
  assert.match(text, /这是一辆卡车/);
});

test('fixHtmlFiles：没有需要修的文件 → raw 原样返回（字节不变）；非 three 页面不动', () => {
  const plain = wrap('p.html', '<!DOCTYPE html><html><body><script>var a=1</script></body></html>');
  const r = guard.fixHtmlFiles(plain, TAG, extractFiles, fixer);
  assert.equal(r.raw, plain);
  assert.deepEqual(r.changed, []);
  const none = guard.fixHtmlFiles('随便聊聊，没有文件', TAG, extractFiles, fixer);
  assert.equal(none.raw, '随便聊聊，没有文件');
});

test('fixHtmlFiles：被截断的文件、非 html 文件、fix 抛错的文件都不动', () => {
  const trunc = '说明\n<' + TAG + ' name="t.html">\n' + OLD_PAGE.slice(0, 200);   // 没有结束标签 = 截断
  assert.equal(guard.fixHtmlFiles(trunc, TAG, extractFiles, fixer).raw, trunc);
  const js = wrap('a.js', 'var u="https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"');
  assert.equal(guard.fixHtmlFiles(js, TAG, extractFiles, fixer).raw, js);
  const boom = wrap('b.html', OLD_PAGE);
  assert.equal(guard.fixHtmlFiles(boom, TAG, extractFiles, () => { throw new Error('x'); }).raw, boom);
  assert.equal(guard.fixHtmlFiles(boom, TAG, extractFiles, undefined).raw, boom, '没传 fix = 什么都不做');
});

test('gateHtml + fix：r128 页面直接通过，不触发「让模型重写」，交付的是 r187（本次事故的复现）', { skip: !HAS_THREE }, async () => {
  let rewrites = 0; const events = [];
  const g = await guard.gateHtml({
    raw: wrap('benz.html', OLD_PAGE), tag: TAG, extractFiles, verify: agent.verifyHtmlRuntime, fix: fixer, maxRounds: 2,
    rewrite: async () => { rewrites++; return ''; }, onEvent: (t, d) => events.push([t, d]),
  });
  assert.equal(rewrites, 0, '机械问题不该让模型重写');
  assert.equal(g.ok, true);
  assert.equal(g.rounds, 0);
  assert.ok(!stale(g.raw));
  assert.ok(K3.hasInlineThree(extractFiles(g.raw, TAG).files[0].content));
  assert.ok(events.some((e) => e[0] === 'autofix' && e[1].names[0] === 'benz.html'), '界面日志要有「已自动修正」');
  assert.ok(!events.some((e) => e[0] === 'giveup' || e[0] === 'fail'));
});

test('gateHtml 不传 fix：行为和以前一致（r128 → 自检失败 → 重写），证明修的确实是这一层', { skip: !HAS_THREE }, async () => {
  let rewrites = 0;
  const g = await guard.gateHtml({
    raw: wrap('benz.html', OLD_PAGE), tag: TAG, extractFiles, verify: agent.verifyHtmlRuntime, maxRounds: 1,
    rewrite: async () => { rewrites++; return '（没带文件）'; },
  });
  assert.equal(rewrites, 1);
  assert.equal(g.ok, false);
  assert.ok(g.bad[0].issues.some((x) => /three\.js 只能用 r187/.test(x)));
  assert.ok(stale(g.raw), '旧行为：带着 r128 交付');
});

test('gateHtml + fix：别的原因 giveup 时，交付的也是修过的版本（不再「按现有版本交付」r128）', { skip: !HAS_THREE }, async () => {
  const g = await guard.gateHtml({
    raw: wrap('x.html', OLD_PAGE), tag: TAG, extractFiles, fix: fixer, maxRounds: 2,
    verify: () => ({ ok: false, issues: ['某个与 three 版本无关的问题'] }),
    rewrite: async () => '重写没带文件',
  });
  assert.equal(g.ok, false);
  assert.ok(!stale(g.raw), 'giveup 返回的 raw 也已修过');
  assert.ok(K3.hasInlineThree(extractFiles(g.raw, TAG).files[0].content));
});

test('gateHtml + fix：模型重写回来又带 r128 标签 → 再修一次，最终交付仍是 r187', { skip: !HAS_THREE }, async () => {
  const broken = OLD_PAGE.replace('var scene', 'BROKEN;var scene');
  const g = await guard.gateHtml({
    raw: wrap('y.html', broken), tag: TAG, extractFiles, fix: fixer, maxRounds: 2,
    verify: (html) => (/BROKEN/.test(html) ? { ok: false, issues: ['语法错误'] } : { ok: true, issues: [] }),
    rewrite: async (cur) => {
      assert.ok(K3.hasInlineThree(cur), '守卫交给 rewrite 的是修过的内联版（server.js 里会先 stripKit 再发给模型）');
      return wrap('y.html', OLD_PAGE);   // 模型把 BROKEN 修掉了，但又写回了 r128
    },
  });
  assert.equal(g.ok, true);
  assert.equal(g.rounds, 1);
  assert.ok(!stale(g.raw));
  assert.ok(K3.hasInlineThree(extractFiles(g.raw, TAG).files[0].content));
});

test('幂等：已经修好的页面再过一遍，不再触发 autofix，内容不变', { skip: !HAS_THREE }, async () => {
  const first = await guard.gateHtml({ raw: wrap('z.html', OLD_PAGE), tag: TAG, extractFiles, verify: agent.verifyHtmlRuntime, fix: fixer });
  const events = [];
  const second = await guard.gateHtml({ raw: first.raw, tag: TAG, extractFiles, verify: agent.verifyHtmlRuntime, fix: fixer, onEvent: (t) => events.push(t) });
  assert.equal(second.raw, first.raw);
  assert.ok(!events.includes('autofix'));
});

test('回灌给模型前 stripKit：内联后 ~800KB 的页面换回占位标签，体积回到几 KB（下一轮对话 / 重写请求不会撑爆上下文）', { skip: !HAS_THREE }, () => {
  const inlined = K3.injectKit(OLD_PAGE);
  assert.ok(inlined.length > 300000, '内联后很大');
  const slim = K3.stripKit(inlined);
  assert.ok(slim.length < 5000, '剥掉后很小：' + slim.length);
  assert.ok(!K3.hasInlineThree(slim) && !K3.hasKit(slim));
  assert.ok(slim.includes(K3.THREE_CDN_TAG), '换回的是 r187 占位标签');
  assert.equal(K3.injectKit(slim), inlined, 'strip → inject 可逆（模型改完后能原样内联回去）');
});
