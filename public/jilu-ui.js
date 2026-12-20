/* 记录：右侧「记录」按钮 + 对话云端同步（浏览器里运行）。
 * 登录后每次发完消息自动存到账号下（syncConversationToServer，由 index.html 的发送流程调用）；
 * 记录弹窗：搜索、按日期分组、切回旧对话（loadConversation）、删除。接口：/api/conversations/*。
 * 依赖：rail-ui.js（openRailModal / curConvId / curConvTitle）、zhanghao-ui.js（openAcctModal）。 */

// ---- 对话记录：登录后每次发完消息，自动把当前对话存一份到账号下 ----
function convTitle() {
  const first = history.find((m) => m.role === 'user' && (m.show || m.content));
  const t = first ? (first.show || first.content) : '新对话';
  // 临时标题（AI 总结出来之前用）：去掉「任务：」这类开头，取第一句，不把半截括号 / 文件名带进标题
  let x = String(t).replace(/^\s*(任务|需求|请|帮我)\s*[:：，,]?\s*/, '').split(/[\n。！？!?；;]/)[0].replace(/[（(][^）)]*$/, '').replace(/[，,：:、\s]+$/, '').replace(/\s+/g, ' ');
  x = Array.from(x).slice(0, 16).join('').replace(/[（(][^）)]*$/, '').trim();
  return x || String(t).replace(/\s+/g, ' ').slice(0, 16) || '新对话';
}
// 同步原则：同一时刻只发一个保存请求（排队单飞）。以前每次发完都各发各的，两个请求先后顺序错乱时，
// 旧的（消息少的）会把新的覆盖掉；第一次保存时还会同时建出两个对话。现在：正在保存时只记一个「还要再存一次」，
// 当前这次结束后用最新的 history 再存。失败会重试，仍失败就提示一次并 20 秒后再试，不再静默丢掉。
let convEpoch = 0;                 // 每次切换 / 新建 / 删除当前对话就 +1：保存请求回来时如果已经换了对话，不能把旧对话的 id 记到新对话上
let syncRunning = false, syncDirty = false, syncPromise = Promise.resolve(), syncFailNoted = false, syncRetryTimer = null;
let curConvUpdatedAt = null;   // 服务器上这个对话的版本号（上次读到 / 保存成功时拿到的）：保存时带上，别处更新过就拒绝覆盖
let curMainEpoch = 0;          // 主聊天清空标记（服务器 profile.mainEpoch）：保存时带上，旧于它的保存会被服务器拒绝，防本地缓存写回已清空的记录
let syncConflict = false;      // 发现别的标签页 / 设备已经存了更新的版本：暂停自动保存，直到重新打开这个对话或刷新页面
let syncConflictNoted = false;
let lastSyncedSig = '';        // 上次保存成功时的内容签名：没变化就不发请求（切后台 / 关页面时不再无条件覆盖服务器）
async function syncOnce() {
  const epoch = convEpoch;
  if (syncConflict) return false;
  const list = history.slice(-300);   // 主聊天一条到底，同步最近 300 条（和服务器 MAX_CONV_MESSAGES 对齐）
  const keep = recentFileMsgs(list);
  const body = { id: curConvId || 'main', title: '主聊天', custom: ui.custom, messages: list.map((m) => slim(m, keep.has(m))), baseUpdatedAt: curConvId ? curConvUpdatedAt : null, epoch: curMainEpoch };
  const sig = epoch + '|' + JSON.stringify([body.title, body.custom, body.messages]);
  if (sig === lastSyncedSig) return true;
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch('/api/conversations/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (r.status === 409) {   // 别处有更新：不覆盖，停下来，不再自动重试
        syncConflict = true;
        if (!syncConflictNoted) { syncConflictNoted = true; try { toast(d.error || '这个对话在别处有更新，已暂停自动保存，刷新页面后继续', 6000); } catch (_) {} }
        return false;
      }
      if (r.ok && d.id) {
        if (epoch === convEpoch) {
          curConvId = d.id;
          if (d.updatedAt) curConvUpdatedAt = d.updatedAt;
          // 服务器可能已经用 AI 总结出更贴切的标题（只会生成一次），顶部标题跟着换
          if (d.title) { curConvTitle = d.title; updatePageTitle(); }
        }
        lastSyncedSig = sig;
        syncFailNoted = false;
        return true;
      }
      lastErr = d.error || ('HTTP ' + r.status);
      if (r.status === 401 || r.status === 413) break;   // 没登录 / 内容太大：重试没用
    } catch (e) { lastErr = (e && e.message) || '网络错误'; }
    await new Promise((res) => setTimeout(res, attempt === 0 ? 1500 : 4000));
  }
  if (!syncFailNoted) { syncFailNoted = true; try { toast('聊天记录没能保存到云端：' + String(lastErr).slice(0, 60) + '（本机还留着，稍后自动再试）', 4500); } catch (_) {} }
  clearTimeout(syncRetryTimer);
  syncRetryTimer = setTimeout(() => { syncConversationToServer(); }, 20000);
  return false;
}
function syncConversationToServer() {
  if (incognito || !me || !history.length) return Promise.resolve(); // 无痕对话不同步到账号
  syncDirty = true;
  if (syncRunning) return syncPromise;
  syncRunning = true;
  syncPromise = (async () => {
    try { while (syncDirty) { syncDirty = false; await syncOnce(); } }
    finally { syncRunning = false; }
  })();
  return syncPromise;
}
// 切到后台 / 关页面前再存一次（手机浏览器切走后页面可能被冻结，长任务期间尤其容易丢）
document.addEventListener('visibilitychange', () => { if (document.hidden) syncConversationToServer(); });
window.addEventListener('pagehide', () => { syncConversationToServer(); });
let histHits = {};      // 内容搜索命中：{对话id: {count, snippet}}
let histSearchSeq = 0;
let histSearchTimer = null;
function runHistSearch(query) {
  const q = String(query || '').trim();
  clearTimeout(histSearchTimer);
  const seq = ++histSearchSeq;
  if (!q) { histHits = {}; renderHistList(histAllConvs, ''); return; }
  histHits = {};                                   // 旧关键词的命中作废
  renderHistList(histAllConvs, q);                 // 先立刻按标题过滤，内容结果回来再补
  histSearchTimer = setTimeout(async () => {
    try {
      const r = await fetch('/api/conversations/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q }) });
      const d = await r.json();
      if (seq !== histSearchSeq || !r.ok || !$('histList')) return;   // 输入已变化就丢弃旧结果
      histHits = {};
      for (const h of d.hits || []) histHits[h.id] = h;
      renderHistList(histAllConvs, q);
    } catch (e) { /* 内容搜索失败就只保留标题搜索 */ }
  }, 250);
}
let histAllConvs = []; // 记录弹窗当前拉到的全部对话，搜索框在这份数据上做本地过滤
async function fillHistoryModal(refetched) {
  if (refetched !== true) histHits = {};
  const keepScroll = refetched === true && $('histList') ? $('histList').scrollTop : 0;
  const keepQuery = refetched === true && $('histSearchInput') ? $('histSearchInput').value : '';
  $('mBox').innerHTML =
    '<h3>记录</h3>' +
    '<div class="histSearch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
    '<input type="text" id="histSearchInput" placeholder="搜索标题或聊天内容…" autocomplete="off"></div>' +
    '<div id="histList"><div class="histEmpty">加载中…</div></div>';
  $('histSearchInput').addEventListener('input', () => runHistSearch($('histSearchInput').value));
  if (keepQuery) $('histSearchInput').value = keepQuery;
  try {
    const r = await fetch('/api/conversations/list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '加载失败');
    histAllConvs = d.conversations || [];
    if (keepQuery) runHistSearch(keepQuery); else renderHistList(histAllConvs, keepQuery);
    if (keepScroll) $('histList').scrollTop = keepScroll;
    if (d.titling && !refetched) setTimeout(() => { if ($('histList')) fillHistoryModal(true); }, 7000);   // 服务器正在后台给旧对话补标题
  } catch (e) { $('histList').innerHTML = '<div class="histEmpty">加载失败：' + e.message + '</div>'; }
}
function openHistoryModal() {
  if (!me) { toast('登录后才能保存和查看多个对话记录'); openAcctModal(); return; }
  openRailModal('rHistory', false, fillHistoryModal);
}
// 列表右上角的小时间：今天显示 18:49，今年显示 9月28日，更早显示 2025/12/3
function histTime(ts) {
  const d = new Date(Number(ts)); if (isNaN(d)) return '';
  const n = new Date(), p = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return p(d.getHours()) + ':' + p(d.getMinutes());
  if (d.getFullYear() === n.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}
// 自绘确认框（替代浏览器自带的 confirm 弹窗）：返回 Promise<boolean>。点空白处/按返回键 = 取消
function confirmDialog(o) {
  o = o || {};
  if (!document.getElementById('cdStyle')) {
    const st = document.createElement('style'); st.id = 'cdStyle';
    st.textContent =
      '.cdWrap{position:fixed;inset:0;z-index:95;display:flex;align-items:center;justify-content:center;padding:0 24px;background:rgba(22,16,30,.30);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);opacity:0;transition:opacity .16s ease}' +
      '.cdWrap.show{opacity:1}' +
      '.cdCard{width:min(84vw,330px);box-sizing:border-box;padding:24px 20px 18px;border-radius:24px;background:#fff;box-shadow:0 24px 60px rgba(36,24,48,.28),0 0 0 1px rgba(0,0,0,.04);transform:translateY(8px) scale(.96);transition:transform .18s cubic-bezier(.2,.9,.3,1.2)}' +
      '.cdWrap.show .cdCard{transform:none}' +
      '.cdTitle{text-align:center;font-size:17px;font-weight:700;color:#111}' +
      '.cdMsg{margin:8px 0 20px;text-align:center;font-size:13.5px;line-height:1.6;color:#6e6e76;word-break:break-all}' +
      '.cdBtns{display:flex;gap:10px}' +
      '.cdBtns button{flex:1;height:46px;border:0;border-radius:15px;font-size:15px;font-weight:600;-webkit-tap-highlight-color:transparent;transition:transform .1s ease,opacity .1s ease}' +
      '.cdBtns button:active{transform:scale(.97);opacity:.85}' +
      '.cdNo{background:#f2f2f4;color:#222}' +
      '.cdYes{background:#c45ce6;color:#fff}.cdYes.danger{background:#c0392b}';
    document.head.appendChild(st);
  }
  return new Promise((resolve) => {
    const wrap = document.createElement('div'); wrap.className = 'cdWrap';
    wrap.innerHTML = '<div class="cdCard" role="alertdialog" aria-modal="true"><div class="cdTitle"></div><div class="cdMsg"></div><div class="cdBtns"><button type="button" class="cdNo"></button><button type="button" class="cdYes"></button></div></div>';
    wrap.querySelector('.cdTitle').textContent = o.title || '确定吗？';
    { const mEl = wrap.querySelector('.cdMsg'); mEl.textContent = o.msg || ''; if (!o.msg) { mEl.style.display = 'none'; wrap.querySelector('.cdTitle').style.marginBottom = '20px'; } }   // 没有说明文字就不占位
    if (!o.msg) wrap.querySelector('.cdMsg').style.display = 'none';
    wrap.querySelector('.cdNo').textContent = o.cancelText || '取消';
    const yes = wrap.querySelector('.cdYes'); yes.textContent = o.okText || '确定'; if (o.danger) yes.classList.add('danger');
    let done = false;
    const finish = (v) => {
      if (done) return; done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.classList.remove('show'); setTimeout(() => wrap.remove(), 180);
      resolve(v);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); } };
    document.addEventListener('keydown', onKey, true);
    wrap.onclick = (ev) => { if (ev.target === wrap) finish(false); };
    wrap.querySelector('.cdNo').onclick = () => finish(false);
    yes.onclick = () => finish(true);
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add('show'));
  });
}
// 历史对话按日期分组：今天 / 7天内 / 30天内 / 按“YYYY年M月”（跟对话列表一样按更新时间从新到旧排）
function dateBucket(ts) {
  const d = new Date(ts || Date.now());
  const now = new Date();
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.floor((startOfDay(now) - startOfDay(d)) / 86400000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days <= 7) return '7天内';
  if (days <= 30) return '30天内';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月';
}
function renderHistList(list, query) {
  const box = $('histList');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="histEmpty">还没有保存的对话记录，聊几句就会自动出现在这里。</div>'; return; }
  const q = String(query || '').trim().toLowerCase();
  const filtered = q ? list.filter((c) => String(c.title || '').toLowerCase().includes(q) || histHits[c.id]) : list;
  if (!filtered.length) { box.innerHTML = '<div class="histEmpty">没有找到相关的对话</div>'; return; }
  let lastBucket = null;
  for (const c of filtered) {
    const bucket = dateBucket(c.updatedAt);
    if (bucket !== lastBucket) {
      const gt = document.createElement('div');
      gt.className = 'histGroupTitle';
      gt.textContent = bucket;
      box.appendChild(gt);
      lastBucket = bucket;
    }
    const row = document.createElement('div');
    row.className = 'hitem' + (c.id === curConvId ? ' cur' : '');
    const t = document.createElement('button'); t.type = 'button'; t.className = 'ht';
    const hit = q ? histHits[c.id] : null;
    const metaText = hit ? ('命中 ' + hit.count + ' 条 · ' + hit.snippet) : (Number(c.messageCount || 0) + ' 条' + (c.preview ? ' · ' + c.preview : ''));
    t.innerHTML = '<div class="htop"><span class="tt">' + escapeHtml(c.title || '新对话') + '</span><span class="tm">' + escapeHtml(histTime(c.updatedAt)) + '</span></div>' +
      '<div class="hmeta"><span class="hm">' + escapeHtml(metaText) + '</span></div>';
    t.onclick = () => loadConversation(c.id);
    const d = document.createElement('button'); d.type = 'button'; d.className = 'hd'; d.title = '删除'; d.setAttribute('aria-label', '删除');
    d.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 7h14M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2m-8 0 1 13a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2l1-13"/></svg>';
    d.onclick = async (e) => {
      e.stopPropagation();
      const name = Array.from(String(c.title || '新对话')).slice(0, 16).join('');
      const ok = await confirmDialog({ title: '删除这条对话？', msg: '「' + name + '」删除后无法恢复。', okText: '删除', danger: true });
      if (!ok) return;
      try {
        const r = await fetch('/api/conversations/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id }) });
        if (!r.ok) { const er = await r.json().catch(() => ({})); throw new Error(er.error || '删除失败'); }
      } catch (er) { toast(er.message || '删除失败', 2400); return; }
      if (curConvId === c.id) { curConvId = null; convEpoch++; }
      histAllConvs = histAllConvs.filter((x) => x.id !== c.id);
      const keep = $('histList').scrollTop;
      renderHistList(histAllConvs, ($('histSearchInput') || {}).value || '');   // 就地更新列表，不重新加载，不跳回顶部
      $('histList').scrollTop = keep;
    };
    row.appendChild(t); row.appendChild(d);
    box.appendChild(row);
  }
}
async function loadConversation(id) {
  if (window.TaskUI) window.TaskUI.leave();
  if (window.Wenjian) window.Wenjian.close();   // 在文件页点开历史对话：先回到对话页
  try {
    if (incognito) setIncognito(false); // 从记录里打开旧对话 = 退出无痕
    const r = await fetch('/api/conversations/get', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '加载失败');
    stopSpeaking();
    history = Array.isArray(d.conversation.messages) ? d.conversation.messages : [];
    ui.custom = d.conversation.custom !== false; saveUI(); paintPills();
    curConvId = id; convEpoch++;
    curConvUpdatedAt = d.conversation.updatedAt || null;   // 从服务器读到的版本：之后保存时带上
    syncConflict = false; syncConflictNoted = false;       // 重新从服务器读了一遍，冲突状态重新开始
    curConvTitle = d.conversation.title || '主聊天';
    save();
    log.innerHTML = '';
    for (const m of history) {
      if (m.role === 'user') {
        addRow('me', m.show !== undefined ? m.show : m.content, { t: m.t, atts: m.atts });
      } else {
        const mm = m.content.match(TAG_RE);
        if (m.trace && window.ChatAgent && window.ChatAgent.restoreTrace) { const th = window.ChatAgent.restoreTrace(m.trace); if (th) put(th); }
        addRow('her', mm ? m.content.slice(mm[0].length) : m.content, { t: m.t, emotion: mm ? mm[1] : '平静', files: m.files, atts: m.atts, model: m.model, balance: m.balance, cost: m.cost });
      }
    }
    paintEmptyHint();
    toEdge();
    closeRailModal();
  } catch (e) { toast('加载失败：' + e.message, 2600); }
}
$('rHistory').onclick = openHistoryModal;
// 只有一个主聊天：登录后打开就是它，旧对话已在服务器合并进来。本地有没同步的消息时先并进去再存。
let mainChatLoadedFor = '';
async function loadMainChat() {
  if (!me || mainChatLoadedFor === me.sub) return;
  mainChatLoadedFor = me.sub;
  try {
    const r = await fetch('/api/conversations/main', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await r.json();
    if (!r.ok || !d.conversation) return;
    const serverMsgs = Array.isArray(d.conversation.messages) ? d.conversation.messages : [];
    // 清空标记：服务器 epoch 比本机记的新 = 主聊天被清空过，本机旧缓存整份丢弃，不能合并回来（2026-12-18 写回过100条）
    const serverEpoch = Number(d.conversation.epoch) || 0;
    const epochKey = 'baili_main_epoch_' + me.sub;
    let storedEpoch = 0; try { storedEpoch = Number(localStorage.getItem(epochKey)) || 0; } catch (_) {}
    const cleared = serverEpoch > storedEpoch;
    curMainEpoch = serverEpoch;
    try { localStorage.setItem(epochKey, String(serverEpoch)); } catch (_) {}
    const keyOf = (m) => [m.role, m.t, String(m.show !== undefined ? m.show : (m.content || '')).slice(0, 120)].join('|');
    const have = new Set(serverMsgs.map(keyOf));
    const localOnly = cleared ? [] : (curConvId === 'main' ? [] : history).filter((m) => m && !have.has(keyOf(m)));
    if (incognito) setIncognito(false);
    stopSpeaking();
    history = serverMsgs.concat(localOnly).sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0)).slice(-300);
    curConvId = 'main'; convEpoch++;
    curConvUpdatedAt = d.conversation.updatedAt || null;
    syncConflict = false; syncConflictNoted = false;
    curConvTitle = '主聊天'; updatePageTitle();
    save();
    log.innerHTML = '';
    for (const m of history) {
      if (m.role === 'user') {
        addRow('me', m.show !== undefined ? m.show : m.content, { t: m.t, atts: m.atts });
      } else {
        const mm = m.content.match(TAG_RE);
        if (m.trace && window.ChatAgent && window.ChatAgent.restoreTrace) { const th = window.ChatAgent.restoreTrace(m.trace); if (th) put(th); }
        addRow('her', mm ? m.content.slice(mm[0].length) : m.content, { t: m.t, emotion: mm ? mm[1] : '平静', files: m.files, atts: m.atts, model: m.model, balance: m.balance, cost: m.cost });
      }
    }
    paintEmptyHint();
    toEdge();
    if (localOnly.length) syncConversationToServer();
  } catch (e) { /* 主聊天加载失败就先用本地记录，不挡聊天 */ }
}

