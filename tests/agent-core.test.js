// [P3] 质量保障：测试覆盖 — ReAct核心循环单元测试
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { compactHistory, parseToolArgs, summarizeObservation, reviewStepsJson } = require('../aegnt/aegnt-agent');

describe('ReAct 核心循环', () => {
  describe('compactHistory', () => {
    test('保留最近6条消息不压缩', () => {
      const messages = [];
      for (let i = 0; i < 10; i++) {
        messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'msg-' + i });
      }
      compactHistory(messages, 'test-sess-1');
      // 最后6条应保持不变
      assert.equal(messages[9].content, 'msg-9');
      assert.equal(messages[8].content, 'msg-8');
    });

    test('压缩旧的长tool消息', () => {
      const messages = [
        { role: 'system', content: 'sys' },
        { role: 'tool', content: 'x'.repeat(2000) },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: 'u' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a3' },
        { role: 'user', content: 'u3' },
      ];
      compactHistory(messages, 'test-sess-2');
      // 第1条tool消息应被压缩
      assert.ok((messages[1].content.length) < (2000));
      assert.ok((messages[1].content).includes('已压缩'));
    });

    test('旧的完全重复工具结果折叠，最近结果保留', () => {
      const result = 'same result '.repeat(30);
      const messages = [
        { role: 'system', content: 'sys' },
        { role: 'tool', name: 'web_search', content: result },
        ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: 'recent-' + i })),
        { role: 'tool', name: 'web_search', content: result },
      ];
      compactHistory(messages, 'test-dedupe-1');
      assert.match(messages[1].content, /完全相同/);
      assert.equal(messages[messages.length - 1].content, result);
    });

    test('删除旧assistant的reasoning_content', () => {
      const messages = [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: 'old', reasoning_content: 'thinking...' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'u3' },
        { role: 'assistant', content: 'a3' },
        { role: 'user', content: 'u4' },
      ];
      compactHistory(messages, 'test-sess-3');
      assert.equal(messages[1].reasoning_content, undefined);
    });
  });

  describe('parseToolArgs', () => {
    test('合法JSON正常解析', () => {
      const r = parseToolArgs('{"key":"value","num":42}');
      assert.equal(r.ok, true);
      assert.equal(r.args.key, 'value');
      assert.equal(r.args.num, 42);
    });

    test('空字符串返回空对象', () => {
      const r = parseToolArgs('');
      assert.equal(r.ok, true);
      assert.deepEqual(r.args, {});
    });

    test('Markdown围栏包裹的JSON', () => {
      const r = parseToolArgs('```json\n{"a":1}\n```');
      assert.equal(r.ok, true);
      assert.equal(r.args.a, 1);
    });

    test('尾随逗号修复', () => {
      const r = parseToolArgs('{"a":1,"b":2,}');
      assert.equal(r.ok, true);
      assert.equal(r.args.b, 2);
    });

    test('完全无效JSON返回ok:false', () => {
      const r = parseToolArgs('not json at all {{{');
      assert.equal(r.ok, false);
    });
  });

  describe('summarizeObservation', () => {
    test('短文本原样返回', () => {
      const r = summarizeObservation('short result');
      assert.equal(r, 'short result');
    });

    test('超长文本截断', () => {
      const long = 'x'.repeat(20000);
      const r = summarizeObservation(long);
      assert.ok((r.length) < (20000));
      assert.ok((r).includes('已截断'));
    });

    test('JSON对象智能压缩', () => {
      const obj = { data: 'x'.repeat(20000), items: Array(100).fill('item') };
      const r = summarizeObservation(JSON.stringify(obj));
      assert.ok((r.length) < (JSON.stringify(obj).length));
    });
  });

  describe('reviewStepsJson', () => {
    test('空步骤返回空数组', () => {
      assert.equal(reviewStepsJson([], 5000), '[]');
    });

    test('少量步骤在budget内直接返回', () => {
      const steps = [
        { tool: 'web_search', ok: true, args: { query: 'test' }, preview: 'found 3 results' },
      ];
      const r = reviewStepsJson(steps, 5000);
      assert.ok((r).includes('web_search'));
      assert.equal(JSON.parse(r).length, 1);
    });

    test('大量步骤超budget时截断', () => {
      const steps = Array(30).fill(null).map((_, i) => ({
        tool: 'tool_' + i, ok: true, args: { data: 'x'.repeat(200) }, preview: 'result-' + i + '-'.repeat(300),
      }));
      const r = reviewStepsJson(steps, 2000);
      assert.ok((r.length) <= (3000)); // 允许一定余量
    });
  });
});
