/* 账号：右上角头像/登录按钮（浏览器里运行）。
 * 未登录时在空对话页中间显示登录卡片（谷歌登录 / 邮箱验证码登录，邮箱第一次登录自动建号，不弹窗）；改头像、改昵称、退出登录；fetchMe() 在页面加载时拉取登录状态和授权状态。
 * 依赖：rail-ui.js（me / access / openMini / closeMini）、index.html 里的 GOOGLE_CLIENT_ID / toast / $ / ui。 */

function paintAcct() {
  try { if (typeof voiceLoad === 'function') voiceLoad(); } catch (e) { /* 取不到就用本机设置 */ }
  const btn = $('acctBtn');
  if (me) {
    btn.classList.remove('login');
    btn.innerHTML = (me.picture && (/^https:\/\//.test(me.picture) || String(me.picture).startsWith('/'))) ? `<img src="${escapeHtml(me.picture)}" alt="${escapeHtml(me.name || '')}">` : '👤';
    btn.title = me.name || '';
  } else {
    btn.classList.add('login');
    btn.textContent = '登录';
    btn.title = '';
  }
  updateLoginCard();   // 登录 / 退出后：未登录就显示中间的登录卡片，登录了就收起
}
const KICK_MSG = { kicked: '账号已在另一台同类设备登录，当前设备已下线，请重新登录', expired: '登录状态已失效，请重新登录', gone: '该账号已注销或不存在' };
// 已登录时每分钟 + 切回页面时检查一次：被同类设备顶下线（或账号被注销）就立刻提示并弹出登录框
async function checkSession() {
  if (!me) return;
  try {
    const r = await fetch('/api/me'); const d = await r.json();
    if (!d.profile && d.reason) {
      me = null; curConvId = null;
      if (window.TaskUI) window.TaskUI.leave();
      if (window.Wenjian) window.Wenjian.close();
      await fetchAccess(); paintAcct();
      toast(KICK_MSG[d.reason] || KICK_MSG.expired, 3800);
      openAcctModal();
    }
  } catch (e) {}
}
setInterval(checkSession, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSession(); });
async function fetchMe() {
  try {
    const r = await fetch('/api/me');
    const d = await r.json();
    me = d.profile || null;
    if (!me && d.reason) toast(KICK_MSG[d.reason] || KICK_MSG.expired, 3600);
  } catch (e) { me = null; }
  await fetchAccess();
  paintAcct();
  if (me && typeof loadMainChat === 'function') loadMainChat();   // 打开就是唯一主聊天
}
async function fetchAccess() {
  try { const r = await fetch('/api/access/status'); const d = await r.json(); access = d || access; }
  catch (e) { access = { developer: false, permissions: { quant: true, agent: true }, requested: {} }; }
  if (window.ApiUI) window.ApiUI.refreshModels();   // 登录/切换账号后，模型弹窗按这个人的 API 刷新
}
function openAcctModal() {
  if (me) {
    openMini(
      '<div class="accInfo"><img id="accAv" src="' + escapeHtml(me.picture || '/avatar.jpg') + '" alt="" style="cursor:pointer" onerror="this.onerror=null;this.src=\'/avatar.jpg\'">' +
      '<div style="min-width:0;flex:1"><div class="nm" id="accNm" style="cursor:pointer">' + escapeHtml(me.name || '') + ' <span style="color:#aaa;font-weight:400;font-size:12px">✎</span></div>' +
      '<div class="em">' + escapeHtml(me.email || '') + '</div>' +
      (me.createdAt ? '<div class="em" style="font-size:12px;color:#999;margin-top:2px">注册于 ' + fmtDateMin(me.createdAt) + '</div>' : '') + '</div></div>' +
      '<input type="file" id="accFile" accept="image/*" hidden>' +
      '<button type="button" class="modalBtn danger" id="mLogout">退出登录</button>' +
      '<button type="button" class="modalBtn danger" id="mDelAcct">注销账号</button>',
      { compact: true }
    );
    $('accAv').onclick = () => $('accFile').click();
    $('accFile').onchange = async (e) => {
      const f = e.target.files && e.target.files[0]; e.target.value = '';
      if (!f) return;
      if (!/^image\//.test(f.type)) { toast('请选择图片文件'); return; }
      try {
        const dataUrl = await cropToAvatar(f);
        const r = await fetch('/api/profile/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatar: dataUrl }) });
        const d = await r.json(); if (!r.ok) throw new Error(d.error || '设置头像失败');
        me = d.profile; paintAcct(); if ($('accAv')) $('accAv').src = me.picture; toast('头像已更新');
      } catch (er) { toast(er.message || '设置头像失败', 2600); }
    };
    // 昵称：点一下变成输入框 + 「保存」按钮；按回车/键盘的完成键、点保存、或输入后点别处，都会自动保存
    $('accNm').onclick = () => {
      const box = $('accNm'); if (box.querySelector('input')) return;
      const oldName = me.name || '';
      box.style.cssText = 'cursor:default;overflow:visible;white-space:normal';
      box.innerHTML = '<div style="display:flex;gap:6px;align-items:center"><input id="accNmIn" maxlength="10" enterkeyhint="done" autocomplete="off" style="flex:1;min-width:0;box-sizing:border-box;border:1px solid #111;border-radius:10px;padding:6px 9px;font-size:15px;outline:0" value="' + escapeHtml(oldName) + '"><button type="button" id="accNmOk" style="flex:none;border:0;border-radius:10px;background:#111;color:#fff;padding:7px 14px;font-size:14px;white-space:nowrap">保存</button></div>';
      const inp = $('accNmIn'); inp.focus(); inp.select();
      let saving = false, done = false;
      const finish = () => {   // 恢复成显示状态
        done = true;
        const nb = $('accNm'); if (!nb) return;
        nb.style.cssText = 'cursor:pointer';
        nb.innerHTML = escapeHtml(me.name || '') + ' <span style="color:#aaa;font-weight:400;font-size:12px">✎</span>';
      };
      const save = async () => {
        if (saving || done) return;
        const name = inp.value.replace(/\s+/g, ' ').trim();
        if (name === oldName) { finish(); return; }              // 没改动，直接收起
        if (!name) { toast('昵称不能是空的'); inp.focus(); return; }
        saving = true; $('accNmOk').textContent = '保存中…';
        try {
          const r = await fetch('/api/profile/update', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
          const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || '修改失败');
          me = d.profile; paintAcct(); finish(); toast('昵称已修改');
        } catch (er) { saving = false; if ($('accNmOk')) $('accNmOk').textContent = '保存'; toast(er.message || '修改失败', 2600); }
      };
      $('accNmOk').onpointerdown = (e) => e.preventDefault();   // 点按钮时输入框不先失焦，避免重复保存
      $('accNmOk').onclick = save;
      inp.onkeydown = (ev) => { if ((ev.key === 'Enter' || ev.keyCode === 13) && !ev.isComposing) { ev.preventDefault(); save(); } };
      inp.onblur = () => { setTimeout(() => { if (!done && !saving && $('accNmIn')) save(); }, 150); };   // 输入完点别处/收起键盘也算保存
    };
    $('mLogout').onclick = doLogout;
    $('mDelAcct').onclick = confirmDeleteAccount;
  } else {
    showLoginCard();   // 有功能需要登录：确保登录按钮在显示（不是弹窗）
  }
}
$('acctBtn').onclick = openAcctModal;

// 选一张图当头像：裁成正方形 → 存到账号 → 刷新头像；成功返回新的 profile，取消 / 失败返回 null（侧边栏点头像换头像用）
function pickAndSaveAvatar() {
  const old = document.getElementById('avPick'); if (old) old.remove();
  return new Promise((resolve) => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.id = 'avPick'; inp.hidden = true;
    document.body.appendChild(inp);
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; inp.remove(); resolve(v); };
    inp.addEventListener('cancel', () => done(null));
    inp.onchange = async () => {
      const f = inp.files && inp.files[0]; if (!f) return done(null);
      if (!/^image\//.test(f.type)) { toast('请选择图片文件'); return done(null); }
      try {
        const dataUrl = await cropToAvatar(f);
        const r = await fetch('/api/profile/update', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatar: dataUrl }) });
        const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || '设置头像失败');
        me = d.profile; paintAcct(); toast('头像已更新'); done(me);
      } catch (er) { toast(er.message || '设置头像失败', 2600); done(null); }
    };
    inp.click();
  });
}