// 服务器主动追加的消息（下载完成自动发卡片）：每 8 秒拉一次主聊天，只合并带 mid 的新消息并渲染，
  // 不覆盖本地未同步内容；合并后更新版本号，前端下次保存不会和服务器追加冲突。
let mainPollBusy = false;
async function pollMainChat() {
  if (!me || incognito || curConvId !== 'main' || mainPollBusy || document.hidden) return;
  mainPollBusy = true;
  try {
    const r = await fetch('/api/conversations/main', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await r.json();
    if (!r.ok || !d.conversation) return;
    const serverMsgs = Array.isArray(d.conversation.messages) ? d.conversation.messages : [];
    const have = new Set(history.map((m) => m && m.mid).filter(Boolean));
    const fresh = serverMsgs.filter((m) => m && m.mid && !have.has(m.mid));
    if (d.conversation.updatedAt) curConvUpdatedAt = d.conversation.updatedAt;
    if (!fresh.length) return;
    for (const m of fresh) {
      history.push(m);
      const mm = String(m.content || '').match(TAG_RE);
      addRow('her', mm ? m.content.slice(mm[0].length) : m.content, { t: m.t, emotion: mm ? mm[1] : '平静', files: m.files, atts: m.atts, model: m.model });
    }
    history = history.slice(-300);
    save();
    toEdge();
  } catch (e) { /* 轮询失败下次再试，不打扰聊天 */ } finally { mainPollBusy = false; }
}
setInterval(pollMainChat, 8000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollMainChat(); });

// 新对话 / 无痕对话的点击逻辑在 index.html（setIncognito / resetChat），这里不再包装
