/* 启动时检查关键密钥的强度（审计 SEC-02）：只看长度，不打印值。弱的只告警，不阻止启动（避免一次配置失误让站点起不来）。
 * BAILI_STRICT_SECRETS=1 时，弱 SESSION_SECRET 直接拒绝启动。 */
'use strict';
const MIN = { SESSION_SECRET: 32, DEV_PASSWORD: 12, PHONE_TOKEN: 24, SMS_RELAY_SECRET: 24, DB_PASSWORD: 12, GOOGLE_CLIENT_SECRET: 16, AEGNT_TEST_PASSWORD: 12, AEGNT_GOOGLE_PASSWORD: 12 };

function check(get) {
  const weak = [];
  for (const [k, n] of Object.entries(MIN)) {
    const v = String(get(k) || '');
    if (v && v.length < n) weak.push(k + '（' + v.length + ' 位，至少 ' + n + ' 位）');
  }
  if (weak.length) console.warn('⚠️ 这些密钥太短，请换成随机生成的长密钥：' + weak.join('、'));
  // 严格模式：会话密钥与对外端点密钥（手机 WS / 短信转发 HMAC）任一太短都拒绝启动——
  // 这两个端点暴露在公网，7 位 token 可在线爆破（且 PHONE_TOKEN 已明文进 nginx 日志，必须轮换）。
  const STRICT = ['SESSION_SECRET', 'PHONE_TOKEN', 'SMS_RELAY_SECRET'];
  if (process.env.BAILI_STRICT_SECRETS === '1' && weak.some((w) => STRICT.some((k) => w.startsWith(k)))) {
    console.error('关键密钥太短（' + weak.join('、') + '），BAILI_STRICT_SECRETS=1，拒绝启动'); process.exit(1);
  }
  return weak;
}
module.exports = { check, MIN };
