'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../chat/chat-image-helpers');
const I = require('../core/image-count');

test('图片数量以用户原话为准：默认 / 明确一张只允许一张', () => {
  assert.equal(H.requestedImageCount('浏览器使用Muse做一个高质量的图片发给我'), 1);
  assert.equal(H.requestedImageCount('给我生成一张高清风景图'), 1);
  assert.equal(H.requestedImageCount('帮我画图片'), 1);
});

test('图片数量识别支持中文数字与阿拉伯数字，最多六张', () => {
  assert.equal(H.requestedImageCount('画两张不同的图'), 2);
  assert.equal(H.requestedImageCount('给我3张照片'), 3);
  assert.equal(H.requestedImageCount('制作8张图片'), 6);
  assert.equal(H.requestedImageCount('多张图片'), 2);
});

test('完全相同的图片附件按字节去重，但保留不同图片', () => {
  const a = 'data:image/png;base64,QUJD';
  const b = 'data:image/png;base64,REVG';
  const out = H.dedupeAttachments([
    { kind: 'image', name: 'a.png', url: a },
    { kind: 'image', name: 'copy.png', url: a },
    { kind: 'image', name: 'b.png', url: b },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, 'a.png');
  assert.equal(out[1].name, 'b.png');
});


test('浏览器/Muse 取图数量由用户原始请求硬限制，不因模型请求 count=4 而多发', () => {
  const prompt = `【任务】浏览器使用Muse做一个高质量的图片发给我\n【当前步骤】等待图片生成后下载`;
  assert.equal(I.isStandaloneImageRequest(prompt), true);
  const capped = I.capBrowserImageActions({ actions: [{ type: 'download_image', count: 4 }] }, prompt, 0);
  assert.equal(capped.args.actions[0].count, 1);
  assert.equal(capped.limited, true);
  const second = I.capBrowserImageActions({ type: 'download_image', count: 1 }, prompt, 1);
  assert.equal(second.args.type, undefined);
  assert.equal(second.blocked, 1);
});

test('图片数量短语不依赖动词位置，且网页内的多图不被误判成单独生图', () => {
  assert.equal(I.requestedImageCount('把两张图发给我'), 2);
  assert.equal(I.requestedImageCount('发一张图给我'), 1);
  assert.equal(I.requestedImageCount('给我生成3张不同的照片'), 3);
  assert.equal(I.isStandaloneImageRequest('制作一个展示多张图片的网页'), false);
  assert.equal(I.isStandaloneImageRequest('用Muse画一只猫发给我'), true);
  const prompt = '【任务】把两张图片发给我';
  const capped = I.capBrowserImageActions({ type: 'download_image', count: 4 }, prompt, 1);
  assert.equal(capped.args.count, 1);
});
