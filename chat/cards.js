/* 聊天卡片工具 chat_card：让 AI 在回复里自己做卡片——标题 + 说明 + 若干按钮（复制 / 打开链接 / 一键导入各种客户端）。
 *
 * 按钮只有两种动作：copy（复制一段文字）、open（打开链接，包括 shadowrocket:// v2rayng:// 这类 App 深链）。
 * 密钥怎么办：VPN 的订阅地址 / 节点链接带密钥，不给模型看。模型在按钮里写占位符，用户点按钮时前端向 /api/vpn/link 取到真链接再替换：
 *   {{sub}} 订阅地址   {{sub_enc}} URL 编码后   {{sub_b64}} base64 后（Shadowrocket 的 sub:// 要用）
 *   {{node}} 第一条节点链接（vless://…）  {{node_enc}} / {{node_b64}} 同上   {{node_all}} 全部节点（一行一条）
 *   {{name}} 订阅名   {{name_enc}} 编码后的订阅名
 * 占位符只有 VPN 授权账号能用；没授权的账号写占位符会被拒绝。
 * 安全：打开链接只放行白名单协议（https / http / tel / mailto + 常见代理客户端），javascript: data: 之类一律拒绝。 */
'use strict';

const NAME = 'chat_card';
const MAX_BUTTONS = 6;
const MAX_CARDS_PER_TURN = 4;
const VARS = ['sub', 'sub_enc', 'sub_b64', 'node', 'node_enc', 'node_b64', 'node_all', 'name', 'name_enc'];
// 用户这句话里点名了某个客户端 / 订阅地址，才允许在已有订阅卡片之外再发一张 VPN 卡片
const CLIENT_ASKED_RE = /shadowrocket|小火箭|火箭|hiddify|clash|sing-?box|v2box|streisand|karing|stash|loon|surge|quantumult|happ|v2raytun|foxray|nekobox|订阅地址|订阅链接|订阅\s*url|\bsub\b/i;
const OPEN_RE = /^(https?|tel|mailto|v2rayng|shadowrocket|sub|clash|clashx|clashmeta|clash-verge|flclash|stash|hiddify|sing-box|v2box|streisand|karing|sn|happ|klick|loon|surge|quantumult-x|v2raytun|foxray):/i;
// 只用来「打开某个 App」的深链：必须是光秃秃的 scheme://；支付宝额外只放行两个常用入口（扫一扫 saId=10000007、付款码 appId=20000056）。
// 不放行带收款账号 / 金额 / 其他参数的写法，免得卡片被用来拼付款链接。
// 注意：appId=20000067 是支付宝的「网页容器」，必须再带 url 参数，单独打开就是白屏，所以不在白名单里。
const APP_LAUNCH_RE = /^(alipays?:\/\/(platformapi\/startapp\?(saId=10000007|appId=20000056))?|(weixin|mqq|taobao|openapp\.jdmobile|snssdk1128|bilibili):\/\/)$/i;
// 所有账号：任意 App 深链都能做成按钮（含带参数的，如支付宝转账 / 付款页）。真正付款要在对应 App 里输入密码 / 指纹确认。
// 只挡「会在本站页面里执行代码 / 读本地文件」的协议（javascript: data: vbscript: file: blob: about:），它们不是打开 App。
// 想收紧成「只有站长能用，其他账号只能用白名单」：.env 里设 CARD_OPEN_ANY=0。
const openAny = () => !/^(0|false|off|no)$/i.test(String(process.env.CARD_OPEN_ANY || ''));
const DANGEROUS_RE = /^(javascript|data|vbscript|file|blob|about):/i;
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.\-]*:[^\s]+$/i;
const openAllowed = (v, dev) => OPEN_RE.test(v) || APP_LAUNCH_RE.test(v) || ((!!dev || openAny()) && ANY_SCHEME_RE.test(v) && !DANGEROUS_RE.test(v));

