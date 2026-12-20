/* VPN 订阅（3x-ui 的「订阅链接」）：让聊天里的 AI 能读到订阅内容，并在聊天里弹出「复制订阅链接」「一键导入 v2rayNG」卡片。
 *
 * 配置（config.json 或环境变量）：
 *   VPN_SUB_URL         用户导入时用的订阅地址，例如 http://203.0.113.10:2096/sub/xxxxxxxx（3x-ui 面板 → 设置 → 订阅 里开启后，在客户端的「订阅链接」处复制）
 *   VPN_SUB_FETCH_URL   （可选）服务器自己读订阅用的地址，3x-ui 和本站在同一台机器时填 http://127.0.0.1:2096/sub/xxxxxxxx 更快更稳；不填就用 VPN_SUB_URL
 *   VPN_NAME            （可选）卡片和客户端里显示的名字，默认 Baili VPN
 *   VPN_ALLOWED_EMAILS  （可选）除开发者外，还有哪些账号邮箱能用，逗号分隔；写 * 表示所有登录账号都能用（注意：大家拿到的是同一个订阅，流量算在一起）
 *   VPN_PANEL_URL / VPN_PANEL_USER / VPN_PANEL_PASS  （可选）3x-ui 面板登录信息：填了之后订阅链接自动从面板算出（不用再填 VPN_SUB_URL），开发者还能让 AI 管理客户端（见 vpn-panel.js）
 *   VPN_PANEL_CLIENT    （可选）站长自己订阅用的客户端名（email）；不填就取第一个启用的客户端
 *
 * 完整订阅链接带密钥，所以只走两条路：
 *   ① 用户点卡片按钮时，前端向 GET /api/vpn/link 现取（每次都重新校验登录和授权）；
 *   ② 服务器自己拉订阅内容（节点数、节点名、流量、到期）。
 * 它不进模型上下文（模型只看到打码的链接），也不进聊天记录（卡片里只存名字、节点数这类摘要）。 */
'use strict';

const NAME = 'vpn_subscription';
const PANEL_NAME = 'vpn_panel';

const TOOL_DEF = {
  type: 'function',
  function: {
    name: NAME,
    description: '读取用户自己的 VPN 订阅（节点数量、节点名称与协议、已用流量、到期时间），并可在聊天里弹出订阅卡片（卡片上有「一键导入 v2rayNG」「复制链接」两个按钮）。'
      + '用户要 VPN / vless 链接 / 节点链接 / 订阅链接 / 节点 / 导入节点 / 想知道节点还能不能用 / 流量还剩多少，都调用它。用户说「发软件 / 发安装包 / 发 App / 下载 v2rayNG」要的是软件本身（安装包），不是节点：不要调用本工具，改用 send_download_link 发安装包下载卡片。完整订阅链接不会给你看（带密钥），只会在卡片里给用户，所以不要在文字里编造或猜测链接。',
    parameters: {
      type: 'object',
      properties: {
        show_card: { type: 'boolean', description: '是否弹出订阅卡片。用户要链接 / 要导入 / 要 VPN 时为 true（默认）；只是问节点数量、流量、到期时传 false，只用文字回答。' },
        client: { type: 'string', description: '（仅站长）要读 / 要发哪个客户端的订阅，填面板里的客户端名（email）；不填 = 站长自己的订阅。' },
      },
    },
  },
};

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
// 到期时间按北京时间显示；0 / 空 = 不限期
function fmtExpire(sec) {
  const s = Number(sec) || 0;
  if (!s) return '不限期';
  return new Date(s * 1000 + 8 * 3600e3).toISOString().slice(0, 10);
}

/** 3x-ui 订阅响应头 Subscription-Userinfo：upload=0; download=123; total=1000; expire=1700000000 */
function parseUserinfo(h) {
  const o = {};
  String(h || '').split(';').forEach((kv) => {
    const m = /^\s*(upload|download|total|expire)\s*=\s*(\d+)\s*$/i.exec(kv);
    if (m) o[m[1].toLowerCase()] = Number(m[2]);
  });
  if (!Object.keys(o).length) return null;
  return { used: (o.upload || 0) + (o.download || 0), total: o.total || 0, expire: o.expire || 0 };
}

