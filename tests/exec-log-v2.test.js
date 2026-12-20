// 执行日志界面 v2：标题 / 图标 / 入参 / 长输出折叠 的纯函数测试，以及假 DOM 下的全流程冒烟
const test = require('node:test'), assert = require('node:assert'), fs = require('fs');
{
const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'chat-agent.js'), 'utf8');
const start = src.indexOf('  const esc = ');
const end = src.indexOf('  // 从工具返回的预览里挑出');
const api = new Function(src.slice(start, end) + '\nreturn { toolTitle, outHtml, argsHtml, toolDetailHtml, svgIco, TOOL_CAT, TOOL_LABEL };')();
test('标题：动作 · 对象，不带英文工具名', () => {
  assert.strictEqual(api.toolTitle('grep_code', { pattern: 'chatOnce', path: 'public' }), '搜索代码 · 「chatOnce」 · public');
  assert.match(api.toolTitle('read_file', { path: 'a.js', start_line: 10, end_line: 20 }), /^读取文件 · a\.js · 第 10–20 行$/);
  assert.doesNotMatch(api.toolTitle('edit_file', { path: 'x.js' }), /edit_file/);
  assert.strictEqual(api.toolTitle('weird_tool', {}), 'weird_tool');
});
test('图标：每类工具都有图标，未知工具回落到 other', () => {
  for (const k of Object.keys(api.TOOL_CAT)) assert.match(api.svgIco(api.TOOL_CAT[k]), /<svg/);
  assert.match(api.svgIco('nope'), /<circle/);
});
test('入参是键值列表，不是 JSON；正文参数不重复出现', () => {
  const h = api.argsHtml({ path: 'a.js', content: 'SECRET', start_line: 3 });
  assert.match(h, /cag-k">path</); assert.match(h, /a\.js/);
  assert.doesNotMatch(h, /SECRET/); assert.doesNotMatch(h, /\{/);
});
test('长输出折叠：超过 30 行只露头尾，中间放在 details 里', () => {
  const lines = Array.from({ length: 50 }, (_, i) => 'L' + i).join('\n');
  const h = api.outHtml(lines, '');
  assert.match(h, /展开中间 32 行/);
  assert.match(h, /L0\n/); assert.match(h, /L49<\/pre>/);
  const short = api.outHtml('a\nb', '');
  assert.doesNotMatch(short, /details/);
});
test('搜索结果高亮匹配词，且做了转义', () => {
  const h = api.outHtml('<b>chatOnce</b> x', 'chatOnce');
  assert.match(h, /<mark class="cag-hl">chatOnce<\/mark>/);
  assert.doesNotMatch(h, /<b>/);
});
test('edit_file 详情包含红绿 diff，且入参里不重复旧新内容', () => {
  const h = api.toolDetailHtml('edit_file', { path: 'x.js', old_str: 'foo', new_str: 'bar' });
  assert.match(h, /#ff8a8a[^>]*>- foo</); assert.match(h, /#8ef0a8[^>]*>\+ bar/);
  assert.doesNotMatch(h, /cag-k">old_str</);
});
test('run_code 代码放进代码框', () => {
  const h = api.toolDetailHtml('run_code', { code: 'print(1)', language: 'python' });
  assert.match(h, /cag-code/); assert.match(h, /print\(1\)/);
});

}
{
const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'chat-agent.js'), 'utf8');
const start = src.indexOf('  const esc = ');
const end = src.indexOf('  // ---------- 一次聊天请求');
// 一个什么都能接住的假 DOM：任何属性、方法、子元素都返回假对象，只用来捕捉运行时错误
function dummy() {
  const cache = {};
  const p = new Proxy(function () {}, {
    get(t, k) { if (k === Symbol.toPrimitive) return () => ''; if (k === 'then') return undefined; if (!(k in cache)) cache[k] = dummy(); return cache[k]; },
    set(t, k, v) { cache[k] = v; return true; },
    apply() { return dummy(); },
  });
  return p;
}
const env = { getComputedStyle: () => dummy(), requestAnimationFrame: () => 0, navigator: dummy(), document: dummy(), window: dummy(), location: { host: 'x' }, alert() {}, toast() {}, fetch() { return Promise.resolve(dummy()); }, Blob: function () {}, URL: { createObjectURL() { return ''; }, revokeObjectURL() {} }, setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, console };
const names = Object.keys(env);
const code = src.slice(start, end) + '\nreturn { makeTrace, modelOf, toolGist, diffHtml, resultMeta, outHtml, toolTitle, svgIco };';
const api = new Function(...names, code)(...names.map((n) => env[n]));
test('trace 全流程事件不报错（含思考、代码、工具成功/失败、验收、结束）', () => {
  const tr = api.makeTrace(Date.now() - 5000);
  const t0 = Date.now() - 5000;
  const ev = [
    ['start', { model: 'm' }], ['analyze', { text: '分析' }], ['thinking', { step: 1, max: 16 }],
    ['reason', { tail: '思考中……', chars: 120 }], ['model_done', { step: 1, ms: 2100 }],
    ['tool_call', { id: 'call-1', callId: 'call-1', tool: 'read_file', args: { path: 'a.js', start_line: 1, end_line: 9 } }],
    ['observation', { id: 'call-1', callId: 'call-1', tool: 'read_file', ok: true, durationMs: 17, preview: 'x\ny' }],
    ['phase', { name: '任务规划', detail: '登记验收标准' }],
    ['agent_start', { id: 'agent-1', name: '只读调查员', question: '查登录逻辑' }],
    ['agent_done', { id: 'agent-1', name: '只读调查员', status: 'completed', durationMs: 100, summary: '找到 auth.js' }],
    ['plan', { title: '修复核心逻辑', acceptanceCriteria: ['测试通过'] }],
    ['model_start', { id: 'model-1', callId: 'model-1', model: 'test-model', step: 1 }],
    ['model_done', { id: 'model-1', callId: 'model-1', model: 'test-model', ms: 17, usage: { input: 10, output: 5 } }],
    ['workspace_diff', { totalFiles: 1, files: [{ path: 'a.js', status: 'modified', diff: '--- a/a.js\n+++ b/a.js\n- old\n+ new' }] }],
    ['thinking', { step: 2, max: 16 }], ['code', { tail: 'print(1)\nprint(2)', chars: 20 }],
    ['tool_call', { tool: 'edit_file', args: { path: 'x.js', old_str: 'foo', new_str: 'bar' } }],
    ['observation', { tool: 'edit_file', ok: false, preview: '找不到 foo' }],
    ['verify', { retry: 1, issues: ['缺结果'] }], ['critic', { pass: false, reason: 'r' }],
    ['tool_call', { tool: 'grep_code', args: { pattern: 'chatOnce' } }],
    ['observation', { tool: 'grep_code', ok: true, preview: Array.from({ length: 50 }, (_, i) => 'chatOnce ' + i).join('\n') }],
    ['tool_call', { tool: 'unknown_tool', args: {} }], ['observation', { tool: 'unknown_tool', ok: true, preview: '' }],
    ['file', { name: 'a.html', size: '1KB' }],
    ['working', { tool: 'run_code', sec: 3 }], ['task_summary', { status: 'completed', durationMs: 1000, modelCalls: 2, toolCalls: 3, changedFiles: ['a.js'] }],
    ['result', { text: '完成' }],
  ];
  ev.forEach(([type, d], i) => tr.event(type, d, t0 + i * 100));
  tr.finish('done', Date.now());
  assert.ok(tr.steps >= 4, 'steps=' + tr.steps);
  const snap = tr.snapshot();
  assert.ok(snap && snap.v === 2 && snap.ev.length > 0);
  assert.equal(snap.status, 'done');
});
test('被打断的任务 finish(stopped/failed) 也不报错', () => {
  const tr = api.makeTrace(Date.now());
  tr.event('tool_call', { tool: 'run_code', args: { code: 'x' } }, Date.now());
  tr.finish('failed', Date.now() + 1000);
  tr.finish('stopped', Date.now() + 2000);
});
test('快照回放（无时间戳 / 空事件）不报错', () => {
  const tr = api.makeTrace(0);
  tr.event('observation', { ok: true, preview: 'a' });
  tr.event('thinking', {});
});

}
