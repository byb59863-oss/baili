/**
 * core/swallow.js —— 「允许失败但必须留痕」的统一入口（替代空 catch）。
 *
 * 用法：
 *   try { fs.unlinkSync(tmp); } catch (e) { swallow('wenjian.unlink', e); }
 *   try { await p.query('CREATE INDEX ...'); } catch (e) { swallow('xiaoxi.index', e, { expect: ['ER_DUP_KEYNAME'] }); }
 *   try { fs.writeFileSync(f, data); } catch (e) { swallow('store.write', e, { level: 'error' }); }
 *
 * 规则：
 *   - 从不抛出；调用方的原有控制流不变。
 *   - err.code 在 expect 里（默认 ENOENT 等「文件本来就不在」）→ debug，不刷屏。
 *   - 其它错误按 level 记录（默认 warn；写盘/落库/审计类用 'error'）。
 *   - 同一 tag+错误 60 秒内只记一次，防止循环里刷爆日志；被压掉的次数会在下次记录时带上。
 *   - 只记录 code 和截断后的 message，不记录 err.stack / 请求体，避免把密钥写进日志。
 */
'use strict';

const log = require('./logger');
const { redact } = require('./redact');

const DEFAULT_EXPECT = ['ENOENT', 'ENOTDIR'];
const DEDUPE_MS = 60 * 1000;
const MAX_KEYS = 500;
const _seen = new Map(); // key -> { at, suppressed }

function swallow(tag, err, opts) {
  try {
    const o = opts || {};
    const expect = o.expect || DEFAULT_EXPECT;
    const code = err && (err.code || err.errno) ? String(err.code || err.errno) : '';
    const expected = !!code && expect.indexOf(code) >= 0;
    const level = expected ? 'debug' : (o.level === 'error' ? 'error' : o.level === 'debug' ? 'debug' : 'warn');
    const msg = redact(String((err && err.message) || err || '')).replace(/\s+/g, ' ').slice(0, 200);
    const key = tag + '|' + code + '|' + msg.slice(0, 60);
    const now = Date.now();
    const prev = _seen.get(key);
    if (prev && now - prev.at < DEDUPE_MS) { prev.suppressed++; return; }
    const suppressed = prev ? prev.suppressed : 0;
    if (_seen.size >= MAX_KEYS) _seen.delete(_seen.keys().next().value);
    _seen.set(key, { at: now, suppressed: 0 });
    log[level]('[swallow] ' + tag + (code ? ' ' + code : '') + ': ' + msg + (suppressed ? ' (期间重复 ' + suppressed + ' 次)' : ''));
  } catch (_) { /* swallow 自己绝不能抛 */ }
}

// 测试用：清空去重表
swallow._reset = () => _seen.clear();

module.exports = swallow;
module.exports.swallow = swallow;