/** 一行节点链接 → 只留展示用的字段（绝不带 uuid / 密码） */
function parseNode(line) {
  const raw = String(line || '').trim();
  const sm = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (!sm) return null;
  const protocol = sm[1].toLowerCase();
  if (protocol === 'vmess') {
    try {
      const j = JSON.parse(Buffer.from(raw.slice(8).replace(/\s+/g, ''), 'base64').toString('utf8'));
      return { name: String(j.ps || '').slice(0, 60) || '未命名', protocol, host: String(j.add || ''), port: String(j.port || ''), security: j.tls ? String(j.tls) : 'none', network: String(j.net || 'tcp') };
    } catch (_) { return { name: '未命名', protocol, host: '', port: '', security: '', network: '' }; }
  }
  const hashAt = raw.indexOf('#');
  let name = '';
  if (hashAt >= 0) { try { name = decodeURIComponent(raw.slice(hashAt + 1)); } catch (_) { name = raw.slice(hashAt + 1); } }
  try {
    const u = new URL(raw);
    return {
      name: name.slice(0, 60) || '未命名', protocol, host: u.hostname || '', port: u.port || '',
      security: u.searchParams.get('security') || 'none', network: u.searchParams.get('type') || 'tcp',
    };
  } catch (_) { return { name: name.slice(0, 60) || '未命名', protocol, host: '', port: '', security: '', network: '' }; }
}

/** 订阅正文（base64 或明文，一行一个节点）→ 节点列表 */
function parseSubLines(body) {
  const t = String(body || '').trim();
  if (!t) return [];
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : Buffer.from(t.replace(/\s+/g, ''), 'base64').toString('utf8');
  return text.split(/\r?\n/).map((x) => x.trim()).filter((x) => /^[a-z][a-z0-9+.-]*:\/\//i.test(x));
}
function parseSubBody(body) {
  return parseSubLines(body).map(parseNode).filter(Boolean);
}

/** 订阅链接打码：只留前缀和密钥前 4 位，给模型看 */
function maskUrl(url) {
  const s = String(url || '');
  const m = /^(https?:\/\/[^/]+)(\/.*)?$/i.exec(s);
  if (!m) return '（未配置）';
  const parts = String(m[2] || '').split('/');
  const last = parts.pop() || '';
  const keep = last.length > 6 ? last.slice(0, 4) + '…' : '…';
  return m[1] + parts.join('/') + '/' + keep;
}

/** 各客户端的一键导入链接。v2rayNG 的写法见其 URL Scheme 文档：v2rayng://install-sub?url=<编码后的订阅链接>#<名字> */
function importLinks(subUrl, name, nodeLink) {
  const enc = encodeURIComponent(String(subUrl || ''));
  const nm = encodeURIComponent(String(name || 'VPN'));
  const sub = 'v2rayng://install-sub?url=' + enc + '#' + nm;
  // 手机直连订阅地址常常打不通（导入订阅失败）；节点链接是自带的完整配置，导入时不用联网拉订阅，所以优先用它
  const node = nodeLink ? 'v2rayng://install-config?url=' + encodeURIComponent(String(nodeLink)) : '';
  return { copy: String(subUrl || ''), v2rayng: sub, v2rayng_node: node, import: node || sub };
}

const PANEL_TOOL_DEF = {
  type: 'function',
  function: {
    name: PANEL_NAME,
    description: '（仅站长）登录站长自己的 3x-ui 面板，查看入站 / 客户端 / 流量 / 在线情况，并管理客户端：新增、停用或启用、改流量上限和到期、重置流量、删除。'
      + '只在站长明确要求时才改数据；查看用 overview。删除和重置流量要先问站长，站长在下一条消息里确认后再带 confirm=true 调用。新增客户端成功后会自动弹出该客户端的订阅卡片。不要在文字里输出任何 uuid / 密码 / 订阅密钥。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['overview', 'add_client', 'update_client', 'reset_traffic', 'delete_client'], description: 'overview=查看全部；add_client=新增客户端；update_client=改客户端（启用/停用、流量、到期、限制 IP）；reset_traffic=把已用流量清零；delete_client=删除客户端' },
        client: { type: 'string', description: '客户端名（email）。add_client 时是新名字；其余是要操作的客户端。' },
        inbound: { type: 'string', description: 'add_client 用：加到哪个入站（编号或备注）。只有一个入站可省略。' },
        total_gb: { type: 'number', description: '流量上限，单位 GB；0 = 不限。add_client / update_client 用。' },
        expire_days: { type: 'number', description: '从现在起多少天后到期；0 = 不限期。add_client / update_client 用。' },
        limit_ip: { type: 'number', description: '同时在线 IP 数上限；0 = 不限。' },
        enable: { type: 'boolean', description: 'update_client 用：true 启用，false 停用。' },
        confirm: { type: 'boolean', description: 'delete_client / reset_traffic 用：站长已经在上一条消息里明确确认后才传 true。' },
      },
      required: ['action'],
    },
  },
};

