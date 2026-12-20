'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const persona = require('../account/persona');

function mk() {
  const db = { u1: { profile: { sub: 'u1' }, conversations: [], aegntTasks: [] }, u2: { profile: { sub: 'u2' }, conversations: [], aegntTasks: [] } };
  return persona.create({ loadUserDataSync: (s) => JSON.parse(JSON.stringify(db[s] || { profile: null })), saveUserData: (s, d) => { db[s] = JSON.parse(JSON.stringify(d)); } });
}

test('persona: 保存后成为当前使用，只影响本人', () => {
  const p = mk();
  assert.equal(p.activeText('u1'), '');
  const l = p.save('u1', { text: '你是小白，说话简短。\n第二行' });
  assert.equal(l.length, 1); assert.equal(l[0].on, true); assert.equal(l[0].name, '你是小白，说话简短。');
  assert.equal(p.activeText('u1'), '你是小白，说话简短。\n第二行');
  assert.equal(p.activeText('u2'), '');
});

test('persona: 修改同一份、新增切换、删除到空回到默认', () => {
  const p = mk();
  const id = p.save('u1', { text: 'A' })[0].id;
  p.save('u1', { id, text: 'A2' });
  assert.equal(p.list('u1').length, 1); assert.equal(p.activeText('u1'), 'A2');
  const l2 = p.save('u1', { text: 'B' });
  assert.equal(l2.length, 2); assert.equal(p.activeText('u1'), 'B');
  p.activate('u1', id); assert.equal(p.activeText('u1'), 'A2');
  p.remove('u1', id); assert.equal(p.activeText('u1'), '');   // 剩下的 B 没有被开启
  p.remove('u1', p.list('u1')[0].id); assert.equal(p.list('u1').length, 0);
});

test('persona: 空内容、过长、未登录账号都拒绝', () => {
  const p = mk();
  assert.throws(() => p.save('u1', { text: '   ' }), /不能为空/);
  assert.throws(() => p.save('u1', { text: 'x'.repeat(persona.MAX_TEXT + 5) }), /太长/);
  assert.throws(() => p.save('nobody', { text: 'x' }), /账号不存在/);
});

