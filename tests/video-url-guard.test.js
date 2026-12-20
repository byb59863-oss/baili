'use strict';
// download_video URL 类型校验：普通网页/首页/登录页拒绝，明确视频页/媒体直链放行
const test = require('node:test');
const assert = require('node:assert');
const { classifyVideoUrl, assertVideoUrl, run } = require('../aegnt/aegnt-video');

const REJECT = [
  ['https://grok.com/', 'homepage'],
  ['https://grok.com/chat', 'web_page'],
  ['https://www.speedtest.net/', 'homepage'],
  ['https://www.speedtest.net/result/123', 'web_page'],
  ['https://www.xiaohongshu.com/login', 'login_page'],
  ['https://accounts.google.com/signin', 'login_page'],
  ['https://claude.ai/', 'homepage'],
  ['https://chatgpt.com/', 'homepage'],
  ['https://www.youtube.com/', 'homepage'],
  ['https://www.youtube.com/@somechannel', 'not_video_page'],
  ['https://www.bilibili.com/', 'homepage'],
  ['https://x.com/home', 'not_video_page'],
  ['https://example.com/about', 'web_page'],
];
const ALLOW = [
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/shorts/abc123',
  'https://youtu.be/dQw4w9WgXcQ',
  'https://www.bilibili.com/video/BV1xx411c7mD',
  'https://b23.tv/abc123',
  'https://www.douyin.com/video/7300000000000000000',
  'https://v.douyin.com/abc123/',
  'https://x.com/user/status/1234567890',
  'https://www.tiktok.com/@user/video/7300000000000000000',
  'https://www.instagram.com/reel/abc123/',
  'https://cdn.example.com/movie.mp4',
  'https://cdn.example.com/live/stream.m3u8',
  'https://example.com/video/12345',
];

test('普通网页/首页/登录页被拒', () => {
  for (const [url, kind] of REJECT) {
    const c = classifyVideoUrl(url);
    assert.equal(c.ok, false, url);
    assert.equal(c.kind, kind, url);
    assert.throws(() => assertVideoUrl(url), (e) => e.code === 'not_video_url' && e.hint === 'use_browser', url);
  }
});

test('明确视频页/媒体直链放行', () => {
  for (const url of ALLOW) assert.equal(classifyVideoUrl(url).ok, true, url);
});

test('run() 入口拒绝普通网页并返回结构化错误（不进 yt-dlp）', async () => {
  const r = JSON.parse(await run('download_video', { url: 'https://grok.com/' }, 'test-owner'));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not_video_url');
  assert.equal(r.hint, 'use_browser');
  assert.match(r.error, /浏览器/);
});