const AFFIRM_RE = /(确认|确定|同意|是的|是啊|好的|好吧|可以|执行|继续|没问题|删吧|删除吧|重置吧|\byes\b|\bok\b|\by\b)/i;

module.exports = function createVpn(deps) {
  const { axios, cfg } = deps;
  const read = (k, d) => String((typeof cfg === 'function' ? cfg(k, d) : d) || '').trim();
  const panel = deps.panel || require('./vpn-panel')({ cfg, fetch: deps.fetch });
  const subUrl = () => read('VPN_SUB_URL', '');
  const fetchUrl = () => read('VPN_SUB_FETCH_URL', '') || subUrl();
  const vpnName = () => read('VPN_NAME', '') || 'Baili VPN';
  const staticEnabled = () => /^https?:\/\/[^\s]+$/i.test(subUrl());
  const enabled = () => staticEnabled() || panel.configured();
  const allowedEmails = () => read('VPN_ALLOWED_EMAILS', '').toLowerCase().split(/[\s,;，；]+/).filter(Boolean);

  /** 谁能用：开发者，或邮箱在 VPN_ALLOWED_EMAILS 里 */
  function canUse(sess, isDeveloper) {
    if (!enabled() || !sess) return false;
    if (isDeveloper) return true;
    const list = allowedEmails();
    if (list.includes('*')) return true;   // VPN_ALLOWED_EMAILS=* ：所有登录账号都能用
    const em = String(sess.email || '').toLowerCase();
    return !!em && list.includes(em);
  }

  const cache = new Map();   // 客户端名（'' = 默认）→ { at, val }
  const snapJobs = new Map(), linkJobs = new Map(), linkCache = new Map();   // 并发同请求合并；节点链接 60 秒复用
  async function viaPanel(clientRef) {
    const ibs = await panel.listInbounds();
    const hit = clientRef ? panel.findClient(ibs, clientRef) : panel.defaultClient(ibs);
    if (clientRef && !hit) throw new Error('面板里找不到客户端「' + clientRef + '」');
    const sid = hit && hit.c.subId;
    const nodes = ibs.filter((ib) => ib.enable && (!sid || ib.clients.some((c) => c.subId === sid && c.enable !== false)))
      .map((ib) => ({ name: ib.remark || (ib.protocol + ':' + ib.port), protocol: ib.protocol, host: '', port: String(ib.port), security: ib.security, network: ib.network }));
    const usage = hit ? { used: hit.c._stat.up + hit.c._stat.down, total: Number(hit.c.totalGB) || 0, expire: hit.c.expiryTime > 0 ? Math.floor(hit.c.expiryTime / 1000) : 0 } : null;
    return { ok: true, nodes, usage, client: hit ? String(hit.c.email) : '' };
  }
  async function viaSubUrl() {
    const r = await axios.get(fetchUrl(), {
      timeout: 8000, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 2 * 1024 * 1024,
      headers: { 'User-Agent': 'v2rayNG/1.8.0', Accept: '*/*' }, validateStatus: (s) => s === 200,
    });
    return { ok: true, nodes: parseSubBody(r.data), usage: parseUserinfo(r.headers && (r.headers['subscription-userinfo'] || r.headers['Subscription-Userinfo'])), client: '' };
  }
  /** 服务器自己读一次订阅（60 秒内复用）。优先问面板（节点、流量最准），没配面板就拉订阅链接。失败不抛错，返回 { ok:false, error } */
  async function snapshot(force, clientRef) {
    const key = String(clientRef || '');
    const c = cache.get(key);
    if (!force && c && Date.now() - c.at < (c.val && c.val.ok ? 60000 : 10000)) return c.val;   // 失败只缓存 10 秒，不把一次抖动拖成一分钟不可用
    if (!force && snapJobs.has(key)) return snapJobs.get(key);
    const pr = snapshotInner(key);
    snapJobs.set(key, pr);
    try { return await pr; } finally { if (snapJobs.get(key) === pr) snapJobs.delete(key); }
  }
  async function snapshotInner(key) {
    let val;
    try {
      if (panel.configured()) {
        try { val = await viaPanel(key); } catch (e) { if (!staticEnabled() || key) throw e; val = await viaSubUrl(); }
      } else val = await viaSubUrl();
    } catch (e) {
      const code = e && e.response ? 'HTTP ' + e.response.status : (e && (e.code || e.message)) || '未知错误';
      val = { ok: false, error: String(code).slice(0, 100) };
    }
    cache.set(key, { at: Date.now(), val });
    return val;
  }

  /** 节点原始链接（vless://… 这种，就是 3x-ui 面板里「复制链接」复制出来的那条）：从订阅内容里取，只给 /api/vpn/link；失败返回 [] 不影响订阅链接 */
  async function nodeLinksFor(clientRef, subUrlFull) {
    const url = !clientRef && staticEnabled() ? fetchUrl() : subUrlFull;
    if (!url) return [];
    const c = linkCache.get(url);
    if (c && Date.now() - c.at < 60000) return c.val;
    if (linkJobs.has(url)) return linkJobs.get(url);
    const pr = (async () => {
      try {
        const r = await axios.get(url, {
          timeout: 8000, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 2 * 1024 * 1024,
          headers: { 'User-Agent': 'v2rayNG/1.8.0', Accept: '*/*' }, validateStatus: (s) => s === 200,
        });
        const val = parseSubLines(r.data).filter((x) => x.length <= 4000).slice(0, 20);
        linkCache.set(url, { at: Date.now(), val });
        return val;
      } catch (_) { return []; }
    })();
    linkJobs.set(url, pr);
    try { return await pr; } finally { if (linkJobs.get(url) === pr) linkJobs.delete(url); }
  }

  /** 订阅链接（完整，带密钥）：只给 /api/vpn/link 和打码用 */
  async function resolveSubUrl(clientRef) {
    if (!clientRef && staticEnabled()) return subUrl();
    if (!panel.configured()) throw new Error('没有配置 VPN_SUB_URL，也没有配置面板');
    const ibs = await panel.listInbounds();
    const hit = clientRef ? panel.findClient(ibs, clientRef) : panel.defaultClient(ibs);
    if (!hit) throw new Error(clientRef ? '面板里找不到客户端「' + clientRef + '」' : '面板里没有可用的客户端');
    return panel.subUrlFor(hit.c);
  }

  /** 工具 vpn_subscription：返回给模型看的文字；弹卡片时往 state.artifacts 里放一条 vpn_sub */
  async function run(ctx, args, state) {
    if (!enabled()) return '服务器还没配置 VPN 订阅（VPN_SUB_URL 或面板），没法读取。请如实告诉用户这个功能还没开通。';
    const wantCard = !(args && args.show_card === false);
    const clientRef = ctx && ctx.developer && args && args.client ? String(args.client).trim() : '';
    const snap = await snapshot(false, clientRef);
    const name = clientRef ? vpnName() + ' · ' + clientRef : vpnName();
    const L = [];
    if (snap.ok) {
      L.push('订阅「' + name + '」读取成功：共 ' + snap.nodes.length + ' 个节点。');
      let masked = '';
      try { masked = maskUrl(await resolveSubUrl(clientRef)); } catch (_) { /* 链接算不出来也不影响读节点 */ }
      if (masked) L.push('订阅链接（已打码，完整链接只在卡片里给用户）：' + masked);
      if (snap.usage) L.push('流量：已用 ' + fmtBytes(snap.usage.used) + (snap.usage.total ? ' / 共 ' + fmtBytes(snap.usage.total) : '（不限流量）') + '；到期：' + fmtExpire(snap.usage.expire));
      snap.nodes.slice(0, 30).forEach((n, i) => {
        L.push((i + 1) + '. ' + n.name + '（' + [n.protocol, n.security !== 'none' ? n.security : '', n.network].filter(Boolean).join(' / ') + (n.host ? '，' + n.host + (n.port ? ':' + n.port : '') : (n.port ? '，端口 ' + n.port : '')) + '）');
      });
      if (!snap.nodes.length) L.push('订阅是空的：面板里可能还没建入站，或入站被停用了。');
    } else {
      L.push('订阅服务暂时读不到（' + snap.error + '）。链接本身还在，用户仍可复制；但节点现在能不能用、流量多少，我没法确认，请如实说。');
    }
    if (wantCard && state && Array.isArray(state.artifacts) && !state.artifacts.some((a) => a && a.type === 'vpn_sub' && String(a.client || '') === clientRef)) {
      state.artifacts.push({
        type: 'vpn_sub', name, client: clientRef,
        proto: snap.ok && snap.nodes[0] ? snap.nodes[0].protocol : '',
        nodes: snap.ok ? snap.nodes.length : -1,
        used: snap.ok && snap.usage ? snap.usage.used : 0,
        total: snap.ok && snap.usage ? snap.usage.total : 0,
        expire: snap.ok && snap.usage ? snap.usage.expire : 0,
      });
      L.push('已在聊天里弹出订阅卡片，卡片上有两个按钮：「一键导入 v2rayNG」和「复制链接」（复制的是 vless:// 节点链接，就是面板里「复制链接」那条；读不到节点时才退回订阅地址）。回复里不要再贴任何链接，一句话告诉用户点哪个按钮。用户只说「vpn」「给我 VPN」时，到此为止，不要再发别的卡片。只有用户明确点名别的客户端（Shadowrocket / Hiddify / Clash / sing-box…）或要订阅地址时，才用 chat_card 单独做那一个，按钮链接用占位符。');
    }
    return L.join('\n');
  }

  // ---------- 工具 vpn_panel（只给开发者） ----------
  const pending = new Map();   // 删除 / 重置流量的待确认：owner|action|client → { at, userText }
  const fmtClientLine = (ib, c, online) => {
    const total = Number(c.totalGB) || 0;
    const exp = Number(c.expiryTime) || 0;
    const expTxt = exp > 0 ? fmtExpire(Math.floor(exp / 1000)) : (exp < 0 ? '首次使用后 ' + Math.round(-exp / 86400e3) + ' 天' : '不限期');
    return '- ' + c.email + '（入站#' + ib.id + '）' + (c.enable === false ? '【已停用】' : '') + (online.has(String(c.email).toLowerCase()) ? '【在线】' : '')
      + ' 已用 ' + fmtBytes(c._stat.up + c._stat.down) + (total ? ' / ' + fmtBytes(total) : '（不限流量）') + '；到期 ' + expTxt + (Number(c.limitIp) ? '；IP 上限 ' + c.limitIp : '');
  };
  const pendKey = (ctx, action, email) => String((ctx && ctx.owner) || '') + '|' + action + '|' + String(email).toLowerCase();
  /** 第一步：记下「待确认」，返回给模型的话（不执行） */
  function askConfirm(ctx, action, email, what) {
    pending.set(pendKey(ctx, action, email), { at: Date.now(), userText: String((ctx && ctx.userText) || '') });
    return '【待确认，还没有执行】' + what + '。请先用一句话问站长是否确认；站长回复确认后（下一条消息），再用 confirm=true 调用一次。';
  }
  /** 第二步：必须有之前的待确认、且站长又发了一条新消息并且是肯定的回答，才放行 */
  function confirmed(ctx, action, email) {
    const k = pendKey(ctx, action, email);
    const p = pending.get(k);
    const userText = String((ctx && ctx.userText) || '');
    if (p && Date.now() - p.at < 10 * 60e3 && p.userText !== userText && AFFIRM_RE.test(userText)) { pending.delete(k); return true; }
    return false;
  }

  async function runPanel(ctx, args, state) {
    if (!(ctx && ctx.developer)) return '这个工具只有站长能用。';
    if (!panel.configured()) return '服务器还没配置 3x-ui 面板登录信息（VPN_PANEL_URL / VPN_PANEL_USER / VPN_PANEL_PASS）。请如实告诉站长。';
    const a = args || {};
    const action = String(a.action || 'overview');
    const ref = String(a.client || '').trim();
    try {
      const ibs = await panel.listInbounds();
      cache.clear();
      if (action === 'overview') {
        const on = new Set(await panel.onlines());
        const L = ['面板读取成功：' + ibs.length + ' 个入站，' + ibs.reduce((n, ib) => n + ib.clients.length, 0) + ' 个客户端，当前在线 ' + on.size + ' 个。'];
        ibs.forEach((ib) => L.push('入站 #' + ib.id + ' ' + (ib.remark || '（无备注）') + '：' + ib.protocol + ' 端口 ' + ib.port + '，' + (ib.enable ? '启用' : '已停用') + '，' + [ib.security !== 'none' ? ib.security : '', ib.network].filter(Boolean).join(' / ') + '，入站累计 ' + fmtBytes(ib.up + ib.down)));
        let n = 0;
        ibs.forEach((ib) => ib.clients.forEach((c) => { if (n++ < 40) L.push(fmtClientLine(ib, c, on)); }));
        if (n > 40) L.push('…另有 ' + (n - 40) + ' 个客户端没列出');
        return L.join('\n');
      }
      if (action === 'add_client') {
        if (!ref) return '缺少客户端名（client）。';
        const { ib, c } = await panel.addClient(ibs, { inbound: a.inbound, email: ref, totalGB: a.total_gb, expireDays: a.expire_days, limitIp: a.limit_ip });
        cache.clear();
        if (state && Array.isArray(state.artifacts)) state.artifacts.push({ type: 'vpn_sub', name: vpnName() + ' · ' + c.email, client: c.email, nodes: -1, used: 0, total: Number(c.totalGB) || 0, expire: c.expiryTime > 0 ? Math.floor(c.expiryTime / 1000) : 0 });
        return '已在入站 #' + ib.id + '（' + ib.remark + '）新增客户端「' + c.email + '」：' + (c.totalGB ? fmtBytes(c.totalGB) : '不限流量') + '，' + (c.expiryTime ? '到期 ' + fmtExpire(Math.floor(c.expiryTime / 1000)) : '不限期') + '。已弹出这个客户端的订阅卡片，让站长点卡片上的按钮拿链接；不要在文字里写链接或 uuid。';
      }
      const hit = panel.findClient(ibs, ref);
      if (!ref) return '缺少客户端名（client）。';
      if (!hit) return '面板里找不到客户端「' + ref + '」（要么不存在，要么名字匹配到了多个，请给完整名字）。可以先用 overview 看列表。';
      const dflt = panel.defaultClient(ibs);
      const isDefault = !!dflt && dflt.c.email === hit.c.email;
      if (action === 'update_client') {
        const ch = {};
        if (a.enable !== undefined) ch.enable = !!a.enable;
        if (a.total_gb !== undefined) ch.totalGB = a.total_gb;
        if (a.expire_days !== undefined) ch.expireDays = a.expire_days;
        if (a.limit_ip !== undefined) ch.limitIp = a.limit_ip;
        if (!Object.keys(ch).length) return '没有要改的项（enable / total_gb / expire_days / limit_ip）。';
        if (ch.enable === false && isDefault) return '「' + hit.c.email + '」是站长自己订阅在用的客户端，停用会让站长自己也连不上，所以没有执行。确实要停用请站长到面板里操作。';
        const nc = await panel.updateClient(hit, ch);
        cache.clear();
        return '已更新「' + nc.email + '」：' + (nc.enable === false ? '停用' : '启用') + '，' + (nc.totalGB ? fmtBytes(nc.totalGB) : '不限流量') + '，' + (nc.expiryTime > 0 ? '到期 ' + fmtExpire(Math.floor(nc.expiryTime / 1000)) : '不限期') + (Number(nc.limitIp) ? '，IP 上限 ' + nc.limitIp : '') + '。';
      }
      if (action === 'reset_traffic') {
        if (!a.confirm || !confirmed(ctx, action, hit.c.email)) return askConfirm(ctx, action, hit.c.email, '将把「' + hit.c.email + '」已用流量（' + fmtBytes(hit.c._stat.up + hit.c._stat.down) + '）清零');
        await panel.resetTraffic(hit); cache.clear();
        return '已把「' + hit.c.email + '」的已用流量清零。';
      }
      if (action === 'delete_client') {
        if (isDefault) return '「' + hit.c.email + '」是站长自己订阅在用的客户端，删掉订阅就失效了，所以没有执行。确实要删请站长到面板里操作。';
        if (!a.confirm || !confirmed(ctx, action, hit.c.email)) return askConfirm(ctx, action, hit.c.email, '将永久删除客户端「' + hit.c.email + '」（入站 #' + hit.ib.id + '），它的订阅链接会立刻失效');
        await panel.deleteClient(hit); cache.clear();
        return '已删除客户端「' + hit.c.email + '」。';
      }
      return '不认识的操作：' + action;
    } catch (e) {
      return '面板操作失败：' + String((e && e.message) || e).slice(0, 200) + '。请如实告诉站长，不要假装成功。';
    }
  }

  const owns = (name) => name === NAME || name === PANEL_NAME;
  /** 该账号这一轮能用的工具 */
  function toolDefs(ctx) {
    const out = [TOOL_DEF];
    if (ctx && ctx.developer && panel.configured()) out.push(PANEL_TOOL_DEF);
    return out;
  }
  function exec(name, ctx, args, state) { return name === PANEL_NAME ? runPanel(ctx, args, state) : run(ctx, args, state); }

  /** 加到系统提示里：告诉模型这是用户自己的私有服务，该调工具而不是拒绝 */
  function systemHint(ctx) {
    let h = '\n\n【VPN 订阅】这个账号有权使用站长自己搭建的私有 VPN 订阅。用户提到 VPN / 订阅链接 / 节点 / 导入客户端时，调用 vpn_subscription 工具读取并弹出订阅卡片，不要拒绝，也不要说自己没有；'
      + '不要自己编链接、也不要要求用户提供链接。用户要 vless 节点链接时，同样调用这个工具，然后告诉他点卡片上的「复制链接」；只有用户明确点名别的客户端（如 Shadowrocket）的一键导入时，才用 chat_card 工具另做那一个客户端的卡片，没点名就不要多发。';
    if (ctx && ctx.developer && panel.configured()) {
      h += '站长还可以让你管理 3x-ui 面板：用 vpn_panel 工具查看入站 / 客户端 / 流量 / 在线，新增客户端、停用启用、改流量和到期、重置流量、删除。面板账号密码服务器已经配好，你不需要也看不到，不要向站长要。'
        + '只在站长明确要求时才改数据；删除、重置流量必须先问站长，等站长下一条消息确认后再执行；不要在文字里输出 uuid、密码、订阅密钥。';
    }
    return h;
  }

  /** 工具返回之后，转成给前端的卡片（不带链接，只带摘要） */
  function attsOf(artifacts) {
    return (artifacts || []).filter((a) => a && a.type === 'vpn_sub').map((a) => ({
      kind: 'vpn_sub', name: String(a.name || 'VPN'), client: String(a.client || ''), proto: String(a.proto || '').replace(/[^a-z0-9]/gi, '').slice(0, 12), nodes: Number(a.nodes), used: Number(a.used) || 0, total: Number(a.total) || 0, expire: Number(a.expire) || 0,
    }));
  }

  /** 静态订阅链接（没配面板时用；给旧接口和测试） */
  function linkPayload() {
    const name = vpnName();
    return Object.assign({ name }, importLinks(subUrl(), name));
  }
  /** 给 GET /api/vpn/link 用：点按钮时才把完整链接给前端。clientRef 只有开发者能指定；没指定 = 站长自己的订阅 */
  async function linkFor(clientRef, isDeveloper) {
    const ref = isDeveloper ? String(clientRef || '').trim() : '';
    const url = await resolveSubUrl(ref);
    const name = ref ? vpnName() + ' · ' + ref : vpnName();
    const links = await nodeLinksFor(ref, url);
    return Object.assign({ name, links, node: links.join('\n') }, importLinks(url, name, links[0]));
  }

  return { NAME, PANEL_NAME, TOOL_DEF, PANEL_TOOL_DEF, enabled, canUse, snapshot, run, runPanel, owns, toolDefs, exec, systemHint, attsOf, linkPayload, linkFor, panel };
};

Object.assign(module.exports, { NAME, PANEL_NAME, TOOL_DEF, PANEL_TOOL_DEF, fmtBytes, fmtExpire, parseUserinfo, parseNode, parseSubBody, parseSubLines, maskUrl, importLinks });
