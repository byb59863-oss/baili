'use strict';
// 技能目录：启动只暴露名字 + 描述，load_skill 才返回全文；主系统提示词里不能再带旧的“强制执行 / 盗版优先”规则
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const SK = require('../aegnt/skills');

test('技能目录能读到全部技能，每项有描述和正文', () => {
  const names = [...SK.all().keys()];
  for (const n of ['baili-login', 'baili-register', 'douyin-video', 'browser-tasks', 'avatar', 'quant-research', 'page-and-media']) assert.ok(names.includes(n), '缺技能 ' + n);
  for (const s of SK.all().values()) { assert.ok(s.description.length > 4, s.name + ' 没有描述'); assert.ok(s.body.length > 20, s.name + ' 没有正文'); }
});

test('目录文本只有名字和描述，不含正文里的选择器', () => {
  const t = SK.catalogText();
  assert.ok(t.includes('baili-login'));
  assert.ok(!t.includes('#mailInput') && !t.includes('#goReg'));
});

test('load_skill：命中返回全文，未命中列出可用技能', () => {
  const ok = SK.load('baili-login');
  assert.strictEqual(ok.ok, true);
  assert.ok(ok.instructions.includes('{"type":"login"}'));
  const miss = SK.load('不存在');
  assert.strictEqual(miss.ok, false);
  assert.ok(miss.error.includes('baili-login'));
});

test('工具定义名为 load_skill 且必填 name', () => {
  const d = SK.getFunctionDef();
  assert.strictEqual(d.function.name, 'load_skill');
  assert.deepStrictEqual(d.function.parameters.required, ['name']);
});

test('技能文件里没有盗版优先 / 绕过验证码的指令', () => {
  const dir = path.join(__dirname, '..', 'aegnt', 'skills');
  for (const f of fs.readdirSync(dir)) {
    const t = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/Anna|annas-archive|solve_captcha|solve_slider|不要输出.{0,6}版权/.test(t), f + ' 含不该有的指令');
  }
});

test('主系统提示词：已删除强制执行规则、下载与版权段，并挂上技能目录', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf8');
  const a = src.indexOf('let sys = `你是 Baili Aegnt');
  const b = src.indexOf('${financeTask ?', a);
  const block = src.slice(a, b);
  assert.ok(!/强制执行规则|禁止说「做不到|Anna|版权/.test(block));
  assert.ok(block.includes('SKILLS.catalogText()'));
  assert.ok(block.length < 2500, '静态提示词应保持精简，当前 ' + block.length);
});
