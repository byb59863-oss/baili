/*
 * 按用途派生密钥（审计 SEC-07）。
 * 以前一个 SESSION_SECRET 同时用来：签登录会话、签下载 / 媒体链接、加密谷歌云盘令牌。
 * 轮换它会让全站登出、链接失效、所有人的云盘授权无法解密。
 *
 * 现在：
 *   derived(purpose)  HKDF-SHA256(主密钥, info=purpose)，每种用途一把独立的 key。
 *                     想单独轮换某一种用途：设环境变量 BAILI_KEY_<用途大写>（如 BAILI_KEY_SESSION），只影响这一种。
 *   legacy()          旧做法（直接用主密钥）：过渡期内仍然接受 / 解得开旧数据。
 *                     过渡期结束后设 BAILI_LEGACY_KEYS=0，旧签名和旧密文就不再认。
 *   raw(purpose)      长期有效链接（站点分享 /s/…）要求签名值不变，继续用主密钥原值；
 *                     需要单独轮换时设 BAILI_KEY_<用途大写>。
 *
 * 云盘令牌的迁移：gdDec 用旧密钥解开时会标记 legacy，wenjian.js 随即用新密钥重新加密写回数据库，
 * 所以只要用户用过一次云盘，之后轮换 SESSION_SECRET 就不会再让这条授权失效。
 */
'use strict';
const crypto = require('crypto');

let MASTER = '';
const cache = new Map();

function init(master) { MASTER = String(master || ''); cache.clear(); }
const legacyOn = () => process.env.BAILI_LEGACY_KEYS !== '0';
const envOf = (purpose) => process.env['BAILI_KEY_' + String(purpose).toUpperCase().replace(/[^A-Z0-9]/g, '_')] || '';

function derived(purpose) {
  const ikm = envOf(purpose) || MASTER;
  const ck = purpose + '|' + ikm;
  let k = cache.get(ck);
  if (!k) {
    k = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(ikm, 'utf8'), Buffer.from('baili-key-v1'), Buffer.from(String(purpose)), 32));
    cache.set(ck, k);
  }
  return k;
}
/** 旧密钥列表：过渡期内为 [主密钥]，关闭后为空 */
function legacy() { return legacyOn() && MASTER ? [MASTER] : []; }
function raw(purpose) { return envOf(purpose) || MASTER; }

/** HMAC-SHA256（base64url）：先用新 key；verify 时可以再试旧 key */
const { b64u } = require('./util');
function hmac(purpose, data) { return b64u(crypto.createHmac('sha256', derived(purpose)).update(data).digest()); }
function hmacLegacy(data) { return legacy().map((k) => b64u(crypto.createHmac('sha256', k).update(data).digest())); }
/** sig 是否匹配新 key 或（过渡期内）旧 key */
function hmacOk(purpose, data, sig) {
  const s = String(sig || '');
  const eq = (x) => x.length === s.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(s));
  return eq(hmac(purpose, data)) || hmacLegacy(data).some(eq);
}

module.exports = { init, derived, legacy, raw, hmac, hmacOk };
