'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const chatfiles = require('../chat/chatfiles');
const B = require('../aegnt/bundle-bridge');

function mk(owner) {
  const r = chatfiles.put(owner, 'demo.zip', [
    { path: 'app/Main.kt', text: 'class Main {\n  fun boot() {}\n}\n' },
    { path: 'app/Boot.kt', text: 'class BootReceiver\n' },
  ]);
  return [{ name: 'demo.zip', kind: 'text', text: '【文件包#' + r.id + '「demo」：共 2 个文本文件】' }];
}

describe('bundle-bridge', () => {
  test('list / grep / read 都能读到文件包内容', () => {
    const atts = mk('u1');
    const l = JSON.parse(B.readBundleAttachment(chatfiles, 'u1', atts, { name: 'demo' }));
    assert.ok(l.ok && l.content.includes('app/Main.kt'));
    const g = JSON.parse(B.readBundleAttachment(chatfiles, 'u1', atts, { name: 'demo', pattern: 'BootReceiver' }));
    assert.ok(g.content.includes('Boot.kt'));
    const r = JSON.parse(B.readBundleAttachment(chatfiles, 'u1', atts, { name: 'demo', path: 'app/Main.kt' }));
    assert.ok(r.content.includes('fun boot'));
  });
  test('别的账号读不到', () => {
    const atts = mk('u1');
    const o = JSON.parse(B.readBundleAttachment(chatfiles, 'u2', atts, { name: 'demo' }));
    assert.ok(o.content.includes('过期或不存在'));
  });
  test('普通附件返回 null，走原来的整段读取', () => {
    assert.equal(B.readBundleAttachment(chatfiles, 'u1', [{ name: 'a.js', text: 'x=1' }], { name: 'a.js' }), null);
  });
  test('名字对不上但只有一个文件包时直接用它', () => {
    const atts = mk('u1');
    const o = JSON.parse(B.readBundleAttachment(chatfiles, 'u1', atts, { name: '不存在' }));
    assert.ok(o.ok);
  });
});
