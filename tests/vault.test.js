// 账号保险库：按用户隔离、加密落盘、自动草稿、站点提示
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const V = require('../aegnt/aegnt-vault.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
V.init(dir, '');

// ---- 存 / 取 / 合并
let r = V.save('alice', { site: 'https://www.xrksms.com/web/qd/register?invite=zdst7o', username: 'baili6688', password: 'Baili6688@2026', invite_code_used: 'zdst7o' });
assert.ok(r.ok && r.created && r.account.status === 'unverified' && !('password' in r.account), '新账号默认 unverified，返回里不带密码');
r = V.save('alice', { site: 'xrksms.com', username: 'baili6688', status: 'active', email: 'a@b.com', notes: '登录要过滑块' });
assert.ok(r.ok && !r.created && r.account.status === 'active');
let l = V.lookup('alice', 'https://xrksms.com/login');
assert.strictEqual(l.found, 1);
assert.strictEqual(l.accounts[0].password, 'Baili6688@2026', '空字段不会抹掉旧密码');
assert.strictEqual(l.accounts[0].email, 'a@b.com');
assert.strictEqual(l.accounts[0].invite_code_used, 'zdst7o');
assert.strictEqual(V.lookup('alice', 'm.xrksms.com').found, 1, '子域名按主域名匹配');
assert.strictEqual(V.lookup('alice', 'example.org').found, 0);
assert.ok(!V.save('alice', { site: 'x.com' }).ok, '没有任何账号标识不让存');
assert.ok(!V.save('anon', { site: 'x.com', username: 'u' }).ok, '匿名不能存');

// ---- 按用户隔离
V.save('bob', { site: 'xrksms.com', username: 'bobby', password: 'pw-bob' });
assert.strictEqual(V.lookup('alice', 'xrksms.com').accounts.length, 1);
assert.strictEqual(V.lookup('alice', 'xrksms.com').accounts[0].username, 'baili6688');
assert.strictEqual(V.lookup('bob', 'xrksms.com').accounts[0].username, 'bobby');
assert.ok(!V.section('alice').includes('bobby') && !V.section('alice').includes('Baili6688@2026'), '系统提示里没有别人的账号、没有任何密码');
assert.ok(V.section('alice').includes('baili6688'));
assert.deepStrictEqual(V.list('carol'), []);
assert.ok(!JSON.stringify(V.list('alice')).includes('Baili6688@2026'), '列表不带密码');

// ---- 落盘是密文，换一个实例（重启）还能读
const raw = fs.readFileSync(path.join(dir, 'aegntvault.json'), 'utf8');
assert.ok(!raw.includes('Baili6688@2026') && !raw.includes('baili6688') && !raw.includes('xrksms'), '文件里没有明文');
assert.strictEqual(fs.statSync(path.join(dir, 'aegntvault.key')).mode & 0o077, 0, '密钥文件权限 600');
V.init(dir, '');
assert.strictEqual(V.lookup('alice', 'xrksms.com').accounts[0].password, 'Baili6688@2026');
// 环境变量密钥：不同密钥读不出来
V.init(dir, 'ab'.repeat(32));
assert.strictEqual(V.lookup('alice', 'xrksms.com').found, 0, '密钥不对就读不出（而不是报错崩溃）');
V.init(dir, '');

// ---- 字段分类 + 自动草稿（就是日志里那个场景：注册 baili6688，几轮后又去注册 kingwinroy78）
const D = (o) => Object.assign({ type: 'text', name: '', id: '', ph: '', ac: '', al: '', lb: '' }, o);
assert.strictEqual(V.classifyField(D({ type: 'password' }), 'x'), 'password');
assert.strictEqual(V.classifyField(D({ ph: '再次确认登录密码', type: 'password' }), 'x'), 'password2');
assert.strictEqual(V.classifyField(D({ ph: '邀请码' }), 'zdst7o'), 'invite');
assert.strictEqual(V.classifyField(D({ ph: '电子邮箱' }), 'a@b.com'), 'email');
assert.strictEqual(V.classifyField(D({ ph: '用户名' }), 'abc'), 'username');
const u = 'https://www.xrksms.com/web/qd/register?invite=zdst7o';
const typed = [
  { text: 'kingwinroy78', url: u, d: D({ ph: '用户名' }) }, { text: 'Kingwin@2026', url: u, d: D({ type: 'password', ph: '登录密码' }) },
  { text: 'Kingwin@2026', url: u, d: D({ type: 'password', ph: '再次确认登录密码' }) }, { text: 'k@mail.com', url: u, d: D({ type: 'email' }) }, { text: 'zdst7o', url: u, d: D({ ph: '邀请码' }) },
];
const out = { finalUrl: u, actionLog: Object.assign(['x'], { typed }) };
V.afterBrowser('alice', { url: u }, out);
assert.ok(out.vault_hint && /kingwinroy78/.test(out.vault_hint) && /自动记进保险库/.test(out.vault_hint), out.vault_hint);
assert.ok(!('typed' in out.actionLog), '临时记录用完即删');
const l2 = V.lookup('alice', 'xrksms.com');
assert.strictEqual(l2.found, 2, '两个账号都在，第一个没丢');
assert.ok(l2.accounts.some((a) => a.username === 'baili6688' && a.password === 'Baili6688@2026' && a.status === 'active'));
assert.ok(l2.accounts.some((a) => a.username === 'kingwinroy78' && a.password === 'Kingwin@2026' && a.email === 'k@mail.com' && a.status === 'unverified'));
// 同一账号输错密码的登录尝试：不覆盖已存的，只记「试过」
V.afterBrowser('alice', {}, { finalUrl: 'https://xrksms.com/login', actionLog: Object.assign([], { typed: [{ text: 'baili6688', url: 'https://xrksms.com/login', d: D({ ph: '用户名' }) }, { text: 'WRONG', url: 'https://xrksms.com/login', d: D({ type: 'password' }) }] }) });
const b1 = V.lookup('alice', 'xrksms.com').accounts.find((a) => a.username === 'baili6688');
assert.strictEqual(b1.password, 'Baili6688@2026');
assert.deepStrictEqual(b1.other_passwords_tried, ['WRONG']);
// 没往密码框打字：不存
V.afterBrowser('alice', {}, { finalUrl: 'https://search.example.com', actionLog: Object.assign([], { typed: [{ text: 'hello', url: 'https://search.example.com', d: D({ type: 'search' }) }] }) });
assert.strictEqual(V.lookup('alice', 'search.example.com').found, 0);
// 没打字、但站点已有账号：浏览器结果里自动带提示
const o3 = { finalUrl: 'https://www.xrksms.com/web/qd/login', actionLog: [] };
V.afterBrowser('alice', {}, o3);
assert.ok(/account_lookup/.test(o3.vault_hint));
const o4 = { finalUrl: 'https://other.com/', actionLog: [] };
V.afterBrowser('alice', {}, o4);
assert.ok(!o4.vault_hint);
// 别的用户的浏览器结果不会看到 alice 的账号
const o5 = { finalUrl: 'https://xrksms.com/', actionLog: [] };
V.afterBrowser('dave', {}, o5);
assert.ok(!o5.vault_hint);

// ---- 删除 / 工具入口
const id = V.list('alice').find((a) => a.username === 'kingwinroy78').id;
assert.strictEqual(V.remove('bob', { id }), 0, '不能删别人的');
assert.strictEqual(V.remove('alice', { id }), 1);
assert.strictEqual(V.lookup('alice', 'xrksms.com').found, 1);
assert.ok(V.exec('alice', 'account_lookup', { site: '' }).total >= 1);
assert.ok(V.TOOL_DEFS.every((t) => t.function.name && t.function.parameters && V.TOOL_NAMES.has(t.function.name)));
fs.rmSync(dir, { recursive: true, force: true });
console.log('vault ok');
