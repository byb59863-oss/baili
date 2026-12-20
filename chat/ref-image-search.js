'use strict';
/**
 * 3D 建模的参考照片来源：Wikimedia Commons（公开、无需 Key）。
 * 返回 data URL 数组（已下载并限制大小），交给看图模型描述；任何失败都返回空数组，不影响生成。
 */

const WIKI_API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'BailiRefImage/1.0 (reference photo lookup for 3D modelling)';
const MAX_BYTES = 2 * 1024 * 1024;

async function defaultGet(url, cfg) {
  const r = await require('../aegnt/file-fetch').fetchBuffer(url, (cfg && cfg.maxContentLength) || 5 * 1024 * 1024, { 'User-Agent': UA });
  const data = cfg && cfg.responseType === 'json' ? JSON.parse(r.data.toString('utf8')) : r.data;
  return { data, headers: r.headers };
}

// 浏览器图片搜索：用无头浏览器打开 Bing 图片（失败再试 Google 图片），取结果里的缩略图地址
function createBrowserImageSearch(run) {
  return async function browserImageSearch(query, n) {
    const q = String(query || '').trim();
    if (!q || typeof run !== 'function') return [];
    const want = Math.max(1, Math.min(Number(n) || 3, 5));
    const JS = "return JSON.stringify(Array.from(document.querySelectorAll('img.mimg, a.iusc img, img')).map(function(i){return i.getAttribute('src')||i.getAttribute('data-src')||'';}).filter(function(s){return /^https?:\\/\\//.test(s) && !/logo|icon|sprite/i.test(s);}).slice(0,16));";
    const engines = [
      'https://www.bing.com/images/search?q=' + encodeURIComponent(q) + '&form=HDRSC2',
      'https://www.google.com/search?tbm=isch&hl=en&q=' + encodeURIComponent(q),
    ];
    for (const url of engines) {
      try {
        const out = await Promise.race([
          run({ url, actions: [{ type: 'wait', ms: 1500 }, { type: 'eval', code: JS, maxLen: 12000 }] }, { owner: 'system' }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), 25000)),
        ]);
        const line = (out && Array.isArray(out.actionLog) ? out.actionLog : []).map(String).find((x) => /eval → /.test(x));
        if (!line) continue;
        let v = JSON.parse(line.slice(line.indexOf('eval → ') + 7).trim());
        if (typeof v === 'string') v = JSON.parse(v);   // 页面返回的是 JSON 字符串，浏览器模块又序列化了一次
        const list = (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && /^https?:\/\//.test(x));
        if (list.length) return list.slice(0, Math.max(want, 3));
      } catch (_) { /* 这个引擎没取到，换下一个 */ }
    }
    return [];
  };
}

function createRefImageSearch(opts) {
  const get = (opts && opts.get) || defaultGet;
  const browserSearch = opts && opts.browserSearch;
  return async function imageSearch(query, n) {
    const q = String(query || '').trim();
    if (!q) return [];
    const want = Math.max(1, Math.min(Number(n) || 3, 5));
    const api = WIKI_API + '?' + new URLSearchParams({
      action: 'query', format: 'json', generator: 'search', gsrsearch: q,
      gsrnamespace: '6', gsrlimit: String(want * 3),
      prop: 'imageinfo', iiprop: 'url|mime', iiurlwidth: '800',
    }).toString();
    let pages = [];
    try {
      const meta = await get(api, { responseType: 'json' });
      pages = Object.values((meta && meta.data && meta.data.query && meta.data.query.pages) || {});
    } catch (_) { return []; }
    const picks = pages
      .map((p) => p && p.imageinfo && p.imageinfo[0])
      .filter((i) => i && i.thumburl && /^image\/(jpeg|png|webp)$/.test(String(i.mime || '')))
      .slice(0, want);
    const out = [];
    for (const i of picks) {
      try {
        const r = await get(i.thumburl, { responseType: 'arraybuffer', maxContentLength: MAX_BYTES });
        const buf = Buffer.from(r.data);
        if (!buf.length || buf.length > MAX_BYTES) continue;
        out.push('data:' + i.mime + ';base64,' + buf.toString('base64'));
      } catch (_) { /* 单张下载失败就跳过 */ }
    }
    // Wikimedia 不够数：用浏览器搜索的缩略图补齐（下载失败的跳过）
    if (out.length < want && typeof browserSearch === 'function') {
      let extra = [];
      try { extra = await browserSearch(q, want - out.length); } catch (_) { extra = []; }
      for (const u of (Array.isArray(extra) ? extra : []).slice(0, want - out.length)) {
        try {
          const r = await get(u, { responseType: 'arraybuffer', maxContentLength: MAX_BYTES, timeout: 15000 });
          const buf = Buffer.from(r.data);
          if (!buf.length || buf.length > MAX_BYTES) continue;
          const mime = String((r.headers && r.headers['content-type']) || 'image/jpeg').split(';')[0];
          if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) continue;
          out.push('data:' + mime + ';base64,' + buf.toString('base64'));
        } catch (_) { /* 单张下载失败就跳过 */ }
      }
    }
    return out;
  };
}

module.exports = { createRefImageSearch, createBrowserImageSearch, MAX_BYTES };