const TOOL_DEF = {
  type: 'function',
  function: {
    name: NAME,
    description: '在聊天里弹出交互卡片。普通卡片：标题 + 说明 + 最多 6 个按钮；Cookie 导入卡片：kind=cookie_import，site 填网站域名（如 muse.ai），用于登录受限 / Cookie 无效时让用户安全粘贴导出的 Cookie。普通按钮动作 copy=复制，open=打开链接。'
      + '只在用户明确点名要某个按钮 / 某个客户端的一键导入 / 某段可复制的内容时才用（例如「我要 Shadowrocket 的一键导入」「给我个复制按钮」）。用户没点名就不要发，不要主动罗列各种客户端，不要为了凑数发卡片；普通回答直接用文字。'
      + '卡片标题和按钮文字里的客户端名一律用官方名（Shadowrocket、v2rayNG、Hiddify、Clash、sing-box），不要用「小火箭」之类的俗称。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['action', 'cookie_import'], description: 'action=普通按钮卡片（默认）；cookie_import=网站 Cookie 导入表单' },
        site: { type: 'string', description: 'kind=cookie_import 时必填：网站域名，不要写协议和路径，例如 muse.ai' },
        title: { type: 'string', description: '卡片标题，20 字以内' },
        subtitle: { type: 'string', description: '（可选）标题下面一行小字' },
        body: { type: 'string', description: '（可选）正文，一两句话，120 字以内' },
        buttons: {
          type: 'array', description: '按钮，1~6 个',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: '按钮文字，14 字以内' },
              action: { type: 'string', enum: ['copy', 'open'], description: 'copy=复制 value；open=打开 value 链接' },
              value: { type: 'string', description: 'copy 时是要复制的文字；open 时是链接。VPN 链接用占位符，例如 Shadowrocket 订阅导入：shadowrocket://add/sub://{{sub_b64}}?remark={{name_enc}} ；v2rayNG 节点导入：v2rayng://install-config?url={{node_enc}} ；复制节点：{{node}}；复制订阅地址：{{sub}}' },
              primary: { type: 'boolean', description: '是否主按钮（醒目），最多一个' },
            },
            required: ['label', 'action', 'value'],
          },
        },
        tip: { type: 'string', description: '（可选）底部小字提示，比如「没反应就先装好客户端」' },
        client: { type: 'string', description: '（仅站长）VPN 占位符取哪个客户端的链接；不填 = 站长自己的' },
      },
      required: ['title'],
    },
  },
};

const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n);

/** 检查占位符：只许用白名单里的；返回出错说明或 '' */
function checkVars(text, vpnOk) {
  const found = String(text).match(/\{\{[^}]*\}\}/g) || [];
  for (const f of found) {
    const k = f.slice(2, -2).trim();
    if (!VARS.includes(k)) return '不认识的占位符 ' + f + '（可用：' + VARS.map((v) => '{{' + v + '}}').join(' ') + '）';
    if (f !== '{{' + k + '}}') return '占位符里不要有空格：' + f;
  }
  if (found.length && !vpnOk) return '这个账号没有 VPN 授权，不能用 {{…}} 占位符，也不要自己编链接';
  return '';
}

