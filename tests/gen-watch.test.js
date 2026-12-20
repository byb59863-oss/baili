'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const G = require('../aegnt/gen-watch');

const LONG_SPEC = '【任务】做一个车\n\n【一、目标】\n' + 'x'.repeat(400)
  + '\n【二、开工前检查】\n工具\n【四、建模：牵引车】\n车头' + 'y'.repeat(200)
  + '\n【十、验收】\n对比\n【十一、分段执行】\n步骤\n';

test('trimReportSections：删掉资料/验收/汇报段落，保留建模段落', () => {
  const r = G.trimReportSections(LONG_SPEC);
  assert.deepEqual(r.dropped, ['十一、分段执行']);   // 资料/检查/验收保留，只删流程排期
  assert.ok(r.text.includes('【四、建模：牵引车】'));
  assert.ok(r.text.includes('【十、验收】'));
  assert.ok(!r.text.includes('【十一、分段执行】'));
  assert.ok(r.text.includes('省略了与页面无关的流程要求'), '末尾要有说明，避免模型去补汇报');
});

test('trimReportSections：太短或没有可删段落时原样返回', () => {
  assert.equal(G.trimReportSections('短文本').text, '短文本');
  assert.deepEqual(G.trimReportSections('短文本').dropped, []);
  const noReport = '【一、目标】\n' + 'a'.repeat(500);
  assert.equal(G.trimReportSections(noReport).text, noReport);
});

// 直接从源码取出 genProgress（与 gen-progress.test.js 同样的方式），验证新的状态文字与步骤回调
function loadGenProgress() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-agent.js'), 'utf8');
  const start = src.indexOf('function genProgress(');
  const end = src.indexOf('async function generateHtml(', start);
  return new Function(src.slice(start, end) + '\nreturn genProgress;')();
}

test('思考阶段（正文还没开始）也显示思考字数，不再误显示成冻结', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), '测试模型');
  prog.begin('正在写网页源码');
  prog.copts.onReason(5000, '思考中');
  await new Promise((r) => setTimeout(r, 2200));
  prog.stop();
  const w = events.filter((e) => e.type === 'working').pop();
  assert.ok(w, '应该有心跳');
  assert.match(w.data.text, /正在思考（正文还没开始）/);
  assert.match(w.data.text, /思考 5000 字/);
});

test('正文开始后仍能看到思考字数与速率', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), '测试模型');
  prog.begin('正在写网页源码');
  prog.copts.onReason(1000, 'a');
  prog.copts.onDelta('<html>');
  await new Promise((r) => setTimeout(r, 2200));
  prog.stop();
  const w = events.filter((e) => e.type === 'working').pop();
  assert.match(w.data.text, /正在写正文/);
  assert.match(w.data.text, /正文 6 字/);
  assert.match(w.data.text, /思考 1000 字/);
});

test('step() 写入执行日志，并成为心跳行的标题', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), '测试模型');
  prog.begin('正在写网页源码');
  prog.step('部件 3/8 完成：车轮');
  await new Promise((r) => setTimeout(r, 2200));
  prog.stop();
  assert.ok(events.some((e) => e.type === 'note' && e.data.text === '部件 3/8 完成：车轮'));
  const w = events.filter((e) => e.type === 'working').pop();
  assert.ok(w.data.text.startsWith('部件 3/8 完成：车轮 · 已用'));
});

test('重试清空（onDelta(null)）后状态回到等待', async () => {
  const genProgress = loadGenProgress();
  const events = [];
  const prog = genProgress((type, data) => events.push({ type, data }), '测试模型');
  prog.begin('x');
  prog.copts.onDelta('abc');
  prog.copts.onDelta(null);
  await new Promise((r) => setTimeout(r, 2200));
  prog.stop();
  const w = events.filter((e) => e.type === 'working').pop();
  assert.match(w.data.text, /等待模型开始返回/);
});

test('回归：参考图、image_search、browser 截图的要求必须保留在页面生成提示词里', () => {
  const spec = '【任务】做一个车\n\n【二、开工前检查】\n1. 确认可用工具：web_search、image_search、browser。\n'
    + '\n【三、资料收集】\n3. 参考图：用 image_search 找图，用 browser 打开图库截图保存，作为测量与比对依据。\n'
    + '\n【四、建模：牵引车】\n' + 'x'.repeat(400) + '\n【十一、最终回复必须包含】\n资料来源链接\n';
  const r = G.trimReportSections(spec);
  assert.ok(r.text.includes('image_search'), '图片检索要求不能被删');
  assert.ok(r.text.includes('browser 打开图库截图'), '截图要求不能被删');
  assert.ok(!r.text.includes('资料来源链接'), '汇报段落要删');
  assert.deepEqual(r.dropped, ['十一、最终回复必须包含']);
});
