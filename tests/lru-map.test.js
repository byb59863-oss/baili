// [P3] 质量保障：测试覆盖 — LRUMap 单元测试
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const LRUMap = require('../core/lru-map');

describe('LRUMap', () => {
  test('基本 get/set/delete 操作', () => {
    const map = new LRUMap({ maxSize: 10 });
    map.set('a', 1);
    map.set('b', 2);
    assert.equal(map.get('a'), 1);
    assert.equal(map.get('b'), 2);
    assert.equal(map.size, 2);
    map.delete('a');
    assert.equal(map.get('a'), undefined);
    assert.equal(map.size, 1);
  });

  test('容量上限自动淘汰最久未使用', () => {
    const map = new LRUMap({ maxSize: 3 });
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    assert.equal(map.size, 3);
    // 访问 a 使其变为最近使用
    map.get('a');
    // 添加 d，应淘汰 b（最久未使用）
    map.set('d', 4);
    assert.equal(map.size, 3);
    assert.equal(map.get('b'), undefined);
    assert.equal(map.get('a'), 1);
    assert.equal(map.get('c'), 3);
    assert.equal(map.get('d'), 4);
  });

  test('TTL 过期淘汰', async () => {
    const map = new LRUMap({ maxSize: 10, ttlMs: 50 });
    map.set('a', 1);
    assert.equal(map.get('a'), 1);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(map.get('a'), undefined);
  });

  test('onEvict 回调', () => {
    const evicted = [];
    const map = new LRUMap({ maxSize: 2, onEvict: (k, v) => evicted.push([k, v]) });
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3); // 应淘汰 a
    assert.equal(evicted.length, 1);
    assert.deepEqual(evicted[0], ['a', 1]);
  });

  test('has() 不更新访问时间', () => {
    const map = new LRUMap({ maxSize: 2 });
    map.set('a', 1);
    map.set('b', 2);
    map.has('a'); // 不更新顺序
    map.set('c', 3); // 应淘汰 a（因为 has 不更新顺序）
    assert.equal(map.get('a'), undefined);
    assert.equal(map.get('b'), 2);
  });

  test('stats() 返回命中率', () => {
    const map = new LRUMap({ maxSize: 10 });
    map.set('a', 1);
    map.get('a'); // hit
    map.get('b'); // miss
    const s = map.stats();
    assert.equal(s.hits, 1);
    assert.equal(s.misses, 1);
    assert.equal(s.hitRate, 50);
  });

  test('clear() 清空所有 entry', () => {
    const map = new LRUMap({ maxSize: 10 });
    map.set('a', 1);
    map.set('b', 2);
    map.clear();
    assert.equal(map.size, 0);
    assert.equal(map.get('a'), undefined);
  });

  test('迭代器按从旧到新顺序', () => {
    const map = new LRUMap({ maxSize: 10 });
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    const keys = [...map].map(([k]) => k);
    assert.deepEqual(keys, ['a', 'b', 'c']);
  });

  test('更新已有 key 移到末尾', () => {
    const map = new LRUMap({ maxSize: 3 });
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    map.set('a', 10); // 更新 a，移到末尾
    map.set('d', 4); // 应淘汰 b
    assert.equal(map.get('b'), undefined);
    assert.equal(map.get('a'), 10);
  });
});
