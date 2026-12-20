'use strict';
// 流式看门狗：卡住（stall）、正文跑偏（runaway）、只思考不写正文（thinking）、正常完成。
// 直接从源码取出 bailianStream，用假的 axios 与假的 SSE 流驱动，不发任何网络请求。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');

function load() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf8');
  const a = src.indexOf('async function drainErrorBody(');
  const b = src.indexOf('// ---- 识图', a);
  assert.ok(a > 0 && b > a, '找不到 bailianStream 源码段');
  return { code: src.slice(a, b) };
}

// 假的上游：按 script 依次推 SSE 行（{ at: 毫秒, line } 或 { end: true }），收到 abort 就报 canceled
function fakeAxios(script) {
  return {
    post: async (url, payload, cfg) => {
      const stream = new EventEmitter();
      const timers = [];
      let closed = false;
      const stop = () => { closed = true; timers.forEach(clearTimeout); };
      cfg.signal.addEventListener('abort', () => {
        stop();
        const e = new Error('canceled'); e.code = 'ERR_CANCELED';
        setImmediate(() => stream.emit('error', e));
      });
      let t = 0;
      for (const step of script) {
        t = step.at != null ? step.at : t + (step.wait || 0);
        if (step.line != null) {
          timers.push(setTimeout(() => { if (!closed) stream.emit('data', Buffer.from(step.line + '\n')); }, t));
        }
        if (step.end) timers.push(setTimeout(() => { if (!closed) stream.emit('end'); }, t));
      }
      return { data: stream };
    },
  };
}
const sse = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] });
const repeatSteps = (n, gap, mk) => Array.from({ length: n }, (_, i) => ({ wait: gap, line: mk(i) }));

function instantiate(axiosStub) {
  const { code } = load();
  // 只注入 bailianStream 需要的外部名字：axios、StringDecoder、Buffer
  const factory = new Function('axios', 'StringDecoder', 'Buffer', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'console', 'UC',
    code + '\nreturn { bailianStream, selfTimeoutError };');
  // bailianStream 属于 aegnt-agent 模块的一部分，源码函数依赖模块顶层的 usage-cost 统计器；
  // 这里截取源码单独测试时注入最小桩，避免无关的实时 Token 推送依赖造成 UC is not defined。
  const usageCounter = { live: () => 0, liveEnd: () => {} };
  return factory(axiosStub, StringDecoder, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, console, usageCounter);
}

async function runCase(script, opts) {
  const { bailianStream } = instantiate(fakeAxios(script));
  const deps = { BAILIAN_BASE: 'http://x', BAILIAN_API_KEY: 'k' };
  return bailianStream(deps, { model: 'm' }, Object.assign({ url: 'http://x/chat' }, opts));
}

test('正常流式：思考、正文、结束，正常返回内容', async () => {
  const script = [
    ...repeatSteps(3, 30, (i) => sse({ reasoning_content: '想' + i })),
    { wait: 30, line: sse({ content: '<html></html>' }) },
    { wait: 30, line: 'data: [DONE]' },
    { wait: 30, end: true },
  ];
  const r = await runCase(script, { stallMs: 300, thinkMs: 1000, maxChars: 10000 });
  assert.equal(r.message.content, '<html></html>');
  assert.ok(r.message.reasoning_content.length > 0);
});

test('卡住：一段正文之后长时间没有任何新内容 → stall', async () => {
  const script = [
    { wait: 10, line: sse({ content: 'ab' }) },
    { wait: 10000 , end: false },   // 之后什么都不发
  ];
  await assert.rejects(runCase(script, { stallMs: 200, thinkMs: 0, maxChars: 0 }), (e) => {
    assert.equal(e.selfTimeout, true);
    assert.equal(e.why, 'stall');
    assert.match(e.message, /没有任何新的思考或正文输出/);
    return true;
  });
});

test('跑偏：正文超过上限仍不结束 → runaway', async () => {
  const script = repeatSteps(50, 5, (i) => sse({ content: 'x'.repeat(20) }));
  await assert.rejects(runCase(script, { stallMs: 0, thinkMs: 0, maxChars: 100 }), (e) => {
    assert.equal(e.selfTimeout, true);
    assert.equal(e.why, 'runaway');
    return true;
  });
});

test('只思考不写正文：思考持续超过上限 → thinking（思考本身有进展，所以不是 stall）', async () => {
  const script = repeatSteps(200, 20, (i) => sse({ reasoning_content: '推' + i }));
  await assert.rejects(runCase(script, { stallMs: 500, thinkMs: 200, maxChars: 0 }), (e) => {
    assert.equal(e.selfTimeout, true);
    assert.equal(e.why, 'thinking');
    return true;
  });
});

test('错误文案：未知原因统一回到 idle 文案，不会吞掉原因', () => {
  const { selfTimeoutError } = instantiate(fakeAxios([]));
  assert.match(selfTimeoutError('nope', 0).message, /连续 300 秒没有返回任何内容/);   // 静默超时默认 5 分钟（AEGNT_IDLE_MS 可调），文案跟随配置
  assert.match(selfTimeoutError('hard', 20 * 60000).message, /20 分钟/);
});

test('回归：页面已写到 </html>，之后还在多说话 → 超长不丢页面（保留完整内容）', async () => {
  const html = '<!DOCTYPE html><html><body><script>1</script></body></html>';
  const babble = repeatSteps(40, 2, () => sse({ content: 'y'.repeat(20) }));
  const script = [{ wait: 0, line: sse({ content: html }) }, ...babble, { wait: 2, line: 'data: [DONE]' }];
  const { bailianStream } = instantiate(fakeAxios(script));
  const r = await bailianStream({ BAILIAN_BASE: 'http://x', BAILIAN_API_KEY: 'k' }, { model: 'm' },
    { url: 'http://x/chat', maxChars: 100 });
  assert.ok(r.message.content.includes('</html>'), '完整页面必须保留');
});
