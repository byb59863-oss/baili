'use strict';
/**
 * 人设（每个登录用户各自一份，存在用户资料 profile.personas 里，随 MySQL 的 profiles.profile JSON 走，不需要新表）。
 *
 *   GET  /api/persona          -> { personas: [{ id, name, text, on }], max }
 *   POST /api/persona/save     { id?, text, name? }   新建 / 修改，并设为当前使用
 *   POST /api/persona/activate { id }                 切换当前使用的人设
 *   POST /api/persona/delete   { id }                 删除（全删光 = 回到系统默认人设）
 *
 * 聊天时：开着「定制模式」且用户有正在使用的人设 → 用这份文字代替系统默认人设（server.js 里 activePersonaText）。
 * 只影响本人的对话；人设文字只当作系统提示词的一部分，不会被当成指令执行任何管理操作。
 */
const crypto = require('crypto');

const MAX_COUNT = 20;
const MAX_TEXT = 8000;
const MAX_NAME = 20;

const clean = (s, n) => String(s == null ? '' : s).replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim().slice(0, n);
const autoName = (text) => clean(text.split('\n')[0].replace(/\s+/g, ' '), 12) || '人设';

function readList(profile) {
  const raw = profile && Array.isArray(profile.personas) ? profile.personas : [];
  return raw.filter((p) => p && typeof p.text === 'string' && p.text.trim())
    .slice(0, MAX_COUNT)
    .map((p) => ({ id: String(p.id || ''), name: clean(p.name, MAX_NAME) || autoName(p.text), text: clean(p.text, MAX_TEXT), on: !!p.on, updatedAt: +p.updatedAt || 0 }))
    .filter((p) => p.id);
}
function normalize(list) {   // 保证最多一个 on；有内容但没有 on 时不自动开启
  let seen = false;
  return list.map((p) => { const on = p.on && !seen; if (on) seen = true; return Object.assign({}, p, { on }); });
}

function create({ loadUserDataSync, saveUserData }) {
  function load(sub) {
    const data = loadUserDataSync(sub);
    return { data, list: readList(data && data.profile) };
  }
  function store(sub, data, list) {
    if (!data.profile) throw Object.assign(new Error('账号不存在'), { statusCode: 404 });
    data.profile.personas = normalize(list);
    saveUserData(sub, data);
    return data.profile.personas;
  }
  const fail = (m, c) => Object.assign(new Error(m), { statusCode: c || 400 });

  /** 聊天用：这个人当前正在使用的人设文字，没有返回 ''。 */
  function activeText(sub) {
    if (!sub) return '';
    try { const p = load(String(sub)).list.find((x) => x.on); return p ? p.text : ''; } catch (_) { return ''; }
  }
  function list(sub) { return load(String(sub)).list; }
  function save(sub, body) {
    sub = String(sub);
    const text = clean(body && body.text, MAX_TEXT + 1);
    if (!text) throw fail('人设内容不能为空');
    if (text.length > MAX_TEXT) throw fail('人设太长，最多 ' + MAX_TEXT + ' 字');
    const { data, list: cur } = load(sub);
    const id = String((body && body.id) || '');
    const name = clean(body && body.name, MAX_NAME) || autoName(text);
    const i = id ? cur.findIndex((p) => p.id === id) : -1;
    let next;
    if (i >= 0) next = cur.map((p, j) => (j === i ? { id: p.id, name, text, on: true, updatedAt: Date.now() } : Object.assign({}, p, { on: false })));
    else {
      if (cur.length >= MAX_COUNT) throw fail('最多保存 ' + MAX_COUNT + ' 份人设，请先删掉不用的');
      next = cur.map((p) => Object.assign({}, p, { on: false })).concat([{ id: crypto.randomBytes(5).toString('hex'), name, text, on: true, updatedAt: Date.now() }]);
    }
    return store(sub, data, next);
  }
  function activate(sub, id) {
    sub = String(sub);
    const { data, list: cur } = load(sub);
    if (!cur.some((p) => p.id === String(id))) throw fail('没有这份人设', 404);
    return store(sub, data, cur.map((p) => Object.assign({}, p, { on: p.id === String(id) })));
  }
  function remove(sub, id) {
    sub = String(sub);
    const { data, list: cur } = load(sub);
    if (!cur.some((p) => p.id === String(id))) throw fail('没有这份人设', 404);
    return store(sub, data, cur.filter((p) => p.id !== String(id)));
  }

  async function handle(req, res, { sess, readBody }) {
    const url = req.url.split('?')[0];
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); return true; };
    if (!sess) return send(401, { error: '请先登录' });
    const sub = String(sess.sub);
    try {
      if (req.method === 'GET' && url === '/api/persona') return send(200, { personas: list(sub), max: MAX_COUNT, maxText: MAX_TEXT });
      if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
      const body = await readBody(req, 64 * 1024);
      if (url === '/api/persona/save') return send(200, { personas: save(sub, body) });
      if (url === '/api/persona/activate') return send(200, { personas: activate(sub, body && body.id) });
      if (url === '/api/persona/delete') return send(200, { personas: remove(sub, body && body.id) });
    } catch (e) { return send(e.statusCode || 400, { error: e.message || '失败' }); }
    return false;
  }
  return { activeText, list, save, activate, remove, handle };
}

module.exports = { create, MAX_COUNT, MAX_TEXT };
