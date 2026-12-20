/* 任务记录（Muse 式）：没有底部「任务」导航了，任务列表收进左上角抽屉（#sdTasksBox）。
 * 位置：抽屉打开就是任务列表；点首页头像也打开抽屉。
 * 页面：按「预定任务 / 今天 / 昨天 / 更早」分组的列表（标题 + 一行摘要 + 时间），没有头像头部；点一条，从下面升起详情（Muse 式）：
 *   状态徽标 + 时间 / 标题 / 一句话 / 摘要 / MAIN（步骤总览）/ STEP 01…（每步调用的工具：动作名 + 对象，下面一行灰字结果）/ 显示之前的步骤 / 过程记录（折叠）。
 * 数据全部来自原来的 /api/tasks/list|detail|action，后端不变。 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const pad2 = (n) => (n < 10 ? '0' : '') + n;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clip = (s, n) => { s = String(s || '').replace(/【[^】]*】/g, '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
  const say = (m) => { if (typeof toast === 'function') toast(m, 2400); else alert(m); };
  const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit', hour12: true });
  const dayKey = (t) => { const d = new Date(t); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
  const dur = (n) => (n < 60 ? n + ' 秒' : n < 3600 ? Math.floor(n / 60) + ' 分 ' + (n % 60) + ' 秒' : Math.floor(n / 3600) + ' 时 ' + Math.floor((n % 3600) / 60) + ' 分');
  const num = (n) => (n < 1000 ? String(n) : n < 1e6 ? (n / 1000).toFixed(1) + 'k' : (n / 1e6).toFixed(2) + 'M');
  // token：按大小自动换单位（999 → 1.34k → 1.23m → 1.02b），两位小数
  const tok = (n) => { n = Math.max(0, Math.round(Number(n) || 0)); return n < 1000 ? String(n) : n < 999995 ? (n / 1e3).toFixed(2) + 'k' : n < 999995000 ? (n / 1e6).toFixed(2) + 'm' : (n / 1e9).toFixed(2) + 'b'; };
  const durS = (n) => { n = Math.max(0, Math.floor(n)); return n < 60 ? n + '秒' : n < 3600 ? Math.floor(n / 60) + '分' + pad2(n % 60) + '秒' : Math.floor(n / 3600) + '时' + pad2(Math.floor((n % 3600) / 60)) + '分'; };
  const SCH = { daily: '每天', weekly: '每周', monthly: '每月' };
  const BADGE = { done: ['完成', 'ok'], failed: ['失败', 'bad'], running: ['执行中', 'run'], queued: ['排队中', 'run'], waiting: ['等待重试', 'wait'], confirm: ['等你确认', 'wait'], paused: ['已暂停', 'off'] };
  const ACTIVE = ['queued', 'running', 'waiting'];

  const S = { tasks: [], open: false, fold: {}, flag: {}, cur: null, detail: null, timer: 0, dTimer: 0, tick: 0, loaded: false, swipe: '', dragging: false, gone: new Set() };   // swipe = 当前左滑露出「删除」的任务；gone = 已点删除、服务器还没删完的任务（先不显示）
  // Muse 用的是无衬线字体；全站 body 是宋体，所以任务页和详情层要自己指定
  const SANS = '"Source Han Sans SC","Noto Sans CJK SC","Noto Sans SC",-apple-system,"PingFang SC","Microsoft YaHei",Roboto,"Helvetica Neue",Arial,sans-serif';
  const MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,"Noto Sans SC",monospace';

  // ---------- 样式 ----------
  const css = document.createElement('style');
  css.textContent = `
#taskPage{position:relative;flex:1 1 0;min-height:0;display:flex;flex-direction:column;background:#fff;color:#111;font-family:${SANS};-webkit-tap-highlight-color:transparent}
#taskPage[hidden]{display:none}
#taskPage *{box-sizing:border-box}
#museProf .mpScroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:2px 14px 18px}
#museProf .mpSec{display:flex;justify-content:space-between;align-items:center;margin:18px 0 4px;padding:8px 4px;font-size:16px;font-weight:600;cursor:pointer;user-select:none}
#museProf .mpSec.sub{margin:6px 0 2px}
#museProf .mpSec svg{width:16px;height:16px;color:#555;transition:transform .2s}
#museProf .mpSec.fold svg{transform:rotate(180deg)}
#museProf .mpBody.fold{display:none}
#museProf .mpRow{display:flex;gap:14px;padding:12px 4px;align-items:flex-start;cursor:pointer;-webkit-tap-highlight-color:transparent}
#museProf .mpRow:active{background:rgba(0,0,0,.04);border-radius:14px}
#museProf .mpIc{flex:none;width:38px;height:38px;border-radius:50%;background:linear-gradient(145deg,#8e8aa8,#6f6b8c);display:grid;place-items:center;color:#fff;position:relative}
#museProf .mpIc svg{width:21px;height:21px}
#museProf .mpIc.bad{background:linear-gradient(145deg,#d98a8a,#b85c5c)}
#museProf .mpIc.wait{background:linear-gradient(145deg,#d9b36a,#b98f3a)}
#museProf .mpIc.off{background:linear-gradient(145deg,#b5b5bd,#92929b)}
#museProf .mpIc.run{background:none}
#museProf .mpIc.run svg{display:none}
#museProf .mpIc.run::after{content:"";position:absolute;inset:9px;border-radius:50%;border:2px solid #dedee3;border-top-color:#555;animation:mpSpin 1s linear infinite}
@keyframes mpSpin{to{transform:rotate(360deg)}}
#museProf .mpSw{position:relative;overflow:hidden;border-radius:18px}
#museProf .mpSw .mpRow{position:relative;z-index:1;background:#fff;transition:transform .22s cubic-bezier(.32,.72,.28,1);touch-action:pan-y;will-change:transform}
#museProf .mpSw .mpRow:active{background:#f4f4f6}
#museProf .mpSw.open .mpRow{transform:translateX(-92px)}
#museProf .mpSw.drag .mpRow{transition:none}
#museProf .mpSw.gone{animation:mpGone .22s ease forwards;pointer-events:none}
@keyframes mpGone{to{opacity:0;max-height:0;margin:0}}
#museProf .mpDel{position:absolute;z-index:0;top:4px;bottom:4px;right:0;width:84px;border:0;border-radius:20px;background:#d93831;color:#fff;font:inherit;font-size:16px;font-weight:600;cursor:pointer;-webkit-tap-highlight-color:transparent}
#museProf .mpDel:active{background:#b92c26}
#museProf .mpTx{min-width:0;flex:1}
#museProf .mpTi{font-size:16px;line-height:1.35;font-weight:500;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
#museProf .mpSu{margin-top:2px;font-size:14px;line-height:1.4;color:#8a8a90;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#museProf .mpTm{margin-top:3px;font-size:14px;color:#a8a8ae}
#museProf .mpEmpty{padding:48px 0;text-align:center;color:#9a9aa2;font-size:14px;line-height:1.7}
#museSheet{position:fixed;left:0;right:0;top:0;bottom:var(--shBot,0px);overflow:hidden;z-index:9100;background:rgba(0,0,0,0);display:flex;align-items:flex-end;transition:background .25s;font-family:${SANS};-webkit-tap-highlight-color:transparent;touch-action:none}
#museSheet *{box-sizing:border-box}
#museSheet.in{background:rgba(0,0,0,.32)}
#museSheet .shP{width:100%;height:calc(100% - 14px);background:#fff;color:#111;border-radius:32px 32px 0 0;display:flex;flex-direction:column;transform:translateY(100%);transition:transform .3s cubic-bezier(.32,.72,.28,1);box-shadow:0 -6px 30px rgba(0,0,0,.12);will-change:transform}
#museSheet .shP.drag{transition:none}
#museSheet .shG{flex:none;width:40px;height:5px;border-radius:3px;background:#d4d4d8;margin:10px auto 4px}
#museSheet .shS{flex:1;min-height:0;overflow-y:hidden;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:8px 20px calc(28px + env(safe-area-inset-bottom,0px));touch-action:pan-y}
#museSheet.full .shS{overflow-y:auto}
#museSheet .shH{display:flex;justify-content:space-between;align-items:center;margin-top:8px}
#museSheet .bd{display:inline-block;padding:6px 13px;border-radius:10px;font-size:14px;line-height:1.2;font-weight:500}
#museSheet .bd.ok{background:#e8f6ec;color:#1c8a43}#museSheet .bd.bad{background:#fdeaea;color:#c0392b}#museSheet .bd.run{background:#111;color:#fff}#museSheet .bd.wait{background:#fdf3dc;color:#a8761a}#museSheet .bd.off{background:#efeff2;color:#6b6b73}
#museSheet .shT{display:flex;align-items:center;gap:6px;font-size:13.5px;color:#a8a8ae;font-variant-numeric:tabular-nums;white-space:nowrap}
#museSheet .shT b{font-weight:500;color:#6b6b73}
#museSheet .shT i{width:3px;height:3px;border-radius:50%;background:#c8c8ce}
#museSheet h2{margin:16px 0 4px;font-size:19.5px;line-height:1.35;font-weight:500;word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
#museSheet .shP2{margin:0;font-size:14px;line-height:1.45;color:#222;word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
#museSheet .shSum{margin:16px 0 0;padding:14px 0;border-top:1px solid #ececef;border-bottom:1px solid #ececef;font-size:14px;line-height:1.5;color:#777;word-break:break-word;white-space:pre-wrap}
#museSheet .shMeta{margin:10px 0 0;font-size:12.5px;color:#a8a8ae}
:is(#museSheet,#museLogWin) .sec{margin:30px 0 4px;font-family:${MONO};font-size:12px;line-height:1;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#111}
#museSheet .dlLog{display:inline-block;margin:14px 0 0;padding:7px 16px;border:1px solid #d9d9de;border-radius:18px;font-size:13px;font-weight:600;color:#1a6fd6;cursor:pointer;user-select:none}
#museSheet .dlLog:active{opacity:.6}
:is(#museSheet,#museLogWin) .more{margin:16px 0 0;font-size:12.5px;line-height:1.4;color:#1a6fd6;cursor:pointer;user-select:none}
:is(#museSheet,#museLogWin) .ev{display:flex;gap:12px;padding:10px 0;position:relative}
:is(#museSheet,#museLogWin) .ev::before{content:"";position:absolute;left:9.5px;top:34px;bottom:-8px;border-left:1.5px dotted #dcdce0}
:is(#museSheet,#museLogWin) .ev:last-child::before,:is(#museSheet,#museLogWin) .ev:has(+ :not(.ev))::before{display:none}
:is(#museSheet,#museLogWin) .evI{flex:none;width:20px;height:20px;display:grid;place-items:center;margin-top:0}
:is(#museSheet,#museLogWin) .evI svg{width:19px;height:19px}
:is(#museSheet,#museLogWin) .evI.ok{color:#2fa75a}:is(#museSheet,#museLogWin) .evI.bad{color:#e5393b}:is(#museSheet,#museLogWin) .evI.todo{color:#c4c4ca}:is(#museSheet,#museLogWin) .evI.wait{color:#d4a017}
:is(#museSheet,#museLogWin) .evI.run i{width:15px;height:15px;border-radius:50%;border:2px solid #dedee3;border-top-color:#555;animation:mpSpin 1s linear infinite;display:block}
:is(#museSheet,#museLogWin) .evT{min-width:0;flex:1}
:is(#museSheet,#museLogWin) .evTi{font-size:13px;line-height:1.45;color:#3a3a3a;word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
:is(#museSheet,#museLogWin) .evSu{margin-top:2px;font-size:12.5px;line-height:1.45;color:#8a8a90;word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
:is(#museSheet,#museLogWin) .evSu.one{display:block;white-space:nowrap;text-overflow:ellipsis}
:is(#museSheet,#museLogWin) .evSu.bad{color:#c0392b}
:is(#museSheet,#museLogWin) .lg{display:flex;gap:10px;padding:5px 0;font-size:12.5px;line-height:1.45;color:#777}
:is(#museSheet,#museLogWin) .lg time{flex:none;color:#b0b0b8;font-variant-numeric:tabular-nums}
#museSheet .att{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
#museSheet .att a{display:inline-block;padding:8px 13px;border-radius:12px;background:#f3f3f5;color:#222;font-size:13px;text-decoration:none;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#museSheet .shAct{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
#museSheet .shAct button{flex:1 1 auto;min-width:96px;height:42px;border-radius:21px;border:1px solid #e2e2e6;background:#fff;font:inherit;font-size:14px;font-weight:600;color:#222;cursor:pointer}
#museSheet .shAct button.pri{background:#111;border-color:#111;color:#fff}
#museSheet .shAct button.del{color:#c0392b}
@media (prefers-color-scheme:dark){
#taskPage{background:#141416;color:#eee}
#museProf .mpSw .mpRow{background:#141416}
#museProf .mpSu{color:#9a9aa2}#museProf .mpSec svg{color:#aaa}#museProf .mpRow:active{background:rgba(255,255,255,.06)}
#museProf .mpIc.run::after{border-color:#3a3a40;border-top-color:#bbb}
#museSheet .shP{background:#1d1d20;color:#eee}#museSheet .shT b{color:#b4b4bc}#museSheet .shP2,:is(#museSheet,#museLogWin) .sec{color:#eee}:is(#museSheet,#museLogWin) .evTi{color:#d8d8dc}#museSheet .shSum,:is(#museSheet,#museLogWin) .evSu,:is(#museSheet,#museLogWin) .lg{color:#a6a6ae}
#museSheet .shSum{border-color:#2c2c30}#museSheet .att a{background:#2a2a2e;color:#eee}#museSheet .shAct button{background:#26262a;border-color:#34343a;color:#eee}
:is(#museSheet,#museLogWin) .evI.run i{border-color:#3a3a40;border-top-color:#bbb}:is(#museSheet,#museLogWin) .ev::before{border-color:#3a3a40}:is(#museSheet,#museLogWin) .more{color:#6aa8f5}
}`;
  document.head.appendChild(css);

  // ---------- 接口 ----------
  async function api(path, body) {
    const r = await fetch('/api/tasks/' + path, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    let d = {}; try { d = await r.json(); } catch (_) { /* 非 JSON：按状态码报错 */ }
    if (!r.ok) throw Object.assign(new Error(d.error || '请求失败：HTTP ' + r.status), { status: r.status });
    return d;
  }

  // ---------- 头像页 ----------
  const IC_LIST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="3.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="3.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="3.2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="3.2"/></svg>';
  const CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>';
  // 页面骨架：#taskPage 挂进左上角抽屉的 #sdTasksBox，第一次打开抽屉时才创建
  let root = null;
  const BODY = '<div class="mpScroll"><div id="mpList"></div></div>';
  function mount() {
    if (root) return root;
    root = document.createElement('section');
    root.id = 'taskPage'; root.hidden = true; root.setAttribute('aria-label', '任务');
    root.innerHTML = '<div id="museProf" style="display:flex;flex-direction:column;flex:1 1 0;min-height:0">' + BODY + '</div>';
    const box = $('sdTasksBox');
    if (box) box.appendChild(root); else document.body.insertBefore(root, document.querySelector('footer'));
    root.addEventListener('click', onClick);
    wireSwipe(root.querySelector('#mpList'));
    return root;
  }

  function groupOf(t, today) {
    const k = dayKey(t.updatedAt || t.createdAt);
    return k === today ? '今天' : k === dayKey(Date.now() - 864e5) ? '昨天' : '更早';
  }
  function row(t) {
    const st = t.status, cls = ACTIVE.includes(st) ? 'run' : st === 'failed' ? 'bad' : st === 'confirm' ? 'wait' : st === 'paused' ? 'off' : '';
    let sub = clip(t.memo || t.goal, 40);
    if (ACTIVE.includes(st)) sub = (t.total ? '第 ' + Math.min(t.done + 1, t.total) + '/' + t.total + ' 步 · ' : '') + (sub || '正在做');
    else if (st === 'confirm') sub = '等你确认 · ' + (sub || '');
    else if (st === 'paused') sub = '已暂停 · ' + (sub || '');
    return '<div class="mpSw' + (S.swipe === t.id ? ' open' : '') + '" data-sw="' + esc(t.id) + '"><button type="button" class="mpDel" data-del="' + esc(t.id) + '" aria-label="删除任务">删除</button>'
      + '<div class="mpRow" data-id="' + esc(t.id) + '"><div class="mpIc ' + cls + '">' + IC_LIST + '</div><div class="mpTx"><div class="mpTi">' + esc(t.title) + '</div>'
      + (sub ? '<div class="mpSu">' + esc(sub) + '</div>' : '') + '<div class="mpTm">' + esc(hhmm(t.updatedAt || t.createdAt)) + '</div></div></div></div>';
  }
  function section(name, list, extraCls) {
    if (!list.length) return '';
    const fold = !!S.fold[name];
    return '<div class="mpSec ' + (extraCls || '') + (fold ? ' fold' : '') + '" data-fold="' + esc(name) + '"><span>' + esc(name) + '</span>' + CHEV + '</div><div class="mpBody' + (fold ? ' fold' : '') + '">' + list.map(row).join('') + '</div>';
  }
  function paint() {
    const box = $('mpList'); if (!box || S.dragging) return;   // 手指正在滑的时候不重绘，免得把正在拖的那一行换掉
    const today = dayKey(Date.now()), sched = S.tasks.filter((t) => t.schedule && t.status !== 'failed');
    const rest = S.tasks.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const g = { '今天': [], '昨天': [], '更早': [] };
    for (const t of rest) g[groupOf(t, today)].push(t);
    let html = '';
    if (sched.length) html += '<div class="mpSec' + (S.fold['预定'] ? ' fold' : '') + '" data-fold="预定"><span>' + sched.length + '项预定任务</span>' + CHEV + '</div><div class="mpBody' + (S.fold['预定'] ? ' fold' : '') + '">'
      + sched.map((t) => row(Object.assign({}, t, { memo: (SCH[t.schedule] || '定时') + (t.nextRunAt ? ' · 下次 ' + new Date(t.nextRunAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '') }))).join('') + '</div>';
    html += section('今天', g['今天'], 'sub') + section('昨天', g['昨天'], 'sub') + section('更早', g['更早'], 'sub');
    if (!S.tasks.length) html = S.loaded ? '<div class="mpEmpty">还没有任务记录。<br>在对话里让我做点什么，做的过程会记在这里。</div>' : '<div class="mpEmpty">加载中…</div>';
    if (box.innerHTML !== html) box.innerHTML = html;
  }
  function onClick(e) {
    const d = e.target.closest('.mpDel'); if (d) { e.stopPropagation(); removeTask(d.getAttribute('data-del')); return; }
    if (S.skipClick) { S.skipClick = false; return; }   // 刚滑完松手带出来的那次点击：忽略
    if (S.swipe) { closeSwipe(); return; }              // 有一行露着「删除」：点任何地方先把它收回去，不打开详情
    const f = e.target.closest('.mpSec'); if (f) { const k = f.getAttribute('data-fold'); S.fold[k] = !S.fold[k]; paint(); return; }
    const r = e.target.closest('.mpRow'); if (r) openDetail(r.getAttribute('data-id'));
  }
  function closeSwipe() {
    S.swipe = '';
    const box = $('mpList'); if (box) box.querySelectorAll('.mpSw.open').forEach((el) => el.classList.remove('open'));
  }
  /** 删任务（执行中的也能删：服务器会先让它停下再删）。先把这一行收掉，再通知服务器；删失败了再把它找回来 */
  async function removeTask(id) {
    if (!id) return;
    S.gone.add(id); S.swipe = '';
    S.tasks = S.tasks.filter((t) => t.id !== id);
    if (S.detail === id) closeSheet(true);   // 正在看这个任务的详情：一起关掉
    const el = $('mpList') && $('mpList').querySelector('.mpSw[data-sw="' + id + '"]');
    if (el) { el.classList.remove('open'); el.classList.add('gone'); setTimeout(paint, 230); } else paint();
    try { await api('action', { ids: [id], action: 'delete' }); }
    catch (e) { say(e.status === 401 ? '请先登录，再使用任务' : '删除没成功：' + e.message); }
    finally { S.gone.delete(id); }
    await refresh();
    try { if (window.MuseUI && window.MuseUI.poll) window.MuseUI.poll(); } catch (_) { /* 对话页的进度条下次轮询也会同步 */ }   // 对话顶部的任务条马上同步
  }
  // 左滑：横向拖动超过 8px 才算滑（竖着滚动不受影响）；拖过 40px 松手就停在露出「删除」的位置，否则弹回
  function wireSwipe(box) {
    let sw = null, row = null, x0 = 0, y0 = 0, base = 0, mode = '', pid = 0;
    const OPEN = 92;
    box.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || e.target.closest('.mpDel')) return;
      sw = e.target.closest('.mpSw'); if (!sw) return;
      row = sw.querySelector('.mpRow'); x0 = e.clientX; y0 = e.clientY; mode = ''; pid = e.pointerId;
      base = sw.classList.contains('open') ? -OPEN : 0;
      if (S.swipe && S.swipe !== sw.getAttribute('data-sw')) closeSwipe();   // 滑另一行时，上一行先收回
    });
    box.addEventListener('pointermove', (e) => {
      if (!sw || e.pointerId !== pid) return;
      const dx = e.clientX - x0, dy = e.clientY - y0;
      if (!mode) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.2) { mode = 'x'; S.dragging = true; sw.classList.add('drag'); try { box.setPointerCapture(pid); } catch (_) { /* 拿不到指针捕获也能滑 */ } }
        else { mode = 'y'; sw = null; return; }
      }
      const x = Math.max(-OPEN - 24, Math.min(0, base + dx));
      row.style.transform = 'translateX(' + (x > -OPEN ? x : -OPEN + (x + OPEN) * 0.3) + 'px)';
    });
    const end = (e) => {
      if (!sw || e.pointerId !== pid) return;
      const was = mode === 'x', el = sw, r = row; sw = null; row = null; mode = '';
      if (!was) return;
      el.classList.remove('drag'); S.dragging = false; S.skipClick = true; setTimeout(() => { S.skipClick = false; }, 350);
      const m = /translateX\((-?[\d.]+)px\)/.exec(r.style.transform || ''), x = m ? Number(m[1]) : 0;
      r.style.transform = '';
      if (x < -OPEN / 2) { el.classList.add('open'); S.swipe = el.getAttribute('data-sw'); } else { el.classList.remove('open'); S.swipe = ''; }
    };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
  }
  async function refresh() {
    try { S.tasks = ((await api('list')).tasks || []).filter((t) => !S.gone.has(t.id)); S.loaded = true; }
    catch (e) { if (e.status === 401) { S.tasks = []; S.loaded = true; leave(); say('请先登录，再使用任务'); return; } if (!S.loaded) { S.loaded = true; say(e.message); } }
    paint();
  }
  function loop() { clearTimeout(S.timer); if (!S.open) return; S.timer = setTimeout(async () => { if (!document.hidden && !S.detail && !S.dragging) await refresh(); loop(); }, 3000); }
  function open() {
    if (typeof me !== 'undefined' && !me) { say('请先登录，再使用任务'); if (typeof openAcctModal === 'function') openAcctModal(); return; }
    mount();
    if (S.open) { refresh(); return; }
    S.open = true; root.hidden = false;
    paint(); refresh(); loop();
  }
  function close() {
    if (!S.open) return;
    closeSheet(true); S.open = false; clearTimeout(S.timer);
    if (root) root.hidden = true;
  }
  /** 别处要回到对话页时调用（退出登录等）：收起任务列表并关抽屉 */
  function leave() { close(); try { if (window.sideDrawer) window.sideDrawer.close(); } catch (_) { /* 抽屉没建好就算了 */ } if (window.setTab) window.setTab('chat'); }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('museSheet')) closeSheet(); });
  window.addEventListener('resize', () => { const el = $('museSheet'); if (el && el.firstChild) { fit(el); setY(el.firstChild, yFor(SH.st), true); } });

  // ---------- 详情（从下面升起） ----------
  const OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const NO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  const TODO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="7.5"/></svg>';
  const PAUSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M9 7v10M15 7v10"/></svg>';
  function stepIcon(s) {
    if (s.status === 'done') return '<span class="evI ok">' + OK + '</span>';
    if (s.status === 'running') return '<span class="evI run"><i></i></span>';
    if (s.status === 'wait' || s.status === 'confirm') return '<span class="evI wait">' + PAUSE + '</span>';
    if (s.status === 'failed') return '<span class="evI bad">' + NO + '</span>';
    return '<span class="evI todo">' + TODO + '</span>';
  }
  // 用户可见日志只显示实际操作、结果、文件差异和验收状态；不展示模型思考、规划文本或原始命令 JSON。
  const TOOL = { web_search: '搜索网页', browser: '浏览器操作', generate_html_page: '生成网页', edit_html_page: '编辑网页', generate_image: '生成图片', generate_video: '生成视频', generate_view: '生成视图', run_code: '运行代码', read_attachment: '读取附件', file_library_read: '读取文件', file_library_list: '查看文件库', file_library_send: '发送文件', file_library_delete: '删除文件', server_ops: '服务器操作', send_images: '发送图片', send_download_link: '发送下载链接', download_to_library: '下载文件', download_binance_klines: '下载 K 线', quick_backtest: '快速回测', analyze_url: '分析链接', write: '写入文件', final_answer: '整理结果', set_avatar: '设置头像', forge_tool: '制作工具', repair_tool: '修复工具', media_special: '处理媒体' };
  function parseArgs(args) {
    if (args && typeof args === 'object') return args;
    if (typeof args === 'string') { try { const v = JSON.parse(args); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; } }
    return {};
  }
  function commandFromArgs(args) {
    const a = parseArgs(args);
    return String(a.command || a.cmd || (a.args && (a.args.cmd || a.args.command)) || '').trim();
  }
  function commandLabel(command) {
    const c = String(command || '').trim().toLowerCase();
    if (!c) return '执行项目命令';
    if (/\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\b(pytest|vitest|jest|mocha)\b|\b(go\s+test|cargo\s+test)\b/.test(c)) return '运行项目测试';
    if (/\b(npm|pnpm|yarn|bun)\s+run\s+(build|compile|typecheck)\b|\b(vite\s+build|tsc\b|webpack\b|cargo\s+build|go\s+build)\b/.test(c)) return '构建或编译项目';
    if (/\b(npm|pnpm|yarn|bun)\s+(ci|install|add)\b|\b(pip|uv)\s+install\b/.test(c)) return '准备项目依赖';
    if (/\b(rm|rmdir|unlink|mv|cp|mkdir|touch|tee)\b|\b(find\s+.+-delete)\b|\b(os\.(remove|unlink)|shutil\.(move|rmtree))\b/.test(c)) return '更新项目文件';
    // ps aux | grep ... is a process inspection, not a repository search.
    if (/\b(ps\s+aux|pgrep|systemctl|service\s+|pm2\s+(list|status|restart|reload)|docker\s+(ps|stats|inspect))\b/.test(c)) return '检查服务进程';
    if (/\b(ss|netstat|lsof)\b/.test(c)) return '检查监听端口';
    if (/\b(rg|grep|git\s+grep)\b/.test(c)) return '搜索项目代码';
    if (/\bgit\s+(status|diff|log|show|branch)\b/.test(c)) return '检查版本变更';
    if (/\b(ls|find|tree|pwd|stat|du|df)\b/.test(c)) return '查看项目文件';
    if (/\b(cat|head|tail|sed|less|more)\b/.test(c)) return '读取项目文件';
    if (/^cd\s|&&\s*cd\s/.test(c)) return '切换项目目录';
    if (/\b(curl|wget)\b/.test(c)) return '检查网络资源';
    return '执行项目命令';
  }
  function argText(args, tool) {
    const a = parseArgs(args);
    if (tool === 'server_ops') return commandLabel(commandFromArgs(a));
    for (const k of ['path', 'file', 'filename', 'name', 'query', 'q', 'title', 'url', 'selector']) {
      if (typeof a[k] === 'string' && a[k].trim()) return clip(a[k], 52);
    }
    const f = Array.isArray(a.actions) ? a.actions[0] : null;
    if (f && typeof f === 'object') { const v = f.url || f.selector || f.type; if (v) return clip(String(v), 52); }
    return '';
  }
  // 工具返回优先取结构化摘要，绝不把原始参数或模型内部内容放进折叠日志。
  function outText(o) {
    if (o == null || o === '') return '';
    const raw = String(o).trim();
    if (!raw) return '';
    if (/^[{[]/.test(raw)) {
      try {
        const v = JSON.parse(raw);
        if (v && typeof v === 'object') {
          const err = v.error || v.message || v.summary || v.result || v.text;
          if (typeof err === 'string' && err.trim()) return clip(err, 100);
          if (typeof v.page_state === 'string') {
            const pageUrl = v.page_state.match(/\bURL\s*:\s*(https?:\/\/[^\s"'<>]+)/i);
            return pageUrl ? '页面 ' + clip(pageUrl[1], 90) : '页面状态已读取';
          }
          if (v.success === true || v.ok === true || v.completed === true) return '操作已完成';
          if (v.success === false || v.ok === false) return '操作未成功';
          if (v.status) return clip(String(v.status), 100);
          return '已收到结构化结果';
        }
      } catch (_) {
        // 被截断的 JSON 仍可能包含页面地址；仅提取白名单字段，绝不把残缺原文显示出来。
        const pageUrl = raw.match(/URL\s*:\s*(https?:\/\/[^\s"'<>\\]+)/i);
        if (/page_state/i.test(raw)) return pageUrl ? '页面 ' + clip(pageUrl[1], 90) : '页面状态已读取';
        return '已收到结构化结果';
      }
    }
    const ok = /^\{?\s*(?:"ok"\s*:\s*)?(true|false)\s*,\s*"/i.exec(raw);
    if (ok) return ok[1].toLowerCase() === 'true' ? '操作已完成' : '操作未成功';
    return clip(raw.replace(/\\n/g, ' ').replace(/\\"/g, '"'), 100);
  }
  function logText(a) {
    const L = a.log || {}, out = [];
    if (a.kind === 'openhands') {
      const ev = a.event || {}, kind = String(ev.kind || a.eventKind || 'Event'), tool = String(ev.tool_name || a.toolName || '');
      out.push('官方事件：' + kind + (tool ? ' · ' + tool : ''));
      if (a.out) out.push('摘要：' + String(a.out));
      const obj = kind === 'ActionEvent' ? ev.action : kind === 'ObservationEvent' ? ev.observation : null;
      if (obj && typeof obj === 'object') {
        const detail = obj.command || obj.path || obj.query || obj.exit_code != null && ('exit code: ' + obj.exit_code) || obj.content || obj.output;
        if (detail) out.push('详情：' + (typeof detail === 'string' ? detail : JSON.stringify(detail)));
      }
      return out.join('\n\n') || 'OpenHands 事件';
    }
    if (a.kind === 'agent') {
      if (a.summary) out.push('调查结果：' + a.summary);
      if (a.durationMs) out.push('耗时：' + (a.durationMs / 1000).toFixed(1) + ' 秒');
      return out.join('\n') || '子智能体已启动';
    }
    if (a.kind === 'verification') {
      out.push('验收状态：' + verificationLabel(a.status));
      if (a.summary) out.push(a.summary);
      return out.join('\n\n');
    }
    if (a.kind === 'review') return a.summary || '复核发现问题，正在修复';
    if (a.kind === 'summary') {
      out.push('任务状态：' + taskStatusLabel(a.status));
      if (a.verification) out.push('验证：' + verificationLabel(a.verification));
      if (Array.isArray(a.changedFiles) && a.changedFiles.length) out.push('变更文件：\n' + a.changedFiles.slice(0, 30).join('\n'));
      if (a.durationMs) out.push('总耗时：' + (a.durationMs / 1000).toFixed(1) + ' 秒');
      return out.join('\n\n');
    }
    if (a.durationMs) out.push('耗时：' + (a.durationMs >= 1000 ? (a.durationMs / 1000).toFixed(1) + ' 秒' : a.durationMs + ' 毫秒'));
    if (L.result || a.out) out.push('结果：' + outText(L.result || a.out));
    const files = a.diff && Array.isArray(a.diff.files) ? a.diff.files : [];
    if (files.length) {
      out.push('文件变更：');
      for (const f of files.slice(0, 20)) {
        out.push((f.status === 'added' ? '新增' : f.status === 'deleted' ? '删除' : '修改') + ' · ' + f.path);
        if (f.diff) out.push(f.diff);
      }
      if (a.diff.totalFiles > files.length || a.diff.truncated) out.push('还有 ' + Math.max(0, a.diff.totalFiles - files.length) + ' 个文件变更未展开');
    }
    return out.join('\n\n') || (a.ok === false ? '执行失败' : '这一步尚无结果');
  }
  function verificationLabel(status) {
    return ({ passed: '通过', failed: '未通过', unverified: '未完全验证', skipped: '跳过', not_required: '无需验证', unknown: '未知' })[String(status || '').toLowerCase()] || String(status || '未知');
  }
  function taskStatusLabel(status) {
    return ({ completed: '已完成', stopped: '已暂停', failed: '失败', running: '执行中' })[String(status || '').toLowerCase()] || String(status || '未知');
  }
  function isCodeTaskForLog(d) {
    const steps = Array.isArray(d && d.steps) ? d.steps : [];
    if (steps.some((s) => (s.actions || []).some((a) => a && a.kind === 'openhands'))) return true;
    return /(编程|代码|源码|源代码|编写程序|写程序|重构|修复代码|修复 bug|修 bug|单元测试|脚本|编译|构建项目|代码审查|coding agent|code agent|\.\w{1,5}\b)/i.test(String((d && d.prompt) || '') + ' ' + String((d && d.title) || ''));
  }
  const evHtml = (ic, title, sub, cls, key, log) => '<div class="ev"' + (key ? ' data-act="log:' + key + '" style="cursor:pointer"' : '') + '>' + ic + '<div class="evT"><div class="evTi">' + esc(title) + '</div>' + (sub ? '<div class="evSu' + (cls ? ' ' + cls : '') + '">' + esc(sub) + '</div>' : '') + (log ? '<pre style="margin:8px 0 0;padding:10px;max-height:46vh;overflow:auto;border-radius:12px;background:rgba(127,140,170,.12);font:12px/1.55 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all">' + esc(log) + '</pre>' : '') + '</div></div>';
  const SHOW = 10;   // 默认只露出最近 10 条真实动作，更早的收起
  /** 代码任务不展示内部计划；执行记录按实际工具调用、子智能体和验收事件分类。 */
  function flow(d) {
    const steps = d.steps || [], busy = ACTIVE.includes(d.status), codeTask = isCodeTaskForLog(d);
    if (!steps.length) return (codeTask ? '<div class="sec">执行记录</div>' : '<div class="sec">MAIN</div>') + evHtml(stepIcon({ status: busy ? 'running' : 'todo' }), busy ? '正在执行' : '暂无执行记录', '');
    let html = '';
    if (!codeTask) {
      html += '<div class="sec">MAIN</div>' + steps.map((s) => {
        const sub = s.status === 'done' ? clip(s.result, 140) : s.status === 'todo' ? '' : s.attempts > 1 ? '第 ' + s.attempts + ' 次尝试' : '';
        return evHtml(stepIcon(s), s.title + (s.external ? ' · 对外操作' : ''), sub);
      }).join('');
    }
    const items = [];
    for (const s of steps) {
      const acts = (s.actions || []).filter((a) => a && a.kind !== 'model' && (a.tool || ['agent', 'verification', 'review', 'summary'].includes(a.kind)));
      acts.forEach((a, i) => {
        const last = i === acts.length - 1, pending = a.ok === undefined && a.kind !== 'agent' && a.kind !== 'verification' && s.status === 'running' && last;
        const failed = a.ok === false || a.status === 'failed' || a.status === 'needs_fix' || (a.kind === 'verification' && a.status === 'failed');
        const waiting = a.kind === 'verification' && !['passed', 'not_required', 'skipped'].includes(String(a.status || '').toLowerCase());
        const ic = stepIcon({ status: failed ? 'failed' : pending ? 'running' : waiting ? 'wait' : 'done' });
        const target = a.tool ? argText(a.args, a.tool) : '';
        let title = '';
        if (a.kind === 'openhands') {
          const ev = a.event || {}, kind = String(ev.kind || a.eventKind || 'Event');
          const type = kind === 'ActionEvent' ? 'Action' : kind === 'ObservationEvent' ? 'Observation' : kind === 'MessageEvent' ? 'Message' : kind === 'ConversationStateUpdateEvent' ? 'State' : kind.replace(/Event$/, '');
          const tool = String(ev.tool_name || a.toolName || '');
          title = 'OpenHands · ' + type + (tool ? ' · ' + tool : '');
        }
        else if (a.kind === 'agent') title = '子智能体 · ' + (a.agentName || '只读调查员') + (a.status === 'running' ? ' · 调查中' : ' · ' + (a.status === 'completed' ? '完成' : a.status === 'stopped' ? '已停止' : '结束'));
        else if (a.kind === 'verification') title = '验收检查 · ' + verificationLabel(a.status);
        else if (a.kind === 'review') title = '复核发现问题 · 正在修复';
        else if (a.kind === 'summary') title = '任务汇总 · ' + taskStatusLabel(a.status);
        else title = (a.agent ? '子智能体操作 · ' : '') + (TOOL[a.tool] || a.tool || '执行操作') + (target ? ' · ' + target : '');
        const out = a.kind === 'verification' ? verificationLabel(a.status) : a.kind === 'summary' ? taskStatusLabel(a.status) : outText(a.out);
        const sub0 = failed ? (out ? '失败：' + out : '执行失败') : pending ? (d.progress || '执行中…') : out;
        const sub = a.durationMs && a.ok !== undefined ? (sub0 ? sub0 + ' · ' : '') + (a.durationMs >= 1000 ? (a.durationMs / 1000).toFixed(1) + ' 秒' : a.durationMs + ' 毫秒') : sub0;
        const key = d.id + ':' + s.idx + ':' + i;
        items.push({ sec: s.idx + 1, html: evHtml(ic, title, sub, failed ? 'one bad' : waiting ? 'one wait' : 'one', key, S.flag['log:' + key] ? logText(a) : '') });
      });
    }
    const ex = !!S.flag['more' + d.id], hide = !ex && items.length > SHOW ? items.length - SHOW : 0;
    if (hide) html += '<div class="more" data-act="more">显示之前的 ' + hide + ' 条记录</div>';
    else if (ex && items.length > SHOW) html += '<div class="more" data-act="more">收起较早记录</div>';
    let cur = 0;
    for (const it of items.slice(hide)) { if (it.sec !== cur) { cur = it.sec; html += '<div class="sec">' + (codeTask ? '步骤 ' + pad2(cur) + ' · 执行记录' : '步骤 ' + pad2(cur) + ' · 操作记录') + '</div>'; } html += it.html; }
    return html || (codeTask ? '<div class="sec">执行记录</div><div class="evSu">尚无实际操作记录</div>' : '');
  }
  /** 已执行多久（秒）：定时 / 续跑过的任务用服务器累计的 sec；其余用墙钟时间（含工具执行），不小于 sec。进行中的按取数时间往后走 */
  function elapsedS(d, now) {
    const at = d._at || now, busy = ACTIVE.includes(d.status), sec = Number(d.sec) || 0;
    if (d.schedule || Number(d.resumes) > 0 || !d.createdAt) return busy ? sec + (d.ticking ? Math.max(0, (now - at) / 1000) : 0) : sec;
    const end = busy ? now : (d.updatedAt || at);
    return Math.max(sec, (end - d.createdAt) / 1000);
  }
  const tokOf = (d) => (Number(d.tin) || 0) + (Number(d.tout) || 0);
  function shTHtml(d, now) {
    const t = tokOf(d), busy = ACTIVE.includes(d.status);
    return (t > 0 || busy ? '<b>' + tok(t) + '</b> tokens<i></i>' : '') + '<span class="shTd">' + esc(durS(elapsedS(d, now))) + '</span>';
  }
  function sheetHtml(d) {   // 右上角的 token / 时间每秒单独刷新，不算进整页重绘的比较
    const b = BADGE[d.status] || [d.status, 'off'], busy = ACTIVE.includes(d.status);
    const at = d.updatedAt || d.createdAt;
    const sum = clip((d.deliver && d.deliver.text) || '', 500);
    const sub = busy ? clip(d.memo, 40) : (sum ? '' : clip(d.memo, 40));   // 进行中：当前在做什么；做完：摘要就是说明，不再重复一行
    return '<div class="shG"></div><div class="shS"><div class="shH"><span class="bd ' + b[1] + '">' + esc(b[0] + (d.verification === 'partial' ? '（做了一部分）' : '')) + '</span><span class="shT"></span></div>'
      + '<h2>' + esc(d.title) + '</h2>' + (sub ? '<p class="shP2">' + esc(sub) + '</p>' : '')
      + (!busy && sum ? '<div class="shSum">' + esc(sum) + '</div>' : '')
      + '<div class="dlLog" role="button" data-act="export">下载执行日志</div>'
      + flow(d) + '</div>';
  }
  // 抽屉停靠位置：half = 露出可用高度（导航栏上方那块）的 55%（接近 Claude 的底部抽屉）/ full = 几乎占满可用高度；往下拖松手 = 关闭
  // 抽屉整体停在底部导航栏的上方，不盖住导航栏：容器 bottom = 导航栏占的高度，超出容器的部分被裁掉
  const SH = { st: 'half', y: 0, h: 0 };
  const vh = () => window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 700;
  function navH() { try { const f = document.querySelector('footer'); if (!f || !f.getBoundingClientRect) return 0; const r = f.getBoundingClientRect(); return r.height > 0 ? Math.max(0, Math.round(vh() - r.top)) : 0; } catch (_) { return 0; } }
  function fit(el) { const b = navH(); try { el.style.setProperty('--shBot', b + 'px'); } catch (_) { /* 取不到导航栏高度就当 0 */ } SH.h = Math.max(300, vh() - b); }
  const panelH = () => Math.max(260, Math.round((SH.h || vh()) - 14));
  const yFor = (st) => (st === 'full' ? 0 : Math.max(0, panelH() - Math.round((SH.h || vh()) * 0.55)));
  function setY(p, y, anim) { p.classList.toggle('drag', !anim); p.style.transform = 'translateY(' + Math.round(y) + 'px)'; SH.y = y; }
  function dock(el, st) { SH.st = st; el.classList.toggle('full', st === 'full'); setY(el.firstChild, yFor(st), true); }
  function closeSheet(now) {
    clearTimeout(S.dTimer); clearInterval(S.tick); S.detail = null;
    const el = $('museSheet'); if (!el) return;
    if (now) { el.remove(); return; }
    el.classList.remove('in'); setY(el.firstChild, panelH() + 20, true); setTimeout(() => el.remove(), 300);
  }
  function wireDrag(el) {
    const p = el.firstChild; let y0 = 0, base = 0, t0 = 0, lastY = 0, lastT = 0, vy = 0, mode = '', sc0 = 0;
    const sc = () => p.querySelector('.shS');
    p.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      y0 = lastY = e.touches[0].clientY; t0 = lastT = Date.now(); base = SH.y; vy = 0; mode = ''; sc0 = sc() ? sc().scrollTop : 0;
    }, { passive: true });
    p.addEventListener('touchmove', (e) => {
      const y = e.touches[0].clientY, dy = y - y0, now = Date.now();
      if (now > lastT) vy = (y - lastY) / (now - lastT); lastY = y; lastT = now;
      if (!mode) {
        if (Math.abs(dy) < 6) return;
        const inner = sc(), atTop = !inner || inner.scrollTop <= 0;
        // 全屏且内容还能往上滚：交给内容自己滚；其余情况（半高 / 内容在顶部往下拉）抽屉跟手
        mode = SH.st === 'full' && !(dy > 0 && atTop) ? 'scroll' : 'drag';
        if (mode === 'drag') { base = SH.y; y0 = y; return; }
      }
      if (mode !== 'drag') return;
      if (e.cancelable) e.preventDefault();
      const ny = Math.min(panelH(), Math.max(0, base + (y - y0)));
      setY(p, ny, false);
    }, { passive: false });
    const end = () => {
      if (mode !== 'drag') return; mode = '';
      const half = yFor('half'), y = SH.y, dir = y - base;   // dir > 0 = 往下拖，< 0 = 往上拖（base = 开始拖时抽屉的位置）
      if (y > half + 90 || (SH.st === 'half' && dir > 40 && vy > 0.6)) { closeSheet(); return; }   // 半高再往下拉 / 快速下甩：关闭
      if (dir < -40 || vy < -0.5) { dock(el, 'full'); return; }                                    // 往上拉 / 快速上甩：全屏
      if (dir > 40 || vy > 0.5) { dock(el, 'half'); return; }                                      // 全屏时往下拉：回到半高
      dock(el, SH.st);                                                                             // 拖得很少：弹回原来的位置
    };
    p.addEventListener('touchend', end, { passive: true });
    p.addEventListener('touchcancel', end, { passive: true });
  }
  function drawSheet(d, keepScroll) {
    if (!d._at) d._at = Date.now();
    S.cur = d;
    let el = $('museSheet');
    if (!el) {
      el = document.createElement('div'); el.id = 'museSheet';
      el.innerHTML = '<div class="shP" role="dialog" aria-modal="true"></div>';
      el.addEventListener('click', (e) => { if (e.target === el) { closeSheet(); return; } const b = e.target.closest('[data-act]'); if (b) doAct(b.getAttribute('data-act')); });
      wireDrag(el);
      document.body.appendChild(el); fit(el);
      setY(el.firstChild, panelH() + 20, false);
      requestAnimationFrame(() => requestAnimationFrame(() => { el.classList.add('in'); dock(el, 'half'); }));
      clearInterval(S.tick);
    }
    const sc = el.querySelector('.shS'), top = sc ? sc.scrollTop : 0, html = sheetHtml(d);
    if (el.firstChild.__h !== html) { el.firstChild.innerHTML = html; el.firstChild.__h = html; if (keepScroll) { const n = el.querySelector('.shS'); if (n) n.scrollTop = top; } }
    // 右上角：消耗 token + 已执行多久；进行中每秒走一下，token 随接口刷新（约 2 秒）
    clearInterval(S.tick);
    const paintT = () => { const n = el.querySelector('.shT'); if (n && S.cur) { const h = shTHtml(S.cur, Date.now()); if (n.__h !== h) { n.innerHTML = h; n.__h = h; } } };
    paintT();
    if (ACTIVE.includes(d.status)) S.tick = setInterval(paintT, 1000);
  }
  async function openDetail(id) {
    if (!id) return;
    S.detail = id;
    try { const d = (await api('detail?id=' + encodeURIComponent(id))).task; if (S.detail !== id) return; drawSheet(d, false); watch(id, d); }
    catch (e) { S.detail = null; say(e.message); }
  }
  function watch(id, d) {
    clearTimeout(S.dTimer);
    if (!ACTIVE.includes(d.status) && d.status !== 'confirm') return;   // 已经停了就不用再刷
    S.dTimer = setTimeout(async () => {
      if (S.detail !== id) return;
      try { const n = (await api('detail?id=' + encodeURIComponent(id))).task; if (S.detail === id) { drawSheet(n, true); watch(id, n); } } catch (_) { watch(id, d); }
    }, 1500);
  }
  function doAct(a) {   // 抽屉里已经没有按钮（再做一遍 / 暂停 / 删除都去掉了）；只留「显示之前的步骤」展开 / 收起
    const id = S.detail; if (!id) return;
    if (a && a.startsWith('log:')) { S.flag[a] = !S.flag[a]; if (S.cur) drawSheet(S.cur, true); return; }
    if (a === 'export') {   // 新标签页打开服务器附件下载：安卓谷歌浏览器同一页脚本生成的文件只让下一次，这样稳
      const x = document.createElement('a'); x.href = '/api/tasks/export?id=' + encodeURIComponent(id); x.target = '_blank'; x.rel = 'noopener';
      document.body.append(x); x.click(); x.remove(); say('正在下载执行日志…'); return;
    }
    if (a === 'more') { S.flag[a + id] = !S.flag[a + id]; if (S.cur) drawSheet(S.cur, true); }
  }

  // ---------- 顶部任务条弹窗 ----------
  // 点对话顶部的任务标题：任务正在用浏览器 → 弹出它的浏览器窗口画面；没用浏览器 → 弹出执行日志（和浏览器窗口一样大）；再点一下标题收起。
  const LW = { open: false, id: '', d: null, timer: 0, slot: 0, first: true };
  const lwCss = document.createElement('style');
  lwCss.textContent = `#museLogWin{position:fixed;z-index:37;box-sizing:border-box;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;background:#fff;color:#111;box-shadow:0 6px 22px rgba(0,0,0,.2);font-family:${SANS}}
#museLogWin .lwBar{flex:none;display:flex;align-items:center;gap:8px;height:30px;padding:0 14px;font-size:12px;color:#444;border-bottom:1px solid rgba(127,127,127,.18)}
#museLogWin .lwBar i{flex:none;width:8px;height:8px;border-radius:50%;background:#22c55e}
#museLogWin .lwBar.off i{background:#999}
#museLogWin .lwBar b{font-weight:600}
#museLogWin .lwBar span{margin-left:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8a8a90}
#museLogWin .lwBody{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:0 16px 14px;touch-action:pan-y}
#museLogWin .lwBody .sec:first-child{margin-top:12px}
body.voicemode #museLogWin,body.off-chat #museLogWin,body.tab-file #museLogWin,body.tab-console #museLogWin,body.tab-bench #museLogWin{display:none !important}
@media (prefers-color-scheme:dark){#museLogWin{background:#1d1d20;color:#eee}#museLogWin .lwBar{color:#bbb}}`;
  document.head.appendChild(lwCss);
  function lwPlace(el) {
    const r = (window.__clRect && window.__clRect()) || { l: 12, t: 70, w: (window.innerWidth || 400) - 24, h: Math.round((window.innerHeight || 800) * 0.55) };
    el.style.left = r.l + 'px'; el.style.top = r.t + 'px'; el.style.width = r.w + 'px'; el.style.height = r.h + 'px';
  }
  function lwDraw() {
    const el = $('museLogWin'); if (!el || !LW.d) return;
    const d = LW.d, busy = ACTIVE.includes(d.status), bar = el.querySelector('.lwBar'), body = el.querySelector('.lwBody');
    const st = busy ? clip(d.progress || d.memo, 40) : (BADGE[d.status] ? BADGE[d.status][0] : d.status);
    bar.className = 'lwBar' + (busy ? '' : ' off');
    bar.innerHTML = '<i></i><b>执行日志</b><span>' + esc(st) + '</span>';
    const html = flow(d);
    if (body.__h !== html) { const top = body.scrollTop; body.innerHTML = html; body.__h = html; body.scrollTop = LW.first ? body.scrollHeight : top; LW.first = false; }
  }
  async function lwLoad() {
    const id = LW.id; clearTimeout(LW.timer);
    try { const d = (await api('detail?id=' + encodeURIComponent(id))).task; if (!LW.open || LW.id !== id) return; LW.d = d; lwDraw(); }
    catch (e) { if (LW.open && LW.id === id && !LW.d) { closeTop(); say(e.message); return; } }
    if (LW.open && LW.id === id) LW.timer = setTimeout(lwLoad, 2500);
  }
  function openLog(id) {
    closeTop();
    const el = document.createElement('div'); el.id = 'museLogWin'; el.setAttribute('role', 'dialog');
    el.innerHTML = '<div class="lwBar"><i></i><b>执行日志</b><span>读取中…</span></div><div class="lwBody"></div>';
    el.querySelector('.lwBody').addEventListener('click', (e) => {   // 点一行展开看详细；「显示之前的步骤」展开 / 收起
      const b = e.target.closest && e.target.closest('[data-act]'); if (!b) return;
      const a = b.getAttribute('data-act');
      if (a && a.startsWith('log:')) S.flag[a] = !S.flag[a]; else if (a === 'more') S.flag['more' + LW.id] = !S.flag['more' + LW.id]; else return;
      el.querySelector('.lwBody').__h = ''; lwDraw();
    });
    lwPlace(el); document.body.appendChild(el);
    Object.assign(LW, { open: true, id, d: null, first: true }); lwLoad();
  }
  function closeTop(keepLive) {
    const was = LW.open || !!LW.slot;
    LW.open = false; LW.d = null; clearTimeout(LW.timer);
    const el = $('museLogWin'); if (el) el.remove();
    if (!keepLive && LW.slot && window.__hideLiveWin) { try { window.__hideLiveWin(LW.slot); } catch (_) { /* 窗口已经没了 */ } }
    if (!keepLive) LW.slot = 0;   // keepLive：任务 done/failed 后保留 live 画面，服务端窗口还在就继续显示
    return was;
  }
  /** t = 顶部任务条上正显示的那个任务（来自 /api/tasks/feed：id、live = 它正在用的浏览器窗口） */
  function toggleTop(t) {
    if (!t || !t.id) return false;
    if (LW.open) { closeTop(); return true; }   // 日志窗口开着：再点收起
    const lv = t.live;
    if (lv && lv.sid && window.__showLiveWin) {   // 任务在用浏览器：点一下弹出它的窗口，再点收起
      if (window.__liveShown && window.__liveShown(lv.slot)) { window.__hideLiveWin(lv.slot); LW.slot = 0; return true; }
      if (window.__showLiveWin(lv)) { LW.slot = Number(lv.slot) || 1; return true; }
    }
    openLog(t.id);   // 没用浏览器（或窗口弹不出来）：显示执行日志
    return true;
  }

  // ---------- 入口：首页头像点击打开抽屉（抽屉里就是任务列表） ----------
  const goTab = () => { if (window.sideDrawer) window.sideDrawer.open(); else open(); };
  function wire() {
    const hero = document.querySelector('.hero img');
    if (hero && !hero.__mt) { hero.__mt = 1; hero.style.cursor = 'pointer'; hero.addEventListener('click', goTab); }
  }
  wire();
  window.addEventListener('load', wire);
  window.TaskUI = { open, close, leave };
  window.MuseTasks = { open, close, refresh, toggleTop, closeTop };
})();
