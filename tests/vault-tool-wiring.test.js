// account_save / account_lookup 经 executeTool 调用时用的是「当前登录用户」的保险库，且在 buildTools 里能被模型看到
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const Module = require('module');
const orig = Module._load;
Module._load = function (req) { try { return orig.apply(this, arguments); } catch (e) { if (e.code === 'MODULE_NOT_FOUND' && !req.startsWith('.')) return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) }); throw e; } };
const V = require('../aegnt/aegnt-vault.js');
const core = require('../aegnt/aegnt-agent.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-w-'));
V.init(dir, '');
(async () => {
  const sa = JSON.parse(await core.executeTool({}, 'm', 'account_save', { site: 'a.com', username: 'u1', password: 'p1' }, '', () => {}, { owner: 'alice' }));
  assert.ok(sa.ok && sa.created);
  const la = JSON.parse(await core.executeTool({}, 'm', 'account_lookup', { site: 'a.com' }, '', () => {}, { owner: 'alice' }));
  assert.strictEqual(la.accounts[0].password, 'p1');
  const lb = JSON.parse(await core.executeTool({}, 'm', 'account_lookup', { site: 'a.com' }, '', () => {}, { owner: 'bob' }));
  assert.strictEqual(lb.found, 0, 'bob 看不到 alice 的账号');
  const ln = JSON.parse(await core.executeTool({}, 'm', 'account_save', { site: 'a.com', username: 'u' }, '', () => {}, {}));
  assert.ok(!ln.ok, '没有 owner 不能存');
  const offered = core.buildTools({ aegntToolSnapshot: () => ({ list: [] }.list) }, '登录某网站账号', [], new Set()).map((t) => t.function.name);
  assert.ok(offered.includes('account_save') && offered.includes('account_lookup'), '模型能看到账号保险库工具');
  assert.ok(core.toolEffect('account_lookup') === 'read' && core.toolEffect('account_save') === 'write');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('vault-wiring ok');
})().catch((e) => { console.error(e); process.exit(1); });