// 时间戳 → 2026-09-30 18:09（年月日时分，本地时区）
function fmtDateMin(ts) {
  const d = new Date(Number(ts)); if (isNaN(d)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
// 注销账号：先弹确认框，点「确定」才真正删除
function confirmDeleteAccount() {
  openMini(
    '<h3>注销账号</h3>' +
    '<p>注销后系统将删除账号数据，该邮箱 3 个月内不能再注册。</p>' +
    '<div style="display:flex;gap:10px;margin-top:6px">' +
    '<button type="button" class="modalBtn" id="delNo" style="margin-top:0">取消</button>' +
    '<button type="button" class="modalBtn" id="delYes" style="margin-top:0;background:#c0392b;color:#fff;font-weight:700">确定</button></div>',
    { compact: true }
  );
  $('delNo').onclick = openAcctModal;
  $('delYes').onclick = async () => {
    const b = $('delYes'); b.disabled = true; b.textContent = '注销中…';
    try {
      const r = await fetch('/api/account/delete', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '注销失败');
      me = null; curConvId = null;
      if (window.TaskUI) window.TaskUI.leave();
      if (window.Wenjian) { window.Wenjian.close(); await window.Wenjian.clearLocal(); }
      await fetchAccess(); paintAcct(); closeMini();
      toast('账号已注销', 2600);
    } catch (e) { toast(e.message || '注销失败', 2800); openAcctModal(); }
  };
}

// ---------- 未登录：登录卡片（不是弹窗）----------
// 没登录时一直放在页面正中间，只有「Google 登录」和「邮箱登录」两个入口：
// 邮箱登录 = 邮箱 + 验证码，这个邮箱第一次来会自动建号（不用密码、昵称、头像；昵称取邮箱前缀，头像是邮箱首字母）。
let loginStep = 'choose';    // choose 选方式 | mail 邮箱验证码
let loginRendered = '';      // 当前卡片画的是哪一步（避免打字时被重画）
function injectAuthStyle() {
  if (document.getElementById('authStyle')) return;
  const st = document.createElement('style'); st.id = 'authStyle';
  st.textContent =
    '#loginCard{position:fixed;left:50%;top:46%;transform:translate(-50%,-50%);z-index:30;width:min(84vw,340px);box-sizing:border-box;padding:24px 20px 18px;background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:26px;box-shadow:0 24px 60px rgba(60,20,90,.16),0 4px 16px rgba(0,0,0,.06),0 0 0 100vmax rgba(250,250,252,.55);animation:lcIn .28s ease}' +
    '@keyframes lcIn{from{opacity:0}to{opacity:1}}' +
    '@media (prefers-reduced-motion: reduce){#loginCard{animation:none}}' +
    '#loginCard[hidden]{display:none}' +
    '#loginCard.kb{top:18%;transform:translate(-50%,0)}' +
    '#loginCard .gBtn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;box-sizing:border-box;height:50px;margin:0 0 12px;border-radius:16px;font:inherit;font-size:15.5px;font-weight:600;color:#1d1d1f;background:#fff;border:1px solid rgba(0,0,0,.09);box-shadow:0 1px 2px rgba(0,0,0,.05);-webkit-tap-highlight-color:transparent;transition:background .12s ease,transform .12s ease;cursor:pointer}' +
    '#loginCard .gBtn:active{background:#f4f4f6;transform:scale(.98)}' +
    '#loginCard .gBtn svg{flex:none;width:21px;height:21px}' +
    '#loginCard .gLegal{margin:14px 0 0;text-align:center;font-size:11.5px;color:#6e6e73}' +
    '#loginCard .gLegal a{color:#6e6e73;text-decoration:none;padding:4px 6px}' +
    '#loginCard .gLegal i{font-style:normal;opacity:.7}' +
    '#loginCard .authBack{display:block;margin:0 0 12px;border:0;background:none;color:#666;font:inherit;font-size:14px;padding:6px 2px;cursor:pointer}' +
    '#loginCard .lcField{display:flex;align-items:center;gap:8px;height:52px;margin:0 0 12px;padding:0 8px 0 14px;box-sizing:border-box;border:1px solid rgba(0,0,0,.1);border-radius:16px;background:#fff;transition:border-color .15s}' +
    '#loginCard .lcField:focus-within{border-color:#7c6cf0}' +
    '#loginCard .lcField svg{flex:none;width:20px;height:20px;color:#9a9aa3}' +
    '#loginCard .lcField input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;font:inherit;font-size:16px;color:#111;padding:0}' +
    '#loginCard .lcField input:-webkit-autofill,#loginCard .lcField input:-webkit-autofill:hover,#loginCard .lcField input:-webkit-autofill:focus,#loginCard .lcField input:-webkit-autofill:active,#loginCard .lcField input:autofill{-webkit-box-shadow:0 0 0 1000px #fff inset!important;box-shadow:0 0 0 1000px #fff inset!important;-webkit-text-fill-color:#111!important;caret-color:#111;background-color:transparent!important;transition:background-color 99999s ease-out 0s}' +
    '#loginCard .lcSend{flex:none;height:36px;padding:0 12px;border:0;border-radius:12px;background:#f2f2f4;color:#111;font:inherit;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer}' +
    '#loginCard .lcSend:disabled{color:#a0a0a8}' +
    '#loginCard .lcOtp{position:relative;display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin:0 0 14px}' +
    '#loginCard .lcOtp i{height:52px;display:flex;align-items:center;justify-content:center;box-sizing:border-box;border:1px solid rgba(0,0,0,.1);border-radius:14px;background:#fff;font-style:normal;font-size:22px;font-weight:600;color:#111;transition:border-color .15s}' +
    '#loginCard .lcOtp i.on{border-color:#7c6cf0}' +
    '#loginCard .lcOtp input{position:absolute;inset:0;width:100%;height:100%;opacity:0;font-size:16px;border:0;background:transparent;caret-color:transparent}' +
    '#loginCard .lcGo{display:block;width:100%;height:50px;border:0;border-radius:16px;background:#7c6cf0;color:#fff;font:inherit;font-size:15.5px;font-weight:600;cursor:pointer;transition:background .15s,transform .12s}' +
    '#loginCard .lcGo:active{transform:scale(.98)}' +
    '#loginCard .lcGo:disabled{background:#e6e4f4;color:#a9a6c4}' +
    '#loginCard .authSwitch{text-align:center;font-size:12.5px;color:#8a8696;margin:12px 0 0}';
  document.head.appendChild(st);
}
function ensureLoginCard() {
  let c = document.getElementById('loginCard');
  if (c) return c;
  injectAuthStyle();
  c = document.createElement('div'); c.id = 'loginCard'; c.hidden = true;
  document.body.appendChild(c);
  c.addEventListener('focusin', (e) => { if (e.target && e.target.tagName === 'INPUT') c.classList.add('kb'); });
  c.addEventListener('focusout', () => { setTimeout(() => { const a = document.activeElement; if (!a || a.tagName !== 'INPUT') c.classList.remove('kb'); }, 200); });
  return c;
}
// 没登录就一直显示（不会因为开始聊天、清空对话而消失）；登录成功后 paintAcct() 会把它收起
function updateLoginCard() {
  const c = document.getElementById('loginCard');
  if (me) { if (c) c.hidden = true; return; }
  const card = ensureLoginCard();
  card.hidden = false;
  if (loginRendered !== loginStep) renderLoginCard();
}
function showLoginCard() {
  loginStep = 'choose'; loginRendered = '';
  updateLoginCard();
}
function renderLoginCard() {
  const c = ensureLoginCard();
  loginRendered = loginStep;
  const head = (back) => (back ? '<button type="button" class="authBack" id="authBack">‹ 返回</button>' : '');
  if (loginStep === 'mail') {
    c.innerHTML = head(true) + '<div class="lcField"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3.5"/><path d="M3.8 7.5l7.3 5.4a1.6 1.6 0 0 0 1.8 0l7.3-5.4"/></svg><input id="mailInput" type="email" placeholder="邮箱" autocomplete="email"><button type="button" class="lcSend" id="sendCodeBtn">发送验证码</button></div><div class="lcOtp" id="lcOtp"><i></i><i></i><i></i><i></i><i></i><i></i><input id="codeInput" inputmode="numeric" maxlength="6" autocomplete="one-time-code" aria-label="验证码" placeholder=""></div><button type="button" class="lcGo" id="codeLogin" disabled>登录</button><p class="authSwitch">第一次使用的邮箱会自动创建账号</p>';
    $('authBack').onclick = () => { loginStep = 'choose'; updateLoginCard(); };
    $('sendCodeBtn').onclick = () => sendRegCode('login');
    // 验证码：6 个格子，输满 6 位（邮箱也填了）自动登录
    const mailEl = $('mailInput'), codeEl = $('codeInput'), boxes = c.querySelectorAll('.lcOtp i'), goBtn = $('codeLogin');
    let tried = '';
    const upd = () => {
      const v = codeEl.value = codeEl.value.replace(/\D/g, '').slice(0, 6);
      boxes.forEach((b, i) => { b.textContent = v[i] || ''; b.classList.toggle('on', document.activeElement === codeEl && i === Math.min(v.length, 5)); });
      const ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mailEl.value.trim()) && v.length === 6;
      goBtn.disabled = !ok;
      if (ok && v !== tried) { tried = v; goBtn.click(); }
    };
    codeEl.oninput = upd; codeEl.onfocus = upd; codeEl.onblur = upd; mailEl.oninput = upd;
    goBtn.onclick = () => emailCodeLogin().catch(e => toast(e.message));
    codeEl.onkeydown = (ev) => { if (ev.key === 'Enter' && !ev.isComposing && !goBtn.disabled) goBtn.click(); };
  } else {
    c.innerHTML = head(false) +
      '<div class="gBtn" id="gWrap"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.5 5.8c4.4-4.1 7.1-10.1 7.1-17.5z"/><path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg><span>使用 Google 账号登录</span></div>' +
      '<button type="button" class="gBtn" id="goLogin" style="margin-bottom:0"><svg viewBox="0 0 24 24" fill="none" stroke="#1d1d1f" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3.5"/><path d="M3.8 7.5l7.3 5.4a1.6 1.6 0 0 0 1.8 0l7.3-5.4"/></svg><span>使用邮箱登录</span></button>' +
      '<div class="gLegal"><a href="/privacy" target="_blank" rel="noopener">隐私政策</a><i>·</i><a href="/terms" target="_blank" rel="noopener">服务条款</a></div>';
    $('gWrap').onclick = () => startGoogleLogin();
    $('goLogin').onclick = () => { loginStep = 'mail'; updateLoginCard(); };
  }
}

// 图片居中裁成 256×256 正方形 jpeg（改头像用）
async function cropToAvatar(f) {
  if (!/^image\//.test(f.type)) throw new Error('请选择图片文件');
  const url = URL.createObjectURL(f);
  const im = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('这张图片打不开，换一张试试')); i.src = url; });
  URL.revokeObjectURL(url);
  const S = 256, side = Math.min(im.width, im.height), cv = document.createElement('canvas'); cv.width = cv.height = S;
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, S, S);
  g.drawImage(im, (im.width - side) / 2, (im.height - side) / 2, side, side, 0, 0, S, S);
  return cv.toDataURL('image/jpeg', 0.86);
}

