'use strict';
/**
 * 声音设置（每个登录用户各自一份，存在用户资料 profile.voice 里，随 MySQL 的 profiles.profile JSON 走）。
 *
 *   GET  /api/voice       -> { voice: { on, voiceId, speedOffset, pitchOffset, volumeOffset } | null }
 *   POST /api/voice/save  { on?, voiceId?, speedOffset?, pitchOffset?, volumeOffset? }   合并保存
 *
 * 控制台「人设 → 声音」里改的设置、语音朗读开关都存这里；换设备 / 清缓存后登录会自动取回。
 */
const RANGE = { speedOffset: [-4, 5], pitchOffset: [-5, 5], volumeOffset: [-5, 5] };
const VOICE_ID = /^qwen:[A-Za-z0-9_.\-]{1,60}$/;

const num = (v, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0; };
function normalize(v) {
  v = v && typeof v === 'object' ? v : {};
  const out = { on: v.on !== false, voiceId: VOICE_ID.test(String(v.voiceId || '')) ? String(v.voiceId) : '' };
  Object.keys(RANGE).forEach((k) => { out[k] = num(v[k], RANGE[k][0], RANGE[k][1]); });
  return out;
}

function create({ loadUserDataSync, saveUserData }) {
  const fail = (m, c) => Object.assign(new Error(m), { statusCode: c || 400 });
  function get(sub) {
    const data = loadUserDataSync(String(sub));
    const v = data && data.profile && data.profile.voice;
    return v && typeof v === 'object' ? normalize(v) : null;
  }
  function save(sub, body) {
    sub = String(sub);
    const data = loadUserDataSync(sub);
    if (!data || !data.profile) throw fail('账号不存在', 404);
    const cur = data.profile.voice && typeof data.profile.voice === 'object' ? data.profile.voice : {};
    const next = normalize(Object.assign({}, cur, body && typeof body === 'object' ? body : {}));
    data.profile.voice = next;
    saveUserData(sub, data);
    return next;
  }
  async function handle(req, res, { sess, readBody }) {
    const url = req.url.split('?')[0];
    if (url !== '/api/voice' && url !== '/api/voice/save') return false;
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); return true; };
    if (!sess) return send(401, { error: '请先登录' });
    try {
      if (req.method === 'GET' && url === '/api/voice') return send(200, { voice: get(sess.sub) });
      if (req.method === 'POST' && url === '/api/voice/save') return send(200, { voice: save(sess.sub, await readBody(req, 8 * 1024)) });
      return send(405, { error: 'method not allowed' });
    } catch (e) { return send(e.statusCode || 400, { error: e.message || '失败' }); }
  }
  return { get, save, handle };
}

module.exports = { create, normalize };
