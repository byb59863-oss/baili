/* 白莉聊天 × Aegnt：聊天里的执行步骤显示：模型调工具 / 画图时，实时显示「执行任务中」和每一步。
 * - 界面：「执行任务中 12s 35%」+ 彩色发光旋转圆圈（顺时针），点开能看到每一步调了哪个工具、哪个模型、结果成功还是失败
 * - 白莉自己知道：生图用的是哪个模型（来自工具返回的真实模型名，不再靠猜）
 * - 工具直接交给聊天模型，由它在同一次回复里自己决定调不调（联网搜索 / 读网页 / 跑代码 / 回测；画图由绘图导演处理，同样显示步骤和模型）
 * - 用的模型 = 聊天界面里选的模型；没调工具时和原来的聊天完全一样
 * 共用 index.html 的全局作用域（ui / history / log / put / toast / access / me …），在 rail-ui.js 之后加载即可。
 */
(function () {
  'use strict';

  // ---------- 发光圆圈 + 时间线（样式在 index.html 的 .glow-ring / .cag-*） ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TOOL_LABEL = {
    web_search: '联网搜索', analyze_url: '读取网页', generate_image: '生成图片', generate_video: '生成视频', media_special: '专用媒体模型', set_avatar: '更换头像',
    generate_view: '生成页面', generate_html_page: '生成网页', edit_html_page: '修改网页', build_3d_model: '构建 3D 场景',
    run_code: '运行代码', forge_tool: '制造工具', repair_tool: '修复工具',
    edit_file: '修改代码', write_file: '写入代码', restore_file: '恢复代码文件', send_images: '发送图片', account_save: '保存账号', account_lookup: '查找已存账号', load_skill: '读取技能说明',
    read_attachment: '读取附件', read_file: '读取文件', list_files: '列出文件', grep_code: '搜索代码', project_map: '项目结构', check_syntax: '检查语法',
    file_library_list: '查看文件库', file_library_read: '读取文件库', file_library_send: '发送文件', file_library_delete: '删除文件', download_to_library: '保存到文件库', send_download_link: '生成下载卡片',
    list_klines: '查看K线列表', klines: '读取K线', delegate: '团队并行协作',
    browser: '浏览器', review_content: '复核内容', score_output: '评分', download_video: '下载视频', video_status: '查询下载进度',
    phone_control: '手机操控', douyin_login: '抖音登录', recall_conversation: '检索历史档案', vpn_subscription: 'VPN 订阅', vpn_panel: 'VPN 面板', api_card: 'API 卡片', api_settings: 'API 设置', console_ops: '权限控制台', chat_card: '发卡片', goal_done: '确认目标达成', goal_wait: '持续等待监控', final_answer: '整理答案',
  };
  const fmtDur = (ms) => { const s = Math.max(0, Math.round((Number(ms) || 0) / 1000)), m = Math.floor(s / 60); return m ? (m + 'm' + (s % 60) + 's') : (s + 's'); };
  // 工具调用摘要：说清「在做什么」（搜什么 / 读哪段 / 改哪个文件），不再只是一串 JSON
  function toolGist(tool, a) {
    a = a || {};
    const cut = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').slice(0, n || 160);
    switch (tool) {
      case 'grep_code': return '搜索「' + cut(a.pattern, 80) + '」' + (a.path ? ' · 范围 ' + cut(a.path, 80) : '') + (a.regex ? ' · 正则' : '');
      case 'read_file': return cut(a.path, 120) + (a.start_line ? ' · 第 ' + a.start_line + (a.end_line ? '–' + a.end_line : ' 行起') + ' 行' : ' · 从头读');
      case 'list_files': return '列出 ' + (cut(a.path, 120) || '项目根目录') + (a.depth ? ' · 深度 ' + a.depth : '');
      case 'project_map': return '项目结构 · ' + (cut(a.path, 120) || '项目根目录');
      case 'check_syntax': return '语法检查 · ' + cut(a.path, 120);
      case 'edit_file': return cut(a.path, 120) + ' · 替换' + (a.replace_all ? '全部匹配' : '一处') + (a.reason ? ' · ' + cut(a.reason, 100) : '');
      case 'write_file': return cut(a.path, 120) + ' · 写入 ' + String(a.content || '').length + ' 字';
      case 'restore_file': return cut(a.path, 120) + (a.backup ? ' · 恢复备份 ' + cut(a.backup, 60) : ' · 恢复最近备份');
      case 'web_search': return '搜索：' + cut(a.query || a.q, 160);
      case 'analyze_url': case 'browser': return cut(a.url || a.action, 160) || gist(a);
      case 'generate_html_page': case 'edit_html_page': case 'generate_view': return cut(a.filename, 80) + (a.prompt ? ' · ' + cut(a.prompt, 100) : '');
      case 'klines': return cut(a.symbol, 40) + ' ' + cut(a.interval, 10);
      case 'delegate': return cut(a.task || a.goal || a.prompt, 160) || gist(a);
      default: return gist(a);
    }
  }
  // 修改代码：红色 - 是旧内容，绿色 + 是新内容（每段最多 500 字，手机上可滚动）
  function diffHtml(a) {
    a = a || {};
    const block = (t, sign, col) => String(t || '').slice(0, 500).split('\n').map((l) => '<span style="color:' + col + '">' + sign + ' ' + esc(l) + '</span>').join('\n');
    return '<pre style="margin:6px 0 0;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-all;background:#0f1115;border-radius:8px;padding:8px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace">' + block(a.old_str, '-', '#ff8a8a') + '\n' + block(a.new_str, '+', '#8ef0a8') + '</pre>';
  }
  // 结果摘要：返回多少行、多少字；grep 还给出大约多少处匹配
  function resultMeta(d) {
    const p = String(d.preview || ''); const lines = p ? p.split('\n').length : 0;
    return (d.ok ? '返回 ' : '错误信息 ') + lines + ' 行 · ' + p.length + ' 字' + (d.ok && d.tool === 'grep_code' ? ' · 约 ' + lines + ' 处匹配' : '');
  }
  function gist(args) {
    if (args == null) return '';
    if (typeof args === 'string') return args.replace(/\s+/g, ' ').slice(0, 140);
    if (Array.isArray(args.tasks) && args.tasks.length) {
      return '同时派出 ' + args.tasks.length + ' 名专职员工：' + args.tasks.map((t) => (t && t.worker) || '').filter(Boolean).join(' / ');
    }
    for (const k of ['query', 'url', 'prompt', 'filename', 'name', 'path', 'pattern', 'code', 'text']) {
      if (typeof args[k] === 'string' && args[k].trim()) return args[k].replace(/\s+/g, ' ').slice(0, 140);
    }
    try { const j = JSON.stringify(args); return j === '{}' ? '' : j.slice(0, 140); } catch (_) { return ''; }
  }
  // ===== 执行日志视觉层：图标 / 标题 / 内容结构（toolGist、diffHtml、resultMeta 保持原样，测试依赖它们）=====
  const TOOL_CAT = {
    read_file: 'read', read_attachment: 'read', list_files: 'read', project_map: 'read', recall_conversation: 'read',
    file_library_list: 'read', file_library_read: 'read',
    grep_code: 'search', web_search: 'search',
    analyze_url: 'web', download_video: 'web', video_status: 'web', send_download_link: 'web',
    edit_file: 'edit', write_file: 'edit', restore_file: 'edit', edit_html_page: 'media',
    run_code: 'run', check_syntax: 'run',
    browser: 'browser', phone_control: 'browser', douyin_login: 'browser',
    generate_image: 'media', generate_video: 'media', media_special: 'media', generate_view: 'media',
    generate_html_page: 'media', build_3d_model: 'media', send_images: 'media', set_avatar: 'media',
    klines: 'data', list_klines: 'data',
    delegate: 'team',
    review_content: 'verify', score_output: 'verify', goal_done: 'verify', goal_wait: 'verify',
    forge_tool: 'forge', repair_tool: 'forge',
    file_library_send: 'file', download_to_library: 'file', chat_card: 'file',
    final_answer: 'result', vpn_subscription: 'other', vpn_panel: 'other', api_card: 'other', api_settings: 'other', console_ops: 'other',
  };
  const ICON_PATH = {
    read: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
    edit: '<path d="M4 20l4-1L19 8l-3-3L5 16z"/><path d="M14 6l3 3"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    run: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
    web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
    browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>',
    media: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-8 8"/>',
    data: '<path d="M4 20V4M4 20h16"/><path d="M8 16v-5M12 16V8M16 16v-3"/>',
    team: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5a3 3 0 010 6M21 20c0-2.6-1.7-4.8-4-5.6"/>',
    verify: '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
    forge: '<path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 005.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
    file: '<path d="M3 6h6l2 2h10v11H3z"/>',
    result: '<path d="M5 12l5 5L20 7"/>',
    think: '<path d="M12 3a6 6 0 00-6 6c0 2 1 3 2 4v2h8v-2c1-1 2-2 2-4a6 6 0 00-6-6z"/><path d="M10 19h4"/>',
    other: '<circle cx="12" cy="12" r="4"/>',
  };
  const svgIco = (k) => '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON_PATH[k] || ICON_PATH.other) + '</svg>';
  // 标题：「动作 · 对象」；原始工具名不进标题（在「原始数据」里看）
  function toolTitle(tool, a) {
    a = a || {};
    const cut = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').slice(0, n || 80);
    const label = TOOL_LABEL[tool] || tool || '工具';
    let obj;
    if (tool === 'grep_code') obj = '「' + cut(a.pattern, 60) + '」' + (a.path ? ' · ' + cut(a.path, 40) : '');
    else if (tool === 'web_search') obj = cut(a.query || a.q, 80);
    else obj = toolGist(tool, a);
    return obj ? label + ' · ' + obj : label;
  }
  // 入参：键值列表（不是 JSON）；正文类参数（代码、内容）另外用代码框展示
  const HIDE_ARG = { old_str: 1, new_str: 1, content: 1, code: 1, text: 1 };
  function argsHtml(a) {
    if (a == null || a === '') return '<div class="cag-empty">（无参数）</div>';
    if (typeof a !== 'object') return '<div class="cag-kv"><span class="cag-v">' + esc(String(a).slice(0, 400)) + '</span></div>';
    const keys = Object.keys(a).filter((k) => !HIDE_ARG[k] && a[k] !== '' && a[k] != null);
    if (!keys.length) return '<div class="cag-empty">（无参数）</div>';
    return keys.slice(0, 12).map((k) => {
      const v = typeof a[k] === 'object' ? JSON.stringify(a[k]) : String(a[k]);
      return '<div class="cag-kv"><span class="cag-k">' + esc(k) + '</span><span class="cag-v">' + esc(v.slice(0, 300)) + '</span></div>';
    }).join('');
  }
  // 长输出：超过 30 行只留头 12 行和尾 6 行，中间点一下展开；超长文本截到 6000 字
  function outHtml(text, hl, cls) {
    let s = String(text == null ? '' : text), more = '';
    if (s.length > 6000) { more = '…（超出部分见「原始数据」）'; s = s.slice(0, 6000); }
    const lines = s.split('\n');
    const c = 'cag-out' + (cls ? ' ' + cls : '');
    const mk = (arr) => arr.map((l) => { let h = esc(l); if (hl) h = h.split(esc(hl)).join('<mark class="cag-hl">' + esc(hl) + '</mark>'); return h; }).join('\n');
    if (lines.length <= 30) return '<pre class="' + c + '">' + mk(lines) + esc(more) + '</pre>';
    return '<pre class="' + c + '">' + mk(lines.slice(0, 12)) + '</pre>' +
      '<details class="cag-more"><summary>展开中间 ' + (lines.length - 18) + ' 行</summary><pre class="' + c + '">' + mk(lines.slice(12, -6)) + '</pre></details>' +
      '<pre class="' + c + '">' + mk(lines.slice(-6)) + esc(more) + '</pre>';
  }
  function toolDetailHtml(tool, a) {
    let h = '<div class="cag-sec"><div class="cag-seclabel">入参</div>' + argsHtml(a);
    if (tool === 'edit_file') h += diffHtml(a);
    else if (a && typeof a === 'object') {
      const body = a.code || a.content || a.new_str || a.text;
      if (body) h += outHtml(typeof body === 'string' ? body : JSON.stringify(body, null, 2), '', 'cag-code');
    }
    return h + '</div>';
  }
  // 从工具返回的预览里挑出「用了哪个模型」，显示在这一步上
  function modelOf(preview) {
    const s = String(preview || '');
    const m = /"model"\s*:\s*"([^"]{2,60})"/.exec(s);
    return m ? m[1] : '';
  }


  // ---------- 实时浏览器小窗：悬浮在页面最上层（不随聊天滚动）；画面走 WebSocket 推过来，鼠标操作走 WebSocket 发回去 ----------
  // 服务器：aegnt-live.js（/api/aegnt/live/ws?sid=…）。AI 在跑时只能看；点左边状态文字「Ai操作中」接管，再点「你在操作」交还。
  // 界面（按设计稿）：一条细标题栏 ● 状态  FPS  画质  Cookie  刷新  放大  ⌄ ；下面就是画面，没有日志、输入框、缩放角。
  // 操作全部用「虚拟鼠标」：手指滑动 = 移动鼠标，轻点 = 点击，长按后滑动 = 按住拖动（滑块验证码），两指滑动 = 滚动页面。
  (function injectLiveCss() {
    if (document.getElementById('cl-css')) return;
    const st = document.createElement('style'); st.id = 'cl-css';
    st.textContent =
      '.cl{transition:background-color .3s ease;--cl-bg:#fff;--cl-fg:#111;--cl-sub:#444;box-sizing:border-box;position:fixed;z-index:35;border:0;border-radius:12px;overflow:hidden;background:var(--cl-bg);color:var(--cl-fg);box-shadow:0 6px 22px rgba(0,0,0,.2);touch-action:none;will-change:transform}' +
      '.cl-bar{transition:background-color .3s ease;display:flex;align-items:center;gap:2px;height:20px;padding:3px 4px 0 8px;background:var(--cl-bg);cursor:grab;touch-action:none;-webkit-user-select:none;user-select:none;font-size:12px;color:var(--cl-fg)}' +
      '.cl.drag .cl-bar{cursor:grabbing}' +
      '.cl-dot{flex:none;width:8px;height:8px;border-radius:50%;background:#22c55e;transition:opacity .25s ease}' +
      '.cl.end .cl-dot{background:#999}' +
      '.cl-items{flex:1;min-width:0;display:flex;align-items:center;gap:2px;overflow:hidden;touch-action:none}' +
      '.cl-it{flex:none;border:0;background:transparent;color:var(--cl-fg);font:inherit;line-height:17px;padding:0 6px;white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
      '.cl-it:active{opacity:.5}' +
      '.cl-st{font-weight:600;padding-left:6px}.cl-fps{cursor:pointer;color:var(--cl-sub);font-variant-numeric:tabular-nums}.cl-it[hidden]{display:none}' +
      '.cl-diag{display:none;padding:2px 8px 3px;background:var(--cl-bg);color:var(--cl-sub);font-size:11px;line-height:15px;font-variant-numeric:tabular-nums;white-space:normal;word-break:break-all}.cl-diag.on{display:block}' +
      '.cl-vfix{position:fixed;z-index:851;width:40px;height:40px;border:0;padding:0;background:transparent;color:var(--cl-fg,#111);display:grid;place-items:center;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
      '.cl-vfix svg{width:22px;height:22px;transition:transform .2s}.cl-vfix.min svg{transform:rotate(180deg)}' +
      '.cl-ask{padding:5px 10px;background:#fff7e6;color:#8a5a00;font-size:12.5px;line-height:18px}.cl-ask:empty{display:none}' +
    '.cl-input{display:none;align-items:center;gap:6px;height:42px;box-sizing:border-box;padding:4px 8px;background:var(--cl-bg)}.cl-input.on{display:flex}.cl-input input{flex:1;min-width:0;height:30px;box-sizing:border-box;border:1px solid rgba(127,127,127,.4);border-radius:8px;padding:0 8px;font-size:14px;background:#fff;color:#111}.cl-input button{flex:none;height:30px;padding:0 10px;border:0;border-radius:8px;font-size:13px;background:#7c5cff;color:#fff}' +
      '.cl-view{position:relative;overflow:hidden;background:var(--cl-bg);line-height:0;border:0}' +
      '.cl-view canvas{display:block;width:100%;height:auto;background:var(--cl-bg);touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;transform-origin:0 0}' +
      '.cl-cur{position:absolute;left:0;top:0;width:22px;height:22px;pointer-events:none;z-index:3;display:none;filter:drop-shadow(0 0 2px rgba(0,0,0,.8))}.cl-cur.on{display:block}.cl-cur.hold{filter:drop-shadow(0 0 5px #e8509a) drop-shadow(0 0 2px rgba(0,0,0,.8))}.cl-cur.scr{filter:drop-shadow(0 0 5px #2b7fff) drop-shadow(0 0 2px rgba(0,0,0,.8))}' +
      '.cl.min{display:none}' +
      /* 第 2 个窗口：缩成小窗叠在主窗口右下角，点一下和主窗口互换 */
      ".cl.pip{z-index:36;border:2px solid rgba(255,255,255,.92);border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.38);cursor:pointer}" +
      '.cl.pip .cl-bar,.cl.pip .cl-diag,.cl.pip .cl-ask,.cl.pip .cl-input{display:none!important}.cl.pip .cl-view{pointer-events:none}.cl.pip .cl-cur{display:none}' +
      /* 「导入登录 Cookie」窗口里的按钮样式 */
      '.cl-btn{flex:none;border:0;border-radius:999px;padding:4px 10px;font-size:12px;font-weight:700;background:var(--pink,#e8509a);color:#fff;cursor:pointer;-webkit-tap-highlight-color:transparent;white-space:nowrap}' +
      '.cl-btn.ghost{background:#e9e9ee;color:#333}.cl-btn[hidden]{display:none}';
    document.head.appendChild(st);
  })();

  // 窗口默认位置和大小（高度由画面比例决定）。按设计稿（屏幕宽 1080）：电脑画面左边对齐 ≡ 图标；手机画面宽约 430。
  // 顶部紧贴页面标题那一行的下面（设计稿里窗口顶边就在「新对话」正下方），所以直接量标题的位置，不写死像素。每次打开 / 切换画面都回到这个位置。
  const DEFAULT_GEO = {
    mobile:  { l: 27 / 1080, w: 430 / 1080, minW: 240 },
    desktop: { l: 40 / 1080, w: 920 / 1080 },   // 电脑画面左边对齐「≡ 对话记录」图标，宽度占屏幕约 85%
  };
  const defaultGeo = (mode) => {
    const vw = window.innerWidth || 412, vh = window.innerHeight || 800, d = DEFAULT_GEO[mode === 'desktop' ? 'desktop' : 'mobile'];
    // 设计稿：窗口顶边离浏览器画面顶部 100 / 2090（屏幕高度比例）
    const l = Math.max(4, Math.round(vw * d.l));
    // 电脑画面：左边直接量「≡」图标的实际位置来对齐（量不到时用上面的比例）；高度按画面比例跟着变
    let left = l;
    if (mode === 'desktop') {
      const icon = document.querySelector('#v2Hist svg path'), r = icon && icon.getBoundingClientRect();
      if (r && r.width) left = Math.round(r.left - 1);   // 减去线条圆头露出的约 1px
    }
    const w = Math.round(mode === 'desktop' ? vw * d.w : Math.max(d.minW, vw * d.w));
    return { l: left, t: Math.max(42, Math.round(vh * 0.0478) + 7), w };
  };
  try { localStorage.removeItem('cl.geo.v2'); } catch (_) {}   // 清掉旧版记下的位置

  let curLive = null;
  // 同一个账号可以同时开多个互相独立的浏览器窗口（后端 slot 编号 1、2…）：每个编号一个悬浮窗，按编号从上到下叠放
  const liveBySlot = new Map();   // slot -> api
  const liveList = () => [...liveBySlot.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  // 多个窗口：只有一个「主窗口」完整显示（标题栏、可操作），其余的缩成小窗叠在主窗口右下角（不显示编号），点小窗就和主窗口互换。收起按钮 ⌄ 只跟着主窗口
  let frontSlot = null;
  function syncLiveUi() {
    liveList().forEach((a) => { try { a.slotEl.style.display = 'none'; a.vbtn.style.display = a.el.classList.contains('pip') ? 'none' : ''; } catch (_) {} });
  }
  function placePips() {   // 小窗贴着主窗口右下角（离边 8px），多个小窗从右往左排
    try {
      const list = liveList(), main = list.find((a) => !a.el.classList.contains('pip'));
      if (!main) return;
      const pips = list.filter((a) => a !== main && a.el.classList.contains('pip'));
      if (!pips.length) return;
      const n = pips.length, pw = Math.round(main.geo.w * (n === 1 ? 0.4 : n === 2 ? 0.3 : 0.24)), edge = 8, gap = 6;
      const mainBottom = main.geo.t + main.el.offsetHeight;
      let right = main.geo.l + main.geo.w - edge;
      pips.forEach((a) => {
        a.el.style.width = pw + 'px'; a.el.style.left = (right - pw) + 'px';
        a.el.style.top = Math.max(main.geo.t, mainBottom - edge - a.el.offsetHeight) + 'px';
        right -= pw + gap;
      });
    } catch (_) { /* 排版失败不影响窗口使用 */ }
  }
  function arrangeLives() {
    try {
      const list = liveList();
      if (!list.length) return;
      const main = list.find((a) => a.slot === frontSlot) || list[0];
      frontSlot = main.slot;
      list.forEach((a) => { a.autoGeo = null; a.el.classList.toggle('pip', list.length > 1 && a !== main); });
      main.applyGeo();   // 先排主窗口（小窗的位置依赖它的大小）
      list.forEach((a) => { if (a !== main) a.applyGeo(); });
      syncLiveUi();
    } catch (_) { /* 排版失败不影响窗口使用 */ }
  }
  const setFront = (a) => { frontSlot = a.slot; arrangeLives(); };
  /** 任务页「接管」按钮用：同一个会话的窗口已经开着就展开，否则按服务器给的 sid 连上去 */
  window.__openLiveWin = (d) => { try { const slot = Number(d && d.slot) || 1, ex = liveBySlot.get(slot); if (d && d.sid && ex && ex.sid === d.sid && ex.alive()) { ex.expand(); return true; } if (d && d.sid) { makeLive(d); return true; } } catch (_) { /* 窗口组件出错：返回 false，任务页会提示 */ } return false; };
  /** 对话顶部任务条用：点一下弹出任务正在用的浏览器窗口（排到最前面），再点收起（页面和登录状态都还在，只是不显示） */
  window.__showLiveWin = (d) => { try { const ok = window.__openLiveWin(d); const a = liveBySlot.get(Number(d && d.slot) || 1); if (a && a.alive()) { a.expand(); setFront(a); } return !!ok; } catch (_) { return false; } };
  window.__liveShown = (slot) => { try { const a = liveBySlot.get(Number(slot) || 1); return !!(a && a.alive() && a.el.isConnected && !a.el.classList.contains('min')); } catch (_) { return false; } };
  window.__hideLiveWin = (slot) => { try { const a = liveBySlot.get(Number(slot) || 1); if (a) { a.setMin(true); return true; } } catch (_) { /* 窗口已经没了 */ } return false; };
  /** 浏览器窗口现在的位置和大小（没有窗口时给默认位置）：任务的执行日志弹窗要和它一样大 */
  window.__clRect = () => {
    try {
      const main = liveList().find((a) => a.alive() && a.el.isConnected && !a.el.classList.contains('min') && !a.el.classList.contains('pip'));
      if (main) { const r = main.el.getBoundingClientRect(); if (r.width > 40 && r.height > 40) return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; }
    } catch (_) { /* 量不到就用默认 */ }
    const g = defaultGeo('desktop'), vh = window.innerHeight || 800;
    return { l: g.l, t: g.t, w: g.w, h: Math.min(Math.round(g.w * 0.66), Math.round(vh * 0.62)) };
  };
  window.__clBottom = () => { let b = 0; liveBySlot.forEach((a) => { try { b = Math.max(b, a.reserve()); } catch (_) {} }); return b; };
  function makeLive(d) {
    const slot = Number(d.slot) || 1;
    { const prev = liveBySlot.get(slot); if (prev) { liveBySlot.delete(slot); if (curLive === prev) curLive = null; prev.release('已转移到新窗口'); prev.el.remove(); } }   // 只替换同一个编号的窗口，别的窗口不动
    let W = Number(d.w) || 1280, H = Number(d.h) || 800;
    let curMode = d.mode === 'desktop' || d.mode === 'mobile' ? d.mode : (W >= 800 ? 'desktop' : 'mobile');   // 当前是手机画面还是电脑画面
    const el = document.createElement('div');
    el.className = 'cl ai';
    el.innerHTML =
      '<div class="cl-bar"><span class="cl-dot"></span><span class="cl-slot" style="display:none;flex:none;font-size:13px;font-weight:700;padding:0 3px 0 2px"></span>' +
        '<div class="cl-items"><button class="cl-it cl-st" data-a="st">连接中…</button><span class="cl-it cl-fps" data-a="fps">FPS:--</span>' +
        '<button class="cl-it" data-a="q">画质:自动</button><button class="cl-it" data-a="cookie">Cookie</button><button class="cl-it" data-a="reload">刷新</button><button class="cl-it" data-a="zoom">放大</button></div>' +
        '</div>' +
      '<div class="cl-diag"></div>' +
      '<div class="cl-ask"></div>' +
      '<div class="cl-view"><canvas width="' + W + '" height="' + H + '"></canvas></div>' +
        '<div class="cl-input"><input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入…"><button type="button" class="cl-in-send">发送</button><button type="button" class="cl-in-enter">回车</button></div>';
    const q = (s) => el.querySelector(s);
    const cv = q('canvas'), g = cv.getContext('2d'), view = q('.cl-view'), stEl = q('.cl-st'), fpsEl = q('.cl-fps'), askEl = q('.cl-ask'), diagEl = q('.cl-diag'), bar = q('.cl-bar'), dot = q('.cl-dot'), slotEl = q('.cl-slot');
    // 右上角 v：固定在设计稿的位置（标题行右侧），点一下收起 / 展开整个弹窗
    const vbtn = document.createElement('button'); vbtn.type = 'button'; vbtn.className = 'cl-vfix'; vbtn.setAttribute('aria-label', '收起 / 展开弹窗');
    vbtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
    const placeV = () => { const vw = window.innerWidth || 412, vh = window.innerHeight || 800; vbtn.style.left = Math.round(vw * 870 / 1080 - 20) + 'px'; vbtn.style.top = Math.round(vh * 0.0407 - 20) + 'px'; };
    placeV();
    // 背景/字色跟随网页：从 body 往上找第一个不透明的背景色，字色按背景亮度保证看得清（黑底不会黑字）
    const parseRgb = (c) => { const m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
    const pageColors = () => {
      let bg = null;
      for (let n = document.body; n; n = n.parentElement) { const c = parseRgb(getComputedStyle(n).backgroundColor); if (c && c.a > 0.5) { bg = c; break; } }
      if (!bg) bg = (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) ? { r: 20, g: 20, b: 24, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
      const lum = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255, dark = lum < 0.5;
      return { bg: 'rgb(' + bg.r + ',' + bg.g + ',' + bg.b + ')', fg: dark ? '#f2f2f5' : '#111', sub: dark ? '#b4b4bc' : '#444', dark };
    };
    let barFromFrame = false;
    const syncTheme = () => {
      const c = pageColors();
      vbtn.style.setProperty('--cl-fg', c.fg);   // 窗口外的 ⌄ 跟聊天页
      if (!barFromFrame) paintBar(c.bg, c.fg, c.sub, c.dark);   // 还没收到画面时先用聊天页的颜色
    };
    // 标题栏 / 窗口底色跟随直播画面里网页的顶部颜色（白网页白底黑字、深色网页深底浅字），字色按亮度自动切换
    const paintBar = (bg, fg, sub, dark) => {
      el.style.setProperty('--cl-bg', bg); el.style.setProperty('--cl-fg', fg); el.style.setProperty('--cl-sub', sub);
      el.style.colorScheme = dark ? 'dark' : 'light';
      askEl.style.background = dark ? '#3a2e12' : ''; askEl.style.color = dark ? '#ffd88a' : '';
    };
    let lastProbe = 0;
    // 自动识别任意网页的底色：只看画面最上面几像素（那里基本是网页自己的背景，没有文字图标），
    // 把颜色分桶数「出现最多的那一种」再取它的平均，所以纯黑网页就是纯黑，不会被导航栏里的白字 / 图标 / 搜索框拉成灰色
    const sampleBar = () => {
      const now = Date.now(); if (now - lastProbe < 500 || !cv.width) return; lastProbe = now;
      try {
        const w = cv.width, h = Math.max(2, Math.min(4, cv.height)), px = g.getImageData(0, 0, w, h).data, bins = new Map();
        let total = 0;
        for (let i = 0; i < px.length; i += 8) {   // 隔一个像素取一个，够用了
          if (px[i + 3] < 200) continue;   // 还没画上去的透明像素不算（否则会被当成黑色）
          total++;
          const key = (px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | (px[i + 2] >> 3);
          const o = bins.get(key); if (o) { o.n++; o.r += px[i]; o.g += px[i + 1]; o.b += px[i + 2]; } else bins.set(key, { n: 1, r: px[i], g: px[i + 1], b: px[i + 2] });
        }
        let best = null; bins.forEach((o) => { if (!best || o.n > best.n) best = o; });
        if (!best || total < 20 || best.n / total < 0.6) {   // 顶部是壁纸 / 照片 / 渐变，没有统一底色：用聊天页的颜色
          barFromFrame = false; const c = pageColors(); paintBar(c.bg, c.fg, c.sub, c.dark); return;
        }
        const r = Math.round(best.r / best.n), gg = Math.round(best.g / best.n), bb = Math.round(best.b / best.n);
        const lum = (0.299 * r + 0.587 * gg + 0.114 * bb) / 255, dark = lum < 0.5;
        barFromFrame = true;
        paintBar('rgb(' + r + ',' + gg + ',' + bb + ')', dark ? '#f2f2f5' : '#111', dark ? '#b4b4bc' : '#444', dark);
      } catch (_) {}
    };
    syncTheme();
    const themeMo = new MutationObserver(syncTheme);
    [document.documentElement, document.body].forEach((n) => themeMo.observe(n, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] }));
    let themeMq = null; try { themeMq = matchMedia('(prefers-color-scheme: dark)'); themeMq.addEventListener('change', syncTheme); } catch (_) {}
    // 绿点闪烁：用定时器切换透明度（不依赖 CSS 动画，手机开了「减少动画」也会闪）
    let blinkOn = true;
    const blinkTimer = setInterval(() => { if (el.classList.contains('end')) { dot.style.opacity = '.6'; return; } blinkOn = !blinkOn; dot.style.opacity = blinkOn ? '1' : '.15'; }, 550);
    const BTN = (a) => q('[data-a="' + a + '"]');
    // 虚拟鼠标光标
    const cur = document.createElement('div'); cur.className = 'cl-cur on';
    cur.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7 19 3-8 8-3z" fill="#fff" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    view.appendChild(cur);
    let cx = 0.5, cy = 0.5;           // 鼠标在网页里的位置（0~1）
    let zoom = 1, vx = 0, vy = 0;     // 放大倍数 + 当前看到的区域左上角（0~1）

    // ----- 放大：只放大鼠标所在的那一块，窗口大小不变；鼠标走到边上，看到的区域会跟着移动 -----
    const clamp01 = (v, hi) => Math.max(0, Math.min(hi, v));
    function applyView() {
      const span = 1 / zoom;
      vx = clamp01(vx, 1 - span); vy = clamp01(vy, 1 - span);
      cv.style.transform = zoom === 1 ? '' : 'scale(' + zoom + ') translate(' + (-vx * 100) + '%,' + (-vy * 100) + '%)';
      const px = (cx - vx) * zoom, py = (cy - vy) * zoom;
      cur.style.left = (px * 100) + '%'; cur.style.top = (py * 100) + '%';
      cur.style.visibility = (px < -0.02 || px > 1.02 || py < -0.02 || py > 1.02) ? 'hidden' : 'visible';
    }
    function followCursor() {
      if (zoom === 1) return;
      const span = 1 / zoom, m = 0.14 * span;
      if (cx < vx + m) vx = cx - m; else if (cx > vx + span - m) vx = cx - span + m;
      if (cy < vy + m) vy = cy - m; else if (cy > vy + span - m) vy = cy - span + m;
    }
    const ZOOMS = [1, 2, 3];
    function cycleZoom(btn) {
      const i = (ZOOMS.indexOf(zoom) + 1) % ZOOMS.length; zoom = ZOOMS[i];
      vx = cx - 0.5 / zoom; vy = cy - 0.5 / zoom;   // 以鼠标所在位置为中心
      btn.textContent = zoom === 1 ? '放大' : (zoom === ZOOMS[ZOOMS.length - 1] ? '还原' : '再放大');
      applyView();
    }
    applyView();

    // ----- 位置（悬浮：fixed，不跟聊天滚动；标题栏永远留在屏幕里，拖出去一半也能拖回来）-----
    const geo = defaultGeo(curMode);
    const applyGeo = () => {
      if (el.classList.contains('pip')) { placePips(); return; }   // 小窗的位置由主窗口决定
      const vw = window.innerWidth || 412, vh = window.innerHeight || 800;
      geo.l = Math.max(-(geo.w - 90), Math.min(vw - 90, geo.l));
      geo.t = Math.max(0, Math.min(vh - 44, geo.t));
      el.style.left = geo.l + 'px'; el.style.top = geo.t + 'px'; el.style.width = geo.w + 'px';
      if (typeof layout === 'function') layout();   // 聊天区跟着弹窗的位置 / 大小让位
      placePips();
    };
    applyGeo();
    const onResize = () => { applyGeo(); placeV(); };
    window.addEventListener('resize', onResize);
    // 拖动：整条标题栏（包括上面的文字）都能拖。拖动时只改 transform（不触发重排）+ 每帧最多更新一次，松手再写回位置；拖动期间暂停画面绘制，避免一卡一卡。
    let drag = null, dragRaf = 0, suppressUntil = 0, paused = false;
    const clampPos = (l, t) => { const vw = window.innerWidth || 412, vh = window.innerHeight || 800; return { l: Math.max(-(geo.w - 90), Math.min(vw - 90, l)), t: Math.max(0, Math.min(vh - 44, t)) }; };
    bar.addEventListener('pointerdown', (e) => { if (!e.isPrimary) return; drag = { id: e.pointerId, px: e.clientX, py: e.clientY, l: geo.l, t: geo.t, on: false, dx: 0, dy: 0 }; });
    bar.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
      if (!drag.on) { if (Math.hypot(dx, dy) < 6) return; drag.on = true; paused = true; el.classList.add('drag'); try { bar.setPointerCapture(e.pointerId); } catch (_) {} }
      const c = clampPos(drag.l + dx, drag.t + dy); drag.dx = c.l - drag.l; drag.dy = c.t - drag.t;
      if (!dragRaf) dragRaf = requestAnimationFrame(() => { dragRaf = 0; if (drag) { const tf = 'translate3d(' + drag.dx + 'px,' + drag.dy + 'px,0)'; el.style.transform = tf; liveList().forEach((a) => { if (a !== api && a.el.classList.contains('pip')) a.el.style.transform = tf; }); } });
      e.preventDefault();
    });
    const endDrag = () => {
      if (!drag) return;
      const d = drag; drag = null;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      if (!d.on) return;
      geo.l = d.l + d.dx; geo.t = d.t + d.dy; el.style.transform = ''; liveList().forEach((a) => { if (a !== api) a.el.style.transform = ''; }); applyGeo(); el.classList.remove('drag');
      suppressUntil = Date.now() + 350;   // 拖完松手不算点按钮
      paused = false; if (pendingBuf) { const b = pendingBuf; pendingBuf = null; paint(b); }
    };
    bar.addEventListener('pointerup', endDrag); bar.addEventListener('pointercancel', endDrag);

    let ws = null, closedByServer = false, released = false, retry = 0, canInput = false, aiRunning = true, taken = false, minimized = false, gotFrame = false;
    let qmode = 'auto';                       // 画质：auto 自动升降 / 0 高 / 1 中 / 2 低
    let dec = false, pendingBuf = null, frames = 0, rxN = 0, stat = null, statAt = 0, diagOn = false, lastRx = Date.now(), pingTimer = 0, connTimer = 0, diagRx = 0, diagPaint = 0;
    const QL = ['高', '中', '低'];
    const fmtKB = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + 'M' : Math.round((n || 0) / 1024) + 'K');
    const qLabel = () => '画质:' + (qmode === 'auto' ? '自动' + (stat ? '·' + QL[stat.q] : '') : QL[qmode]);
    const send = (o) => { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(o)); } catch (_) {} } };
    // 【v3.2】焦点落在可输入的元素上才显示输入框（服务端 checkFocus 广播 focus）。AI 操作中且没接管时不显示，避免和 AI 抢输入
    const inBox = el.querySelector('.cl-input'), inField = inBox.querySelector('input');
    const sendText = () => { const t = inField.value; if (!t) return; send({ t: 'text', text: t }); inField.value = ''; };
    inBox.querySelector('.cl-in-send').addEventListener('click', sendText);
    inBox.querySelector('.cl-in-enter').addEventListener('click', () => send({ t: 'key', key: 'Enter' }));
    inField.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendText(); } });
    function onFocus(m) {
      const show = !!(m && m.ed) && (!aiRunning || taken);
      inBox.classList.toggle('on', show);
      if (!show) return;
      inField.type = m.pw ? 'password' : 'text';
      inField.placeholder = m.ph || '输入…';
    }
    // 标题栏诊断：FPS = 这一秒真正画出来的帧数；丢 = 服务器这一秒因连接积压丢掉的帧。点一下 FPS 展开完整数据：
    // Chrome 出帧 → 服务器发出 → 手机收到 → 画出，哪一环掉了一眼就能看出来
    const updateDiag = () => {
      if (!diagOn) return;
      const fresh = stat && Date.now() - statAt < 3500;
      diagEl.textContent = !(ws && ws.readyState === 1) ? '未连接，重连中…' : (fresh
        ? 'Chrome出 ' + stat.chrome + ' · 发出 ' + stat.sent + ' · 收到 ' + diagRx + ' · 画出 ' + diagPaint + ' · 丢 ' + stat.drop + ' · 积压 ' + fmtKB(stat.backlog) + ' · 画质 ' + (stat.auto ? '自动' : '固定') + QL[stat.q] + (stat.restarts ? ' · 重启推流 ' + stat.restarts : '')
        : '服务器没有新数据 ' + Math.round((Date.now() - statAt) / 1000) + ' 秒了（连接可能已断）');
    };
    const fpsTimer = setInterval(() => {
      const live = ws && ws.readyState === 1 && !minimized;
      diagRx = rxN; diagPaint = frames;
      fpsEl.textContent = live ? ('FPS:' + frames + (stat && Date.now() - statAt < 3500 ? ' 丢:' + stat.drop : '')) : 'FPS:--';
      frames = 0; rxN = 0; updateDiag();
    }, 1000);

    let lastFrameW = 0, lastFrameH = 0;   // 上一帧的尺寸，用来判断画面是不是真的变了
    function paint(ab) {   // 只画最新一帧：解码没完成时新帧覆盖旧帧
      pendingBuf = ab;
      if (dec || paused) return;
      dec = true;
      (async () => {
        while (pendingBuf) {
          const b = pendingBuf; pendingBuf = null;
          try {
            const bmp = await createImageBitmap(new Blob([b], { type: 'image/jpeg' }));
            if (cv.width !== bmp.width || cv.height !== bmp.height) {
              // 画面尺寸变了（页面切换、布局变化）：以前只改了画布，窗口没重排，旧的放大 / 平移还留着，画面会被裁切、底下留白。
              // 现在：尺寸真变了就把放大和平移还原，并重新排版窗口。
              const resized = lastFrameW && (Math.abs(bmp.width - lastFrameW) > 2 || Math.abs(bmp.height - lastFrameH) > 2);
              cv.width = bmp.width; cv.height = bmp.height;
              if (resized) {
                if (zoom !== 1 || vx || vy) { zoom = 1; vx = vy = 0; BTN('zoom').textContent = '放大'; }
                applyView();
                try { applyGeo(); } catch (_) { /* 排版失败不影响画面 */ }
              }
            }
            lastFrameW = bmp.width; lastFrameH = bmp.height;
            g.drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
            gotFrame = true; frames++; sampleBar();
          } catch (_) {}
        }
        dec = false;
      })();
    }
    function statusText() { return aiRunning ? (taken ? '你在操作' : 'Ai操作中') : '可直接操作'; }
    function render(sv) {
      if (sv.w && sv.h) { W = Number(sv.w) || W; H = Number(sv.h) || H; }
      if ((sv.mode === 'mobile' || sv.mode === 'desktop') && sv.mode !== curMode) {   // 切换手机 / 电脑画面：回到对应的默认位置和大小
        curMode = sv.mode; const dg = defaultGeo(curMode); geo.l = dg.l; geo.t = dg.t; geo.w = dg.w;
        zoom = 1; vx = vy = 0; BTN('zoom').textContent = '放大'; applyView();
        cv.width = W; cv.height = H; gotFrame = false; applyGeo(); api.autoGeo = null; setTimeout(arrangeLives, 0);
      }
      aiRunning = !!sv.aiRunning; taken = !!sv.taken; canInput = !!sv.canInput;
      el.classList.toggle('ai', aiRunning && !taken); el.classList.toggle('you', aiRunning && taken); el.classList.toggle('free', !aiRunning);
      cur.classList.toggle('on', canInput);   // AI 在操作时不显示鼠标，你接管后才出现
      stEl.textContent = statusText();
      stEl.title = aiRunning ? (taken ? '点一下交还给 AI' : '点一下自己接管') : '';
      askEl.textContent = (aiRunning && taken && sv.ask) ? ('AI 请你来操作：' + sv.ask + '。完成后点左上角「你在操作」交还。') : '';
    }
    // 断线探测：每 10 秒发一次 ping；20 秒没收到服务器任何东西（画面 / 统计 / pong）就当断了，立即重连。
    // 切回页面、网络恢复时也立刻检查 / 重连。重连后服务器会先发缓存帧、再截一张最新画面补上。
    const dropSock = () => { try { if (ws) { const o = ws; ws = null; o.onclose = null; o.onmessage = null; o.onerror = null; o.close(); } } catch (_) {} };
    function reconnectNow() {
      if (released || closedByServer || minimized || el.classList.contains('end')) return;
      dropSock(); clearTimeout(connTimer); retry = 0; stEl.textContent = '重连中…'; connect();
    }
    const startPing = () => {
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (released || closedByServer || minimized) return;
        if (!ws || ws.readyState !== 1) return;
        if (Date.now() - lastRx > 20000) { reconnectNow(); return; }
        send({ t: 'ping' });
      }, 10000);
    };
    const wake = () => {   // 切回页面 / 网络恢复
      if (released || closedByServer || minimized || el.classList.contains('end')) return;
      if (!ws || ws.readyState !== 1 || Date.now() - lastRx > 6000) reconnectNow(); else send({ t: 'ping' });
    };
    const onVis = () => { if (document.visibilityState === 'visible') wake(); };
    document.addEventListener('visibilitychange', onVis); window.addEventListener('online', wake); window.addEventListener('pageshow', wake);
    function connect() {
      if (released || closedByServer) return;
      if (navigator.onLine === false) { stEl.textContent = '等待网络…'; return; }   // 网络恢复时 online 事件会调 wake()
      let sock;
      try { sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/aegnt/live/ws?sid=' + encodeURIComponent(d.sid)); } catch (_) { return; }
      ws = sock; sock.binaryType = 'arraybuffer';
      clearTimeout(connTimer); connTimer = setTimeout(() => { if (ws === sock && sock.readyState === 0) { try { sock.close(); } catch (_) {} } }, 8000);   // 连了 8 秒还没连上：放弃这次，走重试
      sock.onopen = () => { clearTimeout(connTimer); retry = 0; lastRx = Date.now(); send({ t: 'q', v: qmode }); startPing(); };
      sock.onmessage = (ev) => {
        lastRx = Date.now();
        if (typeof ev.data !== 'string') { rxN++; return paint(ev.data); }
        let m; try { m = JSON.parse(ev.data); } catch (_) { return; }
        if (m.t === 'hello' || m.t === 'status') render(m);
        else if (m.t === 'stat') { stat = m; statAt = Date.now(); if (qmode === 'auto') BTN('q').textContent = qLabel(); }
        else if (m.t === 'closed') {
          closedByServer = true;
          if (m.reason === 'user' || m.reason === 'ai') { api.remove(); }   // 主动关闭（用户或 AI 关闭）：窗口跟着消失
          else end(m.reason === 'idle' ? '空闲太久已关闭' : (m.reason === 'replaced' ? '已被新窗口替换' : '已结束'));
        }
        else if (m.t === 'focus') onFocus(m);
        else if (m.t === 'note') { const tx = String(m.text || '').slice(0, 120); askEl.textContent = '✓ ' + tx; setTimeout(() => { if (askEl.textContent === '✓ ' + tx) askEl.textContent = ''; }, 7000); }   // 自动保存了登录态：在窗口顶部提示几秒
        // dbg（调试日志）/ pong：忽略
      };
      sock.onclose = () => {
        clearTimeout(connTimer);
        if (ws === sock) ws = null;
        if (released || closedByServer || minimized) return;
        if (++retry > 12) { end('连接断开'); return; }
        stEl.textContent = '重连中…'; setTimeout(() => { if (!ws) connect(); }, Math.min(5000, 600 * retry));
      };
      sock.onerror = () => {};
    }
    function finish(msg) {
      el.classList.remove('ai', 'you', 'free'); el.classList.add('end');
      canInput = false; aiRunning = false; taken = false;
      stEl.textContent = (msg || '已结束') + ' ✕'; stEl.title = '点一下移除窗口'; stEl.dataset.dead = '1';
      ['q', 'cookie', 'reload', 'zoom'].forEach((a) => { BTN(a).hidden = true; }); fpsEl.hidden = true; diagEl.classList.remove('on'); clearInterval(pingTimer);
      askEl.textContent = '';
    }
    function end(msg) { finish(msg); try { if (ws) ws.close(); } catch (_) {} }

    // ----- 虚拟鼠标：触摸 = 触控板（滑动移动鼠标、轻点点击、长按后滑动拖动、两指滑动滚动）；真鼠标 = 直接对应位置 -----
    const vrect = () => view.getBoundingClientRect();
    const pageFrac = (e) => { const r = vrect(); return { x: clamp01(vx + clamp01((e.clientX - r.left) / r.width, 1) / zoom, 1), y: clamp01(vy + clamp01((e.clientY - r.top) / r.height, 1) / zoom, 1) }; };
    const pts = new Map();   // pointerId → { x, y }
    let pad = null, scroll = null, lastHover = 0, mouseDown = false, lastTap = null;
    const askTake = () => { stEl.textContent = '点此接管'; clearTimeout(askTake._t); askTake._t = setTimeout(() => { if (!el.classList.contains('end')) stEl.textContent = statusText(); }, 1600); };
    const clearHold = () => { if (pad && pad.timer) { clearTimeout(pad.timer); pad.timer = 0; } };
    const curLook = (m) => { cur.classList.toggle('scr', m === 'scroll'); cur.classList.toggle('hold', m === 'drag'); };
    function moveCursorBy(dx, dy) {
      const r = vrect();
      cx = clamp01(cx + dx / (r.width * zoom), 1); cy = clamp01(cy + dy / (r.height * zoom), 1);
      followCursor(); applyView();
    }
    function wheelBy(ddx, ddy) {   // 手指往上滑 = 页面往下走（和手机上一样，内容跟着手指）
      const r = vrect();
      if (ddx || ddy) send({ t: 'wheel', x: cx, y: cy, dx: ddx / (r.width * zoom), dy: ddy / (r.width * zoom) });
    }
    view.addEventListener('pointerdown', (e) => {
      if (!canInput) { if (aiRunning && e.isPrimary) askTake(); return; }
      try { view.setPointerCapture(e.pointerId); } catch (_) {}
      if (e.pointerType === 'mouse') {   // 真鼠标：位置直接对应，按下 / 松开 = 真的按下 / 松开
        const p = pageFrac(e); cx = p.x; cy = p.y; applyView(); mouseDown = true; send({ t: 'touch', p: 'start', x: p.x, y: p.y, mouse: true }); e.preventDefault(); return;
      }
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size >= 2) {   // 第二根手指落下：两指滚动（取消刚才的单指操作）
        clearHold();
        if (pad && pad.mode === 'drag') send({ t: 'touch', p: 'cancel', x: cx, y: cy, mouse: true });
        curLook(''); pad = null;
        const a = [...pts.values()]; scroll = { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 };
        e.preventDefault(); return;
      }
      // 单指：滑动 = 移动鼠标；轻点 = 点击；长按后滑动 = 滚动页面；「轻点后马上再按住」再滑动 = 按住鼠标拖动（滑块验证码）
      const now = Date.now();
      const dbl = !!(lastTap && now - lastTap.t < 380 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40);
      clearHold();
      const mine = pad = { sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, t: now, moved: false, mode: 'move', timer: 0, dbl };
      pad.timer = setTimeout(() => {
        if (pad !== mine || pad.moved || pad.mode !== 'move') return; pad.timer = 0;
        try { if (navigator.vibrate) navigator.vibrate(18); } catch (_) {}
        if (pad.dbl) { pad.mode = 'drag'; curLook('drag'); send({ t: 'touch', p: 'start', x: cx, y: cy, mouse: true }); }
        else { pad.mode = 'scroll'; curLook('scroll'); }
      }, dbl ? 200 : 350);
      e.preventDefault();
    });
    view.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') {
        const p = pageFrac(e);
        if (mouseDown) { cx = p.x; cy = p.y; applyView(); send({ t: 'touch', p: 'move', x: p.x, y: p.y, mouse: true }); }
        else if (canInput && Date.now() - lastHover > 40) { lastHover = Date.now(); cx = p.x; cy = p.y; applyView(); send({ t: 'hover', x: p.x, y: p.y }); }
        return;
      }
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (scroll && pts.size >= 2) {
        const a = [...pts.values()], mx = (a[0].x + a[1].x) / 2, my = (a[0].y + a[1].y) / 2;
        const ddx = scroll.x - mx, ddy = scroll.y - my; scroll.x = mx; scroll.y = my;
        wheelBy(ddx, ddy); e.preventDefault(); return;
      }
      if (!pad || !e.isPrimary) return;
      const dx = e.clientX - pad.lx, dy = e.clientY - pad.ly; pad.lx = e.clientX; pad.ly = e.clientY;
      if (pad.mode === 'scroll') { wheelBy(-dx, -dy); e.preventDefault(); return; }
      if (!pad.moved && Math.hypot(e.clientX - pad.sx, e.clientY - pad.sy) > 8) { pad.moved = true; if (pad.mode === 'move') clearHold(); }
      if (!pad.moved && pad.mode !== 'drag') return;
      moveCursorBy(dx, dy);
      if (pad.mode === 'drag') send({ t: 'touch', p: 'move', x: cx, y: cy, mouse: true });
      else if (Date.now() - lastHover > 40) { lastHover = Date.now(); send({ t: 'hover', x: cx, y: cy }); }
      e.preventDefault();
    });
    const up = (kind) => (e) => {
      if (e.pointerType === 'mouse') { if (mouseDown) { mouseDown = false; const p = pageFrac(e); send({ t: 'touch', p: kind, x: p.x, y: p.y, mouse: true }); } return; }
      const had = pts.delete(e.pointerId);
      if (scroll) { if (pts.size < 2) scroll = null; if (!pts.size) pad = null; return; }
      if (!had || !pad) return;
      const pp = pad; pad = null; clearHold(); curLook(''); e.preventDefault();
      if (pp.mode === 'drag') { send({ t: 'touch', p: kind === 'end' ? 'end' : 'cancel', x: cx, y: cy, mouse: true }); lastTap = null; return; }
      if (pp.mode === 'scroll') { lastTap = null; return; }
      if (kind === 'end' && !pp.moved && Date.now() - pp.t < 700) { send({ t: 'click', x: cx, y: cy }); lastTap = { t: Date.now(), x: e.clientX, y: e.clientY }; }
      else lastTap = null;
    };
    view.addEventListener('pointerup', up('end')); view.addEventListener('pointercancel', up('cancel'));
    view.addEventListener('contextmenu', (e) => e.preventDefault());
    view.addEventListener('wheel', (e) => {   // 电脑上用滚轮：对着画面滚动
      if (!canInput) return;
      const r = vrect(), p = pageFrac(e);
      send({ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX / r.width, dy: e.deltaY / r.width }); e.preventDefault();
    }, { passive: false });

    el.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-a]'); if (!b) return;
      if (Date.now() < suppressUntil) return;
      const a = b.dataset.a;
      if (a === 'st') {
        if (stEl.dataset.dead) { api.release(); el.remove(); }
        else if (aiRunning) send({ t: 'ctl', act: taken ? 'give' : 'take' });   // 点状态文字：接管 / 交还
      }
      else if (a === 'reload') send({ t: 'nav', act: 'reload' });
      else if (a === 'zoom') cycleZoom(b);
      else if (a === 'q') { const order = ['auto', 0, 1, 2]; qmode = order[(order.indexOf(qmode) + 1) % order.length]; b.textContent = qLabel(); send({ t: 'q', v: qmode }); }
      else if (a === 'fps') { diagOn = !diagOn; diagEl.classList.toggle('on', diagOn); updateDiag(); if (typeof layout === 'function') layout(); }
      else if (a === 'cookie') { if (!minimized) vbtn.click(); if (window.ConsoleUI) window.ConsoleUI.open('cookies'); }   // 登录账号 / Cookie 管理已搬到「控制台 → Cookie」：先收起浏览器小窗，再跳过去
    });

    el.addEventListener('click', () => { if (el.classList.contains('pip') && Date.now() >= suppressUntil) setFront(api); });   // 点小窗：和主窗口互换
    function setMin(v) {   // 收起 / 展开整个弹窗；收起时断开画面推送省流量
      minimized = !!v; el.classList.toggle('min', minimized); vbtn.classList.toggle('min', minimized); if (typeof layout === 'function') layout();
      if (minimized) { try { if (ws) ws.close(); } catch (_) {} } else { retry = 0; if (!ws && !closedByServer) connect(); applyGeo(); }
    }
    vbtn.addEventListener('click', () => { const v = !minimized; const all = liveList(); if (all.indexOf(api) < 0) all.push(api); all.forEach((a) => a.setMin(v)); });   // 收起 / 展开：所有窗口一起

    const api = {
      el, sid: d.sid, slot, geo, vbtn, slotEl, autoGeo: null, applyGeo, setMin, defaultGeo: () => defaultGeo(curMode),
      alive() { return !released && !el.classList.contains('end'); },
      remove() { api.release(); el.remove(); relayout(); },   // 结束会话画面并把窗口从页面上拿掉
      expand() { if (minimized) setMin(false); },
      release(msg) {   // 新窗口出现 / 窗口被移除：不再收画面
        released = true; curLive = curLive === api ? null : curLive;
        if (liveBySlot.get(slot) === api) { liveBySlot.delete(slot); if (!curLive) curLive = liveList().pop() || null; setTimeout(() => { syncLiveUi(); arrangeLives(); }, 0); }
        clearInterval(fpsTimer); clearInterval(blinkTimer); clearInterval(pingTimer); clearTimeout(connTimer); try { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('online', wake); window.removeEventListener('pageshow', wake); } catch (_) {} clearHold(); vbtn.remove(); try { if (sizeRo) sizeRo.disconnect(); if (window.__clBottom === reserve) window.__clBottom = null; } catch (_) {} try { themeMo.disconnect(); if (themeMq) themeMq.removeEventListener('change', syncTheme); } catch (_) {}
        window.removeEventListener('resize', onResize);
        try { if (ws) ws.close(); } catch (_) {}
        finish(msg);
        setTimeout(relayout, 0); setTimeout(relayout, 400);   // 窗口拿掉后聊天区恢复原位
      },
    };
    // 告诉页面：弹窗下沿在哪（聊天区据此往下让位）。收起 / 关闭 / 弹窗在下半屏时返回 0 = 不让位，聊天区恢复原样
    const reserve = () => (document.body.classList.contains('off-chat') || minimized || !el.isConnected || el.classList.contains('pip') || geo.t > (window.innerHeight || 800) * 0.5) ? 0 : geo.t + el.offsetHeight;
    api.reserve = reserve;
    const relayout = () => { try { if (typeof layout === 'function') layout(); } catch (_) {} placePips(); };
    let sizeRo = null; try { sizeRo = new ResizeObserver(relayout); sizeRo.observe(el); } catch (_) {}
    liveBySlot.set(slot, api); curLive = api; render({ aiRunning: true, taken: false, canInput: false });
    document.body.appendChild(el); document.body.appendChild(vbtn);
    syncLiveUi(); arrangeLives();   // 有第 2 个窗口时：加编号、缩小、上下叠放
    connect();
    return api;
  }

  // 把服务器记录的链路汇总写成执行日志开头的几行（多条时逐条列出，例如同一回复里续跑过）
  function traceReport(events) {
    const STAGE = { turn: '模型思考', model: '模型调用', tool: '工具执行', verify: '结果核对', deliver: '交付' };
    const out = [];
    for (const e of events) {
      if (e.type !== 'trace' || !e.d) continue;
      const d = e.d, sec = (ms) => (Number(ms || 0) / 1000).toFixed(1) + 's';
      out.push('## 服务端记录（' + (d.traceId || '') + '，总耗时 ' + sec(d.totalMs) + '）');
      for (const k of Object.keys(d.byStage || {})) {
        const g = d.byStage[k];
        out.push('- ' + (STAGE[k] || k) + '：' + g.count + ' 次，累计 ' + sec(g.ms) + (g.failed ? '，失败 ' + g.failed + ' 次' : ''));
      }
      if ((d.slowest || []).length) out.push('- 最慢：' + d.slowest.map((x) => x.name + ' ' + sec(x.ms)).join('；'));
      for (const p of d.problems || []) out.push('- 异常 [' + p.status + '] ' + p.stage + '.' + p.name + (p.reason ? '：' + p.reason : ''));
      out.push('（并行执行的步骤会重复计时，各项相加可能大于总耗时）', '');
    }
    return out;
  }

  // 用户往上翻时不自动拉回底部（逻辑在 index.html 的 stickBottom；测试里的假页面没有它时直接滚到底）
  const follow = (el) => { if (typeof stickBottom === 'function') stickBottom(el); else el.scrollTop = el.scrollHeight; };

  function makeTrace(startedAt) {
    const wrap = document.createElement('div');
    wrap.className = 'cag';
    wrap.innerHTML =
      '<div class="cag-head" role="button" tabindex="0">' +
        '<span class="glow-ring" aria-hidden="true"></span>' +
        '<span class="cag-label">执行任务中</span>' +
        '<span class="cag-time">0s</span><span class="cag-pct">0 token</span>' +
        '<button type="button" class="cag-dl">执行日志</button>' +
        '<svg class="cag-caret" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>' +
      '</div>' +
      '<div class="cag-prog"><div class="cag-stats"></div></div>' +
      '<div class="cag-now"></div>' +
      '<div class="cag-body"></div>';
    wrap.classList.add('collapsed');   // 默认只显示一行状态，点开看每一步
    const q = (s) => wrap.querySelector(s);
    const head = q('.cag-head'), body = q('.cag-body'), now = q('.cag-now');
    head.onclick = () => wrap.classList.toggle('collapsed');
    head.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); wrap.classList.toggle('collapsed'); } };
    body.addEventListener('click', (e) => { const sub = e.target.closest && e.target.closest('.cag-sub'); if (sub) sub.classList.toggle('open'); });
    body.addEventListener('click', (e) => {   // 行：点标题展开 / 收起；分组：点组头折叠；原始数据：点按钮显示 / 隐藏
      const t = e.target;
      const line = t.closest && t.closest('.cag-line');
      if (line && body.contains(line)) { line.closest('.cag-row').classList.toggle('open'); return; }
      const gh = t.closest && t.closest('.cag-ghead');
      if (gh && body.contains(gh)) { gh.parentElement.classList.toggle('collapsed'); return; }
      const rb = t.closest && t.closest('.cag-rawbtn');
      if (rb) {
        const row = rb.closest('.cag-row'), pre = row && row.querySelector('.cag-raw');
        if (pre) { if (pre.hidden) { try { pre.textContent = JSON.stringify(row._raw, null, 2); } catch (_) { pre.textContent = String(row._raw); } } pre.hidden = !pre.hidden; }
      }
    });

    // ---- 执行日志：展开步骤时才显示按钮；点一下把每一步（完整参数 / 完整返回 / 成败 / 时间）导出成 txt ----
    if (!document.getElementById('cag-dl-style')) {
      const st = document.createElement('style'); st.id = 'cag-dl-style';
      st.textContent = '.cag-dl{margin-left:2px;flex:none;font:inherit;font-size:inherit;font-weight:500;line-height:1.3;color:#7a3fb0;background:rgba(160,80,220,.14);border:0;border-radius:8px;padding:1px 10px;min-height:0;height:auto;align-self:center;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}' +
        '.cag-head .cag-caret{margin-left:auto}.cag.collapsed .cag-dl{display:none}' +
        '.cag-plan-list{margin:6px 0 0;padding-left:22px}.cag-plan-list li{margin:3px 0;color:var(--text-secondary,#9ca3af)}' +
        '.cag-diff-file{margin:6px 0}.cag-diff-file>b{font-size:12px}.cag-diff{max-height:280px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace}' +
        '.cag-diff-add{display:block;color:#72d89a;background:rgba(34,197,94,.08)}.cag-diff-del{display:block;color:#ff9292;background:rgba(239,68,68,.08)}';
      document.head.appendChild(st);
    }
    const dlBtn = q('.cag-dl'), evLog = [];
    const clipTo = (v, max) => {   // 每段文字最多保留 max 字；data: 大图只留开头
      if (typeof v === 'string') { v = v.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+\/=]{200,}/gi, (m) => m.slice(0, 40) + '…(base64 已省略)'); return v.length > max ? v.slice(0, max) + '…(已截断，原长 ' + v.length + ')' : v; }
      if (Array.isArray(v)) return v.map((x) => clipTo(x, max));
      if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = clipTo(v[k], max); return o; }
      return v;
    };
    const clip = (v) => clipTo(v, 20000);
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()); };
    const buildLog = () => {
      const L = [];
      const base = Math.min(startedAt, ...evLog.map((e) => e.t));   // 以最早一条事件为零点：补拿进度时时间也对
      L.push('# 执行日志');
      L.push('开始：' + stamp(base) + '　状态：' + labelEl.textContent + '　耗时：' + timeEl.textContent + '　token：' + pctEl.textContent + (pctEl.title ? '（' + pctEl.title + '）' : ''));
      L.push('页面：' + location.host + '　导出：' + stamp(Date.now()));
      L.push('');
      for (const line of traceReport(evLog)) L.push(line);
      let n = 0; const callTimes = new Map();
      for (const e of evLog) {
        if (e.type === 'working' || e.type === 'trace') continue;   // 心跳只是界面上的「还在跑」；trace 已在开头汇总
        const off = ((e.t - base) / 1000).toFixed(1) + 's';
        const d = e.d || {};
        let head = '[' + off + '] ';
        if (e.type === 'phase') head += '阶段：' + (d.name || '执行');
        else if (e.type === 'plan') head += '实施计划';
        else if (e.type === 'model_start') head += '模型调用开始 ' + (d.model || '') + (d.step ? '（第 ' + d.step + ' 次）' : '');
        else if (e.type === 'model_done') head += '模型调用完成 ' + (d.model || '') + '，用时 ' + fmtDur(d.ms);
        else if (e.type === 'model_error') head += '模型调用失败 ' + (d.model || '') + '，用时 ' + fmtDur(d.ms);
        else if (e.type === 'tool_call') head += '#' + (++n) + ' 调用 ' + (d.tool || '') + (d.step ? '（第 ' + d.step + ' 轮）' : '');
        else if (e.type === 'observation') head += '   结果 ' + (d.ok ? '成功' : '失败') + (Number.isFinite(Number(d.durationMs)) ? '，用时 ' + fmtDur(d.durationMs) : ((d.callId && callTimes.has(d.callId)) ? '，用时 ' + fmtDur(e.t - callTimes.get(d.callId)) : ''));
        else if (e.type === 'agent_start') head += '子智能体开始：' + (d.name || '调查员');
        else if (e.type === 'agent_done') head += '子智能体结束：' + (d.name || '调查员') + '，状态 ' + (d.status || 'unknown');
        else if (e.type === 'openhands_event') { const ev = d.event || {}; head += 'OpenHands ' + (ev.kind || 'Event') + (ev.tool_name ? ' · ' + ev.tool_name : ''); }
        else if (e.type === 'workspace_diff') head += '文件变更：' + ((d.files || []).length) + ' 个文件';
        else if (e.type === 'task_summary') head += '任务汇总：' + (d.status || 'unknown');
        else if (e.type === 'thinking') head += '第 ' + d.step + ' 轮开始（模型思考）';
        else if (e.type === 'model_done') head += '第 ' + d.step + ' 轮思考完成，用时 ' + fmtDur(d.ms);
        else head += e.type;
        if (e.type === 'tool_call' && d.callId) callTimes.set(d.callId, e.t);
        if (e.type === 'observation' && d.callId) callTimes.delete(d.callId);
        L.push(head);
        let body = '';
        if (e.type === 'tool_call') body = typeof d.args === 'string' ? d.args : JSON.stringify(clip(d.args), null, 2);
        else if (e.type === 'observation') body = typeof d.preview === 'string' ? d.preview : JSON.stringify(clip(d.preview), null, 2);
        else if (e.type === 'openhands_event') body = JSON.stringify(clip(d.event || d), null, 2);
        else if (e.type === 'thinking' || e.type === 'model_done') body = '';
        else body = JSON.stringify(clip(d), null, 2);
        if (body && body !== '{}' && body !== 'undefined') L.push(String(body).split('\n').map((x) => '    ' + x).join('\n'));
        L.push('');
      }
      return L.join('\n');
    };
    const saveBlob = (text, fname) => {   // 兜底：服务器取不到时，退回浏览器本地生成文件
      const url = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'application/octet-stream' }));
      const a = document.createElement('a'); a.href = url; a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    };
    const dlLog = async () => {
      const dt = new Date();
      const fname = '执行日志_' + dt.getFullYear() + p2(dt.getMonth() + 1) + p2(dt.getDate()) + '_' + p2(dt.getHours()) + p2(dt.getMinutes()) + p2(dt.getSeconds()) + '.txt';
      let text = '';
      try { text = buildLog(); } catch (err) { alert('导出失败：' + err.message); return; }
      const win = window.open('', '_blank');   // 必须在点击当下同步打开：之后 await 再开会被当成弹窗拦掉；下载在这个新标签页里进行，不占用当前页的下载次数
      try {
        // 先交给服务器，再用普通链接下载：和聊天里文件「下载」按钮同一条路，谷歌浏览器不会拦
        const r = await fetch('/api/trace-log', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: fname, text }) });
        const j = await r.json();
        if (!r.ok || !j.url) throw new Error(j.error || ('HTTP ' + r.status));
        if (win) { win.location.href = j.url; }
        else { const a = document.createElement('a'); a.href = j.url; a.download = fname; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove(); }
        try { if (typeof toast === 'function') toast('开始下载 ' + fname, 2200); } catch (_) {}
      } catch (err) {
        try { if (win) win.close(); } catch (_) {}
        try { saveBlob(text, fname); if (typeof toast === 'function') toast('已导出 ' + fname, 2200); } catch (e2) { alert('导出失败：' + e2.message); }
      }
    };
    dlBtn.onclick = (e) => { e.stopPropagation(); dlLog(); };
    dlBtn.onkeydown = (e) => { e.stopPropagation(); };

    let step = 0, max = 16, steps = 0, endedAt = 0, timer = 0, pendingTool = '', pendingRow = null, runStatus = 'running';
    const pendingRows = new Map(), modelRows = new Map();
    const pctEl = q('.cag-pct'), timeEl = q('.cag-time'), labelEl = q('.cag-label');
    // 右上角不再显示假的「百分比」，改成真实 token：每次模型调用结束服务器推一次累计值
    const fmtTok = (n) => (n >= 10000 ? (n / 1000).toFixed(0) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
    const setPct = () => {};
    const setTok = (d) => { if (d) pctEl.textContent = fmtTok((d.in || 0) + (d.out || 0) + (d.live || 0)) + ' token'; pctEl.title = d ? ('输入 ' + (d.in || 0) + ' ｜ 输出 ' + (d.out || 0) + (d.think ? '（其中思考 ' + d.think + '）' : '') + ' ｜ 模型调用 ' + (d.calls || 0) + ' 次') : ''; };
    const tick = () => { timeEl.textContent = fmtDur((endedAt || Date.now()) - startedAt); };
    timer = setInterval(tick, 1000); tick();
    // ---- 分组、进度、行 ----
    const PHASE = { start: '理解需求', analyze: '理解需求', phase: '执行', plan: '任务规划', model_start: '模型调用', model_done: '模型调用', model_error: '模型调用', tool_call: '执行', observation: '执行', openhands_event: 'OpenHands', workspace_diff: '代码变更', task_summary: '结果', agent_start: '子智能体', agent_done: '子智能体', thinking: '执行', reason: '执行', code: '执行', file: '执行', forge: '执行', repair: '执行', note: '执行', live: '执行', live_closed: '执行', verify: '验收', critic: '验收', verification: '验收', result: '结果' };
    const PHASE_CAT = { '理解需求': 'think', '任务规划': 'verify', '模型调用': 'think', '执行': 'run', '代码变更': 'edit', '验收': 'verify', '结果': 'result' };
    const STAGE_CAT = { start: 'other', analyze: 'think', phase: 'other', plan: 'verify', model_start: 'think', model_done: 'think', model_error: 'verify', thinking: 'think', reason: 'think', code: 'edit', file: 'file', forge: 'forge', repair: 'forge', note: 'other', verify: 'verify', critic: 'verify', verification: 'verify', workspace_diff: 'edit', openhands_event: 'other', task_summary: 'result', agent_start: 'team', agent_done: 'team', result: 'result', live: 'browser', live_closed: 'browser' };
    let curPhase = '理解需求', curCat = 'think', curT = Date.now(), groupEl = null, groupPhase = '', failCount = 0;
    let maxKnown = false;   // 只有服务器发来真实的轮数上限（thinking 事件里的 max）才显示进度；默认的 16 只是占位，不是真实上限
    const groupFor = (ph, t) => {   // 同一阶段的连续步骤放进同一个分组
      if (!groupEl || groupPhase !== ph) {
        const g = document.createElement('div');
        g.className = 'cag-group';
        g.innerHTML = '<div class="cag-ghead"><span class="cag-gico">' + svgIco(PHASE_CAT[ph] || 'other') + '</span><span class="cag-gname">' + esc(ph) + '</span><span class="cag-gcount"></span><span class="cag-gdur"></span><span class="cag-gcaret">▾</span></div><div class="cag-gbody"></div>';
        g._t0 = t; g._t1 = t; g._n = 0;
        body.appendChild(g); groupEl = g; groupPhase = ph;
      }
      groupEl._t1 = Math.max(groupEl._t1, t);
      return groupEl.querySelector('.cag-gbody');
    };
    const bumpGroup = () => {
      if (!groupEl) return;
      groupEl._n++;
      groupEl.querySelector('.cag-gcount').textContent = groupEl._n + ' 项';
      groupEl.querySelector('.cag-gdur').textContent = fmtDur(groupEl._t1 - groupEl._t0);
    };
    const addRow = (cls, icon, html) => {
      const r = document.createElement('div');
      r.className = 'cag-row ' + cls;
      r.innerHTML = '<span class="cag-ico ' + (icon || 'idle') + '">' + svgIco(curCat) + '</span><div class="cag-txt">' + html + '</div>';
      groupFor(curPhase, curT).appendChild(r); bumpGroup(); follow(body);
      return r;
    };
    const sub = (t) => (t ? '<div class="cag-sub">' + esc(String(t).slice(0, 600)) + '</div>' : '');
    // 工具行：折叠时只有「图标 + 标题 + 耗时 + 状态」，展开才看入参 / 结果 / 原始数据
    const mkToolRow = (tool, a, t) => {
      const cat = TOOL_CAT[tool] || 'other';
      const r = document.createElement('div');
      r.className = 'cag-row call run';
      r.dataset.cat = cat;
      r.innerHTML = '<span class="cag-ico run">' + svgIco(cat) + '</span>' +
        '<div class="cag-txt">' +
          '<div class="cag-line"><span class="cag-title">' + esc(toolTitle(tool, a)) + '</span><span class="cag-meta"><span class="cag-dur"></span><span class="cag-res"></span></span></div>' +
          '<div class="cag-detail">' + toolDetailHtml(tool, a) + '<div class="cag-sec cag-resbox"></div>' +
            '<button type="button" class="cag-rawbtn">原始数据</button><pre class="cag-raw" hidden></pre></div>' +
        '</div>';
      r._t0 = t; r._raw = { tool: tool, args: clip(a) };
      return r;
    };
    const fillToolRow = (r, d, t) => {
      const ok = !!d.ok, dur = Number.isFinite(Number(d.durationMs)) ? Math.max(0, Number(d.durationMs)) : Math.max(0, t - r._t0);
      r.classList.remove('run'); r.classList.add(ok ? 'ok' : 'bad');
      const ico = r.querySelector('.cag-ico'); if (ico) ico.className = 'cag-ico ' + (ok ? 'ok' : 'bad');
      r.querySelector('.cag-dur').textContent = fmtDur(dur);
      const mdl = ok ? modelOf(d.preview) : '';
      const meta = d.meta && typeof d.meta === 'object' ? d.meta : {};
      const exitTag = Number.isFinite(Number(meta.exitCode)) ? '<span class="cag-model">退出码 ' + esc(meta.exitCode) + '</span>' : '';
      r.querySelector('.cag-res').innerHTML = '<span class="cag-pill ' + (ok ? 'ok' : 'bad') + '">' + (ok ? '成功' : '失败') + '</span>' + exitTag + (mdl ? '<span class="cag-model">' + esc(mdl) + '</span>' : '');
      const p = String(d.preview || '');
      r.querySelector('.cag-resbox').innerHTML = '<div class="cag-seclabel">结果<span class="cag-rmeta">' + esc(resultMeta(d)) + '</span></div>' + (p ? outHtml(p, r._pat) : '<div class="cag-empty">（没有输出）</div>');
      r._raw.ok = ok; r._raw.ms = dur; r._raw.meta = clip(meta); r._raw.result = clip(p);
    };
    const paint = () => {   // 统计：工具次数、失败次数、当前轮数（不显示进度条和上限）
      const st = wrap.querySelector('.cag-stats');
      if (!st) return;
      st.innerHTML = '<span>工具 ' + steps + ' 次</span>' + (failCount ? '<span class="bad">失败 ' + failCount + ' 次</span>' : '') + (step ? '<span>第 ' + step + ' 轮</span>' : '');
    };

    let codeRow = null, reasonRow = null;
    return {
      el: wrap,
      event(type, d, ts) {
        d = d || {};
        curT = ts || Date.now();
        curPhase = PHASE[type] || curPhase; curCat = STAGE_CAT[type] || curCat;
        if (evLog.length < 2000 && type !== 'working' && type !== 'code' && type !== 'reason') { try { evLog.push({ t: ts || Date.now(), type, d: clip(d) }); } catch (_) {} }   // working 是每 2 秒的心跳，不进导出日志（否则日志被刷满）
        if (type === 'phase') {
          const name = String(d.name || '执行');
          curPhase = name; curCat = PHASE_CAT[name] || 'other';
          if (d.detail) addRow('th', 'idle', '<b>' + esc(name) + '</b>' + sub(d.detail));
          now.textContent = name + (d.detail ? ' · ' + String(d.detail).slice(0, 90) : '');
        } else if (type === 'plan') {
          const criteria = Array.isArray(d.acceptanceCriteria) ? d.acceptanceCriteria : [];
          const planHtml = '<b>实施计划</b>' + sub(d.title) + (d.reproCommand ? sub('复现 / 基线命令：' + d.reproCommand) : '') + (criteria.length ? '<ol class="cag-plan-list">' + criteria.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ol>' : '<div class="cag-sub">未提供结构化验收标准</div>');
          addRow('th', 'idle', planHtml);
        } else if (type === 'model_start') {
          const id = d.callId || d.id || ('model_' + curT);
          const row = addRow('think', 'run', '<div class="cag-line"><span class="cag-title">调用模型 ' + esc(d.model || '') + '</span><span class="cag-meta"><span class="cag-dur">进行中</span></span></div><div class="cag-sub">第 ' + esc(d.step || '?') + ' 次 · ' + esc(d.effort || 'medium') + ' · 尝试 ' + esc(d.attempt || 1) + '</div>');
          modelRows.set(id, row);
          now.textContent = '正在调用模型 ' + String(d.model || '');
        } else if (type === 'model_done' || type === 'model_error') {
          const id = d.callId || d.id || '';
          const row = modelRows.get(id);
          const fail = type === 'model_error';
          if (row) {
            row.classList.remove('run'); row.classList.add(fail ? 'bad' : 'ok');
            const duration = row.querySelector('.cag-dur'); if (duration) duration.textContent = fmtDur(d.ms);
            const details = row.querySelector('.cag-sub');
            if (details) details.textContent = (fail ? '调用失败：' + (d.error || '') : '调用完成' + (d.usage ? ' · 输入 ' + (d.usage.input || 0) + ' / 输出 ' + (d.usage.output || 0) + ' token' : ''));
            modelRows.delete(id);
          } else addRow('th', fail ? 'bad' : 'ok', (fail ? '模型调用失败' : '模型调用完成') + ' · ' + esc(d.model || '') + ' · ' + esc(fmtDur(d.ms)) + sub(d.error));
        } else if (type === 'openhands_event') {
          const ev = d.event || {}, kind = String(ev.kind || 'Event'), tool = String(ev.tool_name || (ev.action && ev.action.kind) || '');
          const action = ev.action || {}, obs = ev.observation || {};
          let title = 'OpenHands · ' + kind.replace(/Event$/, '');
          if (tool) title += ' · ' + tool;
          let detail = String(d.summary || '');
          if (kind === 'ActionEvent' && /^finish$/i.test(tool)) title = 'OpenHands · Finish';
          if (kind === 'ObservationEvent' && typeof obs.exit_code === 'number') detail += (detail ? ' · ' : '') + 'exit code ' + obs.exit_code;
          const status = kind === 'ObservationEvent' ? (obs.error || (typeof obs.exit_code === 'number' && obs.exit_code !== 0) ? 'bad' : 'ok') : kind === 'AgentErrorEvent' || kind === 'ConversationErrorEvent' ? 'bad' : 'idle';
          if (kind === 'ActionEvent' && !/^finish$/i.test(tool)) { steps++; paint(); }
          addRow('call', status, '<b>' + esc(title) + '</b>' + (detail ? '<div class="cag-sub">' + esc(detail).slice(0, 1800) + '</div>' : '') + '<div class="cag-sub">官方事件类型：' + esc(kind) + '</div>');
          now.textContent = title + (detail ? ' · ' + detail.slice(0, 80) : '');
        } else if (type === 'workspace_diff') {
          const files = Array.isArray(d.files) ? d.files : [];
          const diffHtml = files.map((f) => {
            const content = String(f.diff || '').split('\n').map((line) => {
              const safe = esc(line);
              if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="cag-diff-add">' + safe + '</span>';
              if (line.startsWith('-') && !line.startsWith('---')) return '<span class="cag-diff-del">' + safe + '</span>';
              return safe;
            }).join('\n');
            return '<div class="cag-diff-file"><b>' + esc(f.path) + '</b> <span class="cag-model">' + esc(f.status) + '</span><pre class="cag-out cag-diff">' + content + '</pre></div>';
          }).join('');
          addRow('call', 'ok', '<b>文件变更 · ' + esc(d.totalFiles || files.length) + ' 个</b><div class="cag-detail">' + diffHtml + (d.truncated ? '<div class="cag-sub">其余变更已省略</div>' : '') + '</div>');
        } else if (type === 'agent_start') {
          addRow('th', 'run', '<b>启动子智能体 · ' + esc(d.name || '调查员') + '</b>' + sub(d.question || ''));
        } else if (type === 'agent_done') {
          addRow('th', d.status === 'completed' ? 'ok' : 'warn', '<b>子智能体结束 · ' + esc(d.name || '调查员') + '</b>' + sub((d.status || '') + ' · ' + fmtDur(d.durationMs)) + sub(d.summary || ''));
        } else if (type === 'task_summary') {
          const files = Array.isArray(d.changedFiles) ? d.changedFiles : [];
          addRow('res', d.status === 'completed' ? 'ok' : 'warn', '<b>编程任务汇总 · ' + esc(d.status || '') + '</b>' + sub('耗时 ' + fmtDur(d.durationMs) + ' · 模型调用 ' + (d.modelCalls || 0) + ' 次 · 工具调用 ' + (d.toolCalls || 0) + ' 次 · 输入 ' + (d.promptTokens || 0) + ' / 输出 ' + (d.completionTokens || 0) + ' token · 验收 ' + (d.verification || '未知')) + sub(files.length ? '变更文件：' + files.join('、') : '没有项目文件变更'));
        } else if (type === 'start') {
          addRow('th', 'idle', '已启动' + (d.model ? ' · <b>' + esc(d.model) + '</b>' : ''));
          now.textContent = '正在准备…';
        } else if (type === 'analyze') {
          addRow('th', 'idle', '<b>需求分析</b>' + sub(d.text));
        } else if (type === 'tokens') {
          setTok(d);
        } else if (type === 'thinking') {
          step = Number(d.step) || step + 1;
          if (Number(d.max)) { max = Number(d.max); maxKnown = true; }
          paint();
          setPct(Math.min(95, (step - 1) / Math.max(1, max) * 100 + 4));
          if (!pendingTool) now.textContent = '第 ' + step + ' 轮 · 思考下一步…';
        } else if (type === 'tool_call') {
          steps++; pendingTool = d.tool || '工具'; codeRow = null; reasonRow = null;
          now.textContent = '正在执行 ' + (TOOL_LABEL[pendingTool] || pendingTool) + '…';
          const row = mkToolRow(pendingTool, d.args, curT);
          row._callId = d.callId || d.id || '';
          row._pat = (pendingTool === 'grep_code' && d.args && !d.args.regex) ? String(d.args.pattern || '') : '';
          groupFor(curPhase, curT).appendChild(row); bumpGroup(); follow(body);
          if (row._callId) pendingRows.set(row._callId, row); else pendingRow = row;
          paint();
        } else if (type === 'observation') {
          const id = d.callId || d.id || '';
          const row = (id && pendingRows.get(id)) || pendingRow;
          if (row) fillToolRow(row, d, curT);
          if (id) pendingRows.delete(id);
          if (!d.ok) failCount++;
          pendingRow = pendingRows.size ? Array.from(pendingRows.values()).slice(-1)[0] : null;
          pendingTool = pendingRows.size ? '多项工具执行中' : '';
          now.textContent = pendingRows.size ? ('仍有 ' + pendingRows.size + ' 项工具执行中') : ('第 ' + step + ' 轮 · 思考下一步…');
          paint();
        } else if (type === 'verify') {
          addRow('th', 'bad', '验收未通过（第 ' + esc(d.retry) + ' 次重写）' + sub((d.issues || []).join('；')));
        } else if (type === 'forge') {
          addRow('th', 'idle', '<b>自主造工具</b> ' + esc(d.title || d.name));
        } else if (type === 'repair') {
          addRow('th', 'warn', '<b>自我修复</b>' + sub(d.text || (d.name + ' 已按报错改写并重试')));
        } else if (type === 'critic') {
          if (d.checked === false) addRow('th', 'warn', '复核未执行' + sub(d.reason));
          else addRow('th', d.pass ? 'ok' : 'warn', d.pass ? '复核通过' : '复核未过' + sub(d.reason));
        } else if (type === 'verification') {
          if (d.status === 'passed') addRow('th', 'ok', '<b>' + esc(d.label || '验收通过') + '</b>' + sub('检查已通过'));
          else if (d.status !== 'stopped') addRow('th', 'warn', '<b>' + esc(d.label || '结论未经复核') + '</b>' + sub(d.reason));
        } else if (type === 'trace') {
          const slow = (d.slowest || [])[0];
          if (slow) addRow('th', 'idle', '服务端耗时 ' + esc(fmtDur(d.totalMs)) + ' · 最慢一步 ' + esc(slow.name) + ' ' + esc(fmtDur(slow.ms)));
        } else if (type === 'note') {
          addRow('th', 'idle', esc(d.text));
        } else if (type === 'result') {
          addRow('res', 'ok', esc(d.text));
        } else if (type === 'model_done') {
          addRow('th', 'idle', '第 ' + esc(d.step) + ' 轮思考完成 · 用时 ' + esc(fmtDur(d.ms)));
        } else if (type === 'reason') {   // 模型在想的内容：默认折叠，只露最后一行；展开看完整滚动内容
          if (!reasonRow) reasonRow = addRow('think', 'idle', '<div class="cag-line"><span class="cag-title">思考过程</span><span class="cag-meta"><span class="cag-rcount"></span></span></div><div class="cag-prev"></div><div class="cag-detail"><div class="cag-out cag-reason"></div></div>');
          const tail = String(d.tail || ''), box = reasonRow.querySelector('.cag-reason');
          if (box) { box.textContent = tail; follow(box); }
          const pv = reasonRow.querySelector('.cag-prev'); if (pv) pv.textContent = tail.replace(/\s+/g, ' ').slice(-80);
          const rc = reasonRow.querySelector('.cag-rcount'); if (rc) rc.textContent = '已思考 ' + (d.chars || 0) + ' 字';
        } else if (type === 'code') {   // 模型正在写的代码：同样默认折叠
          if (!codeRow) codeRow = addRow('code', 'run', '<div class="cag-line"><span class="cag-title">编写代码</span><span class="cag-meta"><span class="cag-codecount"></span></span></div><div class="cag-prev"></div><div class="cag-detail"><pre class="cag-out cag-code cag-live-code"></pre></div>');
          const tail = String(d.tail || ''), pre = codeRow.querySelector('.cag-live-code');
          if (pre) { pre.textContent = tail; follow(pre); }
          const pv = codeRow.querySelector('.cag-prev'); if (pv) pv.textContent = (tail.split('\n').filter(Boolean).pop() || '').slice(-80);
          const cnt = codeRow.querySelector('.cag-codecount'); if (cnt) cnt.textContent = '已写 ' + (d.chars || 0) + ' 字';
        } else if (type === 'working') {
          // 详细进度（网页生成：已写字数 / 思考字数）优先；工具心跳 4 秒内不覆盖它，否则详细信息一闪就没
          if (d.detail) wrap._detailAt = Date.now();
          const hideToolBeat = d.tool && !d.detail && wrap._detailAt && Date.now() - wrap._detailAt < 4000;
          if (!hideToolBeat) now.textContent = d.tool ? ((d.text || ('正在执行 ' + (TOOL_LABEL[d.tool] || d.tool))) + ' · 已用 ' + (d.sec || 0) + ' 秒') : (d.text || '');   // 心跳带人话 text
        } else if (type === 'live') {
          const slot = Number(d.slot) || 1, ex = liveBySlot.get(slot);
          wrap._liveSeen = wrap._liveSeen || new Set();
          if (d.sid && ex && ex.sid === d.sid && ex.alive()) {   // 同一个浏览器会话：沿用原窗口，不重建（位置、大小保持你当前的样子）；窗口被收起了就自动展开
            ex.expand();
            if (!wrap._liveSeen.has(d.sid)) addRow('th', 'idle', '继续使用已打开的实时浏览器窗口');
          } else if (d.sid) {
            makeLive(d);
            addRow('th', 'idle', '已打开实时浏览器窗口' + (liveBySlot.size > 1 ? '（右下角小窗，点一下切换，各窗口互相独立、可同时进行）' : '（悬浮在页面上方，可拖动、放大）'));
          }
          if (d.sid) wrap._liveSeen.add(d.sid);
        } else if (type === 'live_closed') {   // 服务器真的把浏览器关了：前端窗口同步消失（窗口被收起、连接已断时也靠这条）
          if (d.sid) { liveList().filter((a) => a.sid === d.sid).forEach((a) => a.remove()); }
          else liveList().forEach((a) => a.remove());
          addRow('th', 'idle', '已关闭浏览器窗口');
        } else if (type === 'file') {
          steps++;
          addRow('call', 'ok', '<div class="cag-title">写入文件 <code>' + esc(d.name) + '</code>' + (d.size ? '<span class="cag-res ok">' + esc(d.size) + '</span>' : '') + '</div>');
        }
        wrap.dataset.steps = String(steps);
      },
      // 把这次执行的过程压成一份可存进聊天记录的快照（刷新 / 换设备 / 从「记录」打开旧对话后还能看到步骤和导出日志）
      snapshot() {
        const KEEP = { start: 1, analyze: 1, phase: 1, plan: 1, model_start: 1, model_done: 1, model_error: 1, agent_start: 1, agent_done: 1, thinking: 1, tool_call: 1, observation: 1, workspace_diff: 1, openhands_event: 1, task_summary: 1, verify: 1, forge: 1, repair: 1, critic: 1, note: 1, result: 1, file: 1, verification: 1, trace: 1 };
        const src = evLog.filter((e) => KEEP[e.type]);
        let tok = null; for (const e of evLog) if (e.type === 'tokens') tok = e.d;
        let snap = null;
        for (const n of [6000, 2500, 800, 300]) {   // 太大就逐级把每段文字再截短，整份不超过约 160KB（聊天记录要存本机 + 云端）
          snap = { v: 2, s: startedAt, e: endedAt || Date.now(), status: runStatus, tok, ev: src.map((e) => [e.t, e.type, clipTo(e.d, n)]) };
          if (JSON.stringify(snap).length <= 160000) return snap;
        }
        const important = snap.ev.filter((x) => ['start', 'phase', 'plan', 'agent_start', 'agent_done', 'task_summary', 'verification', 'result', 'trace'].includes(x[1]));
        const tail = snap.ev.slice(-180);
        const seen = new Set();
        snap.ev = important.concat(tail).filter((x) => { const k = x[0] + '|' + x[1]; if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => a[0] - b[0]).slice(-240);
        return snap;
      },
      finish(status, endAt) {   // status: done | stopped | failed
        clearInterval(timer); runStatus = status || 'done'; endedAt = endAt || Date.now(); tick();
        wrap.classList.add('ended', status);
        curPhase = '结果'; curCat = 'result'; paint(true, status);
        labelEl.textContent = status === 'done' ? (steps ? ('已执行 ' + steps + ' 步') : '已完成') : (status === 'stopped' ? '已暂停' : '执行失败');
        now.textContent = '';
        if (status !== 'done') addRow('res', status === 'stopped' ? 'warn' : 'bad', status === 'stopped' ? '已暂停' : '执行失败');
      },
      destroy() { clearInterval(timer); },
      get steps() { return steps; },
    };
  }

  // ---------- 一次聊天请求：聊天模型自己决定要不要调工具（和 Claude 一样，聊天 / 提问 / 动手是同一次判断） ----------
  // 没调工具 = 普通 JSON 回复；调了工具 = 服务器推 SSE，这里实时画「执行任务中 …」和每一步。返回值和 /api/chat 一样。
  // 任务在服务器后台跑，和浏览器连接无关：连接断了（切后台 / 断网）自动按 jobId 续上；刷新页面后用 resume 接着看。
  // resumeOpts = { id, t }：不重新发请求，直接接上已有任务（t = 任务开始时间，用来让计时从真实开始算起）
  async function chat(payload, signal, holderParent, resumeOpts) {
    const startedAt = resumeOpts && resumeOpts.t ? resumeOpts.t : Date.now();
    const jobId = resumeOpts ? String(resumeOpts.id || '') : String((payload && payload.jobId) || '');
    let lastSeq = 0;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    if (jobId && signal) signal.addEventListener('abort', () => {   // 点「停止」= 真正告诉服务器中止（单纯断开连接不会中止了）
      try { fetch('/api/chat/stop', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: jobId }), keepalive: true }).catch(() => {}); } catch (_) {}
    }, { once: true });
    let trace = null, holder = null;
    // 发送时是哪个对话：中途切了对话，迟到的进度/预览不能贴进新对话（串话）；只收集快照，最终回复由 applyReply 的 epoch 守卫存回原对话
    const epoch0 = (typeof convEpoch !== 'undefined') ? convEpoch : null;
    const sameConv = () => epoch0 === null || (typeof convEpoch !== 'undefined' && convEpoch === epoch0);
    const ensureTrace = () => {
      if (trace) return;
      trace = makeTrace(startedAt);
      if (sameConv()) document.querySelectorAll('.row.typing').forEach((n) => { n.style.display = 'none'; });   // 执行任务中出现后，不再显示三个紫点
      holder = document.createElement('div');
      holder.className = 'row her cag-row-wrap';
      holder.appendChild(trace.el);
      if (sameConv()) put(holder);
    };
    // 实时预览气泡：模型正文边写边显示（纯文本）；最终内容以 done 为准，调用方照旧渲染完整消息，这里只负责在结束时撤掉预览
    let liveRow = null, liveBub = null, liveTxt = '';
    const liveDrop = () => { if (liveRow) { try { liveRow.remove(); } catch (_) {} } liveRow = null; liveBub = null; liveTxt = ''; };
    const liveShow = (t) => {
      liveTxt += String(t || '');
      let shown = liveTxt;
      const cut = shown.search(/<baili-file|<｜|<arg_key|<tool_call|<\/?function_calls/);   // 文件块 / 工具调用标记不给用户看原文
      if (cut >= 0) shown = shown.slice(0, cut) + (cut >= 0 ? '\n…' : '');
      shown = shown.replace(/【情绪[:：][^】]*】\n?/g, '');
      if (!shown.trim()) return;
      if (!liveRow) {
        if (sameConv()) document.querySelectorAll('.row.typing').forEach((n) => { n.style.display = 'none'; });
        liveRow = document.createElement('div'); liveRow.className = 'row her cag-live';
        liveBub = document.createElement('div'); liveBub.className = 'bubble'; liveBub.style.whiteSpace = 'pre-wrap';
        liveRow.appendChild(liveBub); if (sameConv()) put(liveRow);   // 已切走：预览只留在游离节点里，不进新对话
      }
      liveBub.textContent = shown;
      if (typeof toEdge === 'function') toEdge();
    };
    const pre = [];   // 还没出卡片时收到的元信息事件
    const REAL_WORK = new Set(['tool_call', 'observation', 'openhands_event', 'file', 'live', 'live_closed', 'forge', 'repair', 'verify', 'code']);
    const onEvent = (type, d) => {
      if (signal && signal.aborted) return;   // 已点停止：迟到事件不再往界面上贴
      if (type === 'delta') { liveShow(d && d.t); return; }
      if (type === 'delta_reset') { liveDrop(); return; }
      if (type === 'tool_call' || type === 'thinking') liveDrop();   // 要去调工具了：前面那段是过渡话，撤掉，交给「执行任务中」卡片
      if ((type === 'thinking' || type === 'working' || type === 'model_done' || type === 'code' || type === 'reason') && !trace) return;   // 还没出卡片（普通聊天、还没调过工具）：不显示，避免普通聊天凭空冒出「执行任务中」
      if (type === 'tokens' && !trace) return;             // 直接回答没有步骤卡片：token 随回复显示在「重听」前面
      // 只有真的动手了（调工具 / 写文件 / 开浏览器 / 造工具 / 修复 / 验收）才出「执行日志」卡片；
      // 纯问答服务器也会推 start / analyze / trace 这类元信息，先存着，等真的动手了再补进卡片，普通聊天不冒卡片
      if (!trace && !resumeOpts && !codeTask && !REAL_WORK.has(type)) { if (pre.length < 40) pre.push([type, d]); return; }
      ensureTrace();
      if (pre.length) { const q = pre.splice(0); for (const [t0, d0] of q) { const ts0 = d0 && typeof d0 === 'object' ? d0._t : 0; let dd = d0; if (dd && typeof dd === 'object' && '_t' in dd) { dd = Object.assign({}, dd); delete dd._t; } trace.event(t0, dd, ts0 || undefined); } }
      const _ts = d && typeof d === 'object' ? d._t : 0;   // 服务端发出的时间（补拿进度时也准确）
      if (d && typeof d === 'object' && '_t' in d) { d = Object.assign({}, d); delete d._t; }
      trace.event(type, d, _ts || undefined);
      if (holder && holder.isConnected && typeof toEdge === 'function') toEdge();
    };
    // 写代码 / 做软件 / 做网页这类任务：一开始就显示「执行任务中」卡片和日志（普通聊天仍然只显示「思考中」）
    const lastU = [...(payload.messages || [])].reverse().find((m) => m && m.role === 'user');
    const askText = String((lastU && lastU.content) || '').replace(/【附件：[^】]*】[\s\S]*?【附件结束：[^】]*】/g, ' ');
    const codeTask = /apk|html|安卓|android|单文件/i.test(askText) || /(写|做|生成|开发|编写|制作|搭|实现|改|画|设计).{0,14}(软件|程序|脚本|网页|页面|游戏|代码|工具|项目|网站|小程序|插件|机器人|计算器|应用|app|俄罗斯方块|贪吃蛇|扫雷|五子棋|2048|小游戏|可视化|仪表盘|看板|落地页|动画|特效|组件|原型|demo)/i.test(askText);
    // 读一条 SSE 流：进度交给 onEvent，返回 { data, errMsg }；连接中途断了会抛错
    const readSSE = async (resp) => {
      const reader = resp.body.getReader(), dec = new TextDecoder();
      let buf = '', data = null, errMsg = '';
      // 看门狗：服务器每 12 秒发一次 ping；超过 35 秒一个字节都没收到 = 连接半死（VPN / 切网常见），主动断开，交给 followJob 重连续传
      let lastRx = Date.now();
      const dog = setInterval(() => { if (Date.now() - lastRx > 35000) { try { reader.cancel(); } catch (_) {} } }, 5000);
      try {
      for (;;) {
        const { value, done } = await reader.read();
        lastRx = Date.now();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const part of parts) {
          let ev = 'message', seq = 0; const dl = [];
          for (const ln of part.split('\n')) { if (ln.startsWith('event: ')) ev = ln.slice(7).trim(); else if (ln.startsWith('data: ')) dl.push(ln.slice(6)); else if (ln.startsWith('id: ')) seq = parseInt(ln.slice(4), 10) || 0; }
          if (!dl.length) continue;
          let d; try { d = JSON.parse(dl.join('\n')); } catch (_) { continue; }
          if (seq) { if (seq <= lastSeq) continue; lastSeq = seq; }   // 续传时服务器可能重发，按编号去重
          if (ev === 'done' || ev === 'error') {
            // 终局事件到了就立刻收尾，不等服务器关流：收尾（存记忆/回执）再久，停止按钮也马上恢复
            if (ev === 'done') data = d; else errMsg = d.error || '出错了';
            try { reader.cancel(); } catch (_) {}
            return { data, errMsg };
          }
          onEvent(ev, d);
        }
      }
      } finally { clearInterval(dog); }
      return { data, errMsg };
    };
    // 带超时的 fetch：超时只中断「这一次」请求（任务在服务器上不受影响），错误带 __timeout 标记，调用方据此按 jobId 续上
    const fetchT = (url, opts, ms) => {
      const c = new AbortController(); let timedOut = false;
      const onUser = () => { try { c.abort(); } catch (_) {} };
      if (opts.signal) { if (opts.signal.aborted) onUser(); else opts.signal.addEventListener('abort', onUser, { once: true }); }
      const tm = ms ? setTimeout(() => { timedOut = true; c.abort(); }, ms) : null;   // ms=0：不设超时（没有 jobId 的老路径，服务器要等第一条进度才回响应头）
      return fetch(url, Object.assign({}, opts, { signal: c.signal })).then((r) => { clearTimeout(tm); return r; }, (e) => {
        clearTimeout(tm);
        if (timedOut && !(opts.signal && opts.signal.aborted)) throw Object.assign(new Error('连接没有响应'), { __timeout: true });
        throw e;
      });
    };
    // 连接断了：不断按 jobId 重连，补拿漏掉的进度，直到拿到最终结果。origErr = 首次请求就没发出去时的原始错误
    const followJob = async (origErr) => {
      let fails = 0, notFound = 0;
      for (;;) {
        if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
        await Promise.race([sleep(Math.min(800 * (fails + 1), 5000)),
          new Promise((_, no) => { if (signal) signal.addEventListener('abort', () => no(new DOMException('Aborted', 'AbortError')), { once: true }); })]);
        try {
          const resp = await fetchT('/api/chat/job?id=' + encodeURIComponent(jobId) + '&after=' + lastSeq, { credentials: 'same-origin', cache: 'no-store', signal }, 12000);
          if (resp.status === 404) {
            if (origErr && ++notFound < 3) continue;   // 首次请求可能还在路上：多等几次再认定「没发出去」
            if (origErr) throw origErr;
            const e = new Error('这个任务已经不在服务器上了（服务器重启过，或结束超过 30 分钟）'); e.__lost = true; throw e;
          }
          if (resp.status === 401) { const e = new Error('登录已失效，请重新登录'); e.__lost = true; throw e; }
          if (!resp.ok || String(resp.headers.get('content-type') || '').indexOf('text/event-stream') < 0) throw new Error('HTTP ' + resp.status);
          fails = 0;
          const r = await readSSE(resp);
          if (r.errMsg) { const e = new Error(r.errMsg); e.__final = true; throw e; }
          if (r.data) return r.data;
        } catch (e) {
          if (e === origErr || e.__lost || e.__final || (signal && signal.aborted) || (e && e.name === 'AbortError')) throw e;
          if (++fails >= 40) { const e2 = new Error('网络断开了，任务还在服务器上运行'); e2.__resumable = true; throw e2; }
        }
      }
    };
    try {
      if (codeTask && !resumeOpts) {
        ensureTrace();
        trace.event('note', { text: '收到需求，开始编写' });
        trace.event('working', { text: '正在编写代码…' });
      }
      let data = null;
      if (resumeOpts) { ensureTrace(); data = await followJob(); }   // 刷新后接着看：先出卡片，再把已有进度整段补回来
      for (let attempt = 0; attempt < 2 && !data && !resumeOpts; attempt++) {
        let resp;
        try {
          resp = await fetchT('/api/chat/stream', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, payload, { liveView: { w: Math.round(window.innerWidth || 390), h: Math.round(window.innerHeight || 844) } })), signal }, jobId ? 12000 : 0);
        } catch (e) {
          if (!jobId || (signal && signal.aborted)) throw e;
          // 12 秒没有响应头（手机网络半死时常见）：只放弃这一次请求，按 jobId 去取任务进度
          if (e && e.__timeout) { data = await followJob(new Error('连接没有响应（服务器没收到这次请求），请重新发送')); break; }
          if (e && e.name === 'AbortError') throw e;
          data = await followJob(e); break;   // 请求没拿到回应：可能服务器已经收到并在跑了，按 jobId 找一找
        }
        const ct = String(resp.headers.get('content-type') || '');
        if (ct.indexOf('text/event-stream') >= 0) {
          let r = null;
          try { r = await readSSE(resp); } catch (e) { if (!jobId || (signal && signal.aborted) || (e && e.name === 'AbortError')) throw e; r = { data: null, errMsg: '' }; }
          if (r.errMsg) throw new Error(r.errMsg);
          data = r.data;
          if (!data) { if (!jobId) throw new Error('连接在回复结束前断开'); data = await followJob(); }   // 连接断在半路：任务还在跑，接着取
        } else {
          const txt = await resp.text();
          let d = null; try { d = txt ? JSON.parse(txt) : null; } catch (_) {}
          if (d) { if (!resp.ok) throw new Error(d.error || '请求失败'); data = d; }
          else if (attempt === 1) throw new Error('服务器返回了空内容');
        }
      }
      if (trace && data && Array.isArray(data.files)) data.files.forEach((f) => { const n = (f.content || '').length; trace.event('file', { name: f.name, size: n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B' }); });
      if (trace && data) trace.event('result', { text: '已生成回复' + (data.model ? ' · ' + data.model : '') + (Array.isArray(data.files) && data.files.length ? '，共 ' + data.files.length + ' 个文件' : '') });
      liveDrop();
      if (trace) trace.finish('done');
      if (trace && data && typeof data === 'object') { try { data.traceSnap = trace.snapshot(); } catch (_) {} }
      return data;
    } catch (e) {
      liveDrop();
      if (trace) { trace.finish(((signal && signal.aborted) || (e && e.__resumable)) ? 'stopped' : 'failed'); try { e.__traceSnap = trace.snapshot(); } catch (_) {} }   // 网络断了但任务还在跑：显示「已暂停」，不是「执行失败」；快照带出去，出错也能存进聊天记录
      if (holder) e.__trace = holder;
      throw e;
    }
  }

  // 从聊天记录里存的快照还原「已执行 N 步」卡片（默认折叠，点开能看每一步，也能导出执行日志）
  function restoreTrace(snap) {
    try {
      if (!snap || !Array.isArray(snap.ev) || !snap.ev.length) return null;
      const tr = makeTrace(snap.s || Date.now());
      for (const x of snap.ev) { if (Array.isArray(x)) { try { tr.event(x[1], x[2], x[0]); } catch (_) {} } }
      if (snap.tok) tr.event('tokens', snap.tok, snap.e);
      tr.finish(snap.status === 'failed' ? 'failed' : (snap.status === 'stopped' ? 'stopped' : 'done'), snap.e || Date.now());
      const holder = document.createElement('div');
      holder.className = 'row her cag-row-wrap';
      holder.appendChild(tr.el);
      return holder;
    } catch (_) { return null; }
  }

  window.ChatAgent = { chat, resume: (opts, signal) => chat({}, signal, null, opts), restoreTrace };
})();
