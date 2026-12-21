/* 对话 × 后台任务（Muse 式）：对话里不再显示执行日志。
 * - 用户说要做什么 → 对话员马上回一句「在做了」，同时把活派给服务器后台的任务引擎（断点存档、重启自动继续）
 * - 这里只做两件事：①输入框上方一行小进度（最多 3 条）②任务有结果（做完 / 失败 / 要你确认）时，当成一条普通回复发进对话，附上网页 / 图片 / 文件卡片
 * - 数据来自 /api/tasks/feed（轮询：有活 4 秒一次，没活 25 秒一次）；结果送达后 POST /api/tasks/notified，换设备 / 刷新都不会重复送
 * 共用 index.html 的全局作用域（history / curConvId / convKeyNow / applyReply / save / busy / ui），在 chat-agent.js 之后加载。 */
(function () {
  'use strict';
  const LS = 'muse.taskConv';       // { 任务 id: 对话编号 }：派活当时在哪段对话（换了临时编号 → 正式编号也认得）
  const FALLBACK_MS = 3 * 60000;    // 结果出来 3 分钟还没找到它的对话（比如那段对话被删了）：发进当前对话，不让结果丢掉
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
  const lsGet = () => { try { return JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch (_) { return {}; } };
  const lsSet = (o) => { try { const k = Object.keys(o); if (k.length > 200) k.slice(0, k.length - 200).forEach((x) => delete o[x]); localStorage.setItem(LS, JSON.stringify(o)); } catch (_) { /* 存不了就算了：只影响跨刷新的对话匹配 */ } };

  const STATUS = { queued: '排队中', running: '', waiting: '等待中', confirm: '等你确认' };
  const S = { active: [], timer: 0, busyPoll: false, delivered: new Set(), firstSeen: new Map(), hot: 0, liveAutoShown: new Set() };

  // ---------- 进度小条（输入框上方，一行一件，最多 3 件） ----------
  const strip = document.createElement('div');
  strip.id = 'museStrip';
  const css = document.createElement('style');
  css.textContent = '#museStrip{position:absolute;z-index:5;top:calc(27px + env(safe-area-inset-top));left:96px;right:52px;display:none;justify-content:center;pointer-events:auto;cursor:pointer;-webkit-tap-highlight-color:transparent}'
    + '#museStrip .mp{display:flex;align-items:center;gap:8px;width:100%;max-width:420px;min-width:0;height:32px;padding:0 12px;border-radius:16px;font-size:12.5px;line-height:1;color:#444;background:rgba(0,0,0,.055);animation:museIn .35s ease}'
    + '#museStrip .mp i{flex:none;width:7px;height:7px;border-radius:50%;background:#16a34a;animation:museDot 1.4s ease-in-out infinite}'
    + '#museStrip .mp.w i{background:#d4a017;animation:none}#museStrip .mp.c i{background:#e11d48;animation:none}'
    + '#museStrip .mp b{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto}'
    + '#museStrip .mp em{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-style:normal;color:#888;white-space:nowrap}'
    + '@media (max-width:480px){#museStrip{left:88px;right:44px}#museStrip .mp{gap:6px;padding:0 10px}#museStrip .mp em{display:none}}'
    + '#museStrip .mp u{flex:none;margin-left:auto;padding-left:6px;text-decoration:none;color:#16a34a;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}'
    + '@keyframes museDot{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.15)}}'
    + '@keyframes museIn{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}'
    + 'body.muse-top #pageTitle{visibility:hidden}'   // 有任务在做时，顶部标题位置换成任务条
    + 'body.voicemode #museStrip,body.off-chat #museStrip,body.tab-task #museStrip,body.tab-file #museStrip,body.tab-console #museStrip{display:none !important}'
    + 'body.voicemode.muse-top #pageTitle,body.off-chat.muse-top #pageTitle,body.tab-task.muse-top #pageTitle,body.tab-file.muse-top #pageTitle,body.tab-console.muse-top #pageTitle{visibility:visible}';
  css.textContent += '.cag,.typing-ring .tr-label,.typing-ring .tr-time{display:none !important}'   // 不显示「已完成 4s 0 token 工具 0 次 / 思考中 / 执行任务中」
    + '.mpg{width:100%;max-width:560px;border-radius:22px;background:#f2f2f5;padding:6px;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.04);color:#111;font-family:-apple-system,\"PingFang SC\",\"Noto Sans SC\",\"Microsoft YaHei\",Roboto,sans-serif}'
    + '.mpg .pv{position:relative;width:100%;aspect-ratio:3/2;border-radius:17px;overflow:hidden;background:#f4f1ec}'
    + '.mpg .pv iframe{position:absolute;left:0;top:0;width:1200px;height:800px;border:0;transform-origin:0 0;pointer-events:auto;touch-action:auto;background:#fff}'
    + '.mpg .ft{display:flex;align-items:center;gap:11px;padding:11px 6px 5px 8px}'
    + '.mpg .ic{flex:none;width:42px;height:42px;border-radius:12px;background:#fff;display:grid;place-items:center;color:#5b8def;box-shadow:0 1px 3px rgba(0,0,0,.07),inset 0 0 0 .5px rgba(0,0,0,.04)}.mpg .ic svg{width:23px;height:23px}'
    + '.mpg .tx{min-width:0;flex:1}.mpg .tt{font-size:15.5px;font-weight:600;line-height:1.3;color:#1c1c1e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mpg .ts{font-size:12.5px;color:#8a8a90;margin-top:2px;letter-spacing:.02em}'
    + '.mpg .mn{flex:none;width:40px;height:40px;border:0;background:none;border-radius:50%;color:#8a8a90;cursor:pointer;display:grid;place-items:center;padding:0;-webkit-tap-highlight-color:transparent}.mpg .mn:active{background:rgba(0,0,0,.07)}'
    + '.mpMenu{position:fixed;z-index:9300;min-width:168px;background:rgba(255,255,255,.96);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-radius:16px;box-shadow:0 10px 32px rgba(0,0,0,.16),0 0 0 .5px rgba(0,0,0,.06);padding:6px;font-family:-apple-system,\"PingFang SC\",\"Noto Sans SC\",sans-serif;animation:mpIn .12s ease-out;transform-origin:top right}'
    + '@keyframes mpIn{from{opacity:0;transform:scale(.94)}to{opacity:1;transform:none}}'
    + '.mpMenu button{display:flex;align-items:center;gap:11px;width:100%;min-height:44px;border:0;background:none;padding:0 12px;border-radius:11px;font:inherit;font-size:14.5px;color:#1c1c1e;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}.mpMenu button:active{background:rgba(0,0,0,.06)}.mpMenu svg{flex:none;width:18px;height:18px;color:#6b6b73}'
    + '.mpFull{position:fixed;inset:0;z-index:9400;background:#fff;display:flex;flex-direction:column}.mpFull iframe{flex:1;border:0;width:100%}.mpFull .x{position:absolute;left:12px;top:calc(10px + env(safe-area-inset-top));width:40px;height:40px;border-radius:50%;border:0;background:rgba(0,0,0,.55);color:#fff;font-size:20px;line-height:1;cursor:pointer}'
    + '@media (prefers-color-scheme:dark){.mpg{background:#26262a;color:#eee}.mpg .ic{background:#33333a}.mpMenu{background:rgba(42,42,46,.96)}.mpMenu button{color:#eee}.mpMenu button:active{background:rgba(255,255,255,.1)}.mpMenu svg{color:#a0a0a8}}';
  document.head.appendChild(css);
  const anchor = document.getElementById('chips');
  if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(strip);   // 放在页面顶部（原来标题的位置），不再占输入框上方的地方
  else if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(strip, anchor.nextSibling);

  // ---------- 顶部任务条：同一时间只显示一个任务，有多个就轮流（a 显示一会儿换 b）；右侧是所有任务合计的速度 ----------
  const ROTATE_MS = 3500;
  const R = { list: [], i: 0, tps: 0, timer: 0, sig: '' };
  const fmtTps = (n) => (n >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Math.round(n))) + ' token/s';
  function draw() {
    const list = R.list;
    if (!list.length) return;
    if (R.i >= list.length) R.i = 0;
    const t = list[R.i];
    const cls = t.status === 'confirm' ? 'c' : (t.status === 'running' ? '' : 'w');
    const prog = t.status === 'running' ? (clip(t.progress || t.currentTool, 28) || (t.total ? '第 ' + Math.min(t.done + 1, t.total) + '/' + t.total + ' 步' : '准备中')) : (STATUS[t.status] || '');   // 顶部条显示当前工具人话状态
    const more = list.length > 1 ? ' ' + (R.i + 1) + '/' + list.length : '';
    const html = '<div class="mp ' + cls + '"><i></i><b>' + esc(clip(t.title, 24)) + '</b><em>' + esc(prog + more) + '</em>'
      + (R.tps > 0 ? '<u>' + esc(fmtTps(R.tps)) + '</u>' : '') + '</div>';
    if (strip.innerHTML !== html) strip.innerHTML = html;
  }
  function paint(list, tps) {
    list = Array.isArray(list) ? list : [];
    if (!list.length) { try { if (window.MuseTasks && window.MuseTasks.closeTop) window.MuseTasks.closeTop(true); } catch (_) { /* 没有弹窗可关 */ } }   // 任务结束/失败：只收日志弹窗，live 浏览器画面保留（服务端窗口还在就继续显示，不撤画面）
    const sig = list.map((t) => t.id).join(',');
    if (sig !== R.sig) { R.sig = sig; R.i = 0; }   // 任务有增减：从头轮起
    R.list = list; R.tps = Number(tps) > 0 ? Number(tps) : 0;
    const was = strip.style.display === 'flex';
    if (list.length > 1) {   // 多个任务才轮播；定时器只建一次（每次轮询都重建会永远轮不到下一个）
      if (!R.timer && typeof setInterval === 'function') R.timer = setInterval(() => { if (R.list.length > 1) { R.i = (R.i + 1) % R.list.length; draw(); } }, ROTATE_MS);
    } else if (R.timer) { clearInterval(R.timer); R.timer = 0; }
    if (list.length) draw(); else strip.innerHTML = '';
    strip.style.display = list.length ? 'flex' : 'none';
    try { if (document.body && document.body.classList) document.body.classList.toggle('muse-top', !!list.length); } catch (_) { /* 没有 body 就不换标题 */ }
    if (was !== !!list.length) { try { window.dispatchEvent(new Event('resize')); } catch (_) { /* 重排失败不影响显示 */ } }
  }

  // 点任务条：任务在用浏览器 → 弹出它的窗口；没用 → 弹出执行日志；再点收起（实现在 muse-tasks.js 的 toggleTop）
  strip.addEventListener('click', () => {
    const t = R.list[R.i] || R.list[0];
    try { if (t && window.MuseTasks && window.MuseTasks.toggleTop) window.MuseTasks.toggleTop(t); } catch (e) { console.warn('[muse] 任务条点击失败：', e); }
  });

  // ---------- 这个任务是不是属于当前打开的对话 ----------
  const convNow = () => { try { return [typeof curConvId !== 'undefined' && curConvId ? String(curConvId) : '', convKeyNow()].filter(Boolean); } catch (_) { return []; } };
  function mine(t) {
    const now = convNow();
    if (!t.conv) return true; if (now.includes(String(t.conv))) return true;
    try { if (history.some((e) => e && Array.isArray(e.muse) && e.muse.includes(t.id))) return true; } catch (_) { /* history 还没就绪 */ }
    const m = lsGet()[t.id];
    return !!(m && now.includes(String(m)));
  }

  // ---------- 把结果当成一条普通回复发进对话 ----------
  const SHOT_RE = /^(screenshot-|douyin-login-|webimg-|markup_)/i;   // 执行员过程中的浏览器截图：只是过程，不发给用户
  const WJ_RE = /^\/api\/wenjian\/file\?id=([a-f0-9]{24})/;
  const isHtmlName = (n) => /\.html?$/i.test(String(n || ''));
  const freshHtmlPreview = (u) => { try { const x = new URL(String(u || ''), location.href); if (/\/api\/wenjian\/file$/.test(x.pathname)) x.searchParams.set('v', 'html2'); return x.pathname + x.search + x.hash; } catch (_) { return u; } };
  /** 交付物只留：网页 → 可直接预览的卡片（和 Muse 一样，没有下载卡片）；图片 / 视频照常；截图丢掉 */
  function buildAtts(n) {
    const raw = Array.isArray(n.deliver && n.deliver.atts) ? n.deliver.atts.slice(0, 20) : [];
    const out = [], pages = new Set();
    const addPage = (name, url, previewUrl, size) => { previewUrl = freshHtmlPreview(previewUrl); if (pages.has(previewUrl)) return; pages.add(previewUrl); out.push({ kind: 'page', name: String(n.title || name || '网页').slice(0, 40), url, previewUrl, size: size || 0 }); };
    for (const a of raw) {
      if (!a) continue;
      if (a.kind === 'card' || a.kind === 'cookie_import' || a.kind === 'vpn_sub' || a.kind === 'perm' || a.kind === 'api') { out.push(a); continue; }   // 下载卡片等：没有顶层链接，原样显示
      if (!a.url) continue;
      if (a.kind === 'image' && SHOT_RE.test(String(a.name || ''))) continue;
      if (a.kind === 'page' && a.previewUrl) { addPage(a.name, a.url, a.previewUrl, a.size); continue; }
      if ((a.kind === 'file' || a.kind === 'html') && isHtmlName(a.name)) {
        const m = WJ_RE.exec(String(a.url));
        if (m) addPage(a.name, '/api/wenjian/file?id=' + m[1] + '&dl=1', '/api/wenjian/file?id=' + m[1], a.size);
        continue;   // 其它位置的 html 文件在下面从任务文件里取
      }
      out.push(a);
    }
    for (const f of (n.files || []).slice(0, 8)) {
      if (!f || !f.name) continue;
      const u = '/api/tasks/file?id=' + encodeURIComponent(n.id) + '&name=' + encodeURIComponent(f.name);
      if (isHtmlName(f.name)) {
        if (!pages.size) addPage(f.name, u, u + '&view=1', f.size);
      } else if (!out.some((a) => a && a.name === f.name)) {
        // 非 HTML 任务产物（APK / EPUB / PDF / ZIP / 源码等）也必须作为真实附件交付，不能只留在任务详情页。
        out.push({ kind: 'file', name: String(f.name).slice(0, 150), url: u, size: Number(f.size) || 0 });
      }
    }
    return out.slice(0, 12);
  }
  function plain(n) {
    const raw = clip(((n.deliver && n.deliver.text) || '').replace(/【[^】]*】/g, ''), 400);
    if (n.status === 'done') return raw || '「' + clip(n.title, 24) + '」做好了。';
    if (n.status === 'failed') return '「' + clip(n.title, 24) + '」没做成：' + clip(n.memo || raw || '原因没记下来', 160);
    return clip(n.memo || raw, 300) || '「' + clip(n.title, 24) + '」做到一半，需要你确认一下。';
  }
  async function markNotified(ids) {
    try { await fetch('/api/tasks/notified', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) }); } catch (_) { /* 没通知成功：下次轮询再试，本地 delivered 集合保证这次页面里不会重复发 */ }
  }
  function deliver(n, late) {
    if (typeof busy !== 'undefined' && busy) return;   // 正在收回复：这次先不送，下轮轮询再送，不插队、不串话
    if (S.delivered.has(n.id + ':' + n.updatedAt)) return;
    S.delivered.add(n.id + ':' + n.updatedAt);
    let text = String(n.text || '').trim() || plain(n);
    if (late) text = '（之前那段对话里交代的）' + text;
    const data = { text, emotion: '平静', atts: buildAtts(n), choices: n.status === 'confirm' ? [{ label: '同意，继续做', task: n.id, action: 'approve' }, { label: '先别做了', task: n.id, action: 'pause' }] : (n.status === 'failed' ? [{ label: '再试一次', task: n.id, action: 'resume' }] : undefined) };
    if (!data.choices) delete data.choices;
    try {
      applyReply(data, { custom: ui.custom }, [], true, { noSpeak: true });
      const last = history[history.length - 1];
      if (last && last.role === 'assistant') { last.muse = [n.id]; last.taskReport = { id: n.id, title: String(n.title || ''), status: n.status || '', at: n.updatedAt || Date.now() }; try { save(); } catch (_) { /* 本地存不了不影响显示 */ } }   // 记下这是任务汇报（来源标记随历史发给服务器，模型不会把它当当前对话事实）
    } catch (e) { console.warn('[muse] 送结果失败：', e); S.delivered.delete(n.id + ':' + n.updatedAt); return; }
    markNotified([n.id]);
  }

  // ---------- Muse 式网页预览卡片：一张按桌面浏览器比例（3:2）缩放的实时预览 + 图标 / 标题 / 「空间」 / 「…」菜单（分享 / 下载 / 固定 / 添加快捷方式） ----------
  const absUrl = (u) => { try { return new URL(u, location.href).href; } catch (_) { return u; } };
  const tst = (m) => { try { if (typeof toast === 'function') toast(m, 2200); } catch (_) { /* 没有提示框就算了 */ } };
  function openFull(a) {
    const o = document.createElement('div'); o.className = 'mpFull';
    const fr = document.createElement('iframe'); fr.src = freshHtmlPreview(a.previewUrl); fr.setAttribute('sandbox', 'allow-scripts allow-pointer-lock'); fr.title = a.name;
    const x = document.createElement('button'); x.type = 'button'; x.className = 'x'; x.textContent = '✕'; x.setAttribute('aria-label', '关闭'); x.onclick = () => o.remove();
    o.appendChild(fr); o.appendChild(x); document.body.appendChild(o);
  }
  function openMenu(btn, a) {
    const opened = document.querySelector('.mpMenu');
    if (opened) { const same = opened._btn === btn; opened._off ? opened._off() : opened.remove(); if (same) return; }   // 再点一次三个点：关掉菜单
    const m = document.createElement('div'); m.className = 'mpMenu'; m._btn = btn;
    const items = [['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14L21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>', '打开', 'open'], ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.1 0l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.1 0l-3 3A5 5 0 0 0 11 21.1l1.7-1.7"/></svg>', '链接', 'link'], ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>', '下载', 'dl']];
    m.innerHTML = items.map((i) => '<button type="button" data-k="' + i[2] + '">' + i[0] + '<span>' + i[1] + '</span></button>').join('');
    document.body.appendChild(m);
    const r = btn.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
    m.style.top = Math.max(8, r.bottom + h + 8 > window.innerHeight ? r.top - h - 4 : r.bottom + 4) + 'px';
    const off = () => { m.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('scroll', off, true); window.removeEventListener('blur', off); window.removeEventListener('resize', off); };
    m._off = off;
    const away = (e) => { if (!m.contains(e.target) && !btn.contains(e.target)) off(); };   // 点在三个点按钮上不在这里关：交给按钮自己的点击去切换，否则会关了又马上重开
    document.addEventListener('scroll', off, true); window.addEventListener('blur', off); window.addEventListener('resize', off);   // 滚动 / 点进网页预览（iframe 会让本页失焦）/ 转屏：也关掉
    setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return; const k = b.getAttribute('data-k'); off();
      if (k === 'open') {
        openFull(a);
      } else if (k === 'link') {
        const id = typeof wjIdOf === 'function' ? wjIdOf(a.previewUrl) : '';
        if (id && typeof siteLink === 'function') { try { await siteLink({ id }); } catch (_) { tst('生成链接没成功，稍后再试'); } return; }   // 文件库里的网页：生成可分享的网站链接
        const link = absUrl(freshHtmlPreview(a.previewUrl));
        try { await navigator.clipboard.writeText(link); tst('链接已复制'); } catch (_) { tst(link); }
      } else if (k === 'dl') {
        try { if (window.dlOpen) window.dlOpen(a.url); else window.open(a.url, '_blank'); tst('开始下载'); } catch (_) { tst('下载没成功，稍后再试'); }
      }
    };
  }
  function pageCard(a) {
    const c = document.createElement('div'); c.className = 'mpg';
    const nm = String(a.name || '网页').replace(/\.html?$/i, '');
    c.innerHTML = '<div class="pv"></div><div class="ft"><div class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a13.5 13.5 0 0 1 0 18"/><path d="M12 3a13.5 13.5 0 0 0 0 18"/></svg></div><div class="tx"><div class="tt"></div><div class="ts">Space</div></div><button type="button" class="mn" aria-label="More" aria-haspopup="menu"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg></button></div>';
    c.querySelector('.tt').textContent = nm;
    const pv = c.querySelector('.pv'), fr = document.createElement('iframe');
    fr.src = freshHtmlPreview(a.previewUrl); fr.setAttribute('sandbox', 'allow-scripts allow-pointer-lock'); fr.title = nm;
    pv.appendChild(fr);
    const fit = () => { const w = pv.clientWidth; if (w) fr.style.transform = 'scale(' + (w / 1200) + ')'; };
    if (window.ResizeObserver) new ResizeObserver(fit).observe(pv); setTimeout(fit, 0); setTimeout(fit, 300);
    c.querySelector('.mn').onclick = (e) => { e.stopPropagation(); openMenu(e.currentTarget, a); };
    return c;
  }
  // 刷新后聊天记录是在本文件加载之前还原的，那时用的还是旧的下载卡片：这里把它们换成 Muse 式预览卡片
  function upgradeOld(root) {
    const r = root || document; if (!r || typeof r.querySelectorAll !== 'function') return;
    r.querySelectorAll('[data-muse-page]').forEach((el) => {
      try { const a = JSON.parse(el.getAttribute('data-muse-page')); if (a && a.previewUrl) el.replaceWith(pageCard(a)); } catch (_) { /* 数据坏了就保留旧卡片 */ }
    });
  }
  const origRender = window.renderAtts;
  if (typeof origRender === 'function') {
    window.renderAtts = function (atts) {
      const list = Array.isArray(atts) ? atts : [];
      const hasPage = list.some((a) => a && a.kind === 'page' && a.previewUrl);
      const rest = list.filter((a) => a && !(a.kind === 'page' && a.previewUrl)
        && !(a.kind === 'image' && SHOT_RE.test(String(a.name || '')))               // 旧消息里留下的截图也不再显示
        && !(hasPage && a.kind === 'file' && isHtmlName(a.name)));                     // 有预览卡片就不要再来一张下载卡片
      const box = origRender.call(this, rest);
      list.filter((a) => a && a.kind === 'page' && a.previewUrl).reverse().forEach((a) => box.insertBefore(pageCard(a), box.firstChild));
      return box;
    };
  }

  upgradeOld(document);

  // ---------- 轮询 ----------
  async function poll() {
    if (S.busyPoll) return;
    S.busyPoll = true;
    let next = 25000;
    try {
      if (typeof incognito !== 'undefined' && incognito) { paint([]); return; }
      const r = await fetch('/api/tasks/feed', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) { if (r.status === 401) paint([]); return; }
      const f = await r.json();
      const act = Array.isArray(f.active) ? f.active : [], notices = Array.isArray(f.notices) ? f.notices : [];
      const now = Date.now();
      for (const t of act.concat(notices)) if (!S.firstSeen.has(t.id)) S.firstSeen.set(t.id, now);
      S.active = act;
      paint(act.filter(mine), f.tps);
      // 任务在用浏览器就自动弹画面（每个会话只自动弹一次；用户收起后不重弹，新会话再弹）
      for (const t of act.filter(mine)) {
        const lv = t && t.live;
        if (lv && lv.sid && !S.liveAutoShown.has(lv.sid) && window.__showLiveWin) {
          S.liveAutoShown.add(lv.sid);
          try { window.__showLiveWin(lv); } catch (_) { /* 弹窗失败不影响轮询 */ }
        }
      }
      if (act.length || notices.length || now < S.hot) next = 4000;
      if (typeof busy !== 'undefined' && busy) { next = 2500; return; }   // 这一刻正在收一条回复：结果等它收完再发，不插队
      for (const n of notices) {
        if (mine(n)) deliver(n, false);
        else if (now - (Number(n.updatedAt) || now) > FALLBACK_MS) deliver(n, true);
      }
    } catch (_) { /* 网络抖动：下次再取 */ }
    finally { S.busyPoll = false; clearTimeout(S.timer); S.timer = setTimeout(poll, document.hidden ? Math.max(next, 20000) : next); }
  }
  const kick = (ms) => { S.hot = Date.now() + 90000; clearTimeout(S.timer); S.timer = setTimeout(poll, ms == null ? 600 : ms); };

  // ---------- 对话员派出了活：记下属于哪段对话，马上开始盯 ----------
  const orig = window.applyReply;
  if (typeof orig === 'function') {
    window.applyReply = function (data) {
      const ret = orig.apply(this, arguments);
      try {
        if (data && Array.isArray(data.tasks) && data.tasks.length) {
          const ids = data.tasks.map((t) => t.id), last = history[history.length - 1], map = lsGet(), key = convNow()[0] || '';
          if (last && last.role === 'assistant') { last.muse = ids; try { save(); } catch (_) { /* 同上 */ } }
          for (const id of ids) map[id] = key;
          lsSet(map);
          kick(1200);
        }
      } catch (e) { console.warn('[muse] 记任务编号失败：', e); }
      return ret;
    };
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(300); });
  window.addEventListener('focus', () => kick(300));
  window.MuseUI = { poll: () => kick(0) };
  setTimeout(poll, 1500);
})();
