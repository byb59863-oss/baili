'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRefImageSearch, MAX_BYTES } = require('../chat/ref-image-search');

function fakeGet(map) {
  const calls = [];
  const get = async (url, cfg) => {
    calls.push({ url, cfg });
    if (map[url] instanceof Error) throw map[url];
    if (!(url in map)) throw new Error('unexpected url ' + url);
    return { data: map[url] };
  };
  return { get, calls };
}

test('搜索 Commons 文件命名空间，只取 jpeg/png/webp，下载成 data URL', async () => {
  const api = (q) => null;
  let apiUrl = null;
  const pages = {
    1: { imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://upload.example/a.jpg' }] },
    2: { imageinfo: [{ mime: 'video/webm', thumburl: 'https://upload.example/b.webm' }] },
    3: { imageinfo: [{ mime: 'image/png', thumburl: 'https://upload.example/c.png' }] },
  };
  const get = async (url, cfg) => {
    if (cfg && cfg.responseType === 'json') { apiUrl = url; return { data: { query: { pages } } }; }
    return { data: Buffer.from('IMG' + url.slice(-5)) };
  };
  const search = createRefImageSearch({ get });
  const out = await search('potato tuber close-up', 3);
  assert.match(apiUrl, /gsrnamespace=6/, '只搜文件命名空间');
  assert.match(apiUrl, /gsrsearch=potato\+tuber\+close-up|gsrsearch=potato%20tuber%20close-up/);
  assert.equal(out.length, 2, 'webm 被过滤');
  assert.ok(out.every((u) => /^data:image\/(jpeg|png);base64,/.test(u)));
});

test('任何失败都返回空数组，不抛错（不能影响生成）', async () => {
  assert.deepEqual(await createRefImageSearch({ get: async () => { throw new Error('net down'); } })('potato', 3), []);
  assert.deepEqual(await createRefImageSearch({ get: async () => ({ data: {} }) })('potato', 3), []);
  assert.deepEqual(await createRefImageSearch({ get: async () => ({ data: {} }) })('', 3), [], '空查询直接返回');
});

test('单张下载失败或超过大小上限就跳过这一张', async () => {
  const pages = {
    1: { imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://u/big.jpg' }] },
    2: { imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://u/bad.jpg' }] },
    3: { imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://u/ok.jpg' }] },
  };
  const get = async (url, cfg) => {
    if (cfg && cfg.responseType === 'json') return { data: { query: { pages } } };
    if (url.endsWith('big.jpg')) return { data: Buffer.alloc(MAX_BYTES + 1) };
    if (url.endsWith('bad.jpg')) throw new Error('404');
    return { data: Buffer.from('ok') };
  };
  const out = await createRefImageSearch({ get })('potato', 3);
  assert.equal(out.length, 1);
  assert.equal(out[0], 'data:image/jpeg;base64,' + Buffer.from('ok').toString('base64'));
});
