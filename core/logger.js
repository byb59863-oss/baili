/**
 * Baili Aegnt v3.0 — 统一日志分级模块
 * 
 * 【P2-11 新增】替代散落的 console.log/console.warn，支持环境变量 LOG_LEVEL 控制。
 * 级别：debug < info < warn < error < silent（默认 info）
 * 
 * 用法：
 *   const log = require('./core/logger');
 *   log.debug('[agent] step details', { step: 1 });
 *   log.info('[auth] user logged in', { sub: 'xxx' });
 *   log.warn('[model] quota exhausted', { model: 'deepseek-flash' });
 *   log.error('[db] connection failed', err);
 */
'use strict';

const { redact } = require('./redact');
const LEVELS = ['debug', 'info', 'warn', 'error', 'silent'];

function getLevelIndex() {
  const envLevel = (process.env.LOG_LEVEL || process.env.BAILI_LOG_LEVEL || 'info').toLowerCase();
  const idx = LEVELS.indexOf(envLevel);
  return idx >= 0 ? idx : 1;
}

let _currentLevel = getLevelIndex();

function formatMsg(level, msg, args) {
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  let extra = '';
  if (args.length > 0) {
    try {
      extra = ' ' + args.map(a => {
        if (a instanceof Error) return a.message;
        if (typeof a === 'object') return JSON.stringify(a).slice(0, 500);
        return String(a);
      }).join(' ');
    } catch (_) {
      extra = ' ' + args.map(String).join(' ');
    }
  }
  return redact(`[${ts}] [${level}] ${msg}${extra}`); // 密钥不进日志：统一脱敏
}

const logger = {
  setLevel(level) {
    const idx = LEVELS.indexOf(level);
    if (idx >= 0) _currentLevel = idx;
  },
  getLevel() { return LEVELS[_currentLevel]; },
  debug(msg, ...args) { if (_currentLevel <= 0) console.log(formatMsg('DEBUG', msg, args)); },
  info(msg, ...args) { if (_currentLevel <= 1) console.log(formatMsg('INFO', msg, args)); },
  warn(msg, ...args) { if (_currentLevel <= 2) console.warn(formatMsg('WARN', msg, args)); },
  error(msg, ...args) { if (_currentLevel <= 3) console.error(formatMsg('ERROR', msg, args)); },
};

module.exports = logger;
