'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../core/task-atts');

test('下载卡片 / 直链 / 应用卡片不再被任务丢掉', () => {
  const card = { kind: 'card', title: '币安', buttons: [{ label: '下载', action: 'open', value: '/api/rdl?u=' + 'a'.repeat(900) }] };
  const out = T.cleanAtts([card, { kind: 'rfile', name: 'a.apk', url: 'https://x.test/a.apk' }, { kind: 'app', name: 'b.apk', url: '/api/wenjian/file?id=1' }, { kind: 'file', url: 'javascript:alert(1)' }]);
  assert.deepStrictEqual(out.map((a) => a.kind), ['card', 'rfile', 'app']);
  assert.strictEqual(out[0].buttons[0].value, card.buttons[0].value);
});
test('Cookie 导入表单作为任务交付物保留，且只带网站元数据不带 Cookie 值', () => {
  const out = T.cleanAtts([{ kind: 'cookie_import', site: 'muse.ai', title: '导入 Muse 登录态', subtitle: '需要你导入 Cookie', body: '从自己已登录的浏览器导出' }]);
  assert.deepStrictEqual(out, [{ kind: 'cookie_import', site: 'muse.ai', title: '导入 Muse 登录态', subtitle: '需要你导入 Cookie', body: '从自己已登录的浏览器导出' }]);
  assert.deepStrictEqual(T.cleanAtts([{ kind: 'cookie_import', site: 'javascript:alert(1)', title: 'bad' }]), []);
});
test('没有附件却说在附件里：识别出来', () => {
  const none = { deliver: { atts: [] }, files: [] };
  assert.ok(T.claimsMissing('安装包放在附件里了', none));
  assert.ok(!T.claimsMissing('这次没发出附件', none));
  assert.ok(!T.claimsMissing('就在下面卡片里', { deliver: { atts: [{ kind: 'file', url: '/x' }] } }));
});
