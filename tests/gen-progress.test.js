// 网页生成进度（genProgress）：阶段记录、心跳、流式字数、异常停止
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// 直接从源码里取出 genProgress，避免为了测试去导出内部函数
function loadGenProgress() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf8');
  const start = src.indexOf('function genProgress(');
  const end = src.indexOf('async function generateHtml(', start);
  assert.ok(start > 0 && end > start, 'genProgress 不在源码里');
  return new Function(src.slice(start, end) + '\nreturn genProgress;')();
}

test('阶段开始/结束写入 note，心跳写入 working，结束后停止心跳', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), '测试模型');
  prog.begin('正在写网页源码');
  prog.copts.onDelta('<html>');
  prog.copts.onDelta('<body>');
  assert.strictEqual(prog.chars(), 12);
  await new Promise((r) => setTimeout(r, 2300));
  const beats = events.filter((e) => e.type === 'working');
  assert.ok(beats.length >= 1, '应有心跳');
  assert.match(beats[0].data.text, /正文 12 字/);   // v13：状态拆成「阶段 · 正文字数 · 思考字数 · 速率」
  prog.end('写完');
  const n = events.length;
  await new Promise((r) => setTimeout(r, 2300));
  assert.strictEqual(events.length, n, 'end 之后不应再有心跳');
  assert.deepStrictEqual(events.filter((e) => e.type === 'note').map((e) => e.data.text), ['正在写网页源码', '写完']);
});

test('模型重试（onDelta(null)）时字数归零；未 begin 就 end 不产生多余记录', () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), 'm');
  prog.end('不该出现');
  assert.strictEqual(events.length, 0);
  prog.begin('x');
  prog.copts.onDelta('abc');
  prog.copts.onDelta(null);
  assert.strictEqual(prog.chars(), 0);
  prog.stop();
});

test('emit 抛错不影响生成流程', () => {
  const genProgress = loadGenProgress();
  const prog = genProgress(() => { throw new Error('连接已关闭'); }, 'm');
  assert.doesNotThrow(() => { prog.begin('x'); prog.end('y'); });
});

test('流式正文实时推送 code 事件（带末尾代码、节流，不超过每 0.8 秒一次）', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), 'm');
  prog.begin('写源码');
  for (let i = 0; i < 50; i++) prog.copts.onDelta('line ' + i + '\n');
  const codes = events.filter((e) => e.type === 'code');
  assert.strictEqual(codes.length, 1, '同一瞬间的多段正文只推一次（节流）');
  assert.match(codes[0].data.tail, /line 0/);
  await new Promise((r) => setTimeout(r, 900));
  prog.copts.onDelta('<script>final</script>');
  const after = events.filter((e) => e.type === 'code');
  assert.strictEqual(after.length, 2);
  assert.match(after[1].data.tail, /<script>final<\/script>$/);
  assert.ok(after[1].data.chars > 50);
  prog.stop();
});

test('推理阶段有进度（模型思考中 · 已思考 N 字），正文开始后切换为已写字数', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), 'm');
  prog.begin('写源码');
  prog.copts.onReason(480);
  await new Promise((r) => setTimeout(r, 2300));
  const think = events.filter((e) => e.type === 'working').pop();
  assert.match(think.data.text, /正在思考（正文还没开始）\s*·\s*思考 480 字/);
  prog.copts.onDelta('<html>');
  await new Promise((r) => setTimeout(r, 2300));
  const write = events.filter((e) => e.type === 'working').pop();
  assert.match(write.data.text, /正文 6 字/);
  prog.stop();
});

test('网页生成心跳带 detail 标记（界面据此让详细进度优先于工具心跳）', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), 'm');
  prog.begin('写源码');
  await new Promise((r) => setTimeout(r, 2300));
  const beat = events.filter((e) => e.type === 'working').pop();
  assert.strictEqual(beat.data.detail, true);
  prog.stop();
});

test('推理文字实时推送 reason 事件（带思考内容末尾与字数，节流）', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), 'm');
  prog.begin('写源码');
  prog.copts.onReason(5, '先想尺寸');
  const first = events.find((e) => e.type === 'reason');
  assert.ok(first, '应推送 reason');
  assert.strictEqual(first.data.tail, '先想尺寸');
  assert.strictEqual(first.data.chars, 5);
  prog.copts.onReason(9, '，再想灯光');   // 800ms 内：节流，不再推
  assert.strictEqual(events.filter((e) => e.type === 'reason').length, 1);
  await new Promise((r) => setTimeout(r, 900));
  prog.copts.onReason(20, '。');
  const last = events.filter((e) => e.type === 'reason').pop();
  assert.match(last.data.tail, /先想尺寸，再想灯光。$/);
  prog.copts.onDelta(null);   // 模型重试：思考内容清空
  prog.stop();
});
