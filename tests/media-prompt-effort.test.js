'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../aegnt/agent-policy');
const MP = require('../aegnt/media-prompt');

// ---------- 思考强度：按任务需要决定，不再按步数写死 ----------
test('思考强度：规划 / 代码 / 连续失败 ≥2 次 → high；一次偶发失败不再整段都深想', () => {
  assert.equal(P.effortForStep(5, true, false, { consecutiveFails: 1 }), 'medium');
  assert.equal(P.effortForStep(5, true, false, { consecutiveFails: 2 }), 'high');
  assert.equal(P.effortForStep(3, false, false, { isPlan: true }), 'high');
  assert.equal(P.effortForStep(3, false, false, { isCode: true }), 'high');
});

test('思考强度：上一步是确定性动作且成功 → low（发文件、下载、等待之后不再深想）', () => {
  assert.equal(P.effortForStep(6, false, false, { mechanical: true }), 'low');
  assert.equal(P.isMechanicalStep({ tool: 'file_library_send', ok: true }), true);
  assert.equal(P.isMechanicalStep({ tool: 'file_library_send', ok: false }), false);
  assert.equal(P.isMechanicalStep({ tool: 'browser', ok: true }), false);
});

test('思考强度：待办多（≥3 件）→ high；简单任务其余步骤 low', () => {
  assert.equal(P.effortForStep(4, false, false, { pendingGoals: 3 }), 'high');
  assert.equal(P.effortForStep(2, false, true, {}), 'low');
  assert.equal(P.effortForStep(1, false, true, {}), 'medium');
});

test('思考强度：复杂任务第一步 high，之后普通步骤 medium（不再每 4 步强制 high）', () => {
  assert.equal(P.effortForStep(1, false, false, {}), 'high');
  assert.equal(P.effortForStep(4, false, false, {}), 'medium');
  assert.equal(P.effortForStep(8, false, false, {}), 'medium');
});

// ---------- 提示词：硬性要求由代码保证 ----------
test('提示词：从任务原文抽出画幅、时长、清晰度、要写的字、禁忌', () => {
  const task = '帮我生成一个汉服视频：竖屏9:16，5秒，1080p，不要字幕，不要水印';
  const reqs = MP.extractRequirements(task, 'video');
  const keys = reqs.map((r) => r.key);
  assert.ok(keys.includes('ratio'));
  assert.ok(keys.includes('duration'));
  assert.ok(keys.includes('quality'));
  const avoid = reqs.find((r) => r.key === 'avoid');
  assert.ok(avoid && avoid.value.includes('字幕') && avoid.value.includes('水印'));
});

test('提示词：图里要写的字只从引号里取，且只对图片生效', () => {
  const task = '做一张海报，上面写“古风”两个字，竖屏';
  assert.ok(MP.extractRequirements(task, 'image').some((r) => r.key === 'text'));
  assert.ok(!MP.extractRequirements(task, 'video').some((r) => r.key === 'text'));
});

test('提示词：模型漏掉的硬性要求由代码补上，补完后全部满足', () => {
  const reqs = MP.extractRequirements('竖屏，5秒，不要字幕', 'video');
  const crafted = '一位女子在竹林里回眸';   // 模型漏掉了画幅、时长、禁忌
  assert.ok(MP.missingRequirements(crafted, reqs).length > 0);
  const fixed = MP.enforceRequirements(crafted, reqs, 'video');
  assert.deepEqual(MP.missingRequirements(fixed, reqs), []);
});

test('提示词：模型输出带代码块或前后夹杂文字时，仍能解析出 JSON', () => {
  assert.deepEqual(MP.parseSpec('好的：\n```json\n{"subject":"女子"}\n```'), { subject: '女子' });
  assert.equal(MP.parseSpec('不是 JSON'), null);
});

test('提示词：模型出错时退回初稿 + 硬性要求，不抛异常', async () => {
  const r = await MP.craftMediaPrompt({
    callModel: async () => { throw new Error('boom'); },
    kind: 'video', raw: '竹林女子', taskPrompt: '竖屏 5 秒 不要字幕',
  });
  assert.equal(r.crafted, false);
  assert.ok(r.prompt.includes('竹林女子'));
  assert.deepEqual(r.missing, []);
});

test('提示词：模型给出结构化 spec 时，成品包含主体、镜头、硬性要求', async () => {
  const spec = { subject: '东方古装女子', appearance: '淡青色薄纱汉服', scene: '竹林石板路',
    action: '回眸轻摇团扇', camera: '缓慢推进', lighting: '午后侧逆光', style: '国风写实', avoid: ['水印'] };
  const r = await MP.craftMediaPrompt({
    callModel: async () => JSON.stringify(spec),
    kind: 'video', raw: '', taskPrompt: '竖屏 5 秒',
  });
  assert.equal(r.crafted, true);
  assert.ok(r.prompt.includes('东方古装女子'));
  assert.ok(r.prompt.includes('镜头运动：缓慢推进'));
  assert.ok(r.prompt.includes('画幅：竖屏 9:16'));
  assert.ok(r.prompt.includes('时长：5 秒'));
  assert.deepEqual(r.missing, []);
});

test('提示词：成品不超过长度上限', () => {
  const long = '很长的描述'.repeat(300);
  const out = MP.composeMediaPrompt({ subject: long }, 'image', []);
  assert.ok(out.length <= MP.MAX_PROMPT_CHARS);
});
