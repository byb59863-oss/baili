'use strict';
/* 回归测试（本轮改动）：
 *  - compactHistory 不再被别的对话的全局状态带偏（以前旧工具返回会一直不被压缩，输入 token 越滚越大）
 *  - fitContextBudget：超预算时压缩最旧的内容，最近 6 条不动
 *  - modelOutCap / isMaxTokensReject：输出上限按厂商取，厂商拒绝时才降档
 * 只用源文件里的纯函数片段（不需要 node_modules / 数据库 / 网络）。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'aegnt', 'aegnt-agent.js'), 'utf8');

function sliceFns(from, to) {
  const a = SRC.indexOf(from), b = SRC.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, 'source markers not found: ' + from.slice(0, 30));
  return SRC.slice(a, b);
}
// 压缩 + 预算：依赖 LRUMap（core/lru-map.js，无外部依赖）
const compactCode = sliceFns("const LRUMap = require('../core/lru-map');", '// assistant 发了 tool_calls')
  + '\nmodule.exports = { compactHistory, fitContextBudget, contextChars };';
const C = { exports: {} };
new Function('require', 'module', 'exports', compactCode)(
  (p) => require(path.join(ROOT, 'aegnt', p)), C, C.exports);
const { compactHistory, fitContextBudget, contextChars } = C.exports;

// 输出上限 / 降档判断：纯函数
const capCode = sliceFns('// 每个模型的输出上限：按厂商文档取「最大值」', 'async function callOneModel(')
  + '\nmodule.exports = { modelOutCap, isMaxTokensReject, LEARNED_MT };';
const K = { exports: {} };
new Function('module', capCode)(K);
const { modelOutCap, isMaxTokensReject } = K.exports;

const bigHistory = (n, size) => {
  const a = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < n; i++) { a.push({ role: 'user', content: 'u' + i }); a.push({ role: 'tool', tool_call_id: 'x' + i, content: 'R'.repeat(size) }); }
  return a;
};

test('compactHistory：另一条对话先压缩过，本对话的旧工具返回仍会被压缩（回归）', () => {
  const B = bigHistory(150, 5000);   // 另一条更长的对话
  compactHistory(B);
  const A = bigHistory(30, 5000);
  compactHistory(A);
  const tail = A.slice(-6).filter((m) => m.role === 'tool').length;   // 最后 6 条受保护
  const left = A.filter((m) => m.role === 'tool' && m.content.length > 1000).length;
  assert.strictEqual(left, tail, '旧的大工具返回应该全部被压缩');
});

test('fitContextBudget：未超预算时原样不动', () => {
  const a = bigHistory(5, 100);
  const before = JSON.stringify(a);
  fitContextBudget(a, 240000);
  assert.strictEqual(JSON.stringify(a), before);
});

test('fitContextBudget：超预算时压缩最旧的内容，最近 6 条不动', () => {
  const a = bigHistory(60, 8000);   // 约 960KB
  const tailBefore = JSON.stringify(a.slice(-6));
  const after = fitContextBudget(a, 120000);
  assert.ok(after <= 120000, '应该回到预算以内，实际 ' + after);
  assert.strictEqual(contextChars(a), after);
  assert.strictEqual(JSON.stringify(a.slice(-6)), tailBefore, '最近 6 条不能动');
  assert.ok(a[1].content.length < 1000, '最旧的工具返回应该被压缩');
});

test('fitContextBudget：旧的带图消息，图片换成占位文字', () => {
  const a = [{ role: 'system', content: 's' },
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(200000) } }] }];
  for (let i = 0; i < 30; i++) a.push({ role: 'user', content: [{ type: 'text', text: '图' + i }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'B'.repeat(5000) } }] });
  for (let i = 0; i < 8; i++) a.push({ role: 'assistant', content: 'ok' + i });
  fitContextBudget(a, 20000);
  assert.ok(!JSON.stringify(a.slice(1, 5)).includes('base64'), '旧图片的 base64 应该被去掉');
});

test('modelOutCap：DeepSeek 按官方上限取（chat 8K / reasoner 64K），其它厂商不设', () => {
  assert.strictEqual(modelOutCap({ provider: 'deepseek', id: 'deepseek-chat' }), 8192);
  assert.strictEqual(modelOutCap({ provider: 'deepseek', id: 'deepseek-reasoner' }), 65536);
  assert.strictEqual(modelOutCap({ provider: 'scnet', id: 'x' }), null);
});

test('isMaxTokensReject：只有「输出上限超了」的 400 才降档，其它错误不降', () => {
  const err = (status, data, msg) => Object.assign(new Error(msg || 'req failed'), { response: { status, data } });
  assert.strictEqual(isMaxTokensReject(err(400, { error: { message: 'max_tokens is too large: 131072, must be less than 8192' } })), true);
  assert.strictEqual(isMaxTokensReject(err(400, { error: { message: 'Invalid API key' } })), false);
  assert.strictEqual(isMaxTokensReject(err(500, { error: { message: 'max_tokens' } })), false);
  assert.strictEqual(isMaxTokensReject(new Error('timeout')), false);
});
