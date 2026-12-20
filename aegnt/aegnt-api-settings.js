/* api_settings：让开发者在聊天里让白莉查看 / 修改「API 申请 / 额度」的数值（原来在工作台页面里，现在页面已删）。
 *
 * 能做的：
 *   get                          看当前设置（每人可申请几个 / 全站最多发几个 / 每天免费 token / 签到赠送 / 全站每日上限 / 是否暂停申请）、今天全站已用、账号和 Key 的总数
 *   user_get                     看某个账号的数值（今天用了多少 / 上限 / 单独额度 / 累计 / 调用次数 / 签到 / Key 数 / 是否停用），target = 邮箱
 *   set                          改设置：keysPerUser、maxKeys、daily、bonus、globalDaily（非负整数，可写 300万 / 3m / 3000000）、paused（true/false）
 *   user_disable / user_enable   停用 / 恢复某个账号的额度（target = 邮箱）
 *   user_daily                   给某个账号单独设每天免费 token（value 留空 = 跟随全站）
 *   user_revoke_key              作废某个账号的 API Key（不可恢复，要 confirm=true，必须先问开发者）
 * 只有开发者账号能用；账号列表不回给模型（只按开发者给的邮箱找人）。数据和规则仍在 account/apirelay.js，这里只是调它的管理函数。
 * 每次改动都返回「改前 → 改后」，并写进控制台的「改动记录」。
 *
 * 注意：工具参数的 type 必须是单个字符串。type 写成数组（如 ['integer','null']）时，Kimi / Gemini 这类校验严格的模型会直接拒绝整次请求。 */
'use strict';

const SETTING_KEYS = ['keysPerUser', 'maxKeys', 'daily', 'bonus', 'globalDaily'];
const ACTIONS = ['get', 'user_get', 'set', 'user_disable', 'user_enable', 'user_daily', 'user_revoke_key'];
const LABEL = { keysPerUser: '每人可申请几个', maxKeys: '全站最多发几个（0 不限）', daily: '每天免费 token', bonus: '签到赠送 token', globalDaily: '全站每日上限（0 不限）', paused: '暂停申请' };
const TOKEN_KEYS = new Set(['daily', 'bonus', 'globalDaily']);   // 这几项是 token 数，显示时加「万 / 亿」

function getFunctionDef() {
  const numStr = (what) => ({ type: 'string', description: what + '；非负整数，可写 3000000 / 300万 / 3m' });
  return {
    type: 'function',
    function: {
      name: 'api_settings',
      description: 'API 申请与额度的数值：查看和修改（原来在工作台页面里）。开发者说「看一下额度 / 每天免费多少 / 某账号今天用了多少 / 改每天免费 token / 签到赠送 / 全站每日上限 / 每人可申请几个 / 暂停申请 / 恢复申请 / 停用某账号额度 / 作废某账号的 Key」时用它。'
        + '\naction：get 看当前所有设置；user_get（target=账号邮箱）看某个账号的数值；set 改设置（keysPerUser, maxKeys, daily, bonus, globalDaily 是非负整数，paused 是 true/false，只传要改的）；'
        + 'user_disable / user_enable（target=账号邮箱）；user_daily（target, value=每天免费 token，留空=跟随全站）；user_revoke_key（target, confirm）。'
        + '\n数字可以直接写开发者说的写法：300万、3m、1亿、3000000 都行。'
        + '\n只在开发者明确要求时才改；作废 Key 不可恢复，必须先问开发者、等他下一条消息确认后再传 confirm=true。'
        + '改完照返回的 before → after 如实报告新值，不要凭想象说已经改好；返回 ok:false 就如实说没改成和原因。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ACTIONS },
          keysPerUser: numStr('每人可申请几个 API'), maxKeys: numStr('全站最多发几个 API，0 = 不限'), daily: numStr('每天免费 token'), bonus: numStr('签到赠送 token'), globalDaily: numStr('全站每日 token 上限，0 = 不限'),
          paused: { type: 'boolean', description: 'true = 暂停申请 API，false = 恢复申请' },
          target: { type: 'string', description: '账号邮箱' },
          value: { type: 'string', description: 'user_daily 用：这个账号每天免费 token（可写 300万）；留空 = 跟随全站设置' },
          confirm: { type: 'boolean', description: 'user_revoke_key 用：开发者已在上一条消息里明确确认才传 true' },
        },
        required: ['action'],
      },
    },
  };
}

