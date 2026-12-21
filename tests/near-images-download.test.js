'use strict';
/* 近图追问 + 派活带图 + 抖音下载复用（2026-12-21）
 * 根因：图只在发图轮有效（追问轮 _upImgs=[]/剥图/快速通道）、派活不带图、
 * 抖音 sniff 写死 slot[1,2,3] 超 PER_OWNER_MAX 把任务窗口导航走再关、失败让用户重发链接。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fa = require('../chat/front-agent');
const engine = require('../task/engine');

const IMG = '/chat-images/' + 'a'.repeat(24) + '.jpg';
const msgs = (followups) => {
  const out = [{ role: 'user', content: '看看这张图', images: [IMG] }, { role: 'assistant', content: '看到了' }];
  for (let i = 0; i < followups; i++) { out.push({ role: 'user', content: '追问' + i }); out.push({ role: 'assistant', content: '答' + i }); }
  out.push({ role: 'user', content: '图里有什么颜色' });
  return out;
};

test('nearImages：发图轮与 3 句追问内算近图，第 4 句不算', () => {
  assert.equal(fa.nearImages([{ role: 'user', content: 'x', images: [IMG] }]).isLast, true);
  const n1 = fa.nearImages(msgs(0));
  assert.ok(n1 && !n1.isLast && n1.followups === 1 && n1.images[0] === IMG);
  assert.ok(fa.nearImages(msgs(2)), '第 3 句追问仍是近图');
  assert.equal(fa.nearImages(msgs(3)), null, '第 4 句追问不再带图');
  assert.equal(fa.nearImages([{ role: 'user', content: '没图' }]), null);
});

test('withContext：近图时注明附带图片已传执行员', () => {
  const p = fa.withContext('按图做一张壁纸', msgs(0));
  assert.match(p, /附带图片.*已随任务传给执行员/);
  assert.match(p, /不要让用户重新发图/);
  assert.ok(!/附带图片/.test(fa.withContext('做网页', [{ role: 'user', content: '做网页' }])));
});

test('task images：只存短链接，parse 回读', () => {
  assert.deepEqual(engine.cleanTaskImages([IMG, 'data:image/png;base64,xx', 'https://x/y.jpg', IMG]), [IMG, IMG]);
  assert.deepEqual(engine.parseTaskImages({ images: JSON.stringify([IMG]) }), [IMG]);
  assert.deepEqual(engine.parseTaskImages({ images: '坏JSON' }), []);
  assert.deepEqual(engine.parseTaskImages(null), []);
});

test('server/frontend 结构：近图门控、atts 重建、下载钩子不被历史图禁用', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /frontAgent\.nearImages\(allMessages\)/);
  assert.match(server, /!nearHasImgs && !_upImgs\.length && !hasImages/);
  assert.match(server, /m\.atts\.filter\(\(a\) => a && a\.kind === 'image'\)/);
  assert.match(server, /images: taskImages/);
  assert.match(server, /images: Array\.isArray\(o\.images\)/);
  assert.ok(!/lastU\.role === 'user' && !hasImagesEarly/.test(server), '下载钩子不再被历史图片禁用');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /const imgsOf = \(m\) =>/);
  assert.match(html, /out\.images = imgsOf\(m\)/);
});

test('sniffViaLive：已开页复用优先、slot 不越界、后台隔离页兜底、无重发文案', () => {
  const browser = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-browser.js'), 'utf8');
  const sniff = browser.slice(browser.indexOf('async function sniffViaLive'));
  assert.match(sniff, /live-reuse-exact/);
  assert.match(sniff, /PER_OWNER_MAX/);
  assert.ok(!/\[1, 2, 3\]\.find/.test(sniff), '不再写死 slot 1,2,3');
  assert.match(sniff, /openIsolatedPage/);
  const video = fs.readFileSync(path.join(__dirname, '..', 'aegnt', 'aegnt-video.js'), 'utf8');
  assert.ok(!/再发一次链接/.test(video), '失败不让用户重发链接');
  assert.match(video, /抖音优先浏览器抓取/);
  assert.match(video, /从已打开页面抓到视频直链/);
});
