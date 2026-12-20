'use strict';
// 彻底删除：服务器记录和本体、云盘里这份和同内容副本都删掉；重启对账、补库脚本都不能把它带回来
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { DatabaseSync } = require('node:sqlite');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wjdel-'));
const W = require('../files/wenjian');

const db = new DatabaseSync(':memory:');
const pool = {
  async query(sql, a = []) {
    const s = sql.replace(/\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4/, ')').replace(/^INSERT IGNORE/, 'INSERT OR IGNORE');
    if (/^\s*(CREATE|ALTER)/.test(s)) { db.exec(s); return [[]]; }
    const st = db.prepare(s);
    if (/^\s*SELECT/.test(s)) return [st.all(...a)];
    return [{ affectedRows: Number(st.run(...a).changes) }];
  },
};
const drive = new Map(); let seq = 0, offline = false;
const addCopy = (name, body) => { const id = 'g' + (++seq); drive.set(id, { id, name, body, size: body.length, sha256Checksum: crypto.createHash('sha256').update(body).digest('hex'), createdTime: new Date().toISOString(), trashed: false }); return id; };
const idOf = (url) => decodeURIComponent(url.split('/files/')[1].split('?')[0]);
const down = () => { if (offline) throw Object.assign(new Error('network'), { response: { status: 503 } }); };
const http = {
  async get(url) {
    if (url.endsWith('/files')) { down(); return { data: { files: Array.from(drive.values()).filter((f) => !f.trashed) } }; }
    return { data: { id: 'folder', trashed: false, storageQuota: {} } };
  },
  async post() { return { data: { access_token: 't', expires_in: 3600 }, headers: {} }; },
  async delete(url) { down(); drive.delete(idOf(url)); return {}; },
  async patch(url) { down(); drive.get(idOf(url)).trashed = true; return {}; },
  async put() { return { data: Readable.from([]) }; },
};
const keys = { derived: () => Buffer.alloc(32, 1), legacy: () => [] };
W.init({ getPool: () => pool, noTimers: true, log: (m) => process.env.WJLOG && console.log(m), isDevSub: () => true, gdClientId: 'a', gdClientSecret: 'b', http, keys, driveOnly: false, readBody: async (r) => r.body });
const del = async (ids) => {
  let out = '';
  await W.handle({ method: 'POST', url: '/api/wenjian/delete', body: { ids }, headers: {} }, { writeHead() {}, end(s) { out = s; } }, { sub: 'u' });
  return JSON.parse(out);
};
const count = () => db.prepare('SELECT COUNT(*) AS n FROM baili_wj_files').get().n;
const connect = () => {
  const iv = Buffer.alloc(12, 2), c = crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32, 1), iv);
  const body = Buffer.concat([c.update('rt'), c.final()]);
  db.prepare("INSERT INTO baili_wj_gdrive (owner_key,email,refresh_token,folder_name,folder_id,err,broken,connected_at,appdata) VALUES ('u','a@b',?,'f','folder','',0,0,0)")
    .run([iv, c.getAuthTag(), body].map((x) => x.toString('base64')).join('.'));
};
const token = () => 't';

test('删除后云盘里的这份和重复副本都永久删除，对账、补库不再带回来；重新上传照常', async () => {
  const body = Buffer.from('<html>1</html>');
  const { id } = await W._put('u', { name: 'index.html', buf: body, tier: 'stash' }, 1e6);
  connect();
  const main = addCopy('index.html', body); addCopy('index (1).html', body); addCopy('index.html', body);
  const other = addCopy('other.html', Buffer.from('keep'));
  db.prepare('UPDATE baili_wj_files SET gd_id=? WHERE id=?').run(main, id);

  const r = await del([id]);
  assert.deepStrictEqual([r.deleted, r.drivePending], [1, false]);
  assert.strictEqual(count(), 0);
  assert.deepStrictEqual(Array.from(drive.keys()), [other]);

  addCopy('index.html', body);   // 删完以后又冒出一个副本（比如删除时正在上传）
  await W._gdRecover(pool, 'u', token());   // = 重启后的对账
  assert.deepStrictEqual(Array.from(drive.keys()), [other]);
  assert.strictEqual(count(), 1);   // 只补回没删过的那个

  assert.strictEqual((await W._put('u', { name: 'index.html', buf: body, tier: 'stash', skipDeleted: true }, 1e6)).deleted, true);
  assert.strictEqual(count(), 1);
  assert.strictEqual((await W._put('u', { name: 'index.html', buf: body, tier: 'stash' }, 1e6)).dup, false);
  assert.strictEqual(count(), 2);
});

test('云盘暂时连不上：返回 drivePending，恢复后对账删干净、不复活', async () => {
  const body = Buffer.from('offline-case');
  const { id } = await W._put('u', { name: 'x.txt', buf: body, tier: 'stash' }, 1e6);
  const g = addCopy('x.txt', body); addCopy('x.txt', body);
  db.prepare('UPDATE baili_wj_files SET gd_id=? WHERE id=?').run(g, id);
  offline = true;
  const before = count();
  assert.strictEqual((await del([id])).drivePending, true);
  offline = false;
  await W._gdRecover(pool, 'u', token());
  assert.strictEqual(count(), before - 1);
  assert.ok(!Array.from(drive.values()).some((f) => f.name === 'x.txt'));
});
