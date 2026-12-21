'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { deliveryStatus, maxAttemptsForStep, stepPrompt } = require('../task/engine');

test('明确要求给用户的 HTML 游戏必须有成功交付记录', () => {
  const r = deliveryStatus([{ tool: '发送文件', ok: false }], [], '做一个HTML游戏给我', '制作游戏文件');
  assert.equal(r.required, true);
  assert.equal(r.succeeded, false);
  assert.equal(r.failed, true);
});

test('下载电子书给我必须完成交付而不只是下载', () => {
  const r = deliveryStatus([{ tool: 'download_video', ok: true }], [], '下载电子书给我', '下载电子书');
  assert.equal(r.required, true);
  assert.equal(r.succeeded, false);
});

test('成功的文件发送工具调用通过交付验收', () => {
  const r = deliveryStatus([{ tool: 'file_library_send', ok: true }], [], '做一个HTML游戏给我', '发送游戏文件');
  assert.equal(r.succeeded, true);
  assert.equal(r.failed, false);
});

test('真实附件可作为交付证据', () => {
  const r = deliveryStatus([], [{ name: 'snake.html', url: '/file/snake.html' }], '做一个HTML游戏给我', '制作游戏文件');
  assert.equal(r.succeeded, true);
});

test('普通不要求交付的步骤不强制要求发送工具', () => {
  const r = deliveryStatus([], [], '解释一下贪吃蛇算法', '解释算法');
  assert.equal(r.required, false);
});


test('任务工作区保存的文件本身会变成可鉴权的聊天附件', () => {
  const { taskFileAtts } = require('../task/engine');
  const atts = taskFileAtts('task-123', [
    { name: 'snake.html', size: 1200 },
    { name: 'calculator.apk', size: 2048 },
    { name: 'empty.pdf', size: 0 },
  ]);
  assert.equal(atts.length, 2);
  assert.equal(atts[0].kind, 'page');
  assert.match(atts[0].previewUrl, /view=1/);
  assert.equal(atts[1].kind, 'file');
  assert.match(atts[1].url, /calculator\.apk/);
});

test('保存到任务工作区的非空文件可以作为真实交付证据', () => {
  const r = deliveryStatus([{ tool: 'file_library_send', ok: false }], [], '制作安卓计算器给我', '生成 APK', [{ name: 'calculator.apk', size: 2048 }]);
  assert.equal(r.succeeded, true);
  assert.equal(r.failed, false);
});

test('空文件不能被误判为已交付', () => {
  const r = deliveryStatus([], [], '制作 PDF 给我', '生成 PDF', [{ name: 'empty.pdf', size: 0 }]);
  assert.equal(r.succeeded, false);
});


test('不同步骤使用一致的无进展重试保护，不因下载关键词额外缩短', () => {
  assert.equal(maxAttemptsForStep({ prompt: '下载傲慢与偏见电子书给我' }, { title: '查找并下载 EPUB' }), 3);
  assert.equal(maxAttemptsForStep({ prompt: '做一个贪吃蛇网页给我' }, { title: '生成并发送 HTML' }), 3);
});

test('任务步骤按需注入文件正文，非文件步骤只带轻量文件清单', () => {
  const { shouldInlineTaskFiles } = require('../task/engine');
  const files = [{ name: 'app.js', content: 'console.log(1)', size: 14 }];
  assert.equal(shouldInlineTaskFiles({ title: '调研依赖许可证' }, files, []), false);
  assert.equal(shouldInlineTaskFiles({ title: '修改 app.js 并运行测试' }, files, []), true);
  const unrelated = stepPrompt({ prompt: '改进完整项目' }, [], { idx: 0, title: '整理研究结论' }, files, true, false);
  assert.match(unrelated, /app\.js（14 字节）/);
  assert.doesNotMatch(unrelated, /console\.log\(1\)/);
  const relevant = stepPrompt({ prompt: '改进完整项目' }, [], { idx: 0, title: '修改 app.js' }, files, true, false);
  assert.match(relevant, /console\.log\(1\)/);
});

test('后台工具步骤只传当前任务上下文，不重复拼接整套工具操作手册', () => {
  const p = stepPrompt(
    { prompt: '随机发文件库一个视频给我' },
    [{ idx: 0, title: '随机发文件库一个视频给我', status: 'running' }],
    { idx: 0, title: '随机发文件库一个视频给我' },
    [], true, false, true,
  );
  assert.match(p, /用户原始任务：随机发文件库一个视频给我/);
  assert.match(p, /【当前步骤】第 1 步/);
  assert.doesNotMatch(p, /文件下载与交付规则|浏览器接管|服务器清理时|先用 server_ops/);
});

