/* 聊天里的「控制台」工具（console_ops）：查看类直接弹卡片；改动类只弹「待确认」卡片，开发者点了才执行。
 * 账号数据只进卡片、不回给模型。只有开发者账号能用。 */
'use strict';
const bridge = require('../admin/bridge');

const READS = ['home', 'rules', 'accounts', 'account', 'history'];
const WRITES = ['ban', 'unban', 'limit', 'set_rule', 'reset_usage', 'kick', 'rename', 'delete'];
const ACTIONS = READS.concat(WRITES);

function getFunctionDef() {
  return {
    type: 'function',
    function: {
      name: 'console_ops',
      description: '站点权限控制台：直接在聊天里弹卡片。开发者说控制台、权限、规则、账号、改动记录、封号、解封、限额时都用它；不要发链接、不要用 server_ops。'
        + '\n查看：home 首页；rules 全部规则（卡片上可解除）；accounts 账号列表（q 搜索）；account 单个账号（target）；history 改动记录。'
        + '\n改动（只出待确认卡片，开发者点按钮才生效）：ban / unban / reset_usage / kick / delete（target）；rename（target, name）；limit（target, resource, limit, period）；set_rule（effect, resource, targets 空=所有人, except, limit, period, note）。'
        + '\nresource：login chat image video tokens tokens.dev key:* key:厂家 cookie:域名 tool:名字 route:/api/路径。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ACTIONS },
          target: { type: 'string', description: '账号邮箱' },
          targets: { type: 'array', items: { type: 'string' } },
          except: { type: 'array', items: { type: 'string' } },
          q: { type: 'string' },
          effect: { type: 'string', enum: ['deny', 'limit', 'grant'] },
          resource: { type: 'string' },
          limit: { type: 'number' },
          period: { type: 'string', enum: ['day', 'month', 'total'] },
          note: { type: 'string' },
          name: { type: 'string' },
          notify: { type: 'boolean', description: 'ban 时发通知邮件' },
          reason: { type: 'string' },
        },
        required: ['action'],
      },
    },
  };
}

async function run(args, state) {
  const bad = (error) => JSON.stringify({ ok: false, error });
  if (!(state && state.developer)) return bad('只有开发者账号能用控制台操作');
  const a = args || {}, action = String(a.action || '');
  if (!ACTIONS.includes(action)) return bad('action 只能是 ' + ACTIONS.join(' / '));
  if (!bridge.ready()) return bad('控制台还没就绪，请稍后再试');
  if (!Array.isArray(state.artifacts)) return bad('这里发不了卡片，请在聊天里操作');
  const write = WRITES.includes(action);
  let card;
  try { card = await bridge[write ? 'propose' : 'run'](Object.assign({}, a, { op: action })); }
  catch (e) { return bad(String((e && e.message) || e).slice(0, 300)); }
  state.artifacts.push({ type: 'perm_card', card });
  return JSON.stringify({ ok: true, note: write ? '已弹出待确认卡片，还没有执行。一句话让用户点「确认执行」，不要说已经完成。' : '卡片已弹出。一句话即可，不要复述内容。' });
}

module.exports = { TOOL_META: { name: 'console_ops' }, getFunctionDef, run, ACTIONS };
