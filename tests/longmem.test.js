'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const longmem = require('../chat/longmem');
const mainchat = require('../chat/mainchat');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'longmem-'));
longmem.init(tmp);

test('开源版不内置个人种子记忆 + 注入块稳定', () => {
  const b1 = longmem.promptBlock('dev-sub', true);
  assert.match(b1, /按本轮任务注入少量相关长期记忆/);
  assert.doesNotMatch(b1, /14 点左右睡觉|确认关卡|pitchOffset=1/);
  const b2 = longmem.promptBlock('dev-sub', true);
  assert.strictEqual(b1, b2);   // 文件没变逐字稳定（前缀缓存）
});

test('普通用户隔离：看不到主人记忆', () => {
  const b = longmem.promptBlock('other-sub', false);
  assert.doesNotMatch(b, /睡觉|pitchOffset/);
});

test('memory_save 去重 + 纠正旧条目', async () => {
  const r1 = await longmem.save('dev-sub', { section: 'Preferences', text: '喜欢喝冰美式，不加糖' }, { developer: true });
  assert.match(r1, /^已记下/);
  const r2 = await longmem.save('dev-sub', { section: 'Preferences', text: '喜欢喝冰美式，不加糖' }, { developer: true });
  assert.match(r2, /已经记过了/);
  const r3 = await longmem.save('dev-sub', { section: 'Preferences', text: '改喝热拿铁了', replace: '冰美式' }, { developer: true });
  assert.match(r3, /删掉 1 条旧的/);
  const texts = longmem.readFiles('dev-sub');
  assert.doesNotMatch(texts['MEMORY.md'], /冰美式/);
  assert.match(texts['MEMORY.md'], /热拿铁/);
});

test('memory_search 搜记忆 + 历史对话', async () => {
  await longmem.save('dev-sub', { section: 'Facts', file: 'USER', text: '通常 14 点左右睡觉' }, { developer: true });
  const out = await longmem.search('dev-sub', '睡觉', { developer: true, historySearch: async () => ['用户：我昨晚没睡好'] });
  assert.match(out, /14 点左右睡觉/);
  assert.match(out, /\[历史对话\]/);
  const none = await longmem.search('dev-sub', '不存在的词xyz', { developer: true });
  assert.match(none, /没搜到/);
});

test('长期记忆按任务相关性召回，不再全量注入 system', async () => {
  const owner = 'recall-sub';
  await longmem.save(owner, { section: 'Preferences', text: '咖啡偏好：喜欢燕麦拿铁' }, { developer: true });
  await longmem.save(owner, { section: 'Facts', text: '旅行计划：每年冬天去北海道滑雪' }, { developer: true });
  const staticPrompt = longmem.promptBlock(owner, true);
  const recalled = longmem.recallBlock(owner, '北海道旅行计划', { developer: true });
  assert.doesNotMatch(staticPrompt, /燕麦拿铁|北海道/);
  assert.match(recalled, /北海道滑雪/);
  assert.doesNotMatch(recalled, /燕麦拿铁/);
  assert.strictEqual(longmem.recallBlock(owner, '', { developer: true }), '');
});

test('记忆元数据支持重要性排序、TTL 过期和容量上限', async () => {
  const owner = 'lifecycle-sub';
  const dir = longmem._dirOf(owner);
  longmem.ensure(owner, true);
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), '# Memory\n\n## Facts\n\n' + Array.from({ length: 102 }, (_, i) => '- 历史条目' + i).join('\n'), 'utf8');
  await longmem.save(owner, { section: 'Rules', text: '永远保留的安全规则', importance: 1 }, { developer: true });
  const afterTrim = longmem.readFiles(owner);
  const lines = Object.values(afterTrim).join('\n').split('\n').filter((line) => /^-\s/.test(line.trim()));
  assert.strictEqual(lines.length, 100);
  assert.match(afterTrim['MEMORY.md'], /永远保留的安全规则/);
  assert.match(afterTrim['MEMORY.md'], /lm:v1;importance=1\.00/);
  await assert.rejects(
    longmem.writeFile(owner, 'MEMORY.md', '# Memory\n\n## Facts\n\n' + Array.from({ length: 101 }, (_, i) => '- 额外条目' + i).join('\n'), { developer: true }),
    /长期记忆上限/,
  );
  await longmem.save(owner, { section: 'Facts', text: '临时验证码 123456', ttlDays: 0.0000001 }, { developer: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(await longmem.search(owner, '临时验证码', { developer: true }), /123456/);
  assert.doesNotMatch(longmem.readFiles(owner)['MEMORY.md'], /临时验证码/);
  assert.ok(dir);
});

test('主聊天合并：按时间排序、去重、截最近 N 条', () => {
  const convs = [
    { id: 'a', updatedAt: 100, messages: [{ role: 'user', content: '一', t: 10 }, { role: 'assistant', content: '二', t: 20 }] },
    { id: 'b', updatedAt: 200, messages: [{ role: 'user', content: '一', t: 10 }, { role: 'user', content: '三', t: 30 }] },
    { id: 'main', updatedAt: 300, messages: [{ role: 'assistant', content: '四', t: 40 }] },
  ];
  const merged = mainchat.mergeMessages(convs, 300);
  assert.deepStrictEqual(merged.map((m) => m.content), ['一', '二', '三', '四']);
  assert.deepStrictEqual(mainchat.mergeMessages(convs, 2).map((m) => m.content), ['三', '四']);
});
