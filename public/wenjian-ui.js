/* 文件：底部导航「文件」页面（浏览器里运行），直接显示在页面里（#filePage）。
 * 四个界面（云盘卡片 / 搜索 / 分类条一直在最上面，点分类条就在下面直接换内容，没有单独的页面）：
 *   首页：云盘卡片 → 搜索 + 上传 → 分类条 → 照片 / 视频（小方块，横向滑动看全部）/ 最近文件
 *         照片、视频标题右边的「缓存 N ▾」展开服务器缓存那一排（7 天后自动删除，带「剩 N 天」）
 *   分类列表：排序（最近 / 自定义 / 名称 / 大小）+ 全部 / 云盘 / 缓存 + 照片网格 / 文件列表
 *   多选：勾选列表 + 下载 / 分享 / 删除（底部导航让位给操作栏）
 *   详情：列表右边的三个点、看图 / 视频 / 网页时顶部的三个点（大小 / 时间 / 来源 / 位置 / 状态；网页有「打开链接 / 复制链接」，照片视频有「下载」）
 *   多选：就在当前页面里做，上面的云盘卡片 / 搜索 / 分类条不收起
 * 点文件 = 直接打开（网页 / 照片 / 视频）；压缩包等打不开的才弹详情。
 * 缓存 = 服务器上的缓存层：AI 生成、聊天里的文件先放这里，7 天后自动删除；「存到云盘」后不会过期。
 * 长按拖动 = 调整顺序（存服务器 /api/wenjian/order）；拖到对面分区（云盘卡片 / 缓存区 / 底部落点条）松手 = 缓存↔云盘互转（/api/wenjian/move）；长按不动就松手 = 进入多选。
 * 手机返回键：查看器 → 详情 / 分类列表 → 首页 → 对话。 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const say = (m, ms) => { if (typeof toast === 'function') toast(m, ms || 2600); else alert(m); };
  const MAX_UPLOAD = 50 * 1024 * 1024, DAY = 24 * 3600 * 1000, DEL_CHUNK = 500;
  const SECTIONS = [['zip', '压缩包'], ['apk', 'APK'], ['html', '网页'], ['image', '照片'], ['video', '视频'], ['other', '其他']];
  const TEXT_PREVIEW_EXTS = new Set(['txt','md','markdown','mdx','mdtxt','mdown','adoc','diff','patch','ipynb','json','jsonl','csv','tsv','log','xml','yml','yaml','toml','ini','conf','cfg','env','properties','js','mjs','cjs','ts','tsx','jsx','vue','py','java','kt','c','cc','cpp','h','hpp','cs','go','rs','rb','php','swift','sh','bat','ps1','sql','css','scss','less','html','htm','svg','srt','vtt','tex','rst','gradle','lock']);
  const KIND_BY_EXT = { zip: 'zip', '7z': 'zip', rar: 'zip', tar: 'zip', gz: 'zip', tgz: 'zip', apk: 'apk', aab: 'apk', html: 'html', htm: 'html',
    png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', bmp: 'image', mp4: 'video', webm: 'video', mov: 'video', mkv: 'video', m4v: 'video' };
  const extOfName = (n) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(n || '')); return m ? m[1].toLowerCase() : ''; };
  const kindOfName = (n) => KIND_BY_EXT[extOfName(n)] || 'other';
  const isTextFile = (it) => !!it && TEXT_PREVIEW_EXTS.has(extOfName(it.name));
  // items：服务器返回的文件；open：展开了哪些分类；sel：多选中的文件 id；uploads：正在上传的（显示进度方块）
  const S = { items: [], stats: null, q: '', open: new Set(), selMode: false, sel: new Set(), uploads: [], gd: null, gdTimer: null, upRunning: false, upSeq: 0, skew: 0, days: 7, swallow: false, more: {}, cat: 'all', drag: null, dirty: false, orderChain: Promise.resolve(), filter: 'all', sort: {} };
  const SORT_KEY = 'baili_wj_sort', SORTS = [['recent', '最近'], ['custom', '自定义'], ['name', '名称'], ['size', '大小']];
  const SRC_NAME = { upload: '手动上传', chat: '聊天', 'chat-zip': '聊天上传', agent: 'Agent 生成', apk: 'APK 编译', video: '视频生成', browser: 'AI 浏览器' };
  const DUR = new Map();   // 视频时长：生成封面时顺手记下来
  const V = { el: null, pushed: false };

  async function api(url, body) {
    const ctl = ('AbortController' in window) ? new AbortController() : null;
    const tm = ctl ? setTimeout(() => ctl.abort(), 20000) : null;   // 弱网下请求挂死时 20 秒报错，不再无限「正在读取…」
    let r;
    try { r = await fetch(url, Object.assign({ credentials: 'same-origin' }, ctl ? { signal: ctl.signal } : {}, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })); }
    finally { if (tm) clearTimeout(tm); }
    let d = {}; try { d = await r.json(); } catch (_) {}
    if (!r.ok) throw new Error(d.error || ('请求失败：HTTP ' + r.status));
    return d;
  }
  const fileUrl = (id, dl, htmlPreview) => '/api/wenjian/file?id=' + encodeURIComponent(id) + (dl ? '&dl=1' : '') + (htmlPreview && !dl ? '&v=html2' : '');
const ML = (() => {
  const CFG = { imgMax: 8, vidMax: 2, stallMs: 8000, retries: 3 };
  const cache = new Map();     // url -> { blob, obj, kind }   Map 插入顺序即 LRU 顺序
  const inflight = new Map();  // url -> { ctl, bg, cbs, promise }
  let pinned = new Set();      // 正在显示的 key，不允许被淘汰/revoke
  let bw = 0;                  // 实测吞吐 EMA（字节/秒），0 = 未知

  const abortErr = () => new DOMException('aborted', 'AbortError');
  const sleep = (ms, sig) => new Promise((res, rej) => {
    if (sig.aborted) return rej(abortErr());
    const t = setTimeout(res, ms);
    sig.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true });
  });

  function evict(kind) {
    const max = kind === 'vid' ? CFG.vidMax : CFG.imgMax;
    const keys = [...cache].filter(([, v]) => v.kind === kind).map(([k]) => k);
    let n = keys.length;
    for (const k of keys) {
      if (n <= max) break;
      if (pinned.has(k)) continue;
      URL.revokeObjectURL(cache.get(k).obj); cache.delete(k); n--;
    }
  }

  // 单次下载：流式读取 + 无数据超时（卡死）检测 + 吞吐测量
  async function fetchOnce(url, parent, o) {
    const ctl = new AbortController();
    const link = () => ctl.abort();
    parent.addEventListener('abort', link, { once: true });
    let timer;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), CFG.stallMs); };
    const t0 = performance.now(); arm();
    try {
      const r = await fetch(url, { signal: ctl.signal, priority: o.bg ? 'low' : 'high' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const total = +r.headers.get('content-length') || 0;
      if (o.maxBytes && total > o.maxBytes) { const e = new Error('too big'); e.skip = true; throw e; }
      const type = r.headers.get('content-type') || '';
      const rd = r.body.getReader(); const chunks = []; let got = 0;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        chunks.push(value); got += value.length; arm();
        o.onProgress && o.onProgress(got, total);
      }
      const dt = (performance.now() - t0) / 1000;
      if (got > 40e3 && dt > 0.05) { const s = got / dt; bw = bw ? bw * 0.6 + s * 0.4 : s; }
      return new Blob(chunks, { type });
    } finally {
      clearTimeout(timer); parent.removeEventListener('abort', link); ctl.abort(); // abort 会释放未读完的 body
    }
  }

  // o: { bg, kind:'img'|'vid', maxBytes, onProgress }
  function load(url, o = {}) {
    const hit = cache.get(url);
    if (hit) { cache.delete(url); cache.set(url, hit); return Promise.resolve(hit); }
    let ent = inflight.get(url);
    if (ent) {                                   // 已在下载：复用，前台请求把后台下载“提升”为前台
      if (!o.bg) ent.bg = false;
      if (o.onProgress) ent.cbs.push(o.onProgress);
      return ent.promise;
    }
    ent = { ctl: new AbortController(), bg: !!o.bg, cbs: o.onProgress ? [o.onProgress] : [] };
    ent.promise = (async () => {
      let err;
      for (let k = 0; k <= CFG.retries; k++) {
        if (ent.ctl.signal.aborted) break;
        try {
          const blob = await fetchOnce(url, ent.ctl.signal, {
            get bg() { return ent.bg; }, maxBytes: o.maxBytes,
            onProgress: (a, b) => ent.cbs.forEach((f) => f(a, b)),
          });
          const v = { blob, obj: URL.createObjectURL(blob), kind: o.kind || 'img' };
          cache.set(url, v); evict(v.kind);
          return v;
        } catch (e) {
          err = e;
          if (ent.ctl.signal.aborted || e.skip) break;
          try { await sleep(400 * 2 ** k, ent.ctl.signal); } catch (_) { break; }   // 指数退避重试
        }
      }
      throw ent.ctl.signal.aborted ? abortErr() : err;
    })().finally(() => inflight.delete(url));
    inflight.set(url, ent);
    return ent.promise;
  }

  return {
    load,
    peek: (u) => cache.get(u) || null,
    pin: (...keys) => { pinned = new Set(keys.filter(Boolean)); },
    abort: (u) => { const e = inflight.get(u); if (e) e.ctl.abort(); },
    abortBg: () => { for (const e of inflight.values()) if (e.bg) e.ctl.abort(); },
    abortAll: () => { for (const e of inflight.values()) e.ctl.abort(); },   // 关闭查看器时调用
    get bw() { return bw; },
  };
})();



  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + 'B';
    if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + 'KB';
    if (n < 1073741824) return (n / 1048576).toFixed(2) + 'MB';
    return (n / 1073741824).toFixed(2) + 'GB';
  }
  function fmtDay(t) { const d = new Date(t); return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0'); }
  // 缓存文件还剩几天（按服务器时间算，手机时间不准也不影响）
  function daysLeft(it) {
    const left = (it.at || it.t) + S.days * DAY - (Date.now() + S.skew);
    return Math.max(0, Math.ceil(left / DAY));
  }
  const byId = (id) => S.items.find((x) => x.id === id);
  const isStash = (it) => it.tier === 'stash';

  const CSS = `
  body.tab-file #log,body.tab-file #pageTitle,body.tab-file #newChat,body.tab-file #v2Pc,body.tab-file #v2More,body.tab-file footer>:not(#tabbar){display:none !important}
  body.tab-file footer #tabbar{display:block !important}
  body.wj-sub #v2Hist,body.wj-multi #v2Hist{display:none !important}
  body.wj-multi footer{display:none !important}
  #filePage,.wj-sheet,.wj-ghost{font-family:"Source Han Sans SC","Noto Sans CJK SC","Noto Sans SC",Roboto,sans-serif;color:#111;-webkit-tap-highlight-color:transparent}
  #filePage{position:relative;flex:1 1 0;min-height:0;display:flex;flex-direction:column;background:#fff;font-size:13px}
  body.wj-viewing #v2Hist{display:none !important}
  #filePage[hidden]{display:none}
  #filePage button,.wj-sheet button{font-family:inherit;cursor:pointer;color:#111}
  #filePage button:active,.wj-sheet button:active{opacity:.65}
  .wj-bartop{position:relative;flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;height:36px;margin-top:calc(24px + env(safe-area-inset-top));padding:0 18px 0 56px}
  body.wj-sub .wj-bartop,body.wj-multi .wj-bartop{padding-left:18px}
  .wj-bartop h1{margin:0;min-width:0;font-size:21px;font-weight:700;white-space:nowrap}
.wj-bartop h1.ctr{position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center;pointer-events:none}
.wj-bartop h1.ctr~button{margin-left:auto}
  .wj-bartop button{border:0;background:none;padding:6px 2px;font-size:14px;white-space:nowrap}
  .wj-bartop .wj-back{font-size:21px;font-weight:700;display:flex;align-items:center;gap:10px}
  .wj-bartop .acts{display:flex;align-items:center;gap:8px;color:#888}
  .wj-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:10px 18px 20px}
  .wj-card{border:1.5px solid #111;border-radius:18px;padding:10px 14px 8px}
  .wj-r{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .wj-ttl{font-size:14px;font-weight:700}
  .wj-state{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:#d6362f}
  .wj-state.ok{color:#1db86a}
  .wj-state::before{content:'';width:10px;height:10px;border-radius:50%;background:currentColor}
  .wj-meter{height:6px;margin:7px 0 5px;border-radius:4px;background:#eee;overflow:hidden}
  .wj-meter i{display:block;height:100%;border-radius:4px;background:#111}
  .wj-sub1{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 10px;font-size:11.5px;color:#777;line-height:1.6}
  .wj-gd{display:flex;align-items:center;gap:9px;margin-top:7px;padding-top:7px;border-top:1px solid #eee;min-height:34px}
  .wj-g{flex:none;display:block;width:22px;height:22px}
  .wj-gd input{flex:1;min-width:0;border:0;outline:0;background:none;font-size:13px;color:#111;font-family:inherit}
  .wj-gd button{flex:none;border:1.5px solid #111;background:#fff;border-radius:15px;padding:3px 14px;font-size:12.5px}
  .wj-gd button:disabled{opacity:.5}
  .wj-gd .tx{flex:1;min-width:0;line-height:1.35}
  .wj-gd .tx b{display:block;font-weight:500;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wj-gd .tx span{display:block;font-size:11px;color:#888;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wj-gd .tx span.er{color:#d33}
  .wj-gd .off{color:#999;font-size:12px}
  .wj-gd .sp{display:inline-block;width:8px;height:8px;margin-right:4px;border-radius:50%;border:1.5px solid #bbb;border-top-color:#111;animation:wjSpin2 .8s linear infinite;vertical-align:-1px}
  @keyframes wjSpin2{to{transform:rotate(360deg)}}
  .wj-find{display:flex;gap:9px;margin-top:10px}
  .wj-find input{flex:1;min-width:0;height:38px;box-sizing:border-box;border:1.5px solid #bbb;border-radius:19px;padding:0 16px;outline:0;background:none;font-size:14px;font-family:inherit;color:#111}
  .wj-find input:focus{border-color:#111}
  #filePage .wj-up{flex:none;height:38px;border:0;border-radius:19px;padding:0 18px;background:#111;color:#fff;font-size:14px;font-weight:700}
  .wj-cats{display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;margin:10px -18px 0;padding:0 18px}
  .wj-cats::-webkit-scrollbar{display:none}
  .wj-cats button{flex:none;border:1.5px solid #111;background:#fff;border-radius:17px;padding:4px 16px;font-size:13px;white-space:nowrap}
  #filePage .wj-cats button[aria-pressed="true"]{background:#111;color:#fff;font-weight:700}
  .wj-hd{display:flex;align-items:center;justify-content:space-between;margin:14px 0 8px}
  .wj-hd h2{margin:0;font-size:16px;font-weight:700}
  #filePage .wj-hd button{border:0;background:none;color:#888;font-size:12.5px;padding:4px 0 4px 10px}
  .wj-grid{position:relative;display:grid;gap:9px;grid-template-columns:repeat(3,minmax(0,1fr))}
  .wj-grid.pic{grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
  .wj-grid.vid{grid-template-columns:repeat(3,minmax(0,1fr));gap:9px 8px}
  .wj-hd h2 small{margin-left:5px;font-size:12px;font-weight:400;color:#999}
  .wj-hd .rt{display:flex;align-items:center}
  .wj-tg i{display:inline-block;width:6px;height:6px;margin:-3px 0 0 6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);transition:transform .2s}
  .wj-tg[aria-expanded="true"] i{margin-top:3px;transform:rotate(-135deg)}
  .wj-hs{position:relative;display:flex;gap:8px;margin:0 -18px;padding:0 18px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch;scroll-padding-left:18px}
  .wj-hs::-webkit-scrollbar{display:none}
  .wj-hs>*{flex:none;scroll-snap-align:start}
  .wj-hs .wj-th{width:92px;height:92px}
  .wj-hs .wj-vc{width:128px}
  #filePage .wj-hs .wj-more-t{width:64px;border:1.5px solid #111;border-radius:14px;background:#fff;font-size:12.5px;line-height:1.5}
  .wj-hs.pic .wj-more-t{height:92px}
  .wj-hs.vid .wj-more-t{height:96px}
  .wj-div{margin:14px 0 0;border-top:1px dashed #ccc}
  .wj-seg+.wj-grid,.wj-seg+.wj-list,.wj-seg+.wj-hd{margin-top:12px}
  .wj-stl{margin:9px 0 8px;font-size:12px;color:#999}
  .wj-list{position:relative}
  .wj-list.dragging .wj-date{display:none}
  .wj-date{margin:15px 0 4px;font-size:13px;font-weight:700;color:#888}
  .st{position:relative;-webkit-touch-callout:none;user-select:none;-webkit-user-select:none;cursor:pointer;transition:transform .15s}
  .wj-th{position:relative;width:100%;aspect-ratio:1;border-radius:13px;overflow:hidden;background:#f2f2f3}
  .wj-th img,.wj-ic img{display:block;position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none}
  .wj-vc{min-width:0}
  .wj-vid{position:relative;display:block;width:100%;aspect-ratio:4/3;border-radius:13px;overflow:hidden;background:#ececef center/cover no-repeat}
  .wj-vc .cap{display:block;margin-top:5px;font-size:11.5px;color:#444;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wj-vid .play{position:absolute;left:50%;top:50%;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;background:rgba(0,0,0,.45)}
  .wj-vid .play::after{content:'';position:absolute;left:13px;top:10px;border-left:11px solid #fff;border-top:7px solid transparent;border-bottom:7px solid transparent}
  .wj-badge{position:absolute;left:5px;bottom:5px;font-size:10px;line-height:1;padding:3px 7px;border-radius:9px;background:rgba(20,20,20,.68);color:#fff;pointer-events:none}
  .wj-badge.dur{left:auto;right:5px;font-variant-numeric:tabular-nums}
  .wj-badge:empty{display:none}
  .wj-row{display:flex;align-items:center;gap:13px;padding:11px 3px;border-bottom:1px solid #eee;background:#fff}
  .wj-ic{position:relative;flex:none;width:50px;height:50px;border-radius:13px;overflow:hidden;background:#f4f4f5;display:grid;place-items:center;font-size:11.5px;font-weight:700;color:#555}
  .wj-ic.wj-vid{aspect-ratio:auto;width:50px;border-radius:13px}
  .wj-ic .play{transform:scale(.5)}
  .wj-row .tx{flex:1;min-width:0;line-height:1.45}
  .wj-row .tx b{display:block;font-size:14.5px;font-weight:500;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all}
  .wj-row .tx span{display:block;font-size:12px;color:#888}
  #filePage .wj-i{flex:none;width:44px;height:44px;margin:-6px -6px -6px 0;padding:0;border:0;border-radius:50%;background:none;display:grid;place-items:center;color:#444}
  #filePage .wj-i svg{width:20px;height:20px}
  .wj-ck{display:none;flex:none;width:26px;height:26px;box-sizing:border-box;border:1.5px solid #bbb;border-radius:50%;place-items:center;font-size:14px;color:#fff}
  .wj-selmode .wj-ck{display:grid}
  .wj-selmode .wj-row{padding-left:6px;border-radius:0}
  .wj-selmode .wj-row.sel{background:#f6f6f7;border-radius:14px}
  .wj-selmode .st.sel .wj-ck{background:#111;border-color:#111}
  .wj-selmode .st.sel .wj-ck::after{content:'✓'}
  .wj-th>.wj-ck,.wj-vid>.wj-ck{position:absolute;top:6px;right:6px;z-index:2;border-color:#fff;background:rgba(0,0,0,.28)}
  .wj-selmode .wj-th.sel>.wj-ck,.wj-selmode .wj-vc.sel .wj-vid>.wj-ck{border-color:#fff}
  .wj-selmode .wj-th.sel,.wj-selmode .wj-vc.sel .wj-vid{outline:3px solid #111;outline-offset:-3px}
  .st.wj-armed{transform:scale(1.04);box-shadow:0 8px 20px rgba(0,0,0,.18);z-index:2}
  .wj-hole{outline:1.5px dashed #c9c9ce;outline-offset:-1.5px;box-shadow:none;transform:none;background:#fafafa !important;border-radius:13px;position:relative}
  .wj-hole>*{visibility:hidden}
  .wj-plus{border:1.5px dashed #c9c9ce;border-radius:13px;background:#fafafa;box-sizing:border-box;pointer-events:none;flex:none}
  .wj-ghost{position:fixed !important;z-index:75;margin:0 !important;box-sizing:border-box;pointer-events:none;transform:scale(1.03);opacity:.88;box-shadow:0 10px 24px rgba(0,0,0,.18)}
  .wj-ghost.wj-row{border:0;border-radius:15px}
  .wj-ghost.wj-vc{border-radius:16px;background:#fff}
  .wj-note{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;box-sizing:border-box;margin-top:18px;border:1.5px solid #111;border-radius:18px;background:#fff;padding:12px 16px;text-align:left;font-size:13.5px;line-height:1.5}
  .wj-note b{flex:none;font-size:13px}
  .wj-seg{display:grid;grid-template-columns:repeat(3,1fr);margin-top:10px;padding:4px;border-radius:18px;background:#f1f1f2}
  .wj-seg button{border:0;background:none;border-radius:15px;padding:8px 0;font-size:13px;color:#666}
  #filePage .wj-seg button[aria-pressed="true"]{background:#fff;color:#111;font-weight:700;box-shadow:0 2px 8px rgba(0,0,0,.1)}
  .wj-meta{display:flex;justify-content:space-between;align-items:center;font-size:13px;color:#888}
  #wjList>.wj-meta{margin-top:12px}
  .wj-meta button{border:0;background:none;font-size:14px;padding:4px 0}
  .wj-more{display:block;width:100%;margin-top:10px;padding:9px 0;border:0;border-radius:14px;background:#f4f4f5;font-size:12.5px}
  .wj-empty{padding:44px 14px;text-align:center;color:#888;line-height:2;font-size:12.5px}
  .wj-bar{flex:none;padding:10px 18px calc(14px + env(safe-area-inset-bottom));border-top:1px solid #eee;background:#fff}
  .wj-bar[hidden]{display:none}
  .wj-bar .sm{display:flex;justify-content:center;gap:22px;margin-bottom:9px}
  .wj-bar .sm button{border:0;background:none;padding:2px 0;font-size:12.5px;color:#555;text-decoration:underline;text-underline-offset:3px}
  .wj-bar .big,.wj-sheet .two{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:12px}
  .wj-bar .big button,.wj-sheet .two button{height:46px;border:1.5px solid #111;border-radius:23px;background:#fff;font-size:14px;font-weight:700;white-space:nowrap;padding:0 6px}
  #filePage .wj-bar button.red,.wj-sheet button.red{border-color:#d6362f;color:#d6362f}
  #filePage .wj-bar button.red.sure,.wj-sheet button.red.sure{background:#d6362f;color:#fff}
  .wj-bar button:disabled{opacity:.35}
  .wj-sheet{position:fixed;inset:0;z-index:2147483100;display:flex;flex-direction:column;justify-content:flex-end;align-items:center}
  .wj-sheet .bg{position:absolute;inset:0;background:rgba(255,255,255,.55);background:rgba(20,20,20,.22)}
  .wj-sheet .box{position:relative;box-sizing:border-box;width:calc(100% - 20px);max-width:520px;max-height:calc(100% - 20px);overflow-y:auto;margin-bottom:calc(10px + env(safe-area-inset-bottom));background:#fff;border:1.5px solid #111;border-radius:28px;padding:10px 18px 18px;animation:wjDgIn .22s ease-out}
  .wj-sheet .grip{width:46px;height:4px;margin:0 auto 12px;border-radius:2px;background:#ddd}
  .wj-sheet .pv{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;width:100%;height:132px;flex:none;border:0;border-radius:18px;background:#f4f4f5 center/cover no-repeat;overflow:hidden}
  .wj-sheet .pv b{font-size:14px;color:#555}
  .wj-sheet .pv span{font-size:12px;color:#777}
  .wj-sheet .pv img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
  .wj-sheet h3{margin:14px 0 4px;font-size:17px;word-break:break-all}
  .wj-sheet dl{margin:0 0 14px}
  .wj-sheet dl div{display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-bottom:1px solid #eee;font-size:13px}
  .wj-sheet dl div:last-child{border:0}
  .wj-sheet dt{flex:none;color:#888}
  .wj-sheet dd{margin:0;font-weight:700;text-align:right;word-break:break-all}
  .wj-sheet dd.ok{color:#1db86a}
  .wj-sheet .main{display:block;width:100%;height:46px;margin-bottom:12px;border:0;border-radius:23px;background:#111;color:#fff;font-size:14.5px;font-weight:700}
  .wj-sheet .links{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 20px;margin-top:11px}
  .wj-sheet .links button{border:0;background:none;padding:3px 0;font-size:12.5px;color:#555;text-decoration:underline;text-underline-offset:3px}
  .wj-view{position:absolute;inset:0;z-index:20;display:flex;flex-direction:column;background:#000;color:#fff}
  .wj-view.light{background:#fff;color:#111}
  .wj-vbar{flex:none;display:flex;align-items:center;gap:8px;padding:calc(24px + env(safe-area-inset-top)) 10px 8px;background:rgba(0,0,0,.55)}
  .wj-view.light .wj-vbar{background:#fff;border-bottom:1px solid rgba(0,0,0,.12)}
  .wj-vbar .tt{flex:1;min-width:0;text-align:center;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #filePage .wj-vbar button{color:inherit}
  .wj-vbar button{flex:none;min-width:44px;height:34px;border:1px solid currentColor;background:none;color:inherit;border-radius:12px;font-size:14px;cursor:pointer;padding:0 10px}
  .wj-vbody{flex:1;min-height:0;position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:pan-y}
  .wj-vbody iframe{width:100%;height:100%;border:0;background:#fff}
  .wj-vbody.textdoc{display:block;overflow:auto;touch-action:pan-y;align-items:stretch;justify-content:flex-start;background:#fff}
  .wj-text-preview{max-width:900px;margin:0 auto;padding:18px 18px calc(30px + env(safe-area-inset-bottom));font-size:14px;line-height:1.75;overflow-wrap:anywhere;color:#222}
  .wj-text-preview h1,.wj-text-preview h2,.wj-text-preview h3,.wj-text-preview h4{line-height:1.35;margin:1.3em 0 .55em}
  .wj-text-preview h1{font-size:1.65em}.wj-text-preview h2{font-size:1.4em}.wj-text-preview h3{font-size:1.2em}
  .wj-text-preview p{margin:.7em 0}.wj-text-preview a{color:#3569c8;text-decoration:underline;overflow-wrap:anywhere}
  .wj-text-preview pre{white-space:pre;overflow:auto;padding:12px;border-radius:12px;background:#f4f5f7;font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}
  .wj-text-preview code{padding:2px 4px;border-radius:5px;background:#f1f2f4;font: .92em ui-monospace,SFMono-Regular,Consolas,monospace}
  .wj-text-preview pre code{padding:0;background:none}.wj-text-preview blockquote{margin:.8em 0;padding:2px 12px;border-left:3px solid #bbb;color:#666}
  .wj-text-preview ul,.wj-text-preview ol{padding-left:1.6em}.wj-text-preview hr{border:0;border-top:1px solid #ddd;margin:1.2em 0}
  .wj-text-preview .truncated{margin:0 0 12px;padding:8px 10px;border-radius:10px;background:#fff7e6;color:#8a5a00;font-size:12px}
  .wj-vbody img{max-width:100%;max-height:100%;object-fit:contain;user-select:none;-webkit-user-select:none}
  .wj-vbody video{width:100%;height:100%;background:#000}
  /* ---- 上传进度方块（图片/视频）：和下面文件小卡片同一套语言（黑细边 + 底部渐变进度条 + 扫光）；背景是极淡的灰点阵，沿对角线轻轻一闪一闪地滚过 ---- */
  .wj-ut{position:relative;width:100%;aspect-ratio:1;border-radius:14px;border:1px solid #111;background:#fff;overflow:hidden;--p:0}
  .wj-ut .grid{position:absolute;inset:0;display:grid;grid-template-columns:repeat(8,1fr);grid-template-rows:repeat(8,1fr);padding:6px 5px 12px}
  .wj-ut .grid i{display:block;width:4px;height:4px;margin:auto;border-radius:50%;background:#d6d6dc;opacity:.5;animation:wjTw 2s ease-in-out infinite;animation-delay:var(--d)}
  .wj-ut.wait .grid i{animation:none;opacity:.35}
  .wj-ut .pct{position:absolute;left:0;right:0;top:50%;transform:translateY(-62%);text-align:center;font-size:21px;font-weight:500;color:#111;font-variant-numeric:tabular-nums;letter-spacing:-.4px;line-height:1;text-shadow:0 0 10px #fff,0 0 6px #fff}
  .wj-ut .pct small{font-size:10.5px;font-weight:500;margin-left:1px;color:#888}
  .wj-ut.wait .pct{font-size:12px;font-weight:400;color:#888;letter-spacing:0}
  .wj-ut .nm{position:absolute;left:10px;right:10px;bottom:9px;font-size:10px;color:#888;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wj-ut.proc .nm{color:#a64fd6}
  .wj-ut .bar{position:absolute;left:0;right:0;bottom:0;height:3px;background:#ece6f5}
  .wj-ut .bar b{display:block;height:100%;width:calc(var(--p)*1%);background:linear-gradient(90deg,#7c5cff,#c45ce6,#ff6aa8);border-radius:0 2px 2px 0;position:relative;overflow:hidden;transition:width .25s linear}
  .wj-ut .bar b::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.7),transparent);transform:translateX(-100%);animation:wjSheen 1.2s linear infinite}
  .wj-ut.wait .bar b::after{animation:none}
  @keyframes wjTw{0%,100%{opacity:.35;transform:scale(.85);background-color:#d6d6dc}40%{opacity:1;transform:scale(1.5);background-color:#b79cf2}65%{opacity:.6;transform:scale(1)}}
  /* ---- 上传进度（zip / js / apk / 网页 等普通文件）：和文件小卡片一样大，不占图片那么大的方块 ---- */
  .wj-uc{position:relative;min-width:0;border:1px solid #111;background:#fff;border-radius:14px;padding:7px 12px 9px;overflow:hidden;--p:0}
  .wj-uc .n{display:block;font-size:13px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wj-uc .m{display:block;font-size:10.5px;color:#888;line-height:1.4;white-space:nowrap;font-variant-numeric:tabular-nums}
  .wj-uc .bar{position:absolute;left:0;right:0;bottom:0;height:3px;background:#ece6f5}
  .wj-uc .bar b{display:block;height:100%;width:calc(var(--p)*1%);background:linear-gradient(90deg,#7c5cff,#c45ce6,#ff6aa8);border-radius:0 2px 2px 0;position:relative;overflow:hidden}
  .wj-uc .bar b::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.7),transparent);transform:translateX(-100%);animation:wjSheen 1.2s linear infinite}
  .wj-uc.wait .bar b::after{animation:none}
  @keyframes wjSheen{to{transform:translateX(100%)}}
  /* 断开云盘确认弹窗 */
  .wj-dg{position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(24,16,44,.42);-webkit-backdrop-filter:blur(7px);backdrop-filter:blur(7px);animation:wjDgBg .18s ease-out}
  .wj-dg .card{width:100%;max-width:340px;box-sizing:border-box;background:linear-gradient(180deg,#fff,#faf7ff);border-radius:26px;padding:26px 22px 20px;text-align:center;box-shadow:0 24px 60px rgba(60,30,120,.32),0 2px 0 rgba(255,255,255,.9) inset;animation:wjDgIn .26s cubic-bezier(.2,1.2,.3,1)}
  .wj-dg .ic{width:58px;height:58px;margin:0 auto 14px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#efe6ff,#ffe3f1);box-shadow:0 6px 16px rgba(166,79,214,.2)}
  .wj-dg .ic svg{width:28px;height:28px}
  .wj-dg h3{margin:0 0 6px;font-size:18px;font-weight:700;color:#1d1530;letter-spacing:.2px}
  .wj-dg .sub{margin:0 0 14px;font-size:13px;line-height:1.5;color:#7d7590}
  .wj-dg ul{list-style:none;margin:0 0 18px;padding:0;text-align:left;display:flex;flex-direction:column;gap:8px}
  .wj-dg li{display:flex;gap:9px;align-items:flex-start;font-size:13px;line-height:1.5;color:#3b3350;background:#f4effc;border-radius:12px;padding:9px 11px}
  .wj-dg li i{flex:none;width:18px;height:18px;border-radius:50%;margin-top:1px;display:flex;align-items:center;justify-content:center;font-style:normal;font-size:11px;font-weight:800;color:#fff;background:linear-gradient(135deg,#8a63ff,#c45ce6)}
  .wj-dg li.warn{background:#fff3ea}
  .wj-dg li.warn i{background:linear-gradient(135deg,#ff9a5c,#ff6a7a)}
  .wj-dg .btns{display:flex;gap:10px}
  .wj-dg .btns button{flex:1;height:46px;border-radius:15px;font-size:15px;font-weight:700;cursor:pointer;border:0;-webkit-tap-highlight-color:transparent;transition:transform .12s,opacity .12s}
  .wj-dg .btns button:active{transform:scale(.96)}
  .wj-dg .btns .no{background:linear-gradient(135deg,#7c5cff,#c45ce6 60%,#ff6aa8);color:#fff;box-shadow:0 8px 18px rgba(150,80,230,.32)}
  .wj-dg .btns .yes{background:#fff;color:#e0426b;border:1.5px solid #f3c6d2}
  .wj-dg .btns button:disabled{opacity:.55}
  @keyframes wjDgIn{from{opacity:0;transform:translateY(14px) scale(.94)}to{opacity:1;transform:none}}
  @keyframes wjDgBg{from{opacity:0}to{opacity:1}}
  /* ---- 柔和风格：和聊天里「拍照 / 相册 / 文件」那几个按钮同一套（浅灰渐变底 + 淡边 + 轻阴影），不再用黑线框 ---- */
  #filePage,.wj-sheet{--soft:linear-gradient(180deg,#f1f1f4,#fafafb);--softBd:rgba(0,0,0,.06);--softSh:0 2px 10px rgba(0,0,0,.07)}
  .wj-card{border:1px solid var(--softBd);border-radius:20px;background:var(--soft);box-shadow:0 6px 20px rgba(0,0,0,.06)}
  .wj-meter{background:#e2e2e7}
  .wj-gd{border-top-color:rgba(0,0,0,.07)}
  #filePage .wj-gd button,#filePage .wj-cats button{border:1px solid var(--softBd);background:var(--soft);box-shadow:var(--softSh)}
  #filePage .wj-cats button[aria-pressed="true"]{border-color:#111;background:#111;color:#fff;box-shadow:0 3px 10px rgba(0,0,0,.25)}
  .wj-find input{border:1px solid var(--softBd);background:var(--soft);box-shadow:inset 0 1px 3px rgba(0,0,0,.06)}
  .wj-find input:focus{border-color:rgba(0,0,0,.28);background:#fff}
  #filePage .wj-up{box-shadow:0 4px 12px rgba(0,0,0,.22)}
  #filePage .wj-i{border:0;background:none;box-shadow:none;color:#444}
  #filePage .wj-hs .wj-more-t{border:1px solid var(--softBd);background:var(--soft);box-shadow:var(--softSh)}
  .wj-note{border:1px solid var(--softBd);background:var(--soft);box-shadow:var(--softSh)}
  .wj-ut,.wj-uc{border:1px solid var(--softBd);background:var(--soft)}
  .wj-bar{border-top:0;box-shadow:0 -4px 18px rgba(0,0,0,.06)}
  .wj-bar .big button,.wj-sheet .two button{border:1px solid var(--softBd);background:var(--soft);box-shadow:var(--softSh)}
  .wj-sheet .two button.pri{border-color:#111;background:#111;color:#fff}
  #filePage .wj-bar button.red,.wj-sheet .two button.red{border-color:rgba(214,54,47,.2);background:#fdeeee;color:#d6362f}
  #filePage .wj-bar button.red.sure,.wj-sheet .two button.red.sure{border-color:#d6362f;background:#d6362f;color:#fff}
  .wj-sheet .box{border:0;box-shadow:0 12px 44px rgba(0,0,0,.22)}
  .wj-sheet h3{margin:6px 0 4px}
  .wj-sheet .two+.two{margin-top:12px}
  /* 查看器顶栏（Claude 参照 iOS 照片 / Liquid Glass 设计，修订版）：三段独立玻璃元素，顶栏流内占位，内容只在顶栏下方（网页版不是 App，按钮标题不能太贴顶、内容不能钻到按钮上方） */
  .wj-view,.wj-view.light{background:#fff;color:#111;font-family:"Source Han Sans SC","Noto Sans CJK SC","Noto Sans SC",Roboto,sans-serif}
  .wj-view .wj-vtop{--wj-glass:rgba(255,255,255,.62);--wj-glass-solid:rgba(255,255,255,.92);--wj-glass-edge:rgba(255,255,255,.5);--wj-glass-hi:rgba(255,255,255,.6);--wj-ink:#111;--wj-ink2:rgba(60,60,67,.65);position:relative;flex:none;z-index:30;display:grid;grid-template-columns:44px 1fr 44px;column-gap:12px;align-items:center;padding:calc(env(safe-area-inset-top) + 16px) calc(16px + env(safe-area-inset-right)) 12px calc(16px + env(safe-area-inset-left));background:none;border:0}
  #filePage .wj-view .wj-vtop button,.wj-view .wj-vtop button{width:44px;height:44px;min-width:44px;padding:0;border:1px solid var(--wj-glass-edge);border-radius:50%;background:var(--wj-glass-solid);color:var(--wj-ink);display:grid;place-items:center;cursor:pointer;font-family:inherit;box-shadow:inset 0 1px 0 var(--wj-glass-hi),0 0 0 .5px rgba(0,0,0,.10),0 2px 14px rgba(0,0,0,.16);transition:transform .22s cubic-bezier(.34,1.56,.64,1),background .12s;-webkit-tap-highlight-color:transparent}
  @supports ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){.wj-view .wj-vtop button,.wj-view .wj-vtop .tt{background:var(--wj-glass);-webkit-backdrop-filter:blur(20px) saturate(180%);backdrop-filter:blur(20px) saturate(180%)}}
  #filePage .wj-view .wj-vtop button:active,.wj-view .wj-vtop button:active{transform:scale(.92);transition-duration:.12s;background-image:linear-gradient(rgba(0,0,0,.06),rgba(0,0,0,.06))}
  .wj-view .wj-vtop button svg{width:18px;height:18px}
  .wj-view .wj-vtop button[data-v="info"] svg{width:20px;height:20px}
  .wj-view .wj-vtop .tt{justify-self:center;max-width:100%;height:36px;padding:0 14px;border:1px solid var(--wj-glass-edge);border-radius:18px;background:var(--wj-glass-solid);box-shadow:inset 0 1px 0 var(--wj-glass-hi),0 0 0 .5px rgba(0,0,0,.10),0 2px 14px rgba(0,0,0,.16);display:flex;align-items:center;gap:8px;min-width:0}
  .wj-view .wj-vtop .tt .idx{flex:none;font-size:13px;font-weight:600;color:var(--wj-ink2);font-variant-numeric:tabular-nums;white-space:nowrap}
  .wj-view .wj-vtop .tt .nm{font-size:13px;font-weight:500;color:var(--wj-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  @media (prefers-color-scheme:dark){.wj-view .wj-vtop{--wj-glass:rgba(60,60,67,.55);--wj-glass-solid:rgba(60,60,67,.92);--wj-glass-edge:rgba(255,255,255,.18);--wj-glass-hi:rgba(255,255,255,.22);--wj-ink:#fff;--wj-ink2:rgba(235,235,245,.65)}}
  @media (max-height:480px){.wj-view .wj-vtop{padding-top:calc(env(safe-area-inset-top) + 8px);padding-bottom:6px}}
  .wj-vbody.media{display:block;background:#fff;touch-action:none;user-select:none;-webkit-user-select:none}
  .wj-stage{position:absolute;inset:0;overflow:hidden;touch-action:none}
  .wj-sl{position:absolute;inset:10px;display:flex;align-items:center;justify-content:center;will-change:transform}
  .wj-sl img{display:block;max-width:100%;max-height:100%;border-radius:18px;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;transform-origin:50% 50%}
  .wj-sl .vp.vp-glass{--maxW:none;--maxH:none;flex:none;margin:0;max-width:none;aspect-ratio:auto;background:none;border-radius:18px}
  .wj-sl .vp-glass video{max-width:100%;max-height:100%;border-radius:18px;transform-origin:50% 50%;background:transparent;object-fit:contain}
  .wj-sl .vp-glass .vp-bar{border-radius:0 0 18px 18px}
  /* 聊天里全屏看视频：盖在聊天区上面（高度由 JS 量到输入栏上沿），底部只留导航栏 */
  .wj-cv{position:absolute;left:0;right:0;top:0;bottom:0;z-index:50;background:#fff}
  body.wj-cvfs footer>:not(#tabbar){display:none !important}
  body.wj-cvfs footer #tabbar{display:block !important}
  @media (prefers-reduced-motion:reduce){.wj-ut .grid i{animation-duration:4s}.wj-uc .bar b::after,.wj-ut .bar b::after{animation:none}}
  `;
  function injectCss() {
    if ($('wjCss')) return;
    const st = document.createElement('style'); st.id = 'wjCss'; st.textContent = CSS; document.head.appendChild(st);
  }

  /* ---------- 读文件内容（分享 / 发到聊天用） ---------- */
  async function fetchBlob(it) {
    const r = await fetch(fileUrl(it.id), { credentials: 'same-origin' });
    if (!r.ok) throw new Error('读取失败：HTTP ' + r.status);
    return r.blob();
  }
  // 旧版本曾把文件存进浏览器的 Cache Storage：现在不用了，打开文件页和退出登录时顺手清掉
  const OLD_LOCAL_PREFIX = 'baili-files-';
  async function clearLocal() {
    try { if (typeof window.caches !== 'undefined') for (const n of await caches.keys()) if (n.indexOf(OLD_LOCAL_PREFIX) === 0) await caches.delete(n); } catch (_) { /* 清不掉也不影响 */ }
  }

  /* ---------- 列表 ---------- */
  function matches(it) { return !S.q || it.name.toLowerCase().indexOf(S.q.toLowerCase()) >= 0; }
  const ROW_MAX = 40;   // 每组最多先画这么多个，其余点「更多」才画（几百张一起画是手机卡死的主要原因）
  const thumbUrl = (id) => fileUrl(id) + '&thumb=1';
  /* 图片懒加载：进入视野才设 src，离开视野就清掉 src（释放解码后的位图内存）。手机浏览器被杀后台基本就是图片/视频占满内存 */
  let imgIO = null;
  const POSTER = new Map();   // 视频封面缓存：id -> 小 jpg 的 dataURL（每张几 KB）
  const posterQ = []; let posterBusy = false;
  /* 视频封面：只给进入视野的视频生成，一次只处理一个——临时建一个 video 取第 0.1 秒那一帧画成 160px 小图，马上销毁 video，不会同时占着一堆解码器 */
  function grabPoster(id) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      let done = false;
      const fin = (url) => { if (done) return; done = true; clearTimeout(tm); try { v.removeAttribute('src'); v.load(); } catch (_) {} resolve(url || null); };
      const tm = setTimeout(() => fin(null), 9000);
      v.muted = true; v.playsInline = true; v.preload = 'metadata';
      v.onloadedmetadata = () => { if (isFinite(v.duration) && v.duration > 0) DUR.set(id, v.duration); try { v.currentTime = Math.min(0.1, (v.duration || 1) / 2); } catch (_) { fin(null); } };
      v.onseeked = () => {
        try {
          const w = v.videoWidth, h = v.videoHeight; if (!w || !h) return fin(null);
          const k = 160 / Math.min(w, h), c = document.createElement('canvas'); c.width = 160; c.height = 160;
          const sw = 160 / k, sh = 160 / k;
          c.getContext('2d').drawImage(v, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, 160, 160);
          fin(c.toDataURL('image/jpeg', 0.6));
        } catch (_) { fin(null); }
      };
      v.onerror = () => fin(null);
      v.src = fileUrl(id) + '#t=0.1';
    });
  }
  function watchImgs(box) {
    if (imgIO) { imgIO.disconnect(); imgIO = null; }
    const els = box.querySelectorAll('img[data-src], [data-vid]'); if (!els.length) return;
    if (!('IntersectionObserver' in window)) { box.querySelectorAll('img[data-src]').forEach((im) => { im.src = im.dataset.src; }); return; }
    imgIO = new IntersectionObserver((es) => {
      es.forEach((e) => {
        const t = e.target;
        if (t.tagName === 'IMG') {
          if (e.isIntersecting) { if (!t.getAttribute('src')) t.src = t.dataset.src; }
          else if (t.getAttribute('src')) t.removeAttribute('src');
        } else if (e.isIntersecting) { imgIO.unobserve(t); }   // 视频封面是服务器小图背景，渲染即加载，无需排队截帧
      });
    }, { root: box, rootMargin: '300px 300px' });
    els.forEach((el) => imgIO.observe(el));
  }
  const GRID_HTML = (() => { let h = ''; for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) h += '<i style="--d:' + (((r + c) * 0.12 + ((r * 7 + c * 13) % 5) * 0.05)).toFixed(2) + 's"></i>'; return h; })();
  function upTileHtml(u) {
    const cls = (u.started ? '' : ' wait') + (u.proc ? ' proc' : '');
    if (u.kind === 'image' || u.kind === 'video')
      return '<div class="wj-ut' + cls + '" data-up="' + u.uid + '" style="--p:' + u.pct + '"><div class="grid">' + GRID_HTML + '</div><div class="pct">' + (u.started ? u.pct + '<small>%</small>' : '等待') + '</div><div class="nm" data-nm="' + esc(u.name) + '">' + (u.proc ? '处理中…' : esc(u.name)) + '</div><div class="bar"><b></b></div></div>';
    return '<div class="wj-uc' + cls + '" data-up="' + u.uid + '" style="--p:' + u.pct + '"><span class="n">' + esc(u.name) + '</span><span class="m">' + fmtSize(u.file.size) + ' · <span class="t">' + upLabel(u) + '</span></span><div class="bar"><b></b></div></div>';
  }
  function fmtCap(n) {   // 云盘总容量：15GB / 2TB 这种整齐的写法
    n = Number(n) || 0;
    if (n >= 1099511627776) return (n / 1099511627776).toFixed(1).replace(/\.0$/, '') + 'TB';
    if (n >= 1073741824) return (n / 1073741824).toFixed(1).replace(/\.0$/, '') + 'GB';
    return Math.round(n / 1048576) + 'MB';
  }
  const upLabel = (u) => !u.started ? '等待上传' : u.proc ? '处理中 ' + u.pct + '%' : u.pct + '%';
  const typeTag = (n) => { const m = /\.([A-Za-z0-9]{1,5})$/.exec(n || ''); return m ? m[1].toUpperCase() : '文件'; };
  const hhmm = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  const dayTitle = (t) => { const d = new Date(t), y = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '年'; return y + (d.getMonth() + 1) + '月' + d.getDate() + '日'; };
  const fmtDur = (n) => { n = Math.round(n); const p = (x) => String(x).padStart(2, '0'); return n >= 3600 ? Math.floor(n / 3600) + ':' + p(Math.floor(n / 60) % 60) + ':' + p(n % 60) : p(Math.floor(n / 60)) + ':' + p(n % 60); };
  const labelOf = (kind) => (SECTIONS.find((x) => x[0] === kind) || [kind, '其他'])[1];
  const bySort = (a, b) => ((a.pos || 0) - (b.pos || 0)) || (b.t - a.t);   // 自定义顺序：没排过的（pos=0）在最前
  const byRecent = (a, b) => b.t - a.t;
  const listOf = (kind, tier) => S.items.filter((it) => it.kind === kind && it.tier === tier).sort(bySort);
  const sortOf = (kind) => S.sort[kind] || (S.items.some((it) => it.kind === kind && it.pos) ? 'custom' : 'recent');
  function sorted(list, mode) {
    return list.slice().sort(mode === 'name' ? (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : mode === 'size' ? (a, b) => b.size - a.size : mode === 'custom' ? bySort : byRecent);
  }
  function setSort(kind, mode) {
    S.sort[kind] = mode;
    try { localStorage.setItem(SORT_KEY, JSON.stringify(S.sort)); } catch (_) { /* 存不了就下次回到默认 */ }
  }

  /* ---- 单个文件的三种样子：方图 / 视频卡 / 列表行 ---- */
  const ckHtml = '<i class="wj-ck"></i>';
  const selCls = (it) => ' st' + (S.sel.has(it.id) ? ' sel' : '');
  const imgHtml = (it) => '<img decoding="async" draggable="false" alt="" data-src="' + thumbUrl(it.id) + '">';
  const posterAttr = (it) => ' keep-color" style="background-image:url(' + fileUrl(it.id) + '&poster=1)"';   // 服务器抽帧封面小图（长缓存），不再浏览器下载视频截帧
  const stashBadge = (it) => isStash(it) ? '<span class="wj-badge">剩' + daysLeft(it) + '天</span>' : '';
  function tileHtml(it) {
    return '<div role="button" aria-label="' + esc(it.name) + '" class="wj-th' + selCls(it) + '" data-id="' + it.id + '">' + imgHtml(it) + stashBadge(it) + ckHtml + '</div>';
  }
  function videoHtml(it) {
    return '<div role="button" class="wj-vc' + selCls(it) + '" data-id="' + it.id + '"><span class="wj-vid' + posterAttr(it) + ' data-vid="' + it.id + '"><span class="play"></span>' + stashBadge(it) +
      '<span class="wj-badge dur">' + (it.dur ? fmtDur(it.dur) : (DUR.has(it.id) ? fmtDur(DUR.get(it.id)) : '')) + '</span>' + ckHtml + '</span><span class="cap">' + esc(it.name) + '</span></div>';
  }
  function rowHtml(it, o) {
    o = o || {};
    const ic = it.kind === 'image' ? '<span class="wj-ic">' + imgHtml(it) + '</span>'
      : it.kind === 'video' ? '<span class="wj-ic wj-vid' + posterAttr(it) + ' data-vid="' + it.id + '"><span class="play"></span></span>'
        : '<span class="wj-ic">' + esc(typeTag(it.name)) + '</span>';
    const meta = [fmtSize(it.size), o.time ? hhmm(it.t) : fmtDay(it.t)];
    if (o.kind) meta.push(labelOf(it.kind));
    if (isStash(it)) meta.push('缓存剩 ' + daysLeft(it) + ' 天');
    const end = S.selMode ? '' : '<button type="button" class="wj-i" data-info="' + it.id + '" aria-label="详情"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>';
    return '<div role="button" class="wj-row' + selCls(it) + '" data-id="' + it.id + '">' + ckHtml + ic + '<span class="tx"><b>' + esc(it.name) + '</b><span>' + meta.join(' · ') + '</span></span>' + end + '</div>';
  }
  function capped(list, key, draw) {
    const cap = S.more[key] || ROW_MAX;
    return { html: list.slice(0, cap).map(draw).join(''), more: list.length > cap ? '<button type="button" class="wj-more" data-more="' + key + '" data-from="' + cap + '">还有 ' + (list.length - cap) + ' 个，点这里显示更多</button>' : '' };
  }
  const head = (title, right, cat) => '<div class="wj-hd"><h2>' + title + '</h2>' + (cat ? '<button type="button" data-cat="' + cat + '">' + right + ' ›</button>' : '') + '</div>';
  const HS_MAX = 30;   // 首页横滑一排最多画这么多，后面接一个「全部」
  const hsRow = (list, draw, kind, tier) => '<div class="wj-hs ' + (kind === 'image' ? 'pic' : 'vid') + '" data-grid="' + kind + '|' + tier + '">' + list.slice(0, HS_MAX).map(draw).join('') +
    (list.length > HS_MAX ? '<button type="button" class="wj-more-t" data-cat="' + kind + '">全部<br>›</button>' : '') + '</div>';
  // 首页的照片 / 视频：一排小卡片横滑；标题右边「缓存 N ▾」展开服务器缓存那一排
  function mediaBlock(kind, label, draw) {
    const pg = listOf(kind, 'page'), st = listOf(kind, 'stash');
    if (!pg.length && !st.length) return '';
    const key = 'h:' + kind, open = st.length > 0 && (S.open.has(key) || !pg.length);
    let h = '<div class="wj-hd"><h2>' + label + '<small>' + (pg.length + st.length) + '</small></h2><span class="rt">' +
      (st.length ? '<button type="button" class="wj-tg" data-tg="' + key + '" aria-expanded="' + open + '">缓存 ' + st.length + '<i></i></button>' : '') +
      '<button type="button" data-cat="' + kind + '">全部 ›</button></span></div>';
    if (pg.length) h += hsRow(pg, draw, kind, 'page');
    if (open) h += (pg.length ? '<div class="wj-div"></div>' : '') + '<div class="wj-stl">缓存 · ' + S.days + ' 天后自动删除</div>' + hsRow(st, draw, kind, 'stash');
    return h;
  }
  const emptyHtml = (t) => '<div class="wj-empty">' + t + '</div>';
  function uploadsHtml(kind) {
    const ups = S.uploads.filter((u) => !kind || u.kind === kind);
    return ups.length ? head('正在上传') + '<div class="wj-grid">' + ups.map(upTileHtml).join('') + '</div>' : '';
  }

  /* ---- 首页 ---- */
  function homeHtml() {
    if (S.q) {
      const r = capped(S.items.filter(matches).sort(byRecent), 'q', (it) => rowHtml(it, { kind: true }));
      return r.html ? '<div class="wj-list">' + r.html + '</div>' + r.more : emptyHtml('没有找到名字里带「' + esc(S.q) + '」的文件');
    }
    let html = uploadsHtml();
    const files = S.items.filter((it) => !isStash(it) && it.kind !== 'image' && it.kind !== 'video').sort(byRecent);
    html += mediaBlock('image', '照片', tileHtml) + mediaBlock('video', '视频', videoHtml);
    if (files.length) html += head('最近文件', '查看全部', 'files') + '<div class="wj-list" data-nosort="1" data-drop="page">' + files.slice(0, 4).map((it) => rowHtml(it)).join('') + '</div>';
    // 其他分类（网页 / 压缩包等）当前页面里一个都没有、只有缓存的：收成一行入口
    const only = SECTIONS.filter((x) => x[0] !== 'image' && x[0] !== 'video').map(([k, label]) => [k, label, listOf(k, 'stash').length, listOf(k, 'page').length]).filter((x) => x[2] && !x[3]);
    if (only.length) html += '<button type="button" class="wj-note" data-cat="' + only[0][0] + '"><span>' + only.map((x) => x[1] + ' ' + x[2]).join(' · ') + '，' + (only.length > 1 ? '这几类' : '这一类') + '只有缓存</span><b>去看看 ›</b></button>';
    if (html && S.items.length && !S.selMode) {   // 「多选」放进首页第一个分区标题行（缓存 / 全部 › 的左边）
      html = html.replace(/(<div class="wj-hd">(?:(?!<\/div>)[\s\S])*?)(<button type="button" (?:class="wj-tg"|data-cat=))/, '$1<button type="button" data-multi="1">多选</button>$2');
    }
    return html || emptyHtml('还没有文件。<br>点「+ 上传」添加；AI 生成和聊天里的文件会先进缓存。');
  }

  /* ---- 分类列表（'files' = 照片视频以外的全部） ---- */
  const inCat = (it) => S.cat === 'files' ? it.kind !== 'image' && it.kind !== 'video' : it.kind === S.cat;
  function catList(tier) {
    return sorted(S.items.filter((it) => inCat(it) && it.tier === tier && matches(it)), S.cat === 'files' ? 'recent' : sortOf(S.cat));
  }
  // 照片 = 4 列方格，视频 = 3 列小卡片，其他 = 列表（最近排序时按日期分组）
  function listHtml(list, tier) {
    const key = S.cat + '|' + tier, grid = S.cat === 'image' || S.cat === 'video';
    if (grid) {
      const r = capped(list, key, S.cat === 'image' ? tileHtml : videoHtml);
      return '<div class="wj-grid ' + (S.cat === 'image' ? 'pic' : 'vid') + '" data-grid="' + key + '">' + r.html + '</div>' + r.more;
    }
    const mode = S.cat === 'files' ? 'recent' : sortOf(S.cat), canGroup = mode === 'recent';
    let last = '';
    const r = capped(list, key, (it) => {
      let d = '';
      if (canGroup && dayTitle(it.t) !== last) { last = dayTitle(it.t); d = '<div class="wj-date">' + last + '</div>'; }
      return d + rowHtml(it, { time: canGroup });
    });
    return '<div class="wj-list"' + (S.cat === 'files' ? ' data-nosort="1"' : ' data-grid="' + key + '"') + '>' + r.html + '</div>' + r.more;
  }
  const FILTERS = [['all', '全部'], ['page', '云盘'], ['stash', '缓存']];
  function catHtml() {
    const all = S.items.filter(inCat), nStash = all.filter(isStash).length;
    const page = S.filter === 'stash' ? [] : catList('page'), stash = S.filter === 'page' ? [] : catList('stash');
    let html = '<div class="wj-meta"><span>' + (S.cat === 'files' ? '最近文件 · ' : '') + '文件 ' + all.length + ' 个 · 缓存 ' + nStash + ' 个</span>' + (S.selMode ? '' : '<button type="button" data-multi="1">多选</button>') + '</div>' +
      '<div class="wj-seg">' + FILTERS.map(([k, t]) => '<button type="button" data-filter="' + k + '" aria-pressed="' + (S.filter === k) + '">' + t + '</button>').join('') + '</div>' +
      uploadsHtml(S.cat === 'files' ? null : S.cat);
    if (page.length) html += listHtml(page, 'page');
    if (stash.length) html += (page.length ? '<div class="wj-div"></div>' : '') + '<div class="wj-stl">缓存 · ' + S.days + ' 天后自动删除</div>' + listHtml(stash, 'stash');
    if (!page.length && !stash.length) html += emptyHtml(S.filter === 'page' ? '这一类云盘里还没有文件' : S.filter === 'stash' ? '这一类没有缓存文件' : '这一类还没有文件');
    return html;
  }

  /* ---- 多选：当前界面范围里的文件排成勾选列表 ---- */
  function selScope() {
    if (S.cat === 'all') return S.items.filter((it) => (S.q ? matches(it) : !isStash(it))).sort(byRecent);
    return (S.filter === 'stash' ? [] : catList('page')).concat(S.filter === 'page' ? [] : catList('stash'));
  }
  const gridCat = () => !S.q && (S.cat === 'image' || S.cat === 'video');
  function selHtml() {
    const r = capped(selScope(), 'sel', (it) => rowHtml(it, { kind: true }));
    return r.html ? '<div class="wj-list" data-nosort="1">' + r.html + '</div>' + r.more : emptyHtml('没有可以选的文件');
  }

  function renderTop() {
    const bar = $('wjTop'); if (!bar) return;
    if (S.selMode) bar.innerHTML = '<h1>已选 ' + S.sel.size + ' 个</h1><span class="acts"><button type="button" data-t="all">全选</button>·<button type="button" data-t="x">取消</button></span>';
    else if (S.cat !== 'all') bar.innerHTML = '<h1 class="ctr">文件</h1>' + (S.cat === 'files' ? '' : '<button type="button" data-t="sort">排序：' + SORTS.find((x) => x[0] === sortOf(S.cat))[1] + '</button>');
    else bar.innerHTML = '<h1 class="ctr">文件</h1>';   // 多选挪到首页第一个分区标题行里（见 homeHtml）
  }
  function renderCats() {
    const box = $('wjCats'); if (!box) return;
    const have = ['html', 'image', 'video', 'other', 'zip', 'apk'].filter((k) => S.items.some((it) => it.kind === k));
    box.innerHTML = ['all'].concat(have).map((k) => '<button type="button" data-cat="' + k + '" aria-pressed="' + (k === S.cat) + '">' + (k === 'all' ? '全部' : labelOf(k)) + '</button>').join('');
    box.hidden = !have.length;
  }
  function renderStats() {
    const box = $('wjStats'); if (!box) return;
    const st = S.stats || { count: 0, bytes: 0, quota: null }, d = st.drive, on = gdOk();
    const nS = (st.stash && st.stash.count) || 0;
    const used = d ? d.used : st.bytes, cap = d ? d.limit : st.quota;
    const pct = cap && used ? Math.min(100, Math.max(2, used / cap * 100)) : 0;
    box.innerHTML = '<div class="wj-r"><span class="wj-ttl">' + (on ? '连接云盘' : '文件空间') + '</span><span class="wj-state' + (on ? ' ok' : '') + '">' + (on ? '已连接' : '云盘未连接') + '</span></div>' +
      '<div class="wj-meter"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
      '<div class="wj-sub1"><span>文件 ' + (st.count + nS) + ' 个 · 缓存 ' + nS + ' 个' + (on ? '' : ' · Baili 文件库 ' + fmtSize(st.bytes)) + '</span><span>' + (d ? '账号共用 ' + fmtCap(d.used) + ' / ' + (d.limit ? fmtCap(d.limit) : '不限') : cap ? '上限 ' + fmtCap(cap) : '') + '</span></div>';
  }
  function renderList() {
    const box = $('wjList'), sc = $('wjScroll'); if (!box || !sc) return;
    if (S.drag) { S.dirty = true; return; }   // 正在拖动时不重画，松手后补
    const keep = sc.scrollTop;
    if (S.cat !== 'all' && !S.items.some(inCat) && !S.uploads.length) S.cat = 'all';
    $('wjHome').hidden = false;   // 多选也在当前页面里做，不跳新页面
    document.body.classList.remove('wj-sub');
    document.body.classList.toggle('wj-multi', S.selMode);
    renderTop(); renderCats();
    box.innerHTML = S.selMode && !gridCat() ? selHtml() : S.cat === 'all' ? homeHtml() : catHtml();   // 照片 / 视频分类里多选，保持方格布局
    watchImgs(sc);
    sc.scrollTop = keep;
    sc.classList.toggle('wj-selmode', S.selMode);
    renderBar();
  }
  const CACHE_KEY = 'wj_list_cache_v1';
  async function reload() {
    const d = await api('/api/wenjian/list');
    S.items = d.items || []; S.stats = d.stats || null;
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ items: S.items, stats: S.stats, at: Date.now() })); } catch (_) { /* 存不下就下次照常等网络 */ }
    S.skew = d.now ? d.now - Date.now() : 0;
    S.days = (S.stats && S.stats.stash && S.stats.stash.days) || 7;
    for (const id of Array.from(S.sel)) if (!byId(id)) S.sel.delete(id);   // 选中的文件被别处删了
    if (S.selMode && !S.items.length) S.selMode = false;
    renderStats(); renderList();
    if (S.gd) renderGd();   // 云盘行里带着文件库大小，数据到了要刷新
  }

  /* ---------- 多选 ---------- */
  const visibleIds = () => selScope().map((it) => it.id);
  function enterSel(id) {
    closeSheet();
    S.selMode = true; S.sel = new Set(id ? [id] : []);
    renderList();
  }
  function exitSel() { S.selMode = false; S.sel.clear(); delArmed = 0; renderList(); }
  function toggleSel(el) {
    const id = el.dataset.id;
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    el.classList.toggle('sel', S.sel.has(id));   // 只改这一行，不重画整个列表
    delArmed = 0; renderTop(); renderBar();
  }
  function selectAll() {
    const vis = visibleIds(), all = vis.length > 0 && vis.every((id) => S.sel.has(id));
    S.sel = new Set(all ? [] : vis); delArmed = 0; renderList();
  }
  let delArmed = 0, delTimer = null;
  function renderBar() {
    const bar = $('wjBar'); if (!bar) return;
    if (!S.selMode) { bar.hidden = true; bar.innerHTML = ''; delArmed = 0; return; }
    const sel = Array.from(S.sel).map(byId).filter(Boolean), n = sel.length, bytes = sel.reduce((a, it) => a + (Number(it.size) || 0), 0);
    const nStash = sel.filter(isStash).length, nPage = n - nStash, kinds = Array.from(new Set(sel.map((it) => labelOf(it.kind))));
    const off = n ? '' : ' disabled';
    bar.hidden = false;
    bar.innerHTML = '<div class="sm"><span style="color:#888;font-size:12px">' + (n ? '共 ' + fmtSize(bytes) + ' · 来自' + kinds.join(' / ') : '点文件勾选') + '</span>' +
      (nStash ? '<button type="button" data-b="page">存到云盘</button>' : '') + (nPage ? '<button type="button" data-b="stash">移到缓存</button>' : '') + '</div>' +
      '<div class="big"><button type="button" data-b="dl"' + off + '>下载</button><button type="button" data-b="share"' + off + '>分享</button>' +
      '<button type="button" class="red' + (delArmed ? ' sure' : '') + '" data-b="del"' + off + '>' + (delArmed ? '确认删 ' + fmtSize(bytes) : '删除') + '</button></div>';
  }
  async function share(ids) {
    const items = ids.map(byId).filter(Boolean);
    if (!items.length) return;
    if (items.length === 1 && items[0].kind === 'html' && window.siteLink) return window.siteLink({ id: items[0].id });   // 网页分享直链
    if (!navigator.share || !navigator.canShare) { say('这个浏览器不支持分享文件，可以先下载', 2800); return; }
    if (items.reduce((a, it) => a + it.size, 0) > MAX_UPLOAD) { say('一次分享的文件超过 50MB，请少选几个', 2800); return; }
    try {
      say('正在准备分享…', 1500);
      const files = [];
      for (const it of items) { const b = await fetchBlob(it); files.push(new File([b], it.name, { type: b.type || 'application/octet-stream' })); }
      if (!navigator.canShare({ files })) { say('系统不支持分享这种文件，可以先下载', 2800); return; }
      await navigator.share({ files });
    } catch (e) {
      if (e && e.name === 'AbortError') return;   // 用户自己取消
      say(e && e.name === 'NotAllowedError' ? '准备好了但系统拦截了弹窗，请再点一次「分享」' : '分享失败：' + ((e && e.message) || e), 3000);
    }
  }
  async function onBar(e) {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    const a = b.dataset.b;
    const ids = Array.from(S.sel); if (!ids.length) return;
    if (a === 'dl') return downloadMany(ids);
    if (a === 'share') return share(ids);
    if (a === 'page' || a === 'stash') {
      const from = a === 'page' ? 'stash' : 'page';
      const mv = ids.filter((id) => { const it = byId(id); return it && it.tier === from; });
      if (!mv.length) return;
      S.selMode = false; S.sel.clear(); localApply(mv, 'move', a); say((a === 'page' ? '已存到云盘：' : '已移到缓存：') + mv.length + ' 个', 2000);
      bgRun(() => moveTo(mv, a), '移动失败');
      return;
    }
    if (a === 'del') {
      if (!delArmed) { delArmed = 1; renderBar(); clearTimeout(delTimer); delTimer = setTimeout(() => { delArmed = 0; renderBar(); }, 3000); return; }
      clearTimeout(delTimer); delArmed = 0;
      S.selMode = false; S.sel.clear(); localApply(ids, 'del'); say('已永久删除 ' + ids.length + ' 个', 2000);
      bgRun(() => deleteIds(ids), '删除失败');
    }
  }
  async function moveTo(ids, tier) {
    let n = 0;
    for (let i = 0; i < ids.length; i += DEL_CHUNK) n += (await api('/api/wenjian/move', { ids: ids.slice(i, i + DEL_CHUNK), tier })).moved || 0;
    return n;
  }
  async function deleteIds(ids) {
    let n = 0;
    let pending = false;
    for (let i = 0; i < ids.length; i += DEL_CHUNK) { const r = await api('/api/wenjian/delete', { ids: ids.slice(i, i + DEL_CHUNK) }); n += r.deleted || 0; pending = pending || !!r.drivePending; }
    if (pending) say('服务器已删除；云盘还没删完，会自动重试（若云盘已断开，请重新连接）', 4200);
    return n;
  }
  /* 乐观更新：点了「移动 / 删除」先在本地立刻生效（界面马上变），请求在后台发给服务器；
   * 成功了不再整表重新加载（以前每次都重拉全部列表并重画几百张缩略图，慢的时候要等十几秒才有反应）；
   * 失败了才提示并重新加载，恢复成服务器上的真实状态。 */
  let pendingOps = 0, syncTimer = 0;
  function localApply(ids, act, tier) {
    const set = new Set(ids), st = S.stats;
    const adj = (it, sign) => {
      if (!st) return;
      if (isStash(it)) { if (st.stash) { st.stash.count = Math.max(0, (st.stash.count || 0) + sign); st.stash.bytes = Math.max(0, (st.stash.bytes || 0) + sign * (Number(it.size) || 0)); } }
      else { st.count = Math.max(0, (st.count || 0) + sign); st.bytes = Math.max(0, (st.bytes || 0) + sign * (Number(it.size) || 0)); }
    };
    if (act === 'del') S.items = S.items.filter((it) => { if (!set.has(it.id)) return true; adj(it, -1); return false; });
    else S.items.forEach((it) => { if (set.has(it.id) && it.tier !== tier) { adj(it, -1); it.tier = tier; it.pos = 0; it.at = Date.now() + S.skew; adj(it, 1); } });
    for (const id of Array.from(S.sel)) if (!byId(id)) S.sel.delete(id);
    if (S.selMode && !S.items.length) S.selMode = false;
    renderStats(); renderList();
  }
  function bgRun(fn, failMsg) {
    pendingOps++;
    return fn().then(() => true, (err) => {
      say(failMsg + '：' + ((err && err.message) || err), 3200);
      clearTimeout(syncTimer); syncTimer = setTimeout(() => { if (!pendingOps) reload().catch(() => {}); }, 300);   // 失败：恢复成服务器上的真实状态
      return false;
    }).finally(() => { pendingOps--; });
  }

  /* ---------- 查看器：网页 / 照片 / 视频（手机返回键能关） ----------
   * 照片和视频共用一个查看器（openMedia）：背景是它自己的模糊放大版（毛玻璃），画面是圆角的；
   * 双指 / 双击缩放，放大后单指拖动；没放大时左右滑动，换同类的上一个 / 下一个文件。
   * 聊天里点视频的「全屏」也走这里（Wenjian.viewVideo）：盖在聊天区上面，底部的导航照常显示。 */
  function closeViewer(fromPop) {
    if (!V.el) return;
    const v = V.el, st = V.getState ? V.getState() : null, cb = V.onClose;   // 先取状态（视频播放到哪了），再清理
    try { ML.abortAll(); } catch (_) {}
    V.el = null; V.getState = null; V.onClose = null; V.onDeleted = null; V.nav = null; closeSheet();
    if (V.cleanup) { try { V.cleanup(); } catch (_) { /* 清理失败不影响关闭 */ } V.cleanup = null; }
    try { v.querySelectorAll('video').forEach((m) => { m.pause(); m.removeAttribute('src'); m.load(); }); } catch (_) { /* 释放解码器失败也不影响关闭 */ }
    if (V.host) { V.host.remove(); V.host = null; } else v.remove();
    document.body.classList.remove('wj-viewing', 'wj-cvfs');
    document.removeEventListener('keydown', onKey);
    if (V.pushed && !fromPop) { V.pushed = false; try { window.history.back(); } catch (_) {} }
    V.pushed = false;
    if (cb) { try { cb(st); } catch (_) { /* 回调出错不影响关闭 */ } }
  }
  function onKey(e) {
    if (e.key === 'Escape') closeViewer();
    else if (V.nav && e.key === 'ArrowLeft') V.nav(-1);
    else if (V.nav && e.key === 'ArrowRight') V.nav(1);
  }
  window.addEventListener('popstate', (e) => { if (V.el) { closeViewer(true); e.stopImmediatePropagation(); } });
  const X_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const I_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  /* host：聊天里用——盖在聊天区上面、底部留出导航栏的一层（文件页里不用，直接放在 #filePage 里） */
  function showViewer(light, title, bodyHtml, extraBtn, host) {
    closeViewer();
    const v = document.createElement('div');
    v.className = 'wj-view' + (light ? ' light' : '');
    v.innerHTML = '<div class="wj-vtop"><button type="button" data-v="x" aria-label="关闭">' + X_ICON + '</button><span class="tt">' + (title ? '<span class="nm">' + esc(title) + '</span>' : '') + '</span>' + (extraBtn || '<span></span>') + '</div><div class="wj-vbody">' + bodyHtml + '</div>';
    const cleanups = [];
    if (host) {
      host.className = 'wj-cv'; host.appendChild(v); document.body.appendChild(host);
      document.body.classList.add('wj-cvfs');   // 底部输入框收起，只留导航栏（和「文件」页一样）
      const fit = () => { const f = document.querySelector('footer'), b = document.body.getBoundingClientRect(); host.style.bottom = f ? Math.max(0, Math.round(b.bottom - f.getBoundingClientRect().top)) + 'px' : '0px'; };
      fit();
      const f0 = document.querySelector('footer'), tb = $('tabbar'), onTab = () => closeViewer(true);   // 点导航栏切页面：先关掉查看器
      let ro = null;
      if (window.ResizeObserver && f0) { ro = new ResizeObserver(fit); ro.observe(f0); }
      window.addEventListener('resize', fit);
      if (tb) tb.addEventListener('click', onTab, true);
      cleanups.push(() => { if (ro) ro.disconnect(); window.removeEventListener('resize', fit); if (tb) tb.removeEventListener('click', onTab, true); });
      V.host = host;
    } else { (page() || document.body).appendChild(v); V.host = null; }
    document.body.classList.add('wj-viewing');
    V.el = v;
    V.cleanup = () => cleanups.forEach((fn) => fn());
    try { window.history.pushState({ wjv: 1 }, ''); V.pushed = true; } catch (_) { V.pushed = false; }
    document.addEventListener('keydown', onKey);
    v.querySelector('[data-v="x"]').onclick = () => closeViewer();
    return v;
  }
  const INFO_BTN = '<button type="button" data-v="info" aria-label="详情">' + I_ICON + '</button>';
  function openHtml(it) {
    // sandbox 不给 allow-same-origin：AI 写的网页拿不到本站登录态、也调不了本站接口；服务器返回头也带同样的沙箱
    const v = showViewer(true, it.name, '<iframe sandbox="allow-scripts allow-popups allow-forms allow-modals" src="' + fileUrl(it.id, false, true) + '"></iframe>', INFO_BTN);
    v.querySelector('[data-v="info"]').onclick = () => openSheet(it);
  }

  /* 照片 / 视频查看器。items：[{id,name,src?,dl?,t?,autoplay?}]；kind：'image' | 'video'；o.host：聊天里的覆盖层；o.lite：没有文件库记录（聊天里的视频） */
  const ZMAX = 5;
  function openMedia(items, start, kind, o) {
    o = o || {};
    items = items.slice();
    if (!items.length) return;
    let i = Math.max(0, Math.min(items.length - 1, start | 0)), busy = false;
    const v = showViewer(true, '', '<div class="wj-stage"><div class="wj-sl"></div></div>', INFO_BTN, o.host);
    const body = v.querySelector('.wj-vbody'), stage = v.querySelector('.wj-stage'), sl = v.querySelector('.wj-sl'), tt = v.querySelector('.tt');
    body.classList.add('media');
    let target = null, vpBox = null, vEl = null;
    const cur = () => items[i];

    /* ---- 缩放 / 拖动 ---- */
    const Z = { s: 1, x: 0, y: 0 };
    let wcT = 0, zoomHook = null;
    const applyZ = (anim) => {
      if (!target) return;
      if (!isFinite(Z.s) || !isFinite(Z.x) || !isFinite(Z.y)) { Z.s = 1; Z.x = 0; Z.y = 0; }   // 算出 NaN 浏览器会忽略这个变换，画面就再也不动了：直接复位
      target.style.willChange = 'transform'; clearTimeout(wcT);
      wcT = setTimeout(() => {
        if (!target) return;
        target.style.willChange = '';
        // 照片缩放停稳后按倍率放大布局尺寸，强制浏览器用原图全分辨率重绘（纯 transform scale 只放大低清纹理，糊）
        const img = target;
        if (img.tagName === 'IMG' && Z.s > 1.02 && img.naturalWidth) {
          const baseW = Number(img.dataset.zoomW) || img.offsetWidth;
          if (img.naturalWidth > baseW * (window.devicePixelRatio || 1)) {
            img.dataset.zoomW = String(baseW);
            img.style.maxWidth = 'none'; img.style.maxHeight = 'none';
            img.style.width = Math.round(baseW * Z.s) + 'px'; img.style.height = 'auto';
            img.style.transform = 'translate3d(' + Z.x + 'px,' + Z.y + 'px,0)';
          }
        }
      }, 350);
      target.style.transition = anim ? 'transform .22s ease-out' : 'none';
      const layoutScale = target.dataset && target.dataset.zoomW ? target.offsetWidth / Number(target.dataset.zoomW) : 1;
      const effS = Z.s / (layoutScale || 1);
      target.style.transform = Z.s === 1 && !Z.x && !Z.y ? '' : 'translate3d(' + Z.x + 'px,' + Z.y + 'px,0) scale(' + effS + ')';
      if (zoomHook) zoomHook(Z.s);
    };
    const resetZ = (anim) => {
      Z.s = 1; Z.x = 0; Z.y = 0;
      if (target && target.dataset && target.dataset.zoomW) { delete target.dataset.zoomW; target.style.width = ''; target.style.height = ''; target.style.maxWidth = ''; target.style.maxHeight = ''; }
      applyZ(anim);
    };
    const clampZ = () => {   // 放大后能拖动的范围：画面比窗口大多少就能拖多少，不会拖出空白
      if (!target) return;
      const bw0 = target.dataset && target.dataset.zoomW ? Number(target.dataset.zoomW) : target.offsetWidth;
      const bh0 = target.dataset && target.dataset.zoomW ? target.offsetHeight * bw0 / target.offsetWidth : target.offsetHeight;
      const W = stage.clientWidth, H = stage.clientHeight, mx = Math.max(0, (bw0 * Z.s - W) / 2), my = Math.max(0, (bh0 * Z.s - H) / 2);
      Z.x = Math.max(-mx, Math.min(mx, Z.x)); Z.y = Math.max(-my, Math.min(my, Z.y));
    };
    const relXY = (cx, cy) => { const r = stage.getBoundingClientRect(); return { x: cx - r.left - r.width / 2, y: cy - r.top - r.height / 2 }; };   // 相对窗口中心
    const zoomAt = (m, s2, anim) => {   // 以 m 点为不动点缩放到 s2
      const cx = (m.x - Z.x) / Z.s, cy = (m.y - Z.y) / Z.s;
      Z.s = s2; Z.x = m.x - cx * s2; Z.y = m.y - cy * s2;
      if (s2 <= 1) { Z.x = 0; Z.y = 0; } else clampZ();
      applyZ(anim);
    };

    /* ---- 换文件：左右滑 / 方向键 ---- */
    function go(dir) {
      const W = stage.clientWidth || 300;
      busy = true; setTimeout(() => { busy = false; }, 900);   // 兜底：不管中间出什么事，0.9 秒后一定能再滑
      sl.style.transition = 'transform .18s ease-out, opacity .18s'; sl.style.transform = 'translate3d(' + (-dir * W) + 'px,0,0)'; sl.style.opacity = '0';
      setTimeout(() => {
        if (V.el !== v) return;
        i += dir; mount();
        sl.style.transition = 'none'; sl.style.transform = 'translate3d(' + (dir * W * 0.35) + 'px,0,0)';
        void sl.offsetWidth;   // 强制先排版一次，下面的过渡才会从这个位置开始
        sl.style.transition = 'transform .2s ease-out, opacity .2s'; sl.style.transform = ''; sl.style.opacity = '1';
        setTimeout(() => { busy = false; }, 200);
      }, 180);
    }
    const bounce = () => { sl.style.transition = 'transform .2s ease-out'; sl.style.transform = ''; };
    V.nav = (d) => { if (!busy && Z.s <= 1.02 && i + d >= 0 && i + d < items.length) go(d); };

    /* ---- 视频：画面按真实比例缩进窗口 ---- */
    function fitVideo() {
      if (kind !== 'video' || !vpBox) return;
      const W = sl.clientWidth, H = sl.clientHeight, ar = vEl && vEl.videoWidth ? vEl.videoWidth / vEl.videoHeight : 9 / 16;
      const w = Math.min(W, H * ar);
      vpBox.style.width = Math.round(w) + 'px'; vpBox.style.height = Math.round(w / ar) + 'px';
    }

    const ML = (() => {
      const CFG = { imgMax: 8, vidMax: 2, stallMs: 8000, retries: 3 };
      const cache = new Map();     // url -> { blob, obj, kind }   Map 插入顺序即 LRU 顺序
      const inflight = new Map();  // url -> { ctl, bg, cbs, promise }
      let pinned = new Set();      // 正在显示的 key，不允许被淘汰/revoke
      let bw = 0;                  // 实测吞吐 EMA（字节/秒），0 = 未知

      const abortErr = () => new DOMException('aborted', 'AbortError');
      const sleep = (ms, sig) => new Promise((res, rej) => {
        if (sig.aborted) return rej(abortErr());
        const t = setTimeout(res, ms);
        sig.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true });
      });

      function evict(kind) {
        const max = kind === 'vid' ? CFG.vidMax : CFG.imgMax;
        const keys = [...cache].filter(([, v]) => v.kind === kind).map(([k]) => k);
        let n = keys.length;
        for (const k of keys) {
          if (n <= max) break;
          if (pinned.has(k)) continue;
          URL.revokeObjectURL(cache.get(k).obj); cache.delete(k); n--;
        }
      }

      // 单次下载：流式读取 + 无数据超时（卡死）检测 + 吞吐测量
      async function fetchOnce(url, parent, o) {
        const ctl = new AbortController();
        const link = () => ctl.abort();
        parent.addEventListener('abort', link, { once: true });
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), CFG.stallMs); };
        const t0 = performance.now(); arm();
        try {
          const r = await fetch(url, { signal: ctl.signal, priority: o.bg ? 'low' : 'high' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const total = +r.headers.get('content-length') || 0;
          if (o.maxBytes && total > o.maxBytes) { const e = new Error('too big'); e.skip = true; throw e; }
          const type = r.headers.get('content-type') || '';
          const rd = r.body.getReader(); const chunks = []; let got = 0;
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            chunks.push(value); got += value.length; arm();
            o.onProgress && o.onProgress(got, total);
          }
          const dt = (performance.now() - t0) / 1000;
          if (got > 40e3 && dt > 0.05) { const s = got / dt; bw = bw ? bw * 0.6 + s * 0.4 : s; }
          return new Blob(chunks, { type });
        } finally {
          clearTimeout(timer); parent.removeEventListener('abort', link); ctl.abort(); // abort 会释放未读完的 body
        }
      }

      // o: { bg, kind:'img'|'vid', maxBytes, onProgress }
      function load(url, o = {}) {
        const hit = cache.get(url);
        if (hit) { cache.delete(url); cache.set(url, hit); return Promise.resolve(hit); }
        let ent = inflight.get(url);
        if (ent) {                                   // 已在下载：复用，前台请求把后台下载“提升”为前台
          if (!o.bg) ent.bg = false;
          if (o.onProgress) ent.cbs.push(o.onProgress);
          return ent.promise;
        }
        ent = { ctl: new AbortController(), bg: !!o.bg, cbs: o.onProgress ? [o.onProgress] : [] };
        ent.promise = (async () => {
          let err;
          for (let k = 0; k <= CFG.retries; k++) {
            if (ent.ctl.signal.aborted) break;
            try {
              const blob = await fetchOnce(url, ent.ctl.signal, {
                get bg() { return ent.bg; }, maxBytes: o.maxBytes,
                onProgress: (a, b) => ent.cbs.forEach((f) => f(a, b)),
              });
              const v = { blob, obj: URL.createObjectURL(blob), kind: o.kind || 'img' };
              cache.set(url, v); evict(v.kind);
              return v;
            } catch (e) {
              err = e;
              if (ent.ctl.signal.aborted || e.skip) break;
              try { await sleep(400 * 2 ** k, ent.ctl.signal); } catch (_) { break; }   // 指数退避重试
            }
          }
          throw ent.ctl.signal.aborted ? abortErr() : err;
        })().finally(() => inflight.delete(url));
        inflight.set(url, ent);
        return ent.promise;
      }

      return {
        load,
        peek: (u) => cache.get(u) || null,
        pin: (...keys) => { pinned = new Set(keys.filter(Boolean)); },
        abort: (u) => { const e = inflight.get(u); if (e) e.ctl.abort(); },
        abortBg: () => { for (const e of inflight.values()) if (e.bg) e.ctl.abort(); },
        abortAll: () => { for (const e of inflight.values()) e.ctl.abort(); },   // 关闭查看器时调用
        get bw() { return bw; },
      };
    })();


    /* =====================================================================
     * Part B —— 放在 openMedia 内部，替换原 mount（及原预加载逻辑）
     * 依赖 openMedia 作用域里已有的：items, i, cur, tt, sl, kind, vEl, vpBox, target,
     *   resetZ, fitVideo, thumbUrl, fileUrl
     * 注意：sl（或其祖先）需要 position:relative，提示条才会定位在查看器内。
     * ===================================================================== */
    let gen = 0, lastI = null, undo = null;

    const viewUrl   = (n) => fileUrl(n.id);   // 原图原画质（缩略图占位秒出，原图到了无缝换）
    const posterUrl = (n) => fileUrl(n.id) + '&poster=1';
    // 视频档位：已预取的优先；未知/慢网用 sm（540p≈0.7Mbps），实测 ≥600KB/s(≈4.8Mbps) 才用 720p
    const pickPlay = (n) => n.src || fileUrl(n.id);   // 原文件原画质，Range 边下边播+封面秒出，不再播压缩版

    function makeTip() {
      const d = document.createElement('div');
      d.style.cssText = 'position:absolute;left:50%;bottom:calc(64px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);'
        + 'padding:6px 14px;border-radius:16px;background:rgba(0,0,0,.55);color:#fff;font:13px/1.4 system-ui,sans-serif;'
        + 'pointer-events:none;opacity:0;transition:opacity .2s;z-index:5;white-space:nowrap';
      ['touchstart', 'pointerdown'].forEach((ev) => d.addEventListener(ev, (e) => e.stopPropagation()));
      sl.appendChild(d);
      let timer = 0, latest = '', shown = false;
      return {
        show(txt, delay = 0) {                       // 延迟显示，快速加载时不闪烁；进度更新不会重置计时
          latest = txt;
          if (shown) { d.textContent = txt; return; }
          if (timer) return;
          timer = setTimeout(() => { timer = 0; shown = true; d.textContent = latest; d.style.opacity = '1'; }, delay);
        },
        hide() { clearTimeout(timer); timer = 0; shown = false; d.style.opacity = '0'; d.style.pointerEvents = 'none'; d.onclick = null; },
        retry(txt, fn) {
          clearTimeout(timer); timer = 0; shown = true;
          d.textContent = txt; d.style.opacity = '1'; d.style.pointerEvents = 'auto';
          d.onclick = (e) => { e.stopPropagation(); fn(); };
        },
      };
    }

    // 当前项就绪后才预加载邻居；顺序：滑动方向的下一个 → 反方向 → 再下一个；一次只下载一个，且是低优先级
    function warm(my, idx, dir) {
      const nb = [idx + dir, idx - dir, idx + 2 * dir].map((j) => items[j]).filter((n) => n && n.id && !n.src);
      (async () => {
        if (kind === 'image') {
          for (const n of nb) { if (my !== gen) return; await ML.load(viewUrl(n), { bg: true, kind: 'img' }).catch(() => {}); }
        } else {
          for (const n of nb) { if (my !== gen) return; await ML.load(posterUrl(n), { bg: true, kind: 'img' }).catch(() => {}); }
          // 1080 下限：邻项只预取封面，不预取视频段，避免抢当前 L 档的 10Mbps 上行
        }
      })();
    }

    function mount() {
      const it = cur();
      const my = ++gen;
      const dir = (lastI === null || i >= lastI) ? 1 : -1; lastI = i;
      if (undo) { try { undo(); } catch (_) {} undo = null; }

      tt.innerHTML = (items.length > 1 ? '<span class="idx">' + (i + 1) + ' / ' + items.length + '</span>' : '') + '<span class="nm">' + esc(it.name) + '</span>';
      if (vEl) { try { vEl.pause(); vEl.removeAttribute('src'); vEl.load(); } catch (_) {} }
      sl.innerHTML = ''; target = vpBox = vEl = null; zoomHook = null; resetZ(false);
      const tip = makeTip();

      /* ---------------- 图片：缩略图秒出 → 查看版下载 → decode 后无缝替换 ---------------- */
      if (kind === 'image') {
        const img = new Image(); img.alt = ''; img.draggable = false; img.decoding = 'async';
        sl.appendChild(img); target = img;
        if (it.src || !it.id) { img.src = it.src || fileUrl(it.id); return; }   // 外部直链：保持原行为

        const view = viewUrl(it);
        ML.pin(view);
        const hit = ML.peek(view);
        if (hit) { img.src = hit.obj; ML.abortBg(); warm(my, i, dir); return; }  // 预加载命中：0 等待

        img.src = thumbUrl(it.id);                       // 与网格同一 URL，命中浏览器缓存
        img.style.filter = 'blur(6px)'; img.style.transition = 'filter .25s';

        const run = () => {
          tip.show('加载中', 700);
          ML.load(view, { kind: 'img', onProgress: (a, b) => b && tip.show('加载中 ' + Math.round(a / b * 100) + '%', 700) })
            .then(async (ent) => {
              const pre = new Image(); pre.src = ent.obj;
              try { await pre.decode(); } catch (_) {}   // 先解码再换，避免换图瞬间空白
              if (my !== gen) return;
              img.src = ent.obj; img.style.filter = ''; tip.hide();
              warm(my, i, dir);
            })
            .catch((e) => {
              if (my !== gen || e.name === 'AbortError') return;
              tip.retry('加载失败，点击重试', () => { tip.hide(); run(); });
            });
        };
        run();
        ML.abortBg();                                    // 必须在 run() 之后：若命中正在预取的同一 URL，会被提升为前台而不被取消
        undo = () => ML.abort(view);                     // 切走时取消这张的下载
        return;
      }

      /* ---------------- 视频：poster 秒出 + 低码率首播 + 卡死自愈 + 邻居整段预取 ---------------- */
      const play = pickPlay(it);
      const posterU = (!it.src && it.id) ? posterUrl(it) : '';
      ML.pin(play, posterU);
      ML.abortBg();                                      // 当前视频走原生流式播放，后台预取先停，别抢带宽
      const pv = ML.peek(play), pp = posterU && ML.peek(posterU);

      const box = document.createElement('div');
      box.className = 'vp vp-glass';
      box.dataset.src = it.src || (pv ? pv.obj : play);
      box.dataset.dl = it.dl || fileUrl(it.id, true);
      box.dataset.name = it.name;
      if (posterU) box.dataset.poster = pp ? pp.obj : posterU;
      box.dataset.nofull = '1'; box.dataset.nodl = '1';
      const autoplay = it.autoplay !== false;
      if (autoplay) box.dataset.autoplay = '1';
      sl.appendChild(box);
      if (typeof window.initVP === 'function') window.initVP(box);
      vpBox = box; vEl = box.querySelector('video'); target = vEl;

      if (vEl) {
        const v = vEl;
        v.preload = 'auto'; v.playsInline = true; v.setAttribute('playsinline', '');
        v.removeAttribute('poster');
        if (box.dataset.poster) {   // Claude P0：封面 img 与 video 同框 contain，首帧后淡出，不跳变
          if (it.meta && it.meta.w) box.style.setProperty('--ar', (it.meta.w / it.meta.h).toFixed(4));
          const pi = document.createElement('img'); pi.src = box.dataset.poster; pi.alt = '';
          pi.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;transition:opacity .25s;z-index:1';
          box.appendChild(pi);
          let faded = false;
          const fade = () => { if (faded) return; faded = true; pi.style.opacity = '0'; setTimeout(() => pi.remove(), 300); };
          if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(fade);
          v.addEventListener('loadeddata', fade, { once: true });
          v.addEventListener('playing', fade, { once: true });
          v.addEventListener('canplay', () => setTimeout(fade, 1500), { once: true });
        }
        if (it.t > 0) v.addEventListener('loadedmetadata', () => { try { v.currentTime = it.t; } catch (_) {} }, { once: true });
        v.addEventListener('loadedmetadata', fitVideo);

        // 1) 自动播放兜底：带声音被拒（手机常见）→ 静音重试，否则看起来就是“停在 0:00”
        if (autoplay) v.addEventListener('canplay', () => {
          if (v.paused) v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
        }, { once: true });

        // 2) 缓冲提示
        v.addEventListener('waiting', () => { if (v.readyState < 3) tip.show('缓冲中…', 500); });
        ['playing', 'canplay'].forEach((ev) => v.addEventListener(ev, () => { tip.hide(); clearTimeout(wd); }));

        // 3) 缓冲够了才预取邻居（带宽不够时 canplaythrough 不会触发，正好不去抢带宽）
        let warmed = false;
        const maybeWarm = () => { if (warmed || my !== gen) return; warmed = true; warm(my, i, dir); };
        v.addEventListener('canplaythrough', maybeWarm);
        v.addEventListener('progress', () => {
          const b = v.buffered;
          if (v.duration && b.length && b.end(b.length - 1) >= v.duration - 0.2) maybeWarm();
        });

        // 4) Claude P0 选档：decodingInfo 判 smooth + 屏幕封顶 + 带宽估计，选最高可播档直接播，不先试原文件
        const meta = it.meta || {};
        const short0 = Math.min(meta.w || 720, meta.h || 1280);
        const dims = (cap) => { const k = Math.min(1, cap / short0); return { w: Math.round((meta.w || 720) * k), h: Math.round((meta.h || 1280) * k) }; };
        const cands = [
          { q: 'orig', url: play, cap: short0, br: meta.bitrate || 0, codec: meta.codec === 'hevc' ? 'hvc1.1.6.L120.90' : 'avc1.640028' },
          { q: 'l', url: fileUrl(it.id) + '&play=1&q=l', cap: 1080, br: 5500000, codec: 'avc1.640028' },
          { q: 'm', url: fileUrl(it.id) + '&play=1&q=m', cap: 720, br: 2800000, codec: 'avc1.640028', emergency: true },
          { q: 's', url: fileUrl(it.id) + '&play=1&q=s', cap: 540, br: 1400000, codec: 'avc1.640028', emergency: true },
        ].filter((c) => it.id && !it.src ? true : c.q === 'orig');   // L 档含源<1080 时的源分辨率转码版
        // 画质下限 1080（mo 决定）：正常选档只在 orig/L 之间，M720/S540 仅解码 error 时应急，卡顿绝不降到 720/540
        let level = cands.length - 1, wd = 0, tries = 0;
        // 旧版 256KB 带宽探测含连接开销严重低估 + capF 永久压档，导致默认播 S 540 糊档；清掉毒缓存，不再用带宽选档
        try { sessionStorage.removeItem('wjBw'); sessionStorage.removeItem('wjCapF'); } catch (_) {}
        const smooth = async (c) => {
          try {
            if (!navigator.mediaCapabilities) return c.q !== 'orig';
            const d = dims(c.cap);
            const info = await navigator.mediaCapabilities.decodingInfo({ type: 'file',
              video: { contentType: 'video/mp4; codecs="' + c.codec + '"', width: d.w, height: d.h, bitrate: c.br || 3000000, framerate: meta.fps || 30 } });
            return !!(info.supported && info.smooth);
          } catch (_) { return c.q !== 'orig'; }
        };
        const choose = async () => {
          // 下限 1080：源>=1080 播 L（原文件可解且码率<=6.5Mbps 时原画）；源<1080 播原文件/最高档，不放大
          for (let i2 = 0; i2 < cands.length; i2++) {
            const c = cands[i2];
            if (c.emergency) continue;
            if (c.q === 'orig' && c.br > 6500000) continue;
            if (await smooth(c)) return i2;
          }
          const li = cands.findIndex((c) => c.q === 'l');
          return li >= 0 ? li : 0;
        };
        const recover = (reason) => {
          if (my !== gen) return;
          const t = v.currentTime || it.t || 0, wasPlaying = !v.paused || autoplay;
          tries++;
          // error（解码失败）才允许降到应急档；卡顿/丢帧只 orig->L 或同档重试，不低于 1080
          if (reason === 'error' && level < cands.length - 1) level++;
          else if (reason !== 'error' && level === 0 && cands[1] && cands[1].q === 'l') level = 1;
          tip.show(level > 0 && cands[level].emergency ? '切换流畅版…' : '重新连接…');
          v.src = cands[level].url; box.dataset.q = cands[level].q;
          v.load();
          v.addEventListener('loadedmetadata', () => {
            try { if (t) v.currentTime = t; } catch (_) {}
            if (wasPlaying) v.play().catch(() => {});
          }, { once: true });
          arm();
        };
        const arm = () => {
          clearTimeout(wd);
          wd = setTimeout(() => {
            if (my !== gen || v.readyState >= 3) return;
            if (tries < 5) recover('stall');
            else tip.retry('视频加载失败，点击重试', () => { tries = 0; recover('stall'); });
          }, 8000);
        };
        v.addEventListener('error', () => { if (my === gen && (level < cands.length - 1 || tries < 5)) recover('error'); });
        v.addEventListener('waiting', () => { arm(); });   // 短暂缓冲不降档，8 秒仍未 ready 才降
        // 丢帧率 >15% 降档
        let lastQ = null;
        const qTimer = setInterval(() => {
          if (my !== gen) { clearInterval(qTimer); return; }
          try {
            const q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality();
            if (q && lastQ && q.totalVideoFrames - lastQ.total > 120) {
              const drop = (q.droppedVideoFrames - lastQ.drop) / (q.totalVideoFrames - lastQ.total);
              if (drop > 0.3) recover('drop');   // 丢帧不降画质：orig->L 或同档重试
            }
            if (q) lastQ = { total: q.totalVideoFrames, drop: q.droppedVideoFrames };
          } catch (_) {}
        }, 4000);
        let zoomUpgraded = false;
        zoomHook = (zs) => {   // 视频缩放 >1.3x 升原文件档（设备可解且码率可流），保持位置；失败走 error 降档
          if (zs <= 1.3 || zoomUpgraded || level === 0 || my !== gen) return;
          const orig = cands[0];
          if (!orig || orig.q !== 'orig' || orig.br > 6500000) return;
          zoomUpgraded = true;
          smooth(orig).then((ok) => {
            if (!ok || my !== gen || level === 0) return;
            const t = v.currentTime || 0, wasPlaying = !v.paused;
            level = 0; v.src = orig.url; box.dataset.q = 'orig'; v.load();
            v.addEventListener('loadedmetadata', () => { try { if (t) v.currentTime = t; } catch (_) {} if (wasPlaying) v.play().catch(() => {}); }, { once: true });
            arm();
          });
        };
        if (!it.src && it.id) {
          v.removeAttribute('src'); v.load();
          choose().then((lv) => {
            if (my !== gen) return;
            level = lv; v.src = cands[level].url; box.dataset.q = cands[level].q; v.load();
            if (autoplay) v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
            arm();
          });
        } else arm();
        undo = () => { clearTimeout(wd); try { clearInterval(qTimer); } catch (_) {} };
      }
      fitVideo();
    }

    /* ---- 手势（指针事件；touch-action:none 让浏览器不抢手势） ---- */
    const ptrs = new Map();
    let g = null, lastTap = { t: 0, x: 0, y: 0 }, blockUntil = 0, clickT = 0, passing = false;
    const blockClick = () => { blockUntil = Date.now() + 350; };
    const dbl = (p) => {
      clearTimeout(clickT); blockClick();
      if (Z.s > 1.05) zoomAt({ x: 0, y: 0 }, 1, true); else zoomAt(relXY(p.x, p.y), 2.5, true);
    };
    function onMove(e) {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!g) return;
      if (g.mode === 'pinch') {
        if (ptrs.size < 2) return;
        const [a, b] = Array.from(ptrs.values()), d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const m = relXY((a.x + b.x) / 2, (a.y + b.y) / 2), s = Math.max(0.7, Math.min(ZMAX, g.s0 * d / g.d0));
        Z.s = s; Z.x = m.x - g.cx * s; Z.y = m.y - g.cy * s; applyZ(false); g.moved = true;
        return;
      }
      if (ptrs.size !== 1) return;
      const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
      if (!g.moved && Math.hypot(dx, dy) < 8) return;
      g.moved = true;
      if (Z.s > 1.02) { Z.x = g.sx + dx; Z.y = g.sy + dy; clampZ(); applyZ(false); return; }   // 放大后：单指拖动画面
      if (g.mode === 'tap') g.mode = items.length > 1 && !busy && Math.abs(dx) > Math.abs(dy) * 1.2 ? 'swipe' : 'none';
      if (g.mode === 'swipe') {   // 没放大：画面跟着手指走，到头了有阻力
        const edge = (dx > 0 && i === 0) || (dx < 0 && i === items.length - 1);
        sl.style.transition = 'none'; sl.style.transform = 'translate3d(' + (edge ? dx * 0.3 : dx) + 'px,0,0)'; g.dx = dx;
      }
    }
    function endWin() { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); }
    function onUp(e) {
      if (!ptrs.has(e.pointerId)) return;
      const was = ptrs.get(e.pointerId); ptrs.delete(e.pointerId);
      if (g && g.mode === 'pinch') {
        if (ptrs.size < 2) {   // 双指结束：缩回 1 倍以内就弹回去；剩下那根手指不再当成拖动
          if (Z.s < 1.02) resetZ(true); else { clampZ(); applyZ(true); }
          g = ptrs.size ? { mode: 'none', moved: true } : null; blockClick();
        }
        if (!ptrs.size) { g = null; endWin(); }
        return;
      }
      const gg = g; g = null;
      if (!ptrs.size) endWin();
      if (!gg) return;
      const dx = was.x - gg.x0, dt = Math.max(1, Date.now() - gg.t0);
      if (gg.mode === 'swipe') {
        const W = stage.clientWidth || 300, dir = dx < 0 ? 1 : -1;
        blockClick();
        if ((Math.abs(dx) > W * 0.18 || (Math.abs(dx) / dt > 0.5 && Math.abs(dx) > 30)) && i + dir >= 0 && i + dir < items.length) go(dir); else bounce();
        return;
      }
      if (gg.moved) { blockClick(); return; }
      if (dt < 300) {   // 轻点：两下连着点 = 双击缩放
        const now = Date.now(), pt = { x: was.x, y: was.y };
        if (now - lastTap.t < 280 && Math.hypot(pt.x - lastTap.x, pt.y - lastTap.y) < 40) { lastTap.t = 0; dbl(pt); } else lastTap = { t: now, x: pt.x, y: pt.y };
      }
    }
    /* 手指抬起的事件偶尔收不到（系统手势、通知栏下拉、手指滑出屏幕边缘、长按弹菜单），ptrs 里就会留下一个「幽灵手指」：
     * 之后单指拖动被当成双指（size !== 1 直接 return），双指缩放又拿幽灵当另一根手指——表现就是缩放、滑动都没反应。
     * 三道保险：①新一轮手势的第一根手指按下（isPrimary）时，按规范不可能还有别的手指在屏幕上，直接清空；
     * ②所有手指都离开屏幕（touchend/touchcancel 里 touches 为 0）时清空；③页面失焦 / 切后台时清空。 */
    const healPtrs = () => {
      if (!ptrs.size && !g) return;
      ptrs.clear(); g = null; endWin();
      if (Z.s < 1.02) resetZ(true); else { clampZ(); applyZ(true); }
    };
    const onTouchEnd = (e) => { if (!e.touches || e.touches.length === 0) healPtrs(); };
    const onHide = () => { if (document.hidden) healPtrs(); };
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchEnd, { passive: true });
    window.addEventListener('blur', healPtrs);
    document.addEventListener('visibilitychange', onHide);
    stage.addEventListener('contextmenu', (e) => e.preventDefault());   // 长按弹菜单会让浏览器取消手势
    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.vp-bar,.vp-menu,button,input')) return;   // 视频控制栏上的操作不当手势
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.isPrimary && ptrs.size) { ptrs.clear(); g = null; }   // 新一轮手势：上一轮残留的手指全部作废
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); window.addEventListener('pointercancel', onUp);
      if (ptrs.size === 1) { g = { mode: 'tap', x0: e.clientX, y0: e.clientY, t0: Date.now(), sx: Z.x, sy: Z.y, moved: false }; }
      else if (ptrs.size === 2 && target) {
        const [a, b] = Array.from(ptrs.values()), m = relXY((a.x + b.x) / 2, (a.y + b.y) / 2);
        g = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: Z.s, cx: (m.x - Z.x) / Z.s, cy: (m.y - Z.y) / Z.s, moved: true };
        if (busy) { /* 切换动画中不缩放 */ }
      }
    });
    stage.addEventListener('wheel', (e) => {   // 电脑上：滚轮缩放
      if (!target) return; e.preventDefault();
      zoomAt(relXY(e.clientX, e.clientY), Math.max(1, Math.min(ZMAX, Z.s * Math.exp(-e.deltaY * 0.0015))), false);
    }, { passive: false });
    /* 视频：单击 = 播放 / 暂停，但要等一下看是不是双击（双击是缩放，不该顺便暂停）；缩放 / 拖动 / 滑动后补发的那次点击直接吞掉 */
    stage.addEventListener('click', (e) => {
      if (kind !== 'video' || passing) return;
      const ve = e.target.closest('video'); if (!ve) return;
      e.stopPropagation(); e.preventDefault();
      if (Date.now() < blockUntil) return;
      clearTimeout(clickT);
      clickT = setTimeout(() => { passing = true; try { ve.click(); } finally { passing = false; } }, 290);
    }, true);
    const onResize = () => { resetZ(false); fitVideo(); };
    window.addEventListener('resize', onResize);
    const prevCleanup = V.cleanup;
    V.cleanup = () => { prevCleanup(); clearTimeout(clickT); clearTimeout(wcT); endWin(); window.removeEventListener('resize', onResize); window.removeEventListener('touchend', onTouchEnd); window.removeEventListener('touchcancel', onTouchEnd); window.removeEventListener('blur', healPtrs); document.removeEventListener('visibilitychange', onHide); };

    v.querySelector('[data-v="info"]').onclick = () => (o.lite ? openLiteSheet(cur()) : openSheet(cur()));
    V.getState = () => ({ t: vEl ? vEl.currentTime : 0, playing: vEl ? !vEl.paused : false });
    V.onDeleted = (id) => {   // 在查看器里删掉当前这个：留在查看器里看下一个，删光了才关
      const k = items.findIndex((x) => x.id === id); if (k < 0) return false;
      items.splice(k, 1); if (!items.length) return false;
      i = Math.min(i, items.length - 1); mount(); return true;
    };
    mount();
  }
  /* 查看列表：和当前界面显示的顺序一致（分类页按所选排序，首页按默认顺序），只在同一层（云盘 / 缓存）里换 */
  function viewList(it) {
    const l = listOf(it.kind, it.tier).filter(matches);
    return S.cat === it.kind ? sorted(l, sortOf(it.kind)) : l;
  }
  function openImage(it) { const l = viewList(it); openMedia(l, l.findIndex((x) => x.id === it.id), 'image'); }
  function openVideo(it) { const l = viewList(it); openMedia(l, l.findIndex((x) => x.id === it.id), 'video'); }
  /* 聊天里的视频点「全屏」：和文件里看视频同一个界面（左上返回、右上详情），只是盖在聊天区上面，底部导航照常显示。
   * o：{ src, dl, name, t（从第几秒开始）, playing（原来是不是在播）, onClose(state{t,playing}) } */
  function viewVideo(o) {
    if (!o || !o.src) return;
    injectCss(); closeViewer();
    openMedia([{ id: 'chat-video', name: o.name || '视频', src: o.src, dl: o.dl || o.src, t: o.t || 0, autoplay: !!o.playing }], 0, 'video', { host: document.createElement('div'), lite: true });
    V.onClose = o.onClose || null;
  }
  function mdInline(raw) {
    const slots = [];
    let s = esc(raw);
    s = s.replace(/`([^`]+)`/g, (_, code) => { const k = '\u0000' + slots.length + '\u0000'; slots.push('<code>' + code + '</code>'); return k; });
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/~~([^~]+)~~/g, '<del>$1</del>').replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)] || '');
  }
  function renderMarkdown(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    const out = []; let para = [], list = '', code = null, codeLines = [];
    const flushPara = () => { if (para.length) { out.push('<p>' + para.map(mdInline).join('<br>') + '</p>'); para = []; } };
    const flushList = () => { if (list) { out.push('</' + list + '>'); list = ''; } };
    for (const line of lines) {
      const fence = /^\s*```/.exec(line);
      if (fence) {
        flushPara(); flushList();
        if (code === null) code = line.trim().slice(3).trim() || 'text';
        else { out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>'); code = null; codeLines = []; }
        continue;
      }
      if (code !== null) { codeLines.push(line); continue; }
      if (!line.trim()) { flushPara(); flushList(); continue; }
      const h = /^(#{1,6})\s+(.+)$/.exec(line);
      if (h) { flushPara(); flushList(); const n = h[1].length; out.push('<h' + n + '>' + mdInline(h[2]) + '</h' + n + '>'); continue; }
      if (/^\s*(---+|___+|\*\*\*+)\s*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); continue; }
      const bq = /^\s*>\s?(.*)$/.exec(line);
      if (bq) { flushPara(); flushList(); out.push('<blockquote>' + mdInline(bq[1]) + '</blockquote>'); continue; }
      const ul = /^\s*[-*+]\s+(.+)$/.exec(line), ol = /^\s*\d+[.)]\s+(.+)$/.exec(line);
      if (ul || ol) {
        flushPara(); const tag = ul ? 'ul' : 'ol'; if (list !== tag) { flushList(); list = tag; out.push('<' + tag + '>'); }
        out.push('<li>' + mdInline((ul || ol)[1]) + '</li>'); continue;
      }
      flushList(); para.push(line);
    }
    flushPara(); flushList();
    if (code !== null) out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>');
    return out.join('\n') || '<p>（空文件）</p>';
  }
  async function openText(it) {
    injectCss();
    const v = showViewer(true, it.name, '<article class="wj-text-preview">正在读取文件…</article>', INFO_BTN);
    const body = v.querySelector('.wj-vbody'); body.classList.add('textdoc');
    const article = body.querySelector('.wj-text-preview');
    const info = v.querySelector('[data-v="info"]'); if (info) info.onclick = () => openSheet(it);
    try {
      const d = await api('/api/wenjian/peek?id=' + encodeURIComponent(it.id));
      if (V.el !== v) return;
      if (d.mode !== 'text') {
        article.textContent = (d.note || '此文件暂时无法在线预览。') + ' 可通过右上角详情下载原文件。';
        return;
      }
      const ext = extOfName(it.name);
      // 清掉加载占位，避免「正在读取文件…」残留在正文顶部。
      article.innerHTML = '';
      if (d.truncated) article.innerHTML = '<div class="truncated">文件较大，仅预览前 256 KB。点击右上角详情可下载完整文件。</div>';
      const markdown = ['md','markdown','mdx','mdtxt','mdown'].includes(ext);
      article.innerHTML += markdown ? renderMarkdown(d.text) : '<pre><code>' + esc(d.text || '') + '</code></pre>';
    } catch (e) {
      if (V.el === v) article.textContent = '预览失败：' + String(e.message || e) + '。可通过右上角详情下载原文件。';
    }
  }
  function openItem(it) {
    if (it.kind === 'html') return openHtml(it);
    if (isTextFile(it)) return openText(it);
    if (it.kind === 'image') return openImage(it);
    if (it.kind === 'video') return openVideo(it);
    download(it.id);
  }

  /* ---------- 详情层：保存 / 移到缓存 / 下载 / 发到聊天 / 删除 ---------- */
  function download(id) {
    // 安卓 Chrome 在同一标签页里重复下载会静默拦截（点了没反应）：和聊天里的下载一样，走 dlOpen = 新标签页 + 唯一参数
    const u = fileUrl(id, true);
    if (typeof window.dlOpen === 'function') { window.dlOpen(u); say('开始下载…', 2000); return; }
    const a = document.createElement('a'); a.href = u + '&_dl=' + Date.now().toString(36); a.download = ''; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    say('开始下载…', 2000);
  }
  /* 多个文件一起下载：用隐藏的 <a download> 依次触发。不能用 window.open——它放在定时器里（没有用户点击）会被弹窗拦截，只有头一两个能下 */
  function downloadMany(ids) {
    if (ids.length === 1) return download(ids[0]);
    ids.forEach((id, k) => setTimeout(() => {
      const a = document.createElement('a'); a.href = fileUrl(id, true) + '&_dl=' + Date.now().toString(36) + k; a.download = ''; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
    }, k * 700));
    say('依次下载 ' + ids.length + ' 个…', 2400);
  }
  function downloadUrl(u) {
    const a = document.createElement('a'); a.href = typeof freshDl === 'function' ? freshDl(u) : u + (u.indexOf('?') < 0 ? '?' : '&') + '_dl=' + Date.now().toString(36);
    a.download = ''; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
    say('开始下载…', 2000);
  }
  /* 聊天里全屏看视频时右上角「详情」：没有文件库记录，只有名字和下载 */
  function openLiteSheet(it) {
    closeSheet();
    const s = document.createElement('div'); s.className = 'wj-sheet';
    s.innerHTML = '<div class="bg"></div><div class="box" role="dialog"><div class="grip"></div><h3>' + esc(it.name) + '</h3><button type="button" class="main" data-a="dl">下载</button></div>';
    document.body.appendChild(s); dragDismiss(s);
    s.querySelector('.bg').onclick = closeSheet;
    s.querySelector('[data-a="dl"]').onclick = () => { downloadUrl(it.dl || it.src); closeSheet(); };
  }
  async function sendToChat(it) {
    if (typeof addFiles !== 'function') { say('聊天输入框还没准备好，稍后再试'); return; }
    if (it.size > MAX_UPLOAD) { say('这个文件超过 50MB，不能直接发到聊天'); return; }
    try {
      say('正在添加到输入框…', 1500);
      const blob = await fetchBlob(it);
      closeSheet();
      close();
      await addFiles([new File([blob], it.name, { type: blob.type || 'application/octet-stream' })]);
    } catch (e) { say('添加失败：' + (e.message || e)); }
  }
  function closeSheet() { const s = document.querySelector('.wj-sheet'); if (s) s.remove(); }
  /* 详情卡片：按住往下拖可以滑走（顶部没滚动时才算；拖过一半多一点或甩得快就关，不够就弹回去） */
  function dragDismiss(s) {
    const box = s.querySelector('.box'), bg = s.querySelector('.bg'); if (!box) return;
    let y0 = 0, t0 = 0, dy = 0, armed = false, dragging = false, blockUntil = 0;
    box.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { armed = false; return; }
      armed = box.scrollTop <= 0; dragging = false; dy = 0; y0 = e.touches[0].clientY; t0 = Date.now();
    }, { passive: true });
    box.addEventListener('touchmove', (e) => {
      if (!armed) return;
      dy = e.touches[0].clientY - y0;
      if (dy <= 0 && !dragging) { armed = false; return; }   // 往上滑：交给卡片自己滚动
      if (dy > 6) { dragging = true; if (e.cancelable) e.preventDefault(); }
      if (dragging) { const d = Math.max(0, dy); box.style.animation = 'none'; box.style.transition = 'none'; box.style.transform = 'translateY(' + d + 'px)'; if (bg) { bg.style.transition = 'none'; bg.style.opacity = String(Math.max(0, 1 - d / 400)); } }
    }, { passive: false });
    const end = () => {
      if (!armed || !dragging) { armed = false; return; }
      armed = false; dragging = false; blockUntil = Date.now() + 350;   // 松手补发的点击不要当成点了按钮
      const fast = dy / Math.max(1, Date.now() - t0) > 0.6;
      if (dy > box.offsetHeight * 0.3 || (fast && dy > 40)) {
        box.style.transition = 'transform .2s ease-in'; box.style.transform = 'translateY(' + (box.offsetHeight + 40) + 'px)';
        if (bg) { bg.style.transition = 'opacity .2s'; bg.style.opacity = '0'; }
        setTimeout(() => { if (s.isConnected) s.remove(); }, 200);
      } else {
        box.style.transition = 'transform .2s ease-out'; box.style.transform = ''; if (bg) { bg.style.transition = 'opacity .2s'; bg.style.opacity = ''; }
      }
    };
    box.addEventListener('touchend', end); box.addEventListener('touchcancel', end);
    box.addEventListener('click', (e) => { if (Date.now() < blockUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
  }
  async function pubLink(it) {   // 网页直链：服务器把网页发布成能直接访问的地址
    const r = await api('/api/site/publish', { id: it.id });
    return location.origin + r.url;
  }
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch (_) { /* 走老办法 */ }
    const ta = document.createElement('textarea'); ta.value = t; ta.style.cssText = 'position:fixed;left:-999px;top:0'; document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (_) { /* 不支持 */ }
    ta.remove(); return ok;
  }
  function openSheet(it) {
    if (!isOpen()) return;
    closeSheet();
    const st = isStash(it), isHtml = it.kind === 'html';
    const row = (k, v, cls) => '<div><dt>' + k + '</dt><dd' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</dd></div>';
    const where = it.gd ? '云盘 · ' + esc((S.gd && S.gd.folder) || 'Baili 文件库') : '本站服务器';
    const s = document.createElement('div'); s.className = 'wj-sheet';
    s.innerHTML = '<div class="bg"></div><div class="box" role="dialog"><div class="grip"></div>' +
      '<h3>' + esc(it.name) + '</h3><dl>' + row('大小', fmtSize(it.size)) + row('添加时间', fmtDay(it.t) + ' ' + hhmm(it.t)) + row('来源', esc(SRC_NAME[it.source] || '其他')) + row('位置', where) +
      row('状态', st ? '缓存 · 还剩 ' + daysLeft(it) + ' 天自动删除' : '云盘', st ? '' : 'ok') + '</dl>' +
      (isHtml ? '<div class="two"><button type="button" class="pri" data-a="olink">打开链接</button><button type="button" data-a="clink">复制链接</button></div>'
        : '<button type="button" class="main" data-a="dl">下载</button>') +
      '<div class="two"><button type="button" data-a="move">' + (st ? '存到云盘' : '移到缓存') + '</button><button type="button" class="red" data-a="del">删除</button></div>' +
      '<div class="links">' + (isHtml ? '<button type="button" data-a="dl">下载</button>' : '') + '<button type="button" data-a="chat">发到聊天</button><button type="button" data-a="share">分享</button></div></div>';
    document.body.appendChild(s); dragDismiss(s);
    let armed = 0;
    s.querySelector('.bg').onclick = closeSheet;
    s.querySelector('.box').onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const a = b.dataset.a;
      if (a === 'olink' || a === 'clink') {
        b.disabled = true;
        try {
          const url = await pubLink(it);
          if (a === 'clink') say((await copyText(url)) ? '链接已复制' : '复制失败：' + url, 2400);
          else window.open(url, '_blank', 'noopener');
        } catch (err) { say('生成链接失败：' + ((err && err.message) || err), 3000); }
        b.disabled = false; return;
      }
      if (a === 'dl') { download(it.id); return closeSheet(); }
      if (a === 'chat') return sendToChat(it);
      if (a === 'share') return share([it.id]);
      if (a === 'move') {
        const to = st ? 'page' : 'stash';
        closeSheet(); localApply([it.id], 'move', to); say(st ? '已存到云盘，不会再过期' : '已移到缓存，' + S.days + ' 天后自动删除', 2000);
        bgRun(() => moveTo([it.id], to), '移动失败');
        return;
      }
      if (a === 'del') {
        if (!armed) { armed = 1; b.classList.add('sure'); b.textContent = '再点确认删除'; setTimeout(() => { if (b.isConnected && armed) { armed = 0; b.classList.remove('sure'); b.textContent = '删除'; } }, 3000); return; }
        closeSheet(); if (!(V.onDeleted && V.onDeleted(it.id))) closeViewer(); localApply([it.id], 'del'); say('已删除', 1500);
        bgRun(() => deleteIds([it.id]), '删除失败');
      }
    };
  }

  /* ---------- 上传（XHR，才有真实进度；每个文件一个进度方块，排队一个个传） ---------- */
  function xhrUpload(f, onProgress, onSent) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', '/api/wenjian/upload?tier=page&name=' + encodeURIComponent(f.name));
      x.withCredentials = true;
      x.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
      x.upload.onprogress = (e) => { if (e.lengthComputable && e.total) onProgress(e.loaded / e.total); };
      x.upload.onload = () => { if (onSent) onSent(); };
      x.onload = () => {
        let d = {}; try { d = JSON.parse(x.responseText || '{}'); } catch (_) {}
        if (x.status >= 200 && x.status < 300) resolve(d); else reject(new Error(d.error || ('HTTP ' + x.status)));
      };
      x.onerror = () => reject(new Error('网络中断'));
      x.onabort = () => reject(new Error('已取消'));
      x.ontimeout = () => reject(new Error('网络超时'));
      x.send(f);
    });
  }
  /* 进度显示：
     浏览器的 upload.onprogress 只说明「数据交给了系统/网络缓冲区」，手机上经常一下跳到 100%，服务器还没收完，所以：
     1) 传输阶段只占 0~90%，按真实 loaded/total 走；
     2) 数据发完后进入「处理中」，从 90% 开始慢慢爬向 99%（越接近越慢，不会假装完成）；
     3) 服务器真正返回成功才到 100%；
     4) 显示值每帧向目标值缓动，只增不减，不会一跳一跳也不会倒退。 */
  const TRANSFER_MAX = 90;
  function paintUp(u) {
    const el = document.querySelector('[data-up="' + u.uid + '"]'); if (!el) return;
    el.style.setProperty('--p', u.pct);
    el.classList.toggle('proc', !!u.proc); el.classList.toggle('wait', !u.started);
    const pc = el.querySelector('.pct'); if (pc) pc.innerHTML = u.started ? u.pct + '<small>%</small>' : '等待';
    const nm = el.querySelector('.nm'); if (nm) nm.textContent = u.proc ? '处理中…' : nm.dataset.nm;
    const t = el.querySelector('.t'); if (t) t.textContent = upLabel(u);
  }
  function startTicker(u) {
    let last = performance.now();
    const tick = (now) => {
      if (u.done) return;
      const dt = Math.min(100, now - last); last = now;
      if (u.proc && u.target < 99) u.target += (99 - u.target) * Math.min(1, dt / 4000);   // 处理中：慢慢爬向 99
      const gap = u.target - u.shown;
      if (gap > 0) u.shown += Math.max(gap * Math.min(1, dt / 120), Math.min(gap, dt * 0.01));
      const v = Math.min(u.final ? 100 : 99, Math.round(u.shown));
      if (v !== u.pct) { u.pct = v; paintUp(u); }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function setPct(u, p) {   // p：0~1 的真实传输比例
    u.target = Math.max(u.target || 0, Math.min(TRANSFER_MAX, p * TRANSFER_MAX));
  }
  function upSent(u) { u.proc = true; u.target = Math.max(u.target, TRANSFER_MAX); paintUp(u); }
  function uploadFiles(list) {
    list = Array.from(list || []);
    list.forEach((f) => {
      if (f.size > MAX_UPLOAD) { say('「' + f.name + '」超过 50MB，已跳过', 2600); return; }
      if (!f.size) { say('「' + f.name + '」是空文件，已跳过', 2200); return; }
      S.uploads.push({ uid: ++S.upSeq, name: f.name, kind: kindOfName(f.name), pct: 0, shown: 0, target: 0, file: f });
    });
    if (S.uploads.length) { S.cat = 'all'; S.selMode = false; renderList(); if ($('wjScroll')) $('wjScroll').scrollTop = 0; }
    pumpUploads();
  }
  async function pumpUploads() {
    if (S.upRunning) return;
    S.upRunning = true;
    let ok = 0, dup = 0, fail = 0;
    try {
      let u;
      while ((u = S.uploads.find((x) => !x.started))) {
        u.started = true; paintUp(u); startTicker(u);
        try {
          const d = await xhrUpload(u.file, (p) => setPct(u, p), () => upSent(u));
          if (d.dup && !d.promoted) dup++; else ok++;
          u.final = true; u.target = u.shown = 100; u.pct = 100; u.proc = false; paintUp(u);
          await new Promise((r) => setTimeout(r, 220));   // 让 100% 露一下脸再消失
        } catch (e) { fail++; say('「' + u.name + '」上传失败：' + (e.message || e), 3200); }
        u.done = true;
        S.uploads = S.uploads.filter((x) => x !== u);
        try { await reload(); } catch (_) { renderList(); }
        if (gdOk()) setTimeout(loadGd, 800);
      }
    } finally {
      S.upRunning = false;
      if (ok || dup) say('上传完成：新增 ' + ok + ' 个' + (dup ? '，' + dup + ' 个已存在' : '') + (fail ? '，' + fail + ' 个失败' : ''), 2600);
    }
  }

  /* ---------- 谷歌云盘：每个账号自己授权自己的云盘 ---------- */
  const G_ICON = '<svg class="wj-g" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
  const gdOk = () => !!(S.gd && S.gd.connected);
  const maskMail = (m) => String(m || '').replace(/^([^@]{6})[^@]+@/, '$1***@');   // 长邮箱中间打码
  function renderGd() {
    const box = $('wjGd'); if (!box) return;
    const g = S.gd;
    if (!g) { box.innerHTML = '<span class="off">云盘状态读取中…</span>'; return; }
    if (!g.configured) { box.innerHTML = '<span class="off">谷歌云盘暂未开通</span>'; return; }
    if (g.connected) {
      const busy = g.running || g.pending > 0;
      const line = g.error ? '<span class="er">' + esc(g.error) + '</span>' : '<span>' + (busy ? '<i class="sp"></i>同步中 · 还剩 ' + g.pending + ' 个' : '已同步 ' + g.synced + ' 个 · ' + esc(g.folder) + ' ' + fmtSize((S.stats && S.stats.bytes) || 0)) + '</span>';
      box.innerHTML = G_ICON + '<div class="tx" data-g="sync"><b>' + esc(maskMail(g.email) || '已连接') + '</b>' + line + '</div><button type="button" data-g="off">断开</button>';
    } else {
      box.innerHTML = G_ICON + '<div class="tx"><b>' + (g.broken ? '授权已失效' : '安装插件') + '</b><span>' + (g.broken ? '到插件里重新安装谷歌云盘' : '安装谷歌云盘插件，文件同步到你的云盘') + '</span></div><button type="button" data-g="plug">去安装插件</button>';
    }
    renderStats();
  }
  async function loadGd() {
    try { S.gd = await api('/api/wenjian/gdrive/status'); } catch (_) { S.gd = S.gd || { configured: false }; }
    renderGd();
    clearTimeout(S.gdTimer);
    if (S.gd && S.gd.connected && (S.gd.running || S.gd.pending > 0) && $('wjGd')) S.gdTimer = setTimeout(loadGd, 3500);   // 同步中：每 3.5 秒看一次进度
  }
  /* 断开云盘：自己画的确认弹窗，替代浏览器自带的 confirm（"baili.bond 显示"那种） */
  function askDisconnect(g) {
    return new Promise((resolve) => {
      const inDrive = !!(g && g.appdata), relogin = !!(g && g.relogin);
      const items = inDrive
        ? ['<li><i>✓</i><span>你的聊天记录会先取回本站保存，一条都不会丢</span></li>',
           '<li><i>✓</i><span>云盘里已同步的文件不会被删除</span></li>']
        : ['<li><i>✓</i><span>已经传到你云盘里的文件不会被删除</span></li>',
           '<li><i>✓</i><span>还没同步到云盘的文件继续留在本站</span></li>'];
      if (g && g.synced > 0) items.push('<li class="warn"><i>!</i><span>已同步的 ' + g.synced + ' 个文件只存放在你的云盘里，断开期间点开会提示「重新连接后查看」；重新连接同一个谷歌账号后会自动恢复，云盘里的文件不会被删除</span></li>');
      if (inDrive && relogin) items.push('<li class="warn"><i>!</i><span>断开后会退出登录。想继续用，重新用谷歌账号登录并授权即可，记录自动恢复</span></li>');
      const box = document.createElement('div');
      box.className = 'wj-dg';
      box.innerHTML = '<div class="card" role="dialog" aria-modal="true"><div class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="#a64fd6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4 4 0 0 1-.5 9.5z"/><path d="M9.5 13.5 14.5 18.5M14.5 13.5l-5 5" stroke="#e0426b"/></svg></div>' +
        '<h3>断开谷歌云盘？</h3><p class="sub">断开前请确认：</p><ul>' + items.join('') + '</ul>' +
        '<div class="btns"><button type="button" class="no">先不断开</button><button type="button" class="yes">确认断开</button></div></div>';
      const done = (v) => { document.removeEventListener('keydown', onKey, true); box.remove(); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
      box.addEventListener('click', (e) => { if (e.target === box) done(false); });
      box.querySelector('.no').onclick = () => done(false);
      box.querySelector('.yes').onclick = () => done(true);
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(box);
      box.querySelector('.no').focus();
    });
  }
  async function onGd(e) {
    if (e.target.closest('[data-g="sync"]') && gdOk()) {   // 点账号这一行 = 马上同步一次
      say('已连接：' + (S.gd.email || '谷歌云盘') + ' · 已同步 ' + S.gd.synced + ' 个', 2600); loadGd(); fetch('/api/wenjian/gdrive/sync', { method: 'POST', credentials: 'same-origin' }).catch(() => {}); return;
    }
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.g === 'plug') {
      if (window.ConsoleUI) { close({ keepTab: true }); window.ConsoleUI.open('plugins'); }   // 先收起文件页（和底部导航切页一样），否则文件页和插件页会叠在一起显示
      else say('请到「控制台 → 插件」安装谷歌云盘', 3000);
    } else if (b.dataset.g === 'off') {
      if (!(await askDisconnect(S.gd))) return;
      b.disabled = true; b.textContent = '断开中…';
      try {
        const r = await api('/api/wenjian/gdrive/disconnect', {});
        S.gd = null;
        if (r && r.relogin && typeof doLogout === 'function') { say('已断开谷歌云盘，请重新登录', 2600); await doLogout(); return; }
        await loadGd(); say('已断开谷歌云盘', 2200);
      }
      catch (err) { b.disabled = false; b.textContent = '断开'; say(err.message || '断开失败', 3000); }
    }
  }
  // 从谷歌授权页回来（地址带 #gdrive=ok / err；用 # 是因为服务器只认不带参数的首页地址）：提示一下，并把它从地址栏去掉
  try {
    const m = /[#&]gdrive=(ok|err)/.exec(location.hash || '');
    if (m) {
      window.history.replaceState(null, '', location.pathname + location.search);
      setTimeout(() => say(m[1] === 'ok' ? '谷歌云盘已连接，点底部「文件」可以看同步进度' : '谷歌云盘没有连接成功', 3600), 1200);
    }
  } catch (_) {}

  /* ---------- 拖动排序 ---------- */
  function saveOrder(ids) {
    // 串行保存：连续拖两次时，后一次的结果不会被前一次覆盖
    S.orderChain = S.orderChain.then(async () => {
      for (let i = 0; i < ids.length; i += DEL_CHUNK) await api('/api/wenjian/order', { ids: ids.slice(i, i + DEL_CHUNK), from: i });
    }).catch((err) => { say('顺序没有保存成功：' + ((err && err.message) || err), 3200); reload().catch(() => {}); });
  }
  function applyOrder(grid) {
    const [kind, tier] = grid.dataset.grid.split('|');
    const mode = S.cat === 'all' ? 'custom' : sortOf(kind);
    const before = sorted(S.items.filter((it) => it.kind === kind && it.tier === tier), mode).map((x) => x.id);
    const shown = Array.from(grid.querySelectorAll('[data-id]')).map((el) => el.dataset.id);
    // 画出来的位置按新顺序填回去，没画出来的（超出上限 / 被搜索筛掉的）原地不动
    const set = new Set(shown); let i = 0;
    const ids = before.map((id) => (set.has(id) ? shown[i++] : id));
    if (ids.join() === before.join()) return;
    ids.forEach((id, n) => { const it = byId(id); if (it) it.pos = n + 1; });
    setSort(kind, 'custom'); S.dirty = true;
    saveOrder(ids);
  }
  const canSort = () => !S.selMode && !S.q && !!(S.drag && S.drag.grid.dataset.grid);
  function dragArm(el, x, y) {
    const it = byId(el.dataset.id);
    const from = it ? it.tier : 'page';
    S.drag = { el, grid: el.parentNode, x, y, cx: x, cy: y, ghost: null, raf: 0, id: el.dataset.id, from, to: from === 'stash' ? 'page' : 'stash', hot: null, plus: null, zones: [] };
    el.classList.add('wj-armed');
    try { if (navigator.vibrate) navigator.vibrate(15); } catch (_) { /* 不支持震动 */ }
  }
  function dragLift() {
    const d = S.drag, el = d.el;
    el.classList.remove('wj-armed');
    const r = el.getBoundingClientRect();
    const g = el.cloneNode(true);
    g.removeAttribute('data-id'); g.classList.add('wj-ghost');
    g.style.width = r.width + 'px'; g.style.height = r.height + 'px';
    const im = g.querySelector('img'), src = el.querySelector('img'); if (im && src) im.src = src.dataset.src;
    g.classList.remove('wj-armed');
    document.body.appendChild(g);
    d.zones = dropZones(d.to);
    d.ghost = g; d.dx = d.x - r.left; d.dy = d.y - r.top;
    g.style.transformOrigin = d.dx + 'px ' + d.dy + 'px';
    g.style.left = (d.cx - d.dx) + 'px'; g.style.top = (d.cy - d.dy) + 'px';
    el.classList.add('wj-hole');
    d.grid.classList.add('dragging');   // 拖动时先藏起日期标题
    d.raf = requestAnimationFrame(dragTick);
  }
  // 对面分区的落点元素：云盘卡片 / 对面那一排或列表 / 缓存标题 / 缓存展开按钮 / 分类页筛选按钮
  function dropZones(to) {
    const sc = $('wjScroll'); if (!sc) return [];
    const out = [];
    const add = (el) => { if (el && !out.includes(el)) out.push(el); };
    if (to === 'page') { add(sc.querySelector('.wj-card')); add(sc.querySelector('.wj-find')); add(sc.querySelector('.wj-cats')); sc.querySelectorAll('.wj-hd').forEach(add); }
    sc.querySelectorAll('[data-grid$="|' + to + '"],[data-drop="' + to + '"]').forEach(add);
    if (to === 'stash') { sc.querySelectorAll('.wj-stl,.wj-div').forEach(add); sc.querySelectorAll('[data-tg]').forEach(add); }
    add(sc.querySelector('[data-filter="' + to + '"]'));
    return out;
  }
  function hotZone(d) {
    const sc = $('wjScroll'), sr = sc ? sc.getBoundingClientRect() : null;
    // 落点判定保持宽容：横向在文件页宽度内，纵向上下各扩 34px；视觉上不标区，只在落点放一个 +
    const hitZone = (el) => { const r = el.getBoundingClientRect(); return (!sr || (d.cx >= sr.left - 8 && d.cx <= sr.right + 8)) && d.cy >= r.top - 34 && d.cy <= r.bottom + 34; };
    let hot = null;
    for (const z of d.zones) if (hitZone(z)) { hot = z; break; }
    if (hot !== d.hot) {
      d.hot = hot;
      if (d.plus) { d.plus.remove(); d.plus = null; }
      if (hot) {
        try { if (navigator.vibrate) navigator.vibrate(10); } catch (_) { /* 不支持震动 */ }
        const kind = (byId(d.id) || {}).kind;
        const grid = d.zones.find((z) => z.dataset && z.dataset.grid === kind + '|' + d.to)
          || d.zones.find((z) => z.dataset && (z.dataset.grid || '').endsWith('|' + d.to));
        const plus = document.createElement('div');
        plus.className = 'wj-plus';
        const r = d.el.getBoundingClientRect();
        if (grid) {   // + 占位进目标那一排，大小跟拖的卡片一样
          plus.style.width = r.width + 'px'; plus.style.height = r.height + 'px';
          grid.appendChild(plus);
        } else {      // 没有对应排（分类筛选等）：+ 浮在落点处
          const hr = hot.getBoundingClientRect();
          plus.style.cssText = 'position:fixed;z-index:74;width:64px;height:64px;left:' + (Math.min(Math.max(d.cx, hr.left + 40), hr.right - 40) - 32) + 'px;top:' + (Math.min(Math.max(d.cy, hr.top + 40), hr.bottom - 40) - 32) + 'px';
          document.body.appendChild(plus);
        }
        d.plus = plus;
      }
    }
    return hot;
  }
  // 按布局位置（offset*，不受过渡动画影响）找手指在哪一格
  function dragPlace() {
    const d = S.drag, gr = d.grid.getBoundingClientRect(), px = d.cx - gr.left + (d.grid.scrollLeft || 0), py = d.cy - gr.top;
    const els = Array.from(d.grid.querySelectorAll('[data-id]'));
    const to = els.findIndex((e) => px >= e.offsetLeft && px < e.offsetLeft + e.offsetWidth && py >= e.offsetTop && py < e.offsetTop + e.offsetHeight);
    const from = els.indexOf(d.el);
    if (to < 0 || to === from) return;
    const old = els.map((e) => [e, e.offsetLeft, e.offsetTop]);
    d.grid.insertBefore(d.el, to > from ? els[to].nextSibling : els[to]);
    old.forEach(([e, l, t]) => {   // 其他格子滑到新位置
      const mx = l - e.offsetLeft, my = t - e.offsetTop;
      if (e !== d.el && (mx || my) && e.animate) e.animate([{ transform: 'translate(' + mx + 'px,' + my + 'px)' }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
    });
  }
  function dragTick() {
    const d = S.drag, sc = $('wjScroll'); if (!d || !sc) return;
    const r = sc.getBoundingClientRect(), edge = 80;
    let v = 0;
    if (d.cy < r.top + edge) v = -(0.25 + 0.75 * Math.min(1, (r.top + edge - d.cy) / edge));
    else if (d.cy > r.bottom - edge) v = 0.25 + 0.75 * Math.min(1, (d.cy - r.bottom + edge) / edge);
    const hs = d.grid.classList && d.grid.classList.contains('wj-hs');
    let moved = false;
    if (hs) {   // 横滑那排：拖到左右边缘自动横向滚
      const gr = d.grid.getBoundingClientRect(), e2 = 56; let h = 0;
      if (d.cx < gr.left + e2) h = -Math.min(1, (gr.left + e2 - d.cx) / e2);
      else if (d.cx > gr.right - e2) h = Math.min(1, (d.cx - gr.right + e2) / e2);
      if (h) { d.grid.scrollLeft += h * 12; moved = true; }
    }
    if (v) { sc.scrollTop += v * 18; moved = true; }   // 拖到上下边缘自动滚动（找云盘卡片/缓存区）
    if (moved) { if (!hotZone(d) && canSort() && inOwnGrid(d)) dragPlace(); }
    d.raf = requestAnimationFrame(dragTick);
  }
  function dragMove(x, y) {
    const d = S.drag; if (!d) return;
    d.cx = x; d.cy = y;
    if (!d.ghost) { if (S.selMode || Math.hypot(x - d.x, y - d.y) < 8) return; dragLift(); }
    d.ghost.style.left = (x - d.dx) + 'px'; d.ghost.style.top = (y - d.dy) + 'px';
    if (!hotZone(d) && canSort() && inOwnGrid(d)) dragPlace();
  }
  const inOwnGrid = (d) => { const r = d.grid.getBoundingClientRect(); return d.cx >= r.left - 10 && d.cx <= r.right + 10 && d.cy >= r.top - 10 && d.cy <= r.bottom + 10; };
  function dragEnd(cancelled) {
    const d = S.drag; if (!d) return;
    S.drag = null;
    cancelAnimationFrame(d.raf);
    d.el.classList.remove('wj-armed', 'wj-hole');
    d.grid.classList.remove('dragging');
    if (d.plus) d.plus.remove();
    if (d.ghost) {
      d.ghost.remove();
      if (!cancelled && d.hot) {   // 落在对面分区：缓存↔云盘互转（等价「存到云盘/移到缓存」按钮）
        const to = d.to;
        localApply([d.id], 'move', to);
        bgRun(() => moveTo([d.id], to), '移动失败').then((ok) => { if (ok) say(to === 'page' ? '已存到云盘' : '已移到缓存', 1800); });
      } else if (cancelled) S.dirty = true;
      else if (!S.selMode && !S.q && d.grid.dataset && d.grid.dataset.grid) applyOrder(d.grid);
    } else if (!cancelled) {   // 长按后没移动就松手：进入多选
      const id = d.el.dataset.id;
      if (S.selMode) toggleSel(d.el); else enterSel(id);
    }
    if (S.dirty) { S.dirty = false; renderList(); }
  }
  function bindGestures(sc) {
    let lp = null;
    const cancelLp = () => { if (lp) { clearTimeout(lp.timer); lp = null; } };
    const press = (el, x, y) => { cancelLp(); lp = { x, y, timer: setTimeout(() => { lp = null; S.swallow = true; dragArm(el, x, y); }, 420) }; };
    const slid = (x, y) => lp && (Math.abs(x - lp.x) > 8 || Math.abs(y - lp.y) > 8);
    sc.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { cancelLp(); dragEnd(true); return; }
      cancelLp(); S.swallow = false;
      const el = e.target.closest('[data-id]'); if (el) press(el, e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });
    // 非 passive：长按生效后拦住页面滚动；还没生效时手指一动就当作滚动
    sc.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (S.drag) { e.preventDefault(); dragMove(t.clientX, t.clientY); }
      else if (slid(t.clientX, t.clientY)) cancelLp();
    }, { passive: false });
    sc.addEventListener('touchend', (e) => { cancelLp(); if (S.drag) { e.preventDefault(); dragEnd(false); } }, { passive: false });
    sc.addEventListener('touchcancel', () => { cancelLp(); dragEnd(true); }, { passive: true });
    sc.addEventListener('mousedown', (e) => {
      const el = e.target.closest('[data-id]'); if (!el || e.button !== 0) return;
      if (Date.now() - (S.lastTouch || 0) < 800) return;   // 触屏浏览器补发的鼠标事件
      S.swallow = false; press(el, e.clientX, e.clientY);
      const mv = (ev) => { if (S.drag) { ev.preventDefault(); dragMove(ev.clientX, ev.clientY); } else if (slid(ev.clientX, ev.clientY)) cancelLp(); };
      const up = () => { cancelLp(); document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); dragEnd(false); setTimeout(() => { S.swallow = false; }, 0); };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    sc.addEventListener('touchend', () => { S.lastTouch = Date.now(); }, { passive: true });
    sc.addEventListener('dragstart', (e) => e.preventDefault());
    // 系统自带的长按菜单（保存图片 / 复制链接）会盖住拖动：统一拦掉；电脑上右键 = 操作菜单
    sc.addEventListener('contextmenu', (e) => {
      const el = e.target.closest('[data-id]'); if (!el) return;
      e.preventDefault();
      if (S.drag || lp || Date.now() - (S.lastTouch || 0) < 800) return;
      const it = byId(el.dataset.id); if (!it) return;
      if (S.selMode) toggleSel(el); else openSheet(it);
    });
  }

  /* ---------- 打开 / 关闭页面 ---------- */
  const page = () => $('filePage');
  const isOpen = () => document.body.classList.contains('tab-file');
  function relayout() { if (typeof layout === 'function') layout(); }
  const depth = () => (window.history.state && window.history.state.wjp) || 0;
  const pushDepth = (n) => { try { window.history.pushState({ wjp: n }, ''); } catch (_) { /* 没有历史记录时返回键按浏览器默认处理 */ } };
  function goCat(cat) {
    S.cat = cat; S.filter = 'all'; S.more = {};
    if (cat !== 'all' && depth() === 1) pushDepth(2);
    renderList(); $('wjScroll').scrollTop = 0;
  }
  function goHome() { if (depth() === 2) window.history.back(); else goCat('all'); }
  function close(opts) {
    if (!isOpen()) return;
    dragEnd(true); closeSheet(); closeViewer(true);
    S.selMode = false;
    document.body.classList.remove('tab-file', 'wj-sub', 'wj-multi');
    if (imgIO) { imgIO.disconnect(); imgIO = null; }
    clearTimeout(S.gdTimer);
    const el = page(); el.hidden = true; el.innerHTML = '';   // 整个清掉，缩略图占的内存一起释放
    if (!(opts && opts.keepTab) && window.setTab) window.setTab('chat');
    if (!(opts && opts.fromPop) && depth()) { try { window.history.go(-depth()); } catch (_) { /* 回不去也不影响 */ } }
    relayout();
  }
  async function open() {
    injectCss();
    if (!me) { say('请先登录，再使用文件'); if (window.setTab) window.setTab('chat'); if (typeof openAcctModal === 'function') openAcctModal(); return; }
    if (isOpen()) { if (S.selMode) exitSel(); if (S.cat !== 'all') goHome(); else $('wjScroll').scrollTo({ top: 0, behavior: 'smooth' }); return; }   // 已经在文件页：回首页 / 回顶部
    try { if (window.TaskUI) window.TaskUI.close(); if (window.ConsoleUI) window.ConsoleUI.close(); if (window.BenchUI) window.BenchUI.close(); } catch (_) { /* 别的页收不起来也不拦着打开文件页 */ }   // 从任务页 / 控制台切过来：先把它们收起，不叠在文件页上
    S.q = ''; S.selMode = false; S.sel = new Set(); S.open = new Set(); S.more = {}; S.cat = 'all'; S.filter = 'all'; S.items = []; S.stats = null;
    try { S.sort = JSON.parse(localStorage.getItem(SORT_KEY) || '{}') || {}; } catch (_) { S.sort = {}; }
    let el = page();
    if (!el) { el = document.createElement('section'); el.id = 'filePage'; el.setAttribute('aria-label', '文件'); document.body.insertBefore(el, document.querySelector('footer')); }
    el.hidden = false;
    el.innerHTML = '<div class="wj-bartop" id="wjTop"><h1>文件</h1></div><div class="wj-scroll" id="wjScroll"><div id="wjHome"><div class="wj-card"><div id="wjStats"></div><div class="wj-gd" id="wjGd"></div></div>' +
      '<div class="wj-find"><input id="wjQ" type="search" placeholder="搜索文件名" autocomplete="off"><button type="button" class="wj-up" id="wjUp">+ 上传</button><input type="file" id="wjPick" multiple hidden></div>' +
      '<div class="wj-cats" id="wjCats" hidden></div></div><div id="wjList"><div class="wj-empty">正在读取…</div></div></div><div class="wj-bar" id="wjBar" hidden></div>';
    const foot = document.querySelector('footer'); if (foot) foot.classList.remove('open');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.body.classList.add('tab-file');
    if (window.setTab) window.setTab('file');
    if (!depth()) pushDepth(1);
    renderStats();
    $('wjGd').onclick = onGd;
    renderGd(); loadGd();
    $('wjQ').oninput = (e) => { S.q = e.target.value.trim(); S.more = {}; renderList(); };
    $('wjUp').onclick = () => $('wjPick').click();
    $('wjPick').onchange = (e) => { const fs = Array.from(e.target.files || []); e.target.value = ''; uploadFiles(fs); };
    $('wjBar').addEventListener('click', onBar);
    $('wjTop').onclick = (e) => {
      const b = e.target.closest('[data-t]'); if (!b) return;
      const t = b.dataset.t;
      if (t === 'multi') enterSel();
      else if (t === 'x') exitSel();
      else if (t === 'all') selectAll();
      else if (t === 'back') goHome();
      else if (t === 'sort') { const i = SORTS.findIndex((x) => x[0] === sortOf(S.cat)); setSort(S.cat, SORTS[(i + 1) % SORTS.length][0]); renderList(); }
    };

    const sc = $('wjScroll');
    sc.addEventListener('click', (e) => {
      if (S.swallow) { S.swallow = false; return; }   // 长按松手时浏览器补发的那一次点击：吞掉
      const info = e.target.closest('[data-info]'); if (info) { const it0 = byId(info.dataset.info); if (it0) openSheet(it0); return; }
      const cat = e.target.closest('[data-cat]'); if (cat) { if (cat.dataset.cat === 'all') { if (S.cat !== 'all') goHome(); } else if (cat.dataset.cat !== S.cat) goCat(cat.dataset.cat); return; }
      const f = e.target.closest('[data-filter]'); if (f) { S.filter = f.dataset.filter; S.more = {}; renderList(); return; }
      const tg = e.target.closest('[data-tg]');
      if (tg) {
        const k = tg.dataset.tg, was = tg.getAttribute('aria-expanded') === 'true';
        if (was) S.open.delete(k); else S.open.add(k);
        renderList(); return;
      }
      if (e.target.closest('[data-multi]')) { enterSel(); return; }
      const mo = e.target.closest('[data-more]'); if (mo) { S.more[mo.dataset.more] = Number(mo.dataset.from) + 60; renderList(); return; }
      const el2 = e.target.closest('[data-id]'); if (!el2) return;
      const it = byId(el2.dataset.id); if (!it) return;
      if (S.selMode) { toggleSel(el2); return; }
      if (it.kind === 'html' || it.kind === 'image' || it.kind === 'video' || isTextFile(it)) openItem(it); else openSheet(it);   // 网页、媒体、文本文件可直接看；压缩包等才弹详情
    });
    bindGestures(sc);

    clearLocal();
    // 秒开：先用上次的列表缓存渲染（和 YouTube 先出缓存信息流一个道理），网络回来再无感刷新
    let painted = false;
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && Array.isArray(c.items) && c.items.length) { S.items = c.items; S.stats = c.stats || null; renderStats(); renderList(); painted = true; }
    } catch (_) { /* 缓存坏了就走正常读取 */ }
    try { await reload(); }
    catch (e) { if (!painted && $('wjList')) $('wjList').innerHTML = '<div class="wj-empty">读取失败：' + esc(e.message || '未知错误') + '</div>'; }
  }

  window.Wenjian = { open, close, clearLocal, viewVideo };

  // 手机返回键（查看器开着时由上面那个监听先处理）
  window.addEventListener('popstate', () => {
    if (!isOpen() || V.el) return;
    const d = depth();
    if (window.history.state && window.history.state.wjv) return;
    if (document.querySelector('.wj-sheet') || S.selMode) {   // 返回键先关详情层 / 退出多选，页面层级不变
      closeSheet(); if (S.selMode) exitSel();
      pushDepth(S.cat === 'all' ? 1 : 2); return;
    }
    if (!d) close({ fromPop: true });
    else if (d === 1 && S.cat !== 'all') goCat('all');
  });
  // 底部导航「文件」按钮（经由隐藏的 #rFiles）
  const btn = $('rFiles');
  if (btn) btn.onclick = () => { open(); };
})();
