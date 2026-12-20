'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../aegnt/route3d');
const M = require('../aegnt/model3d');

test('路由：不再被「渲染」「车」「果」这类泛词误触发', () => {
  for (const t of ['优化 React 渲染效果', '渲染一张图', '给我画个车', '这个水果店的页面', '石头剪刀布游戏', '把视频渲染成 mp4']) {
    assert.equal(R.isThreeDTask(t), false, t);
    assert.equal(R.isModelTask(t), false, t);
  }
});

test('路由：数据 / 金融 / 量化建模不是 3D', () => {
  for (const t of ['帮我做金融数据建模', '量化建模回测', '数据库建模：用户和订单', '用机器学习建模预测销量']) assert.equal(R.isThreeDTask(t), false, t);
});

test('路由：明确的 3D 词命中，物体不在名单里也强制走规格（香蕉、长颈鹿、咖啡机）', () => {
  for (const t of ['使用three.js做一个3d土豆模型', '做一个香蕉的3D模型', '做一个长颈鹿三维模型', '3D 咖啡机', '做一个WebGL的杯子', '帮我建模一把椅子', '使用three做一个苹果']) {
    assert.equal(R.isThreeDTask(t), true, t);
    assert.equal(R.isModelTask(t), true, t);
  }
});

test('路由：3D 游戏 / 网页 / 场景动画 / 维护类请求保留网页工具（是 3D 但不强制）', () => {
  for (const t of ['做一个3D射击游戏网页', '做一个 three.js 的 3D 场景动画页面', '优化three.js渲染性能', '修复这个3D页面的报错', '把 three.js 升级到新版本']) {
    assert.equal(R.isThreeDTask(t), true, t);
    assert.equal(R.isModelTask(t), false, t);
  }
});

test('路由：Three Kingdoms / threesome 之类不算 three.js', () => {
  assert.equal(R.isThreeDTask('Three Kingdoms 游戏攻略'), false);
  assert.equal(R.isThreeDTask('threesome'), false);
});

test('路由：model3d 与 route3d 同一份规则（不再各抄一份）', () => {
  for (const t of ['优化 React 渲染效果', '做一个3D香蕉', '做一个3D射击游戏网页']) {
    assert.equal(M.isModelTask(t), R.isModelTask(t), t);
  }
});

test('explain：给出路由原因（评测与日志用）', () => {
  assert.match(R.explain('做一个3D香蕉').reason, /直接写 three\.js/);
  assert.match(R.explain('做一个3D香蕉，导出glb').reason, /走规格/);
  assert.equal(R.isSpecRoute('做一个3D香蕉'), false, '默认直写 three.js');
  assert.equal(R.isSpecRoute('做一个3D香蕉，导出glb'), true, '要 glb 才走规格');
  assert.equal(R.wantsGlb('导出成 .glb 文件'), true);
  assert.equal(R.wantsGlb('做一个3D汽车轮毂，细节拉满'), false);
  assert.match(R.explain('优化 React 渲染效果').reason, /没有明确的 3D 词/);
  assert.equal(R.explain('做一个3D射击游戏网页').force, false);
});