test('精简上下文保留开发者服务器清理规则，且不把清理文件误判成下载交付', () => {
  const task = { prompt: '清理服务器项目文件和垃圾备份', ask_before: false };
  const step = { idx: 0, title: '清理服务器项目文件和垃圾备份', status: 'running' };
  const p = stepPrompt(task, [step], step, [], false, true, true);
  assert.match(p, /开发者服务器操作/);
  assert.match(p, /使用 Baili 原生 server_ops/);
  assert.match(p, /server_ops 的后台命令返回 running 时/);
  assert.match(p, /服务器清理安全边界/);
  assert.match(p, /绝不删除 SRC\/src/);
  assert.match(p, /删除后再用独立只读命令复查/);
  assert.doesNotMatch(p, /文件下载与交付】/);
});

test('精简后台上下文保留授权、定时和接管边界', () => {
  const task = { prompt: '明天08:30准时随机发送文件库一个视频给我', ask_before: false };
  const step = { idx: 0, title: '发送文件库视频', status: 'running' };
  const p = stepPrompt(task, [step], step, [], false, false, true);
  assert.match(p, /只执行当前步骤/);
  assert.match(p, /此步骤已获用户授权/);
  assert.match(p, /当前北京时间/);
  assert.match(p, /稍后继续/);
  assert.match(p, /不要调用 handoff/);
  assert.doesNotMatch(p, /文件下载与交付规则|服务器清理时/);

  const needsApproval = stepPrompt(
    { prompt: '明天08:30发送文件', ask_before: true },
    [step], step, [], true, false, true,
  );
  assert.doesNotMatch(needsApproval, /此步骤已获用户授权/);
  assert.match(needsApproval, /不得进行任何对外操作/);
  assert.doesNotMatch(needsApproval, /用户已授权/);

  const needsApprovalFull = stepPrompt(
    { prompt: '清理服务器项目文件和垃圾备份', ask_before: true },
    [step], step, [], true, true, false,
  );
  assert.match(needsApprovalFull, /不得执行服务器操作/);
  assert.doesNotMatch(needsApprovalFull, /都已授权|用户已授权/);
});

test('任务交付规则不会把外部文件下载误导为仅给下载卡片', () => {
  const p = stepPrompt({ prompt: '下载电子书给我' }, [], { title: '下载 EPUB' }, [], true, false);
  assert.match(p, /默认必须用 download_to_library 实际下载/);
  assert.match(p, /只有用户明确只要链接卡片时才用 send_download_link/);
  assert.doesNotMatch(p, /公开直链文件优先 send_download_link/);
});


test('任务计划解析不会截断超过 12 步的真实需求', () => {
  const { parsePlan } = require('../task/engine');
  const raw = Array.from({ length: 18 }, (_, i) => ({ title: '执行必要子任务 ' + (i + 1), external: false }));
  const parsed = parsePlan(JSON.stringify(raw), 'fallback');
  assert.equal(parsed.length, 18);
  assert.equal(parsed[17].title, '执行必要子任务 18');
});


test('计划保留用户明确需要的检查和验收步骤', () => {
  const { shapePlan } = require('../task/engine');
  const plan = shapePlan([{ title: '实现功能' }, { title: '检查全部测试并验收' }, { title: '发布交付' }]);
  assert.equal(plan.length, 3);
  assert.match(plan[1].title, /检查/);
});

test('单步出现新的有效操作或产物变化时重置无进展计数', () => {
  const { stepHasProgress } = require('../task/engine');
  const old = [{ tool: 'write_file', args: '{\"path\":\"a.js\"}', ok: true }];
  const same = [...old, { tool: 'write_file', args: '{\"path\":\"a.js\"}', ok: true }];
  const changed = [...old, { tool: 'write_file', args: '{\"path\":\"b.js\"}', ok: true }];
  assert.equal(stepHasProgress(old, same, false), false);
  assert.equal(stepHasProgress(old, changed, false), true);
  assert.equal(stepHasProgress(old, old, true), true);
  assert.equal(stepHasProgress(old, [...old, { tool: 'read_file', args: '{}', ok: true }], false), false);
});
