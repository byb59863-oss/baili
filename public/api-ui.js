/* API：主页「模型」弹窗最上面的「API」档（浏览器里运行；展开后输入 Key、看已添加的 API）。
 * 填入自己的 API Key → 服务器自动识别是哪一家（GPT / Claude / Gemini / DeepSeek / Kimi / 智谱 / 阿里云百炼 / OpenRouter / 硅基流动 / 火山方舟 / 腾讯云 / 移动云 / 超算互联网）并检测是否正常，
 * 绿点 = 正常，红点 = 异常；Key 加密保存在服务器（userkeys.js），页面上只显示 sk-…1234 这样的尾号。
 * 保存后，主页「模型」弹窗只显示这个人能用的模型（static = 服务器内置里他有 key 的，dynamic = 他自己 API 里的模型）。
 * 服务器接口：GET /api/userkeys ｜ POST /api/userkeys/detect|save|check|delete ｜ GET /api/userkeys/models */

(function () {
  // 样式和量化「API」页一致：黑细边圆角卡片 + 黑色胶囊按钮 + 右上角状态点
  const css = document.createElement('style');
  css.textContent = [
    '.apiWrap{height:100%;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;touch-action:pan-y;-webkit-overflow-scrolling:touch;padding:16px 16px calc(24px + env(safe-area-inset-bottom));text-align:left;color:#111}',
    '.apiWrap .apiH{margin:0 0 8px;font-size:13px;font-weight:600}',
    '.apiWrap .apiH.mt{margin-top:16px}',
    '.apiCard{border:1px solid #111;border-radius:14px;padding:10px 12px;margin-bottom:10px;background:#fff}',
    '.apiAdd{display:flex;align-items:center;gap:6px;border:1px solid #111;border-radius:14px;padding:5px 5px 5px 14px;background:#fff}',
    '.apiAdd input{flex:1;min-width:0;height:32px;border:0;padding:0;font-size:13.5px;background:transparent;color:#111;outline:none;box-shadow:none;-webkit-appearance:none}',
    '.apiBtn{border:1px solid #111;background:#fff;color:#111;border-radius:999px;padding:6px 16px;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}',
    '.apiBtn.go{background:#111;color:#fff}',
    '.apiBtn.red{border-color:#e5302a;color:#e5302a}',
    '.apiBtn.red.sure{background:#e5302a;color:#fff}',
    '.apiBtn:disabled{opacity:.35}',
    '.apiDetect{min-height:18px;margin:8px 4px 0;font-size:12px;color:#777}',
    '.apiDetect:empty{display:none}',
    '.apiRow{padding:9px 12px}',
    '.apiT{display:flex;align-items:center;gap:8px;min-height:28px}',
    '.apiT .nm{font-weight:700;font-size:14px;white-space:nowrap}',
    '.apiSt{display:flex;align-items:center;gap:5px;font-weight:600;font-size:12px;color:#555;white-space:nowrap}',
    '.apiDot{width:8px;height:8px;border-radius:50%;background:#bbb;flex:none;display:inline-block}',
    '.apiDot.ok{background:#1cc26b}.apiDot.bad{background:#e5302a}',
    '.apiDot.chk{animation:dotPulse 1s ease-in-out infinite}',
    '.apiAct{margin-left:auto;display:flex;gap:6px}',
    '.apiAct .apiBtn{padding:0 11px;height:26px;line-height:24px;font-size:12px}',
    '.apiChips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}',
    '.apiChip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;background:#f4f4f6;font-size:11.5px;color:#222}',
    '.apiChip.off{color:#9a9aa2}',
    '.apiChip.un i{background:#c9c9cf}',
    '.apiTag{font-size:10px;color:#6b6b75;border:1px solid #d6d6dc;border-radius:5px;padding:0 4px;line-height:15px}',
    '.apiTag.sn{border-style:dashed}',
    '.apiCat{margin-top:8px}',
    '.apiSearch{width:100%;box-sizing:border-box;height:30px;border:1px solid #d6d6dc;border-radius:999px;padding:0 12px;font-size:12.5px;background:#fff;color:#111;outline:none;margin-bottom:6px}',
    '.apiGrp{display:flex;align-items:center;gap:6px;width:100%;border:0;background:transparent;padding:7px 0 3px;font-size:12px;font-weight:700;color:#333;cursor:pointer;text-align:left}',
    '.apiGrp em{font-style:normal;font-weight:500;color:#999}.apiGrp b{margin-left:auto;font-weight:400;color:#999;transition:transform .15s}.apiGrp.open b{transform:rotate(90deg)}',
    '.apiChip i{width:6px;height:6px;border-radius:50%;background:#1cc26b;flex:none}.apiChip.off i{background:#e5302a}',
    '.apiSub{margin-top:6px;font-size:11.5px;color:#999}',
    '.apiModels{margin-top:8px;max-height:360px;overflow:auto;border-top:1px solid #eee;padding-top:5px}',
    '.apiModel{padding:8px 2px;border-bottom:1px solid #f0f0f2}',
    '.apiModel:last-child{border-bottom:0}',
    '.apiModelHead{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:650}',
    '.apiModelName{min-width:0;overflow-wrap:anywhere}',
    '.apiModelTier{flex:none;border-radius:5px;background:#f0f0f2;color:#555;padding:1px 5px;font-size:10px;font-weight:500}',
    '.apiModelMetrics{margin-top:4px;color:#777;font-size:11px;line-height:1.65;overflow-wrap:anywhere}',
    '.apiModelMetrics b{font-weight:600;color:#555}',
    '.apiModelSource{margin-top:3px;color:#a0a0a7;font-size:10px;line-height:1.45}',
    '.apiProbe{margin-top:5px;border:1px solid #d8d8de;border-radius:999px;background:#fff;padding:3px 9px;font-size:11px;color:#555}',
    '.apiProbe:disabled{opacity:.45}',
    '.apiEmpty{padding:22px 0;text-align:center;color:#aaa;font-size:12.5px}',
  ].join('');
  document.head.appendChild(css);

  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    let d = {};
    try { d = await r.json(); } catch (e) {}
    if (!r.ok) throw Object.assign(new Error(d.error || ('请求失败 ' + r.status)), { status: r.status });
    return d;
  }

  function shortCapLine(m) {
    const f=(n)=>!n||!Number.isFinite(Number(n))?'未公开':(Number(n)>=1000000?(Number(n)/1000000).toFixed(1)+'M':Number(n)>=1000?(Number(n)/1000).toFixed(1)+'K':String(n));
    const c=m.concurrency?(String(m.concurrency)+' 路安全'+(m.concurrencyCapped?'（至少测到 '+(m.concurrencyLimit||4)+' 路）':'')):'未测';
    const rpm=m.rpm?String(m.rpm)+'/min'+(m.rpmSource==='catalog'?'目录':'响应头'):'未观测';
    const tpm=m.tpm?String(m.tpm)+'/min'+(m.tpmSource==='catalog'?'目录':'响应头'):(m.itpm||m.otpm?'输入/输出分列':'未观测');
    return ['上下文 '+f(m.contextTokens),'最大输出 '+f(m.maxOutputTokens),'并发 '+c,'RPM '+rpm,'TPM '+tpm].join(' · ');
  }
  // ---- 主页「模型」弹窗：按这个人的 API 刷新可选模型 ----
  async function refreshModels(opt) {
    try {
      const d = await api('GET', '/api/userkeys/models');
      const avail = new Set(d.static || []);
      for (let i = MODELS.length - 1; i >= 0; i--) if (/^(u|v):/.test(String(MODELS[i].key))) MODELS.splice(i, 1);
      const dyn = d.dynamic || [];
      window.__dynOk = {};
      dyn.forEach((m) => { MODELS.push({ group: '我的 API', key: m.key, name: m.name, desc: '', capLine: shortCapLine(m), cap: typeof m.s === 'number' ? m.s : 0 }); window.__dynOk[m.key] = m.ok === true ? true : m.ok === false ? false : null; modelOk[m.key] = window.__dynOk[m.key]; });   // null = 还没逐个检测过：灰点，不假装可用
      // 服务器分好的类：旗舰 → Pro，均衡 → Flash，轻量 → Lite，视频 → Vidora；档内排序（可用优先、再按能力）在 index.html 的 tierKeys 里做
      const vids = d.video || [];
      vids.forEach((m) => { MODELS.push({ group: '视频', key: m.key, name: m.name, desc: '', cap: typeof m.s === 'number' ? m.s : 0 }); const vo = m.ok === true ? true : m.ok === false ? false : null; window.__dynOk[m.key] = vo; modelOk[m.key] = vo; });   // 视频模型也有真实检测结果了（null = 还没测完/不确定）
      const TIER_OF = { pro: 'flagship', mid: 'balanced', lite: 'light' };
      TIERS.forEach((t) => {
        if (t.panel) return;
        if (!t.base) t.base = t.models.slice();
        t.models = t.k === 'vid' ? vids.map((m) => m.key) : t.base.filter((k) => avail.has(k)).concat(dyn.filter((m) => m.tier === TIER_OF[t.k]).map((m) => m.key));
      });
      const known = new Set();
      TIERS.forEach((t) => t.models.forEach((k) => known.add(k)));
      if (d.onlyBaili && typeof ui !== 'undefined' && ui.model !== 'baili') { ui.model = 'baili'; if (typeof saveUI === 'function') saveUI(); }   // 非开发者只能用 Baili：选中它
      else if (typeof ui !== 'undefined' && ui.model && !/^auto/.test(ui.model) && !known.has(ui.model)) { ui.model = 'auto:mid'; if (typeof saveUI === 'function') saveUI(); }   // 选中的模型这个人没有 key：回到自动选择
      if (opt && opt.soft && typeof paintDots === 'function') paintDots();   // 轮询时只重排各档的模型和圆点，不重画整个弹窗（免得滑动位置跳回去）
      else if (typeof renderSheet === 'function') renderSheet();
      if (typeof paintPills === 'function') paintPills();
      return d;
    } catch (e) { /* 没登录 / 网络问题：保持原样 */ }
    return null;
  }
  // 打开「模型」弹窗 / 保存新 Key 后调用：服务器在后台逐个测模型，测的时候每 1.5 秒刷新一次圆点，测完停
  let pollTimer = 0;
  async function pollModels(n) {
    clearTimeout(pollTimer);
    const d = await refreshModels({ soft: true });
    if (d && d.probing && n < 100) pollTimer = setTimeout(() => pollModels(n + 1), 1500);
  }

  // ---- 弹窗 ----
  let detectSeq = 0, detectTimer = 0, detected = null;

  const ST = { ok: '正常', bad: '异常', chk: '检测中' };
  // ---- 模型清单：开发者账号（服务器内置 key）和用户自己的 key 共用这一套 ----
  // 服务器已经分好组、排好序（旗舰/均衡/轻量/生图/视频/其他，强的靠前，带日期的快照折叠到主版本下）。
  // 这里：默认全部折叠、只展开第一组；超过 12 个模型出现搜索框；搜索时匹配的组自动展开。绿点 = 检测过能用，红点 = 不能用，灰点 = 还没检测
  const GROUP_NAMES = { flagship: '旗舰', balanced: '均衡', light: '轻量', image: '生图', video: '视频', other: '其他' };
  const GROUP_ORDER = ['flagship', 'balanced', 'light', 'image', 'video', 'other'];
  const catState = new Map();   // 'b:deepseek' / 'u:openai' -> { models, q, open:Set, init }
  function catOf(row) { const k = (row.dataset.b ? 'b:' : 'u:') + row.dataset.p; let c = catState.get(k); if (!c) { c = { models: [], q: '', open: new Set(), init: false }; catState.set(k, c); } return c; }
  const TIER_LABEL = { flagship: '旗舰', balanced: '均衡', light: '轻量', image: '生图', video: '视频', other: '其他' };
  function fmtTokens(n) { n=Number(n); if(!Number.isFinite(n)||n<=0)return '未知'; if(n>=1000000)return (n/1000000).toFixed(n%1000000?1:0)+'M'; if(n>=1000)return (n/1000).toFixed(n%1000?1:0)+'K'; return String(Math.floor(n)); }
  function metric(v,unit) { return v==null||!Number.isFinite(Number(v))||Number(v)<=0?'未观测':Number(v).toLocaleString()+unit; }
  function modelRow(m, canProbe) {
    const name=escapeHtml(m.name||m.id), status=m.ok===true?'正常':m.ok===false?'不可用':'未检测';
    const ctx=m.contextTokens?fmtTokens(m.contextTokens):'未公开', out=m.maxOutputTokens?fmtTokens(m.maxOutputTokens):'未公开';
    const conc=m.concurrency?(String(m.concurrency)+' 路安全值（实测）'+(m.concurrencyCapped?'，至少测到 '+(m.concurrencyLimit||4)+' 路，实际可能更高':'')):(m.concurrencyError?'未测（上次探测失败）':'未测');
    const rpm=m.rpm?metric(m.rpm,'/min')+(m.rpmSource==='catalog'?'（目录）':'（响应头）'):'未观测（等真实请求响应头）';
    const tpm=m.tpm?metric(m.tpm,' tokens/min')+(m.tpmSource==='catalog'?'（目录）':'（响应头）'):(m.itpm||m.otpm?'输入 '+metric(m.itpm,' tokens/min')+' · 输出 '+metric(m.otpm,' tokens/min'):'未观测（等真实请求响应头）');
    const projectTpm=m.projectTpm?' · 项目TPM '+metric(m.projectTpm,' tokens/min'):'';
    const tags=(m.tags||[]).map(t=>'<span class="apiModelTier">'+escapeHtml(t)+'</span>').join('');
    const test=(canProbe&&m.ok===true&&!m.concurrency&&m.grp!=='image'&&m.grp!=='video')?'<button type="button" class="apiProbe" data-probe-model="'+escapeHtml(m.id)+'">轻量探测并发（最多 24 个短请求）</button>':'';
    const observed=[];
    if(m.concurrencyObservedAt) observed.push('并发 '+new Date(m.concurrencyObservedAt).toLocaleString());
    if(m.rateObservedAt) observed.push('额度 '+new Date(m.rateObservedAt).toLocaleString());
    const source=(m.contextTokens||m.maxOutputTokens?'上下文/最大输出：模型目录':'上下文/最大输出：服务商未公开')+'；并发：实测安全值；RPM/TPM：服务商返回的限额响应头'+(observed.length?'；最近观测：'+observed.join(' / '):'');
    return '<div class="apiModel"><div class="apiModelHead"><span class="apiModelName">'+name+'</span><span class="apiModelTier">'+escapeHtml(TIER_LABEL[m.grp]||'模型')+'</span>'+tags+'<span style="margin-left:auto;color:'+(m.ok===true?'#16a064':m.ok===false?'#d44':'#999')+'">'+status+'</span></div>'
      +'<div class="apiModelMetrics">上下文 <b>'+ctx+'</b> · 最大输出 <b>'+out+'</b><br>并发上限 <b>'+conc+'</b> · RPM <b>'+rpm+'</b> · TPM <b>'+tpm+projectTpm+'</b></div><div class="apiModelSource">'+escapeHtml(source)+'</div>'+test+'</div>';
  }
  function paintCat(row) {
    const c=catOf(row),box=row.querySelector('.apiCat'); if(!box)return; const all=c.models||[]; box.hidden=!all.length; if(!all.length)return;
    const okN=all.filter(m=>m.ok===true).length,badN=all.filter(m=>m.ok===false).length;
    row.querySelector('.apiSum').textContent=all.length+' 个模型'+(okN||badN?' · '+okN+' 可用'+(badN?' · '+badN+' 不可用':''):' · 未检测');
    const shown=all.slice(0,100), canProbe=true; row.querySelector('.apiModels').innerHTML=shown.map((m)=>modelRow(m,canProbe)).join('')+(all.length>shown.length?'<div class="apiSub">另有 '+(all.length-shown.length)+' 个模型未展开（避免页面过长）</div>':'');
  }
  function setCat(row, models) { const c = catOf(row); c.models = models || []; paintCat(row); }
  function rowHtml(p, builtin) {
    const cls = p.ok === true ? 'ok' : p.ok === false ? 'bad' : 'chk';
    const sub = (p.models && p.models.length) ? '' : (builtin ? '' : (p.hint || '') + (p.modelCount ? ' · ' + p.modelCount + ' 个模型' : ''));
    return '<div class="apiCard apiRow" data-p="' + escapeHtml(p.provider) + '" data-sub="' + escapeHtml(sub) + '"' + (builtin ? ' data-b="1"' : '') + '>'
      + '<div class="apiT"><span class="nm">' + escapeHtml(p.label) + '</span><span class="apiSt"><i class="apiDot ' + cls + '"></i><em style="font-style:normal">' + ST[cls] + '</em></span>'
      + '<span class="apiAct"><button type="button" class="apiBtn red" data-act="del">删除</button></span></div>'
      + '<div class="apiCat" hidden><div class="apiSum apiSub"></div><div class="apiModels"></div></div>'
      + '<div class="apiSub apiNote"' + (sub ? '' : ' hidden') + '>' + escapeHtml(sub) + '</div></div>';
  }
  function paintList(d) {
    const list = $('apiList'); if (!list) return;
    const mine = d.providers || [], bi = d.builtin || [];
    list.innerHTML = bi.map((p) => rowHtml(p, true)).join('') + mine.map((p) => rowHtml(p, false)).join('')
      || '<div class="apiEmpty">还没有 API</div>';
    list.querySelectorAll('.apiRow').forEach((row) => {
      const p = row.dataset.p, builtin = !!row.dataset.b;
      const rec = (builtin ? bi : mine).find((x) => x.provider === p);
      setCat(row, rec && rec.models);
      row.querySelectorAll('[data-probe-model]').forEach((probeBtn) => {
        probeBtn.onclick = async () => {
          const model = probeBtn.getAttribute('data-probe-model'); probeBtn.disabled = true; probeBtn.textContent = '正在探测…';
          try {
            const r = await api('POST', '/api/userkeys/capability-probe', { provider: p, model, builtin: !!row.dataset.b });
            paintList(await api('GET', '/api/userkeys'));
            toast(r.result && r.result.skipped ? r.result.reason : (r.result && r.result.safe ? ('并发探测完成：安全并发 ' + r.result.safe + ' 路') : '探测完成，已更新能力数据'));
          } catch (e) { probeBtn.disabled = false; probeBtn.textContent = '重试轻量探测'; toast((typeof friendlyErr === 'function' ? friendlyErr(e) : e.message) || '能力探测失败'); }
        };
      });
      const del = row.querySelector('[data-act="del"]');
      // 不用 confirm()：手机浏览器常把它拦掉。改成再点一次确认
      let armed = 0;
      del.onclick = async () => {
        if (!armed) {
          armed = setTimeout(() => { armed = 0; del.className = 'apiBtn red'; del.textContent = '删除'; }, 3000);
          del.className = 'apiBtn red sure'; del.textContent = '确认'; return;
        }
        clearTimeout(armed); armed = 0; del.disabled = true;
        try {
          await api('POST', '/api/userkeys/delete', builtin ? { provider: p, builtin: true } : { provider: p });
          paintList(await api('GET', '/api/userkeys')); refreshModels(); toast('已删除');
        } catch (e) { del.disabled = false; del.className = 'apiBtn red'; del.textContent = '删除'; toast((typeof friendlyErr === 'function' ? friendlyErr(e) : e.message) || '删除失败'); }
      };
    });
  }
  function showDetect(html) { const el = $('apiDetect'); if (el) el.innerHTML = html; }
  function detectNow() {
    const inp = $('apiKeyIn'), btn = $('apiSave'); if (!inp || !btn) return;
    const key = inp.value.trim(), my = ++detectSeq;
    detected = null; btn.disabled = true;
    if (key.length < 16) { showDetect(key ? '继续粘贴完整的 Key…' : ''); return; }
    showDetect('<span class="apiDot chk"></span> 检测中…');
    api('POST', '/api/userkeys/detect', { key }).then((r) => {
      if (my !== detectSeq) return;
      detected = r;
      if (!r.provider) { showDetect('<span class="apiDot bad"></span> 无法识别这个 Key' + (r.error ? '<br><small>' + escapeHtml(r.error) + '</small>' : '')); return; }
      btn.disabled = false;
      showDetect(r.ok
        ? '<span class="apiDot ok"></span> ' + escapeHtml(r.label) + ' 正常' + (r.modelCount ? ' · ' + r.modelCount + ' 个模型' : '')
        : '<span class="apiDot bad"></span> ' + escapeHtml(r.label) + ' 异常' + (r.error ? '：' + escapeHtml(String(r.error).slice(0, 120)) : ''));   // 把具体原因也显示出来
    }).catch((e) => { if (my === detectSeq) showDetect('<span class="apiDot bad"></span> 检测失败'); });
  }

  let buildSeq = 0;
  async function build(host) {
    const mine = ++buildSeq;   // 只认最新一次：旧的请求回来也不会乱写
    host.innerHTML = '<div class="apiWrap">'
      + '<div class="apiH">添加 API</div>'
      + '<div class="apiAdd"><input id="apiKeyIn" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="粘贴 API Key"><button type="button" class="apiBtn go" id="apiSave" disabled>保存</button></div><div class="apiDetect" id="apiDetect"></div>'
      + '<div class="apiH mt">已添加的 API</div><div id="apiList"><div class="apiEmpty">加载中…</div></div></div>';
    const inp = $('apiKeyIn');
    inp.oninput = () => { clearTimeout(detectTimer); detectTimer = setTimeout(detectNow, 600); };
    inp.onpaste = () => { clearTimeout(detectTimer); detectTimer = setTimeout(detectNow, 80); };
    $('apiSave').onclick = async () => {
      const key = inp.value.trim(); if (!key || !detected || !detected.provider) return;
      $('apiSave').disabled = true;
      try {
        const r = await api('POST', '/api/userkeys/save', { key });
        inp.value = ''; detected = null; showDetect(''); detectSeq++;
        paintList(await api('GET', '/api/userkeys')); pollModels(0);
        toast(r.ok ? r.label + ' 已保存，正在自动检测模型…' : r.label + ' 已保存，但检测异常');
      } catch (e) { toast((typeof friendlyErr === 'function' ? friendlyErr(e) : e.message) || '保存失败'); $('apiSave').disabled = false; }
    };
    try {
      const d = await api('GET', '/api/userkeys');
      if (mine === buildSeq) paintList(d);   // 检测不用在这里触发：服务器第一次见到某家 API 会自动测一次（谷歌除外），之后只有点「检测」才重测
    } catch (e) {
      const l = $('apiList'); if (l && mine === buildSeq) l.innerHTML = '<div class="apiEmpty">读取失败，收起再展开重试</div>';
    }
  }

  // 「API」档展开时调用：没登录先提示登录
  function mount(host) {
    if (!me) { host.innerHTML = '<div class="apiEmpty">请先登录，再添加你自己的 API</div>'; return; }
    build(host);
  }

  window.ApiUI = { refreshModels, mount, autoCheck: () => pollModels(0) };
  refreshModels();
})();
