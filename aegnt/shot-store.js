/* [P8] 浏览器截图仓库：让 browser 的 upload 动作能把「刚才截的图」交给网页（source=screenshot）。
 * 以前 upload 只认 generated / upload / library / url，浏览器自己截的图不在其中，导致「截图发给点点 ai」这类任务走进死胡同。
 *
 * 规则：
 *  - 按账号（owner）隔离；每个账号最多留 4 张「主动截的图」（screenshot 动作或 full_page）+ 1 张「自动最终状态图」。
 *  - 自动最终状态图每次 browser 调用都会拍，所以单独占一个位置，不会把主动截的图挤掉。
 *  - 30 分钟没人用就整体丢弃；账号数最多 20 个（LRU）。内存上限约 20 × 5 × 0.4MB。
 *  - pick(owner, name)：name 为空 → 最近一张主动截图，没有就取最近一张自动图；name 非空 → 按 label 包含匹配，最新的优先。
 */
'use strict';
const LRUMap = require('../core/lru-map');

const KEPT_MAX = 4;
const MAX_BYTES = 8 * 1024 * 1024;

class ShotStore {
  constructor(opts) {
    const o = opts || {};
    this.now = typeof o.now === 'function' ? o.now : Date.now;
    this.ttlMs = o.ttlMs || 30 * 60000;
    this._owners = new LRUMap({ maxSize: o.maxOwners || 20, ttlMs: this.ttlMs });
  }

  /** shot: { buf:Buffer, mime?:string, label?:string, kept?:boolean } */
  put(owner, shot) {
    if (!shot || !Buffer.isBuffer(shot.buf) || !shot.buf.length || shot.buf.length > MAX_BYTES) return false;
    const key = String(owner || 'anon');
    let rec = this._owners.get(key);
    if (!rec) { rec = { kept: [], auto: null }; this._owners.set(key, rec); }
    const item = { buf: shot.buf, mime: shot.mime || 'image/jpeg', label: String(shot.label || ''), at: this.now() };
    if (shot.kept) {
      rec.kept.push(item);
      if (rec.kept.length > KEPT_MAX) rec.kept.shift();
    } else {
      rec.auto = item;
    }
    return true;
  }

  /** 取一张图；没有可用的返回 null */
  pick(owner, name) {
    const rec = this._owners.get(String(owner || 'anon'));
    if (!rec) return null;
    const alive = (s) => s && this.now() - s.at <= this.ttlMs;
    const want = String(name || '').trim().toLowerCase();
    if (want) {
      for (let i = rec.kept.length - 1; i >= 0; i--) if (alive(rec.kept[i]) && rec.kept[i].label.toLowerCase().includes(want)) return rec.kept[i];
      if (alive(rec.auto) && rec.auto.label.toLowerCase().includes(want)) return rec.auto;
      return null;
    }
    for (let i = rec.kept.length - 1; i >= 0; i--) if (alive(rec.kept[i])) return rec.kept[i];
    return alive(rec.auto) ? rec.auto : null;
  }

  /** 列出当前有哪些图（给报错信息用，让模型知道能写什么 name） */
  labels(owner) {
    const rec = this._owners.get(String(owner || 'anon'));
    if (!rec) return [];
    const out = rec.kept.filter((s) => this.now() - s.at <= this.ttlMs).map((s) => s.label || '(无标签)');
    if (rec.auto && this.now() - rec.auto.at <= this.ttlMs) out.push(rec.auto.label || '最终状态');
    return out;
  }

  clear(owner) { this._owners.delete(String(owner || 'anon')); }
}

module.exports = { ShotStore, KEPT_MAX };
