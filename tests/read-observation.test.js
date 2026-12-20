'use strict';
/* 回归测试：读文件类工具的返回不能「悄悄变短」。
 * 背景（执行日志 20261126_114857）：file_library_read 默认一次读 20000 字，整段 JSON 超过 18000 字后，
 * summarizeObservation → slimJson 把 text 砍到 1600 字，而返回里的 next 仍写着 20000，模型以为读全了；
 * 之后旧读取结果又在 10 条消息后被压成 2200 字，模型只能反复重读同一个文件（24KB 的 activity_main.xml 读了 14 次）。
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

// 观察结果整理：slimJson / fitReadObservation / summarizeObservation
const OBS_MAX = 18000, OBS_READ_MAX = 30000;
const READ_OBS_TOOLS = new Set(['file_library_read', 'read_attachment', 'read_file']);
const M = { exports: {} };
new Function('module', 'OBS_MAX', 'OBS_READ_MAX', 'READ_OBS_TOOLS',
  sliceFns('function slimJson(', 'async function fetchUrlWithFallback') + '\nmodule.exports = { summarizeObservation, fitReadObservation };')(M, OBS_MAX, OBS_READ_MAX, READ_OBS_TOOLS);
const { summarizeObservation, fitReadObservation } = M.exports;

// 压缩 + 预算（依赖 LRUMap）
const compactCode = sliceFns("const LRUMap = require('../core/lru-map');", '// assistant 发了 tool_calls')
  + '\nmodule.exports = { compactHistory, fitContextBudget, contextChars };';
const C = { exports: {} };
new Function('require', 'module', 'exports', compactCode)((p) => require(path.join(ROOT, 'aegnt', p)), C, C.exports);
const { compactHistory, fitContextBudget, contextChars } = C.exports;

// 模拟 files/wenjian.js aiRead 的返回形状（text 在前，next / total_chars 在后）
function fakeFileLibRead(full, args) {
  const off = Math.max(0, parseInt(args.offset, 10) || 0), lim = Math.min(60000, Math.max(1, parseInt(args.limit, 10) || 20000));
  return JSON.stringify({ ok: true, id: 'x', kind: 'zip', name: 'a.zip', size: 1, entry: 'activity_main.xml', entry_size: full.length,
    text: full.slice(off, off + lim), next: off + lim < full.length ? off + lim : undefined, total_chars: full.length });
}
// 带引号、换行的「代码」，JSON 转义后会膨胀
const makeCode = (n) => { let s = ''; let i = 0; while (s.length < n) s += '    <TextView android:id="@+id/t' + (i++) + '" android:text="第 ' + i + ' 行" />\n'; return s.slice(0, n); };

test('file_library_read 默认读 20000 字：模型能看到全部，而不是 1600 字', () => {
  const full = makeCode(24429);
  const args = {};
  const seen = JSON.parse(summarizeObservation(fakeFileLibRead(full, args), undefined, { tool: 'file_library_read', args }));
  assert.ok(seen.text.length >= 19000, '应看到约 20000 字，实际 ' + seen.text.length);
  assert.strictEqual(seen.next, 20000);
  assert.strictEqual(seen.text, full.slice(0, seen.text.length));
});

test('老行为对照：不带 tool 信息时仍是旧逻辑（其他工具不受影响）', () => {
  const full = makeCode(24429);
  const seen = JSON.parse(summarizeObservation(fakeFileLibRead(full, {})));
  assert.ok(seen.text.length <= 1700, '非读文件工具的长字段仍按 1600 压缩');
});

test('limit=30000 读 24KB 文件：不再丢字，也不再谎称读完', () => {
  const full = makeCode(24429);
  const args = { limit: 30000 };
  const out = summarizeObservation(fakeFileLibRead(full, args), undefined, { tool: 'file_library_read', args });
  const seen = JSON.parse(out);
  assert.ok(out.length <= OBS_READ_MAX);
  if (seen.next === undefined) assert.strictEqual(seen.text.length, full.length, '没有 next 就必须是全文');
  else assert.strictEqual(seen.next, seen.text.length, 'next 必须等于实际显示到的位置');
});

test('按 next 连续读，拼起来必须还原整个文件（含 60000 字的大请求被系统截断的情况）', () => {
  const full = makeCode(150000);
  for (const limit of [undefined, 20000, 60000]) {
    let off = 0, got = '', rounds = 0;
    while (rounds++ < 50) {
      const args = { offset: off, limit };
      const seen = JSON.parse(summarizeObservation(fakeFileLibRead(full, args), undefined, { tool: 'file_library_read', args }));
      assert.strictEqual(seen.text, full.slice(off, off + seen.text.length), '返回的正文必须是原文连续的一段');
      got += seen.text;
      if (seen.next === undefined) break;
      assert.strictEqual(seen.next, off + seen.text.length, '下一段的起点必须紧接着已显示的内容');
      off = seen.next;
    }
    assert.strictEqual(got, full, 'limit=' + limit + ' 时拼接结果应等于原文');
    assert.ok(rounds <= 12, '不应退化成大量小片段，实际 ' + rounds + ' 次');
  }
});

test('被系统截断时，note 写明显示范围和下一段起点', () => {
  const full = makeCode(150000);
  const args = { offset: 5000, limit: 60000 };
  const seen = JSON.parse(summarizeObservation(fakeFileLibRead(full, args), undefined, { tool: 'file_library_read', args }));
  assert.ok(/offset=\d+/.test(seen.note), seen.note);
  assert.ok(seen.note.includes(String(seen.next)));
  assert.strictEqual(seen.shown_chars, seen.text.length);
});

test('read_file（按行）：超限时在整行处截断，并给出正确的 next_start_line', () => {
  const lines = [];
  for (let i = 1; i <= 400; i++) lines.push(i + ': ' + 'const v' + i + ' = "x".repeat(80); // ' + 'y'.repeat(40));
  const full = lines.join('\n');
  const raw = JSON.stringify({ path: 'a.js', total_lines: 900, start_line: 1, end_line: 400, next_start_line: 401, content: full });
  assert.ok(raw.length > 40000 || true);
  const out = fitReadObservation(raw + ' '.repeat(0), 9000, {});
  const seen = JSON.parse(out);
  assert.ok(out.length <= 9000);
  assert.strictEqual(seen.next_start_line, seen.end_line + 1);
  assert.ok(seen.content.endsWith(seen.end_line + ': ' + lines[seen.end_line - 1].slice((seen.end_line + ': ').length)), '最后一行必须完整');
  assert.ok(seen.note.includes('start_line=' + (seen.end_line + 1)));
});

test('chat 的纯文本 read_file：末尾的「继续请用 start_line」不会被截没', () => {
  const rows = [];
  for (let i = 1; i <= 600; i++) rows.push(i + '\t' + 'let a' + i + ' = ' + i + '; // ' + 'z'.repeat(40));
  const raw = '# src/a.js（第 1–600 行）\n' + rows.join('\n') + '\n[已读到第 600 行，共 1500 行；继续请用 start_line=601]';
  assert.ok(raw.length > OBS_MAX);
  const out = summarizeObservation(raw, undefined, { tool: 'read_file', args: {} });
  assert.ok(out.length <= OBS_READ_MAX + 400);
  const m = out.match(/到第 (\d+) 行（共 1500 行）；继续请用 start_line=(\d+)/);
  assert.ok(m, '应该写明读到第几行 / 下一段从哪开始：' + out.slice(-200));
  assert.strictEqual(Number(m[2]), Number(m[1]) + 1);
});

test('compactHistory：最近几份读文件的返回原样保留，更早的才压缩', () => {
  const big = (i) => JSON.stringify({ ok: true, entry: 'f' + i, text: ('L' + i + ' ').repeat(3000) });
  const msgs = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 12; i++) {
    msgs.push({ role: 'assistant', content: 'a' + i, tool_calls: [{ id: 'c' + i, function: { name: 'file_library_read', arguments: '{}' } }] });
    msgs.push({ role: 'tool', tool_call_id: 'c' + i, name: 'file_library_read', content: big(i) });
  }
  const original = msgs.map((m) => m.content);
  compactHistory(msgs, 'read-protect-1', { keep: 10, toolMax: 2800, toolKeep: 2200, readKeepFull: 8 });
  const tools = msgs.map((m, i) => ({ m, i })).filter((x) => x.m.role === 'tool');
  const isIntact = (x) => x.m.content === original[x.i];
  assert.strictEqual(tools.length, 12);
  // 保护的是「最近 8 份读取」：其中 5 份本来就在最近 10 条消息的保护窗口里，窗口外多保住 3 份；最早的 4 份被压缩
  assert.deepStrictEqual(tools.map(isIntact), [false, false, false, false, true, true, true, true, true, true, true, true]);
  const oldest = tools[0].m.content;
  assert.ok(oldest.includes('旧观察已压缩'));
  assert.ok(oldest.includes('别整个重读'), '压缩提示要告诉模型怎么再读：' + oldest.slice(-120));
  // 不保护时（readKeepFull=0）退回老行为：窗口外的读取全被压缩
  const msgs2 = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 12; i++) { msgs2.push({ role: 'assistant', content: 'a' + i }); msgs2.push({ role: 'tool', tool_call_id: 'c' + i, name: 'file_library_read', content: big(i) }); }
  compactHistory(msgs2, 'read-protect-1b', { keep: 10, toolMax: 2800, toolKeep: 2200, readKeepFull: 0 });
  assert.strictEqual(msgs2.filter((m) => m.role === 'tool' && m.content.includes('旧观察已压缩')).length, 7);
});

test('compactHistory：没有 name 的 / 非读文件的工具返回仍按老规则压缩（兼容）', () => {
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'tool', tool_call_id: '1', content: 'x'.repeat(2000) },
    { role: 'tool', tool_call_id: '2', name: 'web_search', content: 'y'.repeat(3000) },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: 'u' + i }))];
  compactHistory(msgs, 'read-protect-2');
  assert.ok(msgs[1].content.includes('已压缩'));
  assert.ok(msgs[2].content.includes('已压缩'));
});

test('fitContextBudget：超预算时先压别的，最近读的文件最后才动', () => {
  const msgs = [{ role: 'system', content: 's' }];
  const readBody = JSON.stringify({ ok: true, text: 'R'.repeat(20000) });
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: 'tool', tool_call_id: 'o' + i, name: 'web_search', content: 'W'.repeat(20000) });
  }
  msgs.push({ role: 'tool', tool_call_id: 'r1', name: 'file_library_read', content: readBody });
  for (let i = 0; i < 6; i++) msgs.push({ role: 'user', content: 'u' + i });
  fitContextBudget(msgs, 60000, { keep: 6, readKeepFull: 4 });
  assert.strictEqual(msgs[11].content, readBody, '读文件的返回应保持原样，被压缩的应是更早的搜索结果');
  assert.ok(msgs[1].content.length < 1000);
  assert.ok(contextChars(msgs) <= 60000);
});

test('fitContextBudget：实在放不下时，被保护的读取也会被压到 6000 字而不是撑爆', () => {
  const msgs = [{ role: 'system', content: 's' }];
  for (let i = 0; i < 8; i++) msgs.push({ role: 'tool', tool_call_id: 'r' + i, name: 'file_library_read', content: JSON.stringify({ ok: true, text: 'R'.repeat(30000) }) });
  for (let i = 0; i < 6; i++) msgs.push({ role: 'user', content: 'u' + i });
  const after = fitContextBudget(msgs, 40000, { keep: 6, readKeepFull: 8 });
  assert.ok(after <= 40000, '最终必须回到预算内，实际 ' + after);
});