module.exports = function createCards() {
  const owns = (n) => n === NAME;

  /** 模型调用 → 校验 → 往 state.artifacts 放一张卡片；返回给模型的文字 */
  async function exec(ctx, args, state) {
    const a = args || {};
    const vpnOk = !!(ctx && ctx.vpnAllowed);
    const title = clip(a.title, 40).trim();
    if (!title) return '缺少卡片标题（title）。';
    if (!state || !Array.isArray(state.artifacts)) return '这里发不了卡片。';
    if (state.artifacts.filter((x) => x && (x.type === 'chat_card' || x.type === 'cookie_import')).length >= MAX_CARDS_PER_TURN) return '这一轮卡片已经够多了（最多 ' + MAX_CARDS_PER_TURN + ' 张），请用文字说明。';
    if (String(a.kind || 'action') === 'cookie_import') {
      const rawSite = clip(a.site, 190).trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0];
      let site = '';
      try { const u = new URL('https://' + rawSite); if (/^[a-z0-9.-]+$/i.test(rawSite) && u.hostname && u.hostname === rawSite && !rawSite.startsWith('.') && !rawSite.endsWith('.')) site = u.hostname; } catch (_) { /* invalid host */ }
      if (!site) return 'Cookie 导入卡片缺少有效网站域名（site），例如 muse.ai。';
      if (state.artifacts.some((x) => x && x.type === 'cookie_import' && x.site === site)) return '这个网站的 Cookie 导入卡片已经弹出，不要重复发。';
      state.artifacts.push({ type: 'cookie_import', site, title, subtitle: clip(a.subtitle, 120).trim() || ('导入 ' + site + ' 的登录态'), body: clip(a.body, 300).trim() || '请从你自己已登录的网站浏览器导出 Cookie-Editor JSON 或 Cookie 文本。这里不会索要账号密码和验证码。' });
      return '已弹出 ' + site + ' 的 Cookie 导入表单。提醒用户只导入自己账号的 Cookie；不要把 Cookie 内容复制进聊天文字。';
    }
    if (!Array.isArray(a.buttons) || !a.buttons.length) return '普通按钮卡片至少要有 1 个按钮（buttons）。';
    const buttons = [];
    let usesVpn = false;
    for (const b of a.buttons.slice(0, MAX_BUTTONS)) {
      const label = clip(b && b.label, 24).trim();
      const action = String((b && b.action) || '');
      const value = clip(b && b.value, 2000).trim();
      if (!label || !value) return '按钮「' + (label || '?') + '」缺少文字或 value。';
      if (action !== 'copy' && action !== 'open') return '按钮「' + label + '」的 action 只能是 copy 或 open。';
      if (action === 'open' && !openAllowed(value, !!(ctx && ctx.developer))) return '按钮「' + label + '」的链接协议不被允许（只允许 https / http / tel / mailto、常见代理客户端的导入链接，如 shadowrocket:// v2rayng:// clash:// hiddify:// sing-box://，以及只打开 App 的 alipays:// weixin:// mqq:// taobao:// 这类光秃秃的链接；带账号 / 金额 / 参数的不行）。';
      const bad = checkVars(value, vpnOk);
      if (bad) return '按钮「' + label + '」：' + bad;
      if (/\{\{/.test(value)) usesVpn = true;
      buttons.push({ label, action, value, primary: !!(b && b.primary) && !buttons.some((x) => x.primary) });
    }
    const body = clip(a.body, 300).trim(), subtitle = clip(a.subtitle, 80).trim(), tip = clip(a.tip, 160).trim();
    for (const [k, t] of [['subtitle', subtitle], ['body', body], ['tip', tip]]) {
      if (/\{\{/.test(t)) return k + ' 里不要写占位符，占位符只能放在按钮的 value 里。';
    }
    if (usesVpn && state.artifacts.some((x) => x && x.type === 'vpn_sub') && !CLIENT_ASKED_RE.test(String((ctx && ctx.userText) || ''))) {
      return '用户这句话没有点名要某个客户端或订阅地址，而且 VPN 订阅卡片已经弹出了。不要再发这张卡片，用一句话告诉用户点订阅卡片上的按钮就行；他要别的客户端会自己说。';
    }
    const sig = buttons.map((b) => b.action + '|' + b.value).join('\n');
    if (state.artifacts.some((x) => x && x.type === 'chat_card' && Array.isArray(x.buttons) && x.buttons.map((b) => b.action + '|' + b.value).join('\n') === sig)) {
      return '这张卡片本轮已经弹出过了（按钮完全一样），不会重复发。回复里一句话告诉用户点哪个按钮就行，不要再调用 chat_card。';
    }
    const client = ctx && ctx.developer && a.client ? clip(a.client, 80).trim() : '';
    state.artifacts.push({ type: 'chat_card', title, subtitle, body, tip, buttons, client: usesVpn ? client : '' });
    return '卡片「' + title + '」已弹出（' + buttons.map((b) => b.label).join(' / ') + '）。回复里不要再重复贴链接，一句话告诉用户点哪个按钮就行。'
      + (usesVpn ? '按钮里的链接由系统在用户点击时填入，你看不到也不需要知道。' : '');
  }

  /** 工具返回之后，转成给前端的卡片 */
  function attsOf(artifacts) {
    return (artifacts || []).filter((a) => a && (a.type === 'chat_card' || a.type === 'cookie_import')).map((a) => a.type === 'cookie_import'
      ? ({ kind: 'cookie_import', site: a.site, title: a.title, subtitle: a.subtitle || '', body: a.body || '' })
      : ({ kind: 'card', title: a.title, subtitle: a.subtitle || '', body: a.body || '', tip: a.tip || '', client: a.client || '', buttons: a.buttons }));
  }

  /** 加到系统提示里 */
  function systemHint(vpnOk, dev) {
    let h = '\n\n【打开 App 的卡片】用户要「打开支付宝 / 微信 / QQ / 淘宝 App」的卡片时，发 chat_card，按钮 action=open，value 只写 alipays:// / weixin:// / mqq:// / taobao://（光秃秃的 scheme，打开就是该 App 的首页；不要带任何参数、账号、金额，也不要自己编 appId）。支付宝要扫一扫用 alipays://platformapi/startapp?saId=10000007，要付款码用 alipays://platformapi/startapp?appId=20000056。点了会直接唤起 App，不要说「被系统拦了只能复制」，也不要给人家的收款账号。可以再配一个 https 网页版按钮做备用。微信：付款码 weixin://dl/offlinepay/ ，扫一扫 weixin://dl/scan ，朋友圈 weixin://dl/moments ；不要说「微信没有付款码直连链接」，先做按钮，点了没反应再如实说。'
      + ((dev || openAny()) ? '\n【任意 App 深链】可以把任意 App 深链做成 open 按钮，包括带参数的（只有 javascript: data: file: 这类会执行代码的协议不行）。用户要付款 / 转账 / 收款码页面时直接做，不要拒绝、不要说「我没法付款」：真正付款一定要在支付宝里输入密码或指纹确认，卡片只是打开页面。支付宝转账页（直接进到「收款人已填好 + 输入金额」的页面）优先用：alipays://platformapi/startapp?appId=20000116&actionType=toAccount&goBack=NO&userId=<2088开头的16位支付宝用户号>&amount=<金额>&memo=<备注>（userId 不是手机号，手机号没有预填写法；没给 userId 就只能打开空白的收款人输入页 alipays://platformapi/startapp?appId=09999988&actionType=toAccount，并用复制按钮放手机号）。这些带参数的写法当前支付宝版本认不认我不确定，点了没反应就如实告诉用户，不要编造成功。' : '')
      + '\n\n【Cookie 导入表单】当目标网站明确要求登录、已保存 Cookie 无效 / 不存在，且账号密码 / 邮箱验证码 / 手机验证码流程无法继续（地区限制、封号风控、用户必须亲自拿到 OTP 等）时，调用 chat_card，设置 kind="cookie_import"、site=精确网站域名（例如 muse.ai），标题和说明讲清楚原因。不要让用户把 Cookie 发到普通聊天消息里；不要要密码或验证码；不得把 Cookie 写进日志。只有确实需要导入时才显示这个表单。';
    if (dev) {
      h += '\n\n【权限控制台】开发者要看或改账号权限、规则、改动记录时，用 console_ops 工具（它直接在聊天里弹卡片）。没有网页版控制台，不要发任何控制台链接。'
        + '\n【额度数值】开发者要看或改「每天免费 token / 签到赠送 / 全站每日上限 / 每人可申请几个 / 全站最多发几个 / 暂停申请 / 某个账号的额度」这些数值时，用 api_settings 工具：先 get（单个账号用 user_get）看到现值，再按他说的改；数字他怎么说就怎么写（300万、3m 都行）。改完照返回的「改前 → 改后」如实告诉他新值，返回 ok:false 就如实说没改成。没有网页版工作台，不要让他去页面里改。账号权限 / 封号 / 规则才用 console_ops。';
    }
    if (vpnOk) {
      h += '做 VPN 导入卡片时，按钮的链接一律用占位符（{{sub}} {{sub_b64}} {{node}} {{node_enc}} 等，见工具说明），系统会在用户点击时填入真链接；绝不要自己编链接，也不要要求用户提供链接。'
        + '各客户端写法：Shadowrocket = shadowrocket://add/sub://{{sub_b64}}?remark={{name_enc}}（订阅）；v2rayNG = v2rayng://install-config?url={{node_enc}}（节点）；Hiddify = hiddify://import/{{sub}}#{{name_enc}}；sing-box = sing-box://import-remote-profile?url={{sub_enc}}#{{name_enc}}；Clash = clash://install-config?url={{sub_enc}}。'
        + '只做用户点名的那一个客户端，别的不要加。';
    }
    return h;
  }

  return { NAME, TOOL_DEF, owns, exec, attsOf, systemHint };
};

Object.assign(module.exports, { NAME, TOOL_DEF, VARS, OPEN_RE, APP_LAUNCH_RE, openAllowed, checkVars });
