/* [P1] 内存管理：通用 LRU Map 类，防止全局 Map 状态无限增长导致内存泄漏。
 *
 * 特性：
 * - 容量上限：达到 maxSize 时自动淘汰最久未使用的 entry
 * - O(1) get/set/delete：使用 JS Map 的插入顺序特性实现 LRU
 * - 可选 TTL：超过 ttlMs 毫秒未访问的 entry 在下次 get 时惰性淘汰
 * - 可选 onEvict 回调：被淘汰时通知调用方做清理
 *
 * 用法：
 *   const LRUMap = require('./lru-map');
 *   const cache = new LRUMap({ maxSize: 1000, ttlMs: 3600000 });
 *   cache.set('key', value);
 *   const v = cache.get('key'); // 命中时自动更新为最近使用
 *   cache.delete('key');
 */
'use strict';

class LRUMap {
  /**
   * @param {Object} opts
   * @param {number} [opts.maxSize=1000] - 最大容量
   * @param {number} [opts.ttlMs=0] - 过期时间毫秒（0=不过期）
   * @param {Function} [opts.onEvict] - 淘汰回调 (key, value) => void
   */
  constructor(opts) {
    const o = opts || {};
    this.maxSize = Math.max(1, Number(o.maxSize) || 1000);
    this.ttlMs = Math.max(0, Number(o.ttlMs) || 0);
    this.onEvict = typeof o.onEvict === 'function' ? o.onEvict : null;
    this._map = new Map(); // key -> { value, ts }
    this._hits = 0;
    this._misses = 0;
  }

  /** 获取值并标记为最近使用；不存在或已过期返回 undefined */
  get(key) {
    const entry = this._map.get(key);
    if (!entry) { this._misses++; return undefined; }
    // TTL 检查
    if (this.ttlMs > 0 && Date.now() - entry.ts > this.ttlMs) {
      this._map.delete(key);
      this._misses++;
      if (this.onEvict) try { this.onEvict(key, entry.value); } catch (_) { /* [P0] 故意忽略：onEvict回调异常不影响get */ }
      return undefined;
    }
    // 移到末尾（最近使用）：先删再插
    this._map.delete(key);
    entry.ts = Date.now();
    this._map.set(key, entry);
    this._hits++;
    return entry.value;
  }

  /** 设置值；超容量时淘汰最久未使用的 entry */
  set(key, value) {
    // 如果 key 已存在，先删除再重新插入以更新顺序
    if (this._map.has(key)) {
      this._map.delete(key);
    } else {
      // 新 key：检查容量
      while (this._map.size >= this.maxSize) {
        const oldest = this._map.keys().next();
        if (oldest.done) break;
        const evictKey = oldest.value;
        const evictEntry = this._map.get(evictKey);
        this._map.delete(evictKey);
        if (this.onEvict) try { this.onEvict(evictKey, evictEntry ? evictEntry.value : undefined); } catch (_) { /* [P0] 故意忽略：onEvict回调异常不影响set */ }
      }
    }
    this._map.set(key, { value, ts: Date.now() });
    return this;
  }

  /** 删除指定 key */
  delete(key) {
    const entry = this._map.get(key);
    if (entry) {
      this._map.delete(key);
      if (this.onEvict) try { this.onEvict(key, entry.value); } catch (_) { /* [P0] 故意忽略：onEvict回调异常不影响delete */ }
      return true;
    }
    return false;
  }

  /** 检查 key 是否存在（不更新访问时间） */
  has(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    if (this.ttlMs > 0 && Date.now() - entry.ts > this.ttlMs) {
      this._map.delete(key);
      if (this.onEvict) try { this.onEvict(key, entry.value); } catch (_) { /* [P0] 故意忽略：onEvict回调异常不影响has */ }
      return false;
    }
    return true;
  }

  /** 当前大小 */
  get size() { return this._map.size; }

  /** 清空所有 entry */
  clear() {
    if (this.onEvict) {
      for (const [k, e] of this._map) {
        try { this.onEvict(k, e.value); } catch (_) { /* [P0] 故意忽略：批量清理时单个回调失败不影响其他 */ }
      }
    }
    this._map.clear();
  }

  /** 获取统计信息 */
  stats() {
    return {
      size: this._map.size,
      maxSize: this.maxSize,
      hits: this._hits,
      misses: this._misses,
      hitRate: (this._hits + this._misses) > 0
        ? Math.round(this._hits / (this._hits + this._misses) * 100)
        : 0,
    };
  }

  /** 迭代器：按从旧到新顺序 */
  *[Symbol.iterator]() {
    for (const [k, e] of this._map) yield [k, e.value];
  }

  keys() { return this._map.keys(); }
  values() { const self = this; return (function* () { for (const [, e] of self._map) yield e.value; })(); }
}

module.exports = LRUMap;