// ---------- 数字 ----------
const UNIT = { '亿': 1e8, '万': 1e4, w: 1e4, '千': 1e3, k: 1e3, m: 1e6, b: 1e9 };
/** 3000000 / "3000000" / "300万" / "1.5亿" / "3m" / "3,000,000" → 整数；看不懂返回 NaN */
function parseNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[,，_\s]/g, '').replace(/tokens?$/, '');
  const m = s.match(/^(\d+(?:\.\d+)?)(亿|万|千|w|k|m|b)?$/);
  if (!m) return NaN;
  const n = Number(m[1]) * (m[2] ? UNIT[m[2]] : 1);
  return Math.abs(n - Math.round(n)) < 1e-6 ? Math.round(n) : NaN;
}
const zh = (n) => {   // 2000000 → 200万；1e8 → 1亿；其余原样
  n = Number(n);
  if (!Number.isFinite(n) || n < 10000) return String(n);
  const t = (x) => String(+x.toFixed(2));
  return n >= 1e8 ? t(n / 1e8) + '亿' : t(n / 1e4) + '万';
};
const show = (k, v) => (TOKEN_KEYS.has(k) ? v + '（' + zh(v) + '）' : String(v));
const showDaily = (v) => (v == null ? '跟随全站' : v + '（' + zh(v) + '）');

function describe(v) {
  const s = (v && v.settings) || {};
  const users = (v && v.users) || [];
  return SETTING_KEYS.map((k) => LABEL[k] + '：' + show(k, s[k])).concat(LABEL.paused + '：' + (s.paused ? '是' : '否')).join('；')
    + '；今天全站已用 ' + (v && v.todayAll != null ? v.todayAll + '（' + zh(v.todayAll) + '）' : '?')
    + '；有记录的账号 ' + users.length + ' 个，已发 Key ' + users.reduce((n, u) => n + (u.keys || 0), 0) + ' 个，被停用 ' + users.filter((u) => u.disabled).length + ' 个';
}
function describeUser(u) {
  return (u.email || '') + '：今天已用 ' + u.today + '（' + zh(u.today) + '）/ 今天上限 ' + u.limit + '（' + zh(u.limit) + '，含签到赠送）；单独额度：' + showDaily(u.daily)
    + '；累计 ' + u.total + '（' + zh(u.total) + '），调用 ' + u.calls + ' 次；今天' + (u.signed ? '已' : '未') + '签到（近期签到 ' + u.signs + ' 次）；Key ' + u.keys + ' 个；' + (u.disabled ? '额度已被停用' : '正常');
}

// ---------- 记录 / 落盘 ----------
function auditChange(title, rows) {   // 写进控制台的「改动记录」（只是看的，不能撤销）
  try { require('../admin/store').audit({ type: 'change', title, rows, undoId: '' }); } catch (_) { /* [P0] 故意忽略：记不上记录不影响改动本身 */ }
}
async function flushed() {   // 空串 = 已落盘；否则是写库失败的原因（会自动重试，内存里已经生效）
  try { return await require('../admin/store').flush(); } catch (e) { return String((e && e.message) || e).slice(0, 120); }
}

