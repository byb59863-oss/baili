// 文件库 AI 工具的可见范围：当前页面 + 缓存里 AI 自己产出的文件（录屏 / 转码 / 下载）；用户上传 / 自动归档的缓存不开放
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wj-test-'));
const W = require('../files/wenjian');

const OWNER = 'u1';
const rows = [
  { id: 'a'.repeat(24), owner_key: OWNER, kind: 'html', name: 'page-file.html', size: 10, source: 'upload', tier: 'page', created_at: 1000 },
  { id: 'b'.repeat(24), owner_key: OWNER, kind: 'video', name: 'rec-20261125115000.mp4', size: 700000, source: 'browser', tier: 'stash', created_at: 3000 },
  { id: 'c'.repeat(24), owner_key: OWNER, kind: 'image', name: '聊天图片-x.png', size: 20, source: 'chat', tier: 'stash', created_at: 2000 },
  { id: 'e'.repeat(24), owner_key: OWNER, kind: 'archive', name: 'chat-upload.zip', size: 1800000, source: 'chat-zip', tier: 'stash', created_at: 5000 },
  { id: 'd'.repeat(24), owner_key: 'someone-else', kind: 'video', name: 'other-user.mp4', size: 5, source: 'browser', tier: 'stash', created_at: 4000 },
];
// 极简假库：只认「用哪个可见范围」这一点（SQL 里写的是 tier='page' 还是 AI 可见集合），按它在内存里过滤
const AI_SET = (r) => r.tier === 'page' || (r.tier === 'stash' && (r.source === 'browser' || r.source === 'chat-zip'));
const seen = [];
const fake = {
  async query(sql, args) {
    seen.push(sql);
    const aiVis = /tier='page' OR \(tier='stash' AND source IN \('browser','chat-zip'\)\)/.test(sql);
    const pageOnly = !aiVis && /tier='page'/.test(sql);
    const vis = aiVis ? AI_SET : pageOnly ? (r) => r.tier === 'page' : () => true;
    if (/COUNT\(\*\) AS n FROM .*tier='stash' AND source IN/.test(sql)) return [[{ n: rows.filter((r) => r.owner_key === args[0] && r.tier === 'stash' && (r.source === 'browser' || r.source === 'chat-zip')).length }]];
    if (/SELECT kind, COUNT\(\*\)/.test(sql)) { const m = {}; rows.filter((r) => r.owner_key === args[0] && r.tier === 'page').forEach((r) => { m[r.kind] = (m[r.kind] || 0) + 1; }); return [Object.keys(m).map((k) => ({ kind: k, n: m[k] }))]; }
    if (/WHERE id=\? AND owner_key=\?/.test(sql)) return [rows.filter((r) => r.id === args[0] && r.owner_key === args[1] && vis(r))];
    if (/WHERE owner_key=\? AND .*\(name=\? OR name LIKE \?\)/.test(sql)) return [rows.filter((r) => r.owner_key === args[0] && vis(r) && (r.name === args[1] || r.name.includes(String(args[2]).replace(/%/g, ''))))];
    if (/ORDER BY created_at DESC LIMIT/.test(sql)) {
      let out = rows.filter((r) => r.owner_key === args[0] && vis(r));
      const like = args.find((a, i) => i > 0 && typeof a === 'string' && a.startsWith('%'));
      if (like) out = out.filter((r) => r.name.includes(like.replace(/%/g, '')));
      return [out.sort((a, b) => b.created_at - a.created_at)];
    }
    return [[], []];   // 建表等其他语句
  },
};
W.init({ getPool: () => fake, prefix: 't_', noTimers: true, log() {} });

test('file_library_list 默认：当前页面 + 缓存里 AI 自己产出的文件（带 where 标注），不含用户的缓存和别人的文件', async () => {
  const r = await W.aiList(OWNER, {});
  assert.deepEqual(r.items.map((x) => x.name), ['chat-upload.zip', 'rec-20261125115000.mp4', 'page-file.html']);
  assert.equal(r.items[0].where, '缓存');
  assert.equal(r.items[1].where, '缓存');
  assert.equal(r.items[2].where, '当前页面');
  assert.equal(r.stash_ai, 2);   // 录屏 mp4 + 聊天上传的 zip（source=chat-zip）
});

test('file_library_list scope:page 只看当前页面', async () => {
  const r = await W.aiList(OWNER, { scope: 'page' });
  assert.deepEqual(r.items.map((x) => x.name), ['page-file.html']);
});

test('file_library_list 按名字搜得到刚录好的缓存文件（原来 q 搜 pelican-bump-test 永远是空）', async () => {
  const r = await W.aiList(OWNER, { q: 'rec-2026' });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].id, 'b'.repeat(24));
});

test('file_library_send：按 id / 按名字都能发缓存里 AI 自己产出的视频；用户的缓存和别人的文件仍然 missing', async () => {
  const byId = await W.aiSend(OWNER, { ids: ['b'.repeat(24)] });
  assert.equal(byId.missing.length, 0);
  assert.equal(byId.items[0].type, 'video');
  assert.match(byId.items[0].url, /\/api\/wenjian\/file\?id=b+$/);
  const byName = await W.aiSend(OWNER, { names: ['rec-20261125115000.mp4'] });
  assert.equal(byName.items.length, 1);
  const user = await W.aiSend(OWNER, { ids: ['c'.repeat(24)] });
  assert.deepEqual(user.missing, ['c'.repeat(24)]);
  const other = await W.aiSend(OWNER, { ids: ['d'.repeat(24)] });
  assert.deepEqual(other.missing, ['d'.repeat(24)]);
});

test('aiRead / aiRawFile 同样认 AI 自己产出的缓存文件，不认用户的缓存', async () => {
  await assert.rejects(W.aiRead(OWNER, { id: 'c'.repeat(24) }), /文件库里没有这个文件/);
  await assert.rejects(W.aiRawFile(OWNER, { id: 'c'.repeat(24) }), /文件库里没有这个文件/);
  // AI 自己的：能查到记录；本体不在磁盘 → 报「本体已经不在服务器上」，说明已经越过了可见范围这一关
  await assert.rejects(W.aiRawFile(OWNER, { id: 'b'.repeat(24) }), /本体已经不在服务器上/);
});

test('随机发送（random_kind）仍然只从当前页面抽，不会抽到缓存里的录屏', async () => {
  seen.length = 0;
  await W.aiSend(OWNER, { random_kind: 'video' });
  const q = seen.find((x) => /ORDER BY RAND\(\)/.test(x));
  assert.ok(q && /tier='page'/.test(q) && !/tier='stash'/.test(q));
});