// 发送邮箱验证码：点一次后按钮倒计时 60 秒，防止连点
let codeTimer = null;
function startCodeCountdown(sec) {
  const btn = $('sendCodeBtn'); if (!btn) return;
  clearInterval(codeTimer);
  let left = sec; btn.disabled = true; btn.textContent = left + ' 秒后重发';
  codeTimer = setInterval(() => {
    const b = $('sendCodeBtn');
    if (!b) { clearInterval(codeTimer); return; }   // 弹窗关了就停
    left--;
    if (left <= 0) { clearInterval(codeTimer); b.disabled = false; b.textContent = '发送验证码'; }
    else b.textContent = left + ' 秒后重发';
  }, 1000);
}
async function sendRegCode(purpose) {
  const email = ($('mailInput').value || '').trim();
  if (!email) { toast('请先填写邮箱'); return; }
  const btn = $('sendCodeBtn'); btn.disabled = true; btn.textContent = '发送中…';
  try {
    const r = await fetch('/api/auth/send-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, purpose: purpose === 'login' ? 'login' : 'register' }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { if (d.retryAfter) startCodeCountdown(d.retryAfter); else { btn.disabled = false; btn.textContent = '发送验证码'; } throw new Error(d.error || '发送失败'); }
    toast('验证码已发送到邮箱，10 分钟内有效（没收到看看垃圾箱）', 3200);
    startCodeCountdown(d.retryAfter || 60);
  } catch (e) { toast(e.message || '发送失败', 2800); }
}

// 邮箱验证码登录（没有账号会自动创建）
async function emailCodeLogin() {
  const email = ($('mailInput').value || '').trim(), code = ($('codeInput').value || '').trim();
  if (!email) throw new Error('请输入邮箱');
  if (!code) throw new Error('请输入邮箱验证码');
  const btn = $('codeLogin'); btn.disabled = true;
  try {
    const r = await fetch('/api/auth/login-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || '登录失败');
    me = d.profile;
    await fetchAccess();
    paintAcct();
    closeMini();
    toast('登录成功');
    if (typeof loadMainChat === 'function') loadMainChat();
  } finally { const b = $('codeLogin'); if (b) b.disabled = false; }
}

// 谷歌登录 + 云盘授权一步完成：弹出谷歌授权窗（一次勾选「登录信息 + 云盘」），拿到 code 交给服务器换令牌
const GOOGLE_LOGIN_SCOPE = 'openid email profile https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata';
let googleBusy = false;
function startGoogleLogin(tries) {
  if (!GOOGLE_CLIENT_ID) { toast('谷歌登录还没配置好（缺少 GOOGLE_CLIENT_ID）', 2800); return; }
  if (googleBusy && typeof tries !== 'number') return;
  if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
    tries = typeof tries === 'number' ? tries : 0;
    if (tries === 0) toast('正在加载谷歌登录组件…', 1800);
    googleBusy = tries < 24;
    if (tries < 24) setTimeout(() => startGoogleLogin(tries + 1), 250); else toast('谷歌登录组件没加载出来，请检查网络（需要能访问谷歌）后重试', 3200);
    return;
  }
  googleBusy = true;
  try {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: GOOGLE_CLIENT_ID, scope: GOOGLE_LOGIN_SCOPE, ux_mode: 'popup',
      prompt: 'consent select_account',   // 每次都走授权页：保证拿到云盘的长期授权
      callback: onGoogleCode,
      error_callback: (e) => { googleBusy = false; if (e && e.type === 'popup_closed') return; toast('谷歌登录失败：' + ((e && (e.message || e.type)) || '未知错误'), 3000); },
    });
    client.requestCode();
  } catch (e) { googleBusy = false; toast('谷歌登录失败：' + e.message, 3000); }
}
async function onGoogleCode(resp) {
  try {
    if (!resp || resp.error || !resp.code) throw new Error((resp && (resp.error_description || resp.error)) || '没有拿到授权');
    const sc = String(resp.scope || '');
    if (sc && (!/drive\.appdata/.test(sc) || !/drive\.file/.test(sc))) throw new Error('需要勾选「谷歌云盘」权限，请重新登录并保持勾选');
    toast('正在登录并连接你的云盘…', 4000);
    const r = await fetch('/api/auth/google-code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ code: resp.code }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '登录失败');
    me = d.profile;
    await fetchAccess();
    paintAcct(); closeMini();
    toast('已登录：' + me.name);
    if (typeof loadMainChat === 'function') loadMainChat();   // 登录后直接进主聊天（本地没同步的会并进去）
  } catch (e) { toast('登录失败：' + e.message, 3200); }
  finally { googleBusy = false; }
}
async function doLogout() {
  try { if (typeof busy !== 'undefined' && busy && typeof abortCtl !== 'undefined' && abortCtl) abortCtl.abort(); } catch (e) {}   // 正在跑的回复 / 任务先停掉，免得它的内容落到下一个账号的界面上
  try { await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) {}
  me = null; curConvId = null;
  if (window.TaskUI) window.TaskUI.leave();
  if (window.Wenjian) { window.Wenjian.close(); await window.Wenjian.clearLocal(); }   // 本机缓存的文件一起清掉
  // 退出后界面和本机缓存里不能再留着上一个账号的对话：清掉聊天记录（含本机保存的那份）、输入框、附件，回到空白的新对话
  try { if (typeof setIncognito === 'function') setIncognito(false); if (typeof resetChat === 'function') resetChat(); } catch (e) {}
  try { if (typeof jobClear === 'function') jobClear(); } catch (e) {}   // 本机记着的「正在跑的后台任务」也清掉，刷新后不会又接回上一个账号的任务
  await fetchAccess();
  paintAcct(); closeMini();
  toast('已退出登录');
}
fetchMe();