async function run(args, state) {
  const bad = (error) => JSON.stringify({ ok: false, error });
  if (!(state && state.developer)) return bad('API 设置只有开发者账号能改');
  const a = args || {}, action = String(a.action || '');
  if (!ACTIONS.includes(action)) return bad('action 只能是 ' + ACTIONS.join(' / '));
  let relay;
  try { relay = require('../account/apirelay'); } catch (e) { return bad('API 中转模块没加载：' + String((e && e.message) || e).slice(0, 120)); }
  try {
    if (action === 'get') return JSON.stringify({ ok: true, summary: describe(relay.adminPeek()) });

    if (action === 'set') {
      const body = {}, errs = [];
      for (const k of SETTING_KEYS) {
        if (a[k] === undefined || a[k] === null || a[k] === '') continue;
        const n = parseNum(a[k]);
        if (!Number.isInteger(n) || n < 0) errs.push(LABEL[k] + '：看不懂「' + a[k] + '」，要非负整数（可写 300万 / 3m）'); else body[k] = n;
      }
      if (a.paused !== undefined && a.paused !== null && a.paused !== '') body.paused = a.paused === true || /^(true|是|暂停|1)$/i.test(String(a.paused));
      if (errs.length) return bad(errs.join('；') + '。没有改任何东西');
      if (!Object.keys(body).length) return bad('没有要改的项：可改 ' + SETTING_KEYS.concat('paused').join(' / '));
      const before = Object.assign({}, relay.adminPeek().settings);
      const after = relay.adminAct('settings', body);
      const diff = Object.keys(body).map((k) => ({ key: k, label: LABEL[k], before: before[k], after: after.settings[k] }));
      const changed = diff.filter((d) => d.before !== d.after);
      const warn = await flushed();
      if (changed.length) auditChange('白莉改 API / 额度设置', changed.map((d) => ({ tag: '设置', tone: 'warn', text: d.label + '：' + (TOKEN_KEYS.has(d.key) ? zh(d.after) : d.after), before: d.label + '：' + (TOKEN_KEYS.has(d.key) ? zh(d.before) : d.before) })));
      return JSON.stringify(Object.assign({ ok: true, changed: changed.map((d) => d.key + '：' + show(d.key, d.before) + ' → ' + show(d.key, d.after)), unchanged: diff.filter((d) => d.before === d.after).map((d) => d.label + '本来就是 ' + d.after), summary: describe(after) },
        warn ? { warn: '已生效，但写数据库失败（会自动重试）：' + warn } : {}));
    }

    // 账号相关：按邮箱找 sub（账号列表不回给模型）
    const email = String(a.target || '').trim().toLowerCase();
    if (!email) return bad('需要 target（账号邮箱）');
    const hit = relay.adminPeek().users.filter((u) => String(u.email || '').toLowerCase() === email);
    if (hit.length !== 1) return bad(hit.length ? '有多个账号匹配这个邮箱，请给完整邮箱' : '没有找到这个账号（只有用过额度 / 申请过 API 的账号才有记录）');
    const sub = hit[0].sub, who = hit[0].email || email;
    if (action === 'user_get') return JSON.stringify({ ok: true, summary: describeUser(hit[0]) });

    const flag = [];
    if (action === 'user_disable') { relay.adminAct('user', { sub, op: 'disable' }); flag.push(['停用', who + ' 的额度已停用', hit[0].disabled ? '本来就是停用' : '正常']); }
    else if (action === 'user_enable') { relay.adminAct('user', { sub, op: 'enable' }); flag.push(['恢复', who + ' 的额度已恢复', hit[0].disabled ? '停用' : '本来就是正常']); }
    else if (action === 'user_daily') {
      const raw = (a.value === undefined || a.value === null) ? '' : String(a.value).trim();
      let value = '';
      if (raw && !/^(跟随全站|默认|无)$/.test(raw)) { value = parseNum(raw); if (!Number.isInteger(value) || value < 0) return bad('看不懂「' + raw + '」，要非负整数（可写 300万 / 3m），留空 = 跟随全站。没有改任何东西'); }
      const after = relay.adminAct('user', { sub, op: 'daily', value: value === '' ? '' : String(value) }).users.find((u) => u.sub === sub);
      flag.push(['单独额度', who + ' 每天免费：' + showDaily(after && after.daily), '每天免费：' + showDaily(hit[0].daily)]);
    } else if (action === 'user_revoke_key') {
      if (a.confirm !== true) return bad('作废 Key 不可恢复：请先问开发者，等他明确确认后再带 confirm=true 重新调用');
      relay.adminAct('user', { sub, op: 'revoke' });
      flag.push(['作废 Key', who + ' 的 API Key 已作废', hit[0].keys + ' 个 Key']);
    }
    const warn = await flushed();
    auditChange('白莉改账号额度', flag.map(([tag, text, before]) => ({ tag, tone: 'warn', text, before })));
    const now = relay.adminPeek().users.find((u) => u.sub === sub);
    return JSON.stringify(Object.assign({ ok: true, done: action, target: who, before: flag[0][2], now: now ? describeUser(now) : '' }, warn ? { warn: '已生效，但写数据库失败（会自动重试）：' + warn } : {}));
  } catch (e) { return bad(String((e && e.message) || e).slice(0, 200)); }
}

module.exports = { TOOL_META: { name: 'api_settings' }, getFunctionDef, run, ACTIONS, parseNum };
