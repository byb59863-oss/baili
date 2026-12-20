/* 权限控制台（聊天版）：所有查看和改动都是聊天里的卡片，没有单独的网页。
 * - 卡片按钮 → POST /api/console（只认开发者登录会话 + X-Baili-Console 头）→ 返回下一张卡片，原地替换。
 * - AI 想改权限只能 propose()：出一张「待确认」卡片，开发者点了才执行（防止网页内容之类把 AI 带偏后直接改权限）。
 * - 每次改动记一条记录（改了什么、改前改后），规则改动可撤销。 */
'use strict';
const crypto = require('crypto');
const store = require('./store');
const policy = require('./policy');
const hooks = require('./hooks');

const EFFECT_ZH = { deny: '禁止', limit: '限额', grant: '共享' };
const PERIOD_ZH = { day: '每天', month: '每月', total: '累计' };
const RES_ZH = { login: '登录本站', chat: '对话次数', image: '生成图片', video: '生成视频', tokens: '全部模型 token', 'tokens.dev': '开发者模型 token' };
const resZh = (r) => RES_ZH[r] || (r.startsWith('key:') ? '开发者的模型 Key（' + r.slice(4) + '）' : r.startsWith('cookie:') ? '开发者的登录态（' + r.slice(7) + '）' : r.startsWith('tool:') ? 'AI 工具（' + r.slice(5) + '）' : r.startsWith('route:') ? '接口（' + r.slice(6) + '）' : r);
const PAGE = 8, UNDO_KEEP = 50;
const WRITES = ['ban', 'unban', 'limit', 'set_rule', 'remove_rule', 'reset_usage', 'kick', 'rename', 'delete', 'undo', 'remove_hook'];

const fail = (msg, status) => Object.assign(new Error(msg), { statusCode: status || 400 });
const time = (t) => (t ? new Date(new Date(t).getTime() + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) : '');
const KEYS = ['effect', 'resource', 'subjects', 'except', 'limit', 'period', 'note'];
const pick = (r) => KEYS.reduce((o, k) => (r[k] === undefined ? o : Object.assign(o, { [k]: r[k] })), {});
const same = (a, b) => JSON.stringify(a && pick(a)) === JSON.stringify(b && pick(b));
function diffRules(before, after) {
  const b = new Map(before.map((r) => [r.id, r])), a = new Map(after.map((r) => [r.id, r]));
  return {
    added: after.filter((r) => !b.has(r.id)),
    removed: before.filter((r) => !a.has(r.id)),
    modified: after.filter((r) => b.has(r.id) && !same(b.get(r.id), r)).map((r) => ({ before: b.get(r.id), after: r })),
  };
}

const btn = (label, act, extra) => Object.assign({ label, act }, extra);
const card = (c) => Object.assign({ title: '', subtitle: '', tone: 'ok', rows: [], buttons: [], tip: '' }, c);
const HOME = btn('控制台首页', { op: 'home' });

function create({ host }) {
  const pending = new Map();   // id -> { body, exp }  AI 提出、等开发者确认的改动

  const accounts = () => host.listAccounts();
  const namesOf = (all) => all.reduce((o, a) => Object.assign(o, { [a.sub]: a.email || a.name || a.sub }), {});
  const who = (r, n) => (r.subjects === 'all' ? '所有非开发者账号' : r.subjects.map((s) => n[s] || s).join('、'))
    + (r.except && r.except.length ? '（除了 ' + r.except.map((s) => n[s] || s).join('、') + '）' : '');
  const what = (r) => resZh(r.resource) + (r.effect === 'limit' ? `，${PERIOD_ZH[r.period] || r.period}最多 ${r.limit}` : '');
  const ruleText = (r, n) => `${EFFECT_ZH[r.effect]}：${what(r)}｜对象：${who(r, n)}`;
  const tone = (r) => (r.effect === 'deny' ? 'bad' : r.effect === 'limit' ? 'warn' : 'ok');

  function ruleRow(r, n) {
    const details = [['类型', EFFECT_ZH[r.effect]], ['资源', resZh(r.resource) + '（' + r.resource + '）'], ['对象', who(r, n)]];
    if (r.effect === 'limit') {
      details.push(['上限', `${PERIOD_ZH[r.period] || r.period} ${r.limit}`]);
      const subs = r.subjects === 'all' ? Object.keys(n) : r.subjects;
      const used = subs.map((s) => { const u = policy.usageOfRules(s).find((x) => x.ruleId === r.id); return u && u.used ? `${n[s] || s}：${u.used}/${r.limit}` : ''; }).filter(Boolean);
      details.push(['本期已用', used.slice(0, 20).join('\n') || '还没有人用过']);
    }
    details.push(['说明', r.note || '无'], ['创建时间', time(r.createdAt) || '未知'], ['规则编号', r.id]);
    return {
      tag: EFFECT_ZH[r.effect], tone: tone(r), text: what(r), sub: who(r, n), details,
      buttons: [btn('解除', { op: 'remove_rule', id: r.id }, { style: 'danger', confirm: '解除这条规则？\n' + ruleText(r, n) })],
    };
  }

  async function findOne(q) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) throw fail('请填账号邮箱');
    const hit = (await accounts()).filter((a) => [a.sub, a.email].some((v) => String(v || '').toLowerCase() === s));
    if (hit.length !== 1) throw fail(hit.length ? '匹配到多个账号，请改用 sub' : '没有这个账号：' + q, 404);
    return hit[0];
  }
  async function findTarget(q) {
    const a = await findOne(q);
    if (a.isDeveloper) throw fail('不能对开发者账号做这个操作');
    return a;
  }

  // ---------- 查看 ----------
  const views = {
    async home() {
      const all = await accounts(), rules = policy.listRules(), hk = hooks.list ? hooks.list() : [];
      const banned = all.filter((a) => policy.isBanned(a.sub));
      const rows = [
        { tag: '账号', text: `${all.length} 个，已封 ${banned.length} 个`, buttons: [btn('查看账号', { op: 'accounts' })] },
        { tag: '规则', text: `${rules.length} 条生效中`, buttons: [btn('查看规则', { op: 'rules' })] },
        { tag: '记录', text: '每次权限改动的改前改后', buttons: [btn('查看记录', { op: 'history' })] },
      ];
      for (const h of hk) {
        const name = typeof h === 'string' ? h : h.name;
        rows.push({ tag: '钩子', tone: 'warn', text: name, sub: '旧控制台写的自定义代码规则，仍在生效', details: [['代码', String(store.get('hook:' + name, '')).slice(0, 4000)]], buttons: [btn('删除', { op: 'remove_hook', name }, { style: 'danger', confirm: '删除钩子 ' + name + '？删除后无法在这里恢复。' })] });
      }
      return card({
        title: '权限控制台', subtitle: '开发者账号不受任何规则限制', rows,
        buttons: [
          btn('封号', { op: 'ban' }, { style: 'danger', inputs: [{ name: 'target', label: '账号邮箱' }, { name: 'reason', label: '原因（可空，写进邮件）' }, { name: 'notify', label: '发邮件告知', type: 'checkbox', value: true }] }),
          btn('解封', { op: 'unban' }, { inputs: [{ name: 'target', label: '账号邮箱' }] }),
          btn('新建规则', { op: 'set_rule' }, { inputs: ruleInputs() }),
          btn('重新加载', { op: 'reload' }),
        ],
        tip: '点按钮直接生效（危险操作会再问一次）。让我用嘴改权限时，会先出确认卡片。',
      });
    },
    async rules() {
      const n = namesOf(await accounts()), rules = policy.listRules();
      return card({
        title: '当前权限规则', subtitle: rules.length + ' 条，点一条看详细数据', rows: rules.map((r) => ruleRow(r, n)),
        buttons: [btn('新建规则', { op: 'set_rule' }, { inputs: ruleInputs() }), btn('刷新', { op: 'rules' }), HOME],
        tip: rules.length ? '' : '现在没有任何规则：所有账号正常使用。',
      });
    },
    async accounts(b) {
      const q = String(b.q || '').trim().toLowerCase(), stats = policy.stats();
      const all = (await accounts()).filter((a) => !q || [a.email, a.name, a.sub].some((v) => String(v || '').toLowerCase().includes(q)));
      const pages = Math.max(1, Math.ceil(all.length / PAGE)), page = Math.min(pages, Math.max(1, Number(b.page) || 1));
      const rows = all.slice((page - 1) * PAGE, page * PAGE).map((a) => {
        const banned = policy.isBanned(a.sub), t = stats[a.sub];
        return { tag: a.isDeveloper ? '开发者' : banned ? '已封' : '正常', tone: banned ? 'bad' : 'ok', text: a.email || a.name || a.sub, sub: `${a.name || '无昵称'}｜token ${t ? t.total : 0}`, buttons: [btn('管理', { op: 'account', target: a.sub })] };
      });
      const buttons = [btn('搜索', { op: 'accounts' }, { inputs: [{ name: 'q', label: '邮箱或昵称' }] })];
      if (page > 1) buttons.push(btn('上一页', { op: 'accounts', q, page: page - 1 }));
      if (page < pages) buttons.push(btn('下一页', { op: 'accounts', q, page: page + 1 }));
      buttons.push(HOME);
      return card({ title: '账号', subtitle: `${all.length} 个｜第 ${page}/${pages} 页`, rows, buttons, tip: all.length ? '' : '没有匹配的账号。' });
    },
    async account(b) {
      const a = await findOne(b.target), all = await accounts(), n = namesOf(all), banned = policy.isBanned(a.sub);
      const t = policy.stats()[a.sub];
      const mine = a.isDeveloper ? [] : policy.listRules().filter((r) => !(r.except || []).includes(a.sub) && (r.subjects === 'all' || r.subjects.includes(a.sub)));
      const rows = [{
        tag: a.isDeveloper ? '开发者' : banned ? '已封' : '正常', tone: banned ? 'bad' : 'ok', text: a.email || a.sub, open: true,
        details: [['昵称', a.name || '无'], ['登录方式', a.loginType || '未知'], ['注册时间', time(a.createdAt) || '未知'], ['对话 / 任务', `${a.conversations || 0} / ${a.tasks || 0}`],
          ['token 用量', t ? `共 ${t.total}（开发者 Key ${t.devKey}），调用 ${t.calls} 次` : '还没有记录'], ['sub', a.sub]],
      }].concat(mine.map((r) => ruleRow(r, n)));
      const email = a.email || a.sub, T = { target: a.sub };
      const buttons = a.isDeveloper ? [] : [
        banned ? btn('解封', Object.assign({ op: 'unban' }, T), { style: 'primary', confirm: '解封 ' + email + '？' })
          : btn('封号', Object.assign({ op: 'ban' }, T), { style: 'danger', inputs: [{ name: 'reason', label: '原因（可空，写进邮件）' }, { name: 'notify', label: '发邮件告知', type: 'checkbox', value: true }] }),
        btn('设限额', Object.assign({ op: 'limit' }, T), { inputs: ruleInputs().filter((i) => ['resource', 'limit', 'period'].includes(i.name)).map((i) => (i.name === 'resource' ? Object.assign({}, i, { options: i.options.filter((o) => ['chat', 'image', 'video', 'tokens', 'tokens.dev'].includes(o[0])) }) : i)) }),
        btn('清零用量', Object.assign({ op: 'reset_usage' }, T), { confirm: '清零 ' + email + ' 在所有限额上的已用次数？无法撤销。' }),
        btn('强制下线', Object.assign({ op: 'kick' }, T), { confirm: '让 ' + email + ' 立即下线（可以重新登录）？' }),
        btn('改昵称', Object.assign({ op: 'rename' }, T), { inputs: [{ name: 'name', label: '新昵称' }] }),
        btn('删除账号', Object.assign({ op: 'delete' }, T), { style: 'danger', inputs: [{ name: 'typed', label: '永久删除！请输入 ' + email + ' 确认' }] }),
      ];
      buttons.push(btn('账号列表', { op: 'accounts' }), HOME);
      return card({ title: '账号详情', subtitle: mine.length ? `命中 ${mine.length} 条规则` : '没有任何规则限制', tone: banned ? 'bad' : 'ok', rows, buttons });
    },
    async history(b) {
      const list = (await store.auditRecent(200)).filter((e) => e.type === 'change');
      const pages = Math.max(1, Math.ceil(list.length / PAGE)), page = Math.min(pages, Math.max(1, Number(b.page) || 1));
      const undos = store.get('undo', {});
      const rows = list.slice((page - 1) * PAGE, page * PAGE).map((e) => ({
        tag: time(e.at).slice(5), text: e.title || '权限改动',
        details: (e.rows || []).map((r) => [r.tag, r.text + (r.sub ? '\n对象：' + r.sub : '') + (r.before ? '\n原来：' + r.before : '')]),
        buttons: e.undoId && undos[e.undoId] ? [btn('撤销这次改动', { op: 'undo', id: e.undoId }, { style: 'danger', confirm: '撤销「' + (e.title || '权限改动') + '」？' })] : [],
      }));
      const buttons = [];
      if (page > 1) buttons.push(btn('较新', { op: 'history', page: page - 1 }));
      if (page < pages) buttons.push(btn('更早', { op: 'history', page: page + 1 }));
      buttons.push(btn('刷新', { op: 'history' }), HOME);
      return card({ title: '改动记录', subtitle: `${list.length} 条｜第 ${page}/${pages} 页（北京时间）`, rows, buttons, tip: list.length ? '' : '还没有改动记录。' });
    },
  };

  function ruleInputs() {
    return [
      { name: 'effect', label: '类型', type: 'select', value: 'limit', options: [['limit', '限额'], ['deny', '禁止'], ['grant', '共享开发者资源']] },
      { name: 'resource', label: '资源', type: 'select', value: 'chat', options: [['chat', '对话次数'], ['image', '生成图片'], ['video', '生成视频'], ['tokens', '全部 token'], ['tokens.dev', '开发者模型 token'], ['login', '登录'], ['key:*', '开发者全部模型 Key']] },
      { name: 'custom', label: '其他资源（可空，如 tool:browser）' },
      { name: 'targets', label: '对象邮箱（空 = 所有人，多个用逗号）' },
      { name: 'limit', label: '上限数字（限额才填）', type: 'number' },
      { name: 'period', label: '周期', type: 'select', value: 'day', options: [['day', '每天'], ['month', '每月'], ['total', '累计']] },
      { name: 'note', label: '说明（可空）' },
    ];
  }

  // ---------- 改动 ----------
  // 把请求整理成规则（同时完成参数校验）
  async function buildRule(b) {
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,，\s]+/)).map((x) => String(x).trim()).filter(Boolean);
    const targets = list(b.targets || b.target).filter((x) => x !== 'all' && x !== '所有人');
    const subs = async (arr) => { const out = []; for (const x of arr) out.push((await findTarget(x)).sub); return out; };
    const resource = String(b.custom || '').trim() || String(b.resource || '').trim() || 'chat';
    const effect = b.op === 'limit' ? 'limit' : String(b.effect || '');
    if (effect === 'limit' && (b.limit === '' || b.limit == null)) throw fail('请填上限数字');
    if (b.op === 'limit' && !targets.length) throw fail('请指定账号');
    const r = policy.normalizeRule({ effect, resource, subjects: targets.length ? await subs(targets) : 'all', except: await subs(list(b.except)), limit: Number(b.limit), period: b.period || (b.op === 'limit' ? 'total' : 'day'), note: b.note });
    if (r.effect === 'grant' && r.resource.startsWith('cookie:') && !(await host.developerCookieSites()).includes(r.resource.slice(7))) throw fail('开发者没有保存过这个网站的登录态：' + r.resource.slice(7));
    return r;
  }
  /** 校验 + 生成一句话描述；不改任何东西 */
  async function describe(b) {
    const n = namesOf(await accounts());
    const email = async () => { const a = await findTarget(b.target); return a.email || a.sub; };
    switch (b.op) {
      case 'ban': return '封号 ' + (await email()) + (b.notify ? '（发邮件告知）' : '') + (b.reason ? '，原因：' + b.reason : '');
      case 'unban': return '解封 ' + (await email());
      case 'limit': case 'set_rule': return '设置规则 ' + ruleText(await buildRule(b), n);
      case 'remove_rule': { const r = policy.listRules().find((x) => x.id === b.id); if (!r) throw fail('这条规则已经不存在了', 404); return '解除规则 ' + ruleText(r, n); }
      case 'reset_usage': return '清零用量 ' + (await email());
      case 'kick': return '强制下线 ' + (await email());
      case 'rename': if (!String(b.name || '').trim()) throw fail('请填新昵称'); return `把 ${await email()} 的昵称改为「${String(b.name).trim()}」`;
      case 'delete': return '永久删除账号 ' + (await email()) + '（不可恢复）';
      case 'remove_hook': return '删除钩子 ' + b.name;
      case 'undo': return '撤销改动';
      default: throw fail('不认识的操作：' + b.op);
    }
  }

  const BAN_NOTE = '控制台封号';
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const banMail = (email, reason) => `<div style="font-family:system-ui,sans-serif;line-height:1.8;color:#222"><p>您好，</p><p>绑定邮箱 <b>${esc(email)}</b> 的账号已被<b>限制使用本站全部服务</b>，即时生效：无法登录，现有登录状态已失效。</p>${reason ? `<p><b>原因：</b>${esc(reason)}</p>` : ''}<p>如认为是误判，请回复本邮件申诉。</p><p>白莉 Baili 站点团队</p></div>`;

  async function apply(b, notes) {
    const note = (tag, text, t) => notes.push({ tag, text, tone: t || 'ok' });
    if (b.op === 'limit' || b.op === 'set_rule') { policy.setRule(await buildRule(b)); return; }
    if (b.op === 'remove_rule') { policy.removeRule(String(b.id)); return; }
    if (b.op === 'remove_hook') { hooks.remove(String(b.name)); note('钩子', '已删除 ' + b.name, 'warn'); return; }
    if (b.op === 'undo') return undo(String(b.id));
    const a = await findTarget(b.target), email = a.email || a.sub;
    if (b.op === 'ban') {
      policy.setRule({ effect: 'deny', resource: 'login', subjects: [a.sub], note: BAN_NOTE + (b.reason ? '：' + String(b.reason).slice(0, 150) : '') });
      try { await host.kick(a.sub); note('下线', email + ' 已强制下线'); } catch (_) { note('下线', '没能强制下线，但再也登录不了', 'warn'); }
      if (b.notify && a.email) {
        let m;
        try { m = host.sendMail ? await host.sendMail({ to: a.email, subject: '【白莉 Baili】您的账号已被限制使用本站全部服务', html: banMail(a.email, String(b.reason || '').trim().slice(0, 300)) }) : { ok: false, error: '服务器没接发信' }; }
        catch (e) { m = { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
        note('邮件', m.ok ? '已发送通知邮件' : '发信失败：' + (m.error || ''), m.ok ? 'ok' : 'bad');
      }
    } else if (b.op === 'unban') {
      policy.listRules().filter((r) => r.effect === 'deny' && Array.isArray(r.subjects) && r.subjects.length === 1 && r.subjects[0] === a.sub && (r.resource === 'login' || r.resource === 'route:/*')).forEach((r) => policy.removeRule(r.id));
      if (policy.isBanned(a.sub)) note('注意', email + ' 仍被一条多人规则禁止登录，请到规则列表处理', 'bad');
    } else if (b.op === 'reset_usage') { policy.resetUsage(a.sub); note('清零', email + ' 的已用次数已清零'); }
    else if (b.op === 'kick') { await host.kick(a.sub); note('下线', email + ' 已强制下线'); }
    else if (b.op === 'rename') { await host.rename(a.sub, String(b.name).trim()); note('改名', `${email} → ${String(b.name).trim()}`); }
    else if (b.op === 'delete') { await host.deleteAccount(a.sub, {}); note('删除', email + ' 已永久删除', 'bad'); }
  }

  // 撤销：只有那些规则还是当时改完的样子才动，避免盖掉后来的改动
  function undo(id) {
    const all = store.get('undo', {}), u = all[id];
    if (!u) throw fail('这次改动已经撤销过，或记录太旧', 410);
    const cur = policy.listRules(), byId = new Map(cur.map((r) => [r.id, r]));
    const target = (r) => cur.find((x) => x.effect === r.effect && x.resource === r.resource && JSON.stringify(x.subjects) === JSON.stringify(r.subjects));
    if (u.added.some((r) => byId.has(r.id) && !same(byId.get(r.id), r)) || u.modified.some((m) => !same(byId.get(m.after.id), m.after)) || u.removed.some(target)) throw fail('这些规则后来又改过了，不能直接撤销，请到规则列表手动处理', 409);
    u.added.forEach((r) => { if (byId.has(r.id)) policy.removeRule(r.id); });
    u.modified.forEach((m) => policy.setRule(pick(m.before)));
    u.removed.forEach((r) => policy.setRule(pick(r)));
    delete all[id];
    store.set('undo', all);
  }

  async function change(b) {
    const title = await describe(b);
    if (b.op === 'delete' && !b.confirmed) {
      const a = await findTarget(b.target);
      if (String(b.typed || '').trim().toLowerCase() !== String(a.email || a.sub).toLowerCase()) throw fail('输入的邮箱不一致，没有删除');
    }
    const names = namesOf(await accounts()), before = policy.listRules(), notes = [];
    let error = '';
    try { await apply(b, notes); } catch (e) { error = String((e && e.message) || e).slice(0, 300); if (!notes.length && JSON.stringify(before) === JSON.stringify(policy.listRules())) throw e; }
    const d = diffRules(before, policy.listRules());
    const row = (tag, t, r, old) => ({ tag, tone: t, text: `${EFFECT_ZH[r.effect]}：${what(r)}`, sub: who(r, names), before: old ? ruleText(old, names) : '' });
    const rows = [].concat(d.added.map((r) => row('新增', 'ok', r)), d.modified.map((m) => row('修改', 'warn', m.after, m.before)), d.removed.map((r) => row('解除', 'bad', r)), notes);
    let undoId = '';
    if (b.op !== 'undo' && b.op !== 'delete' && (d.added.length || d.modified.length || d.removed.length)) {
      undoId = crypto.randomBytes(8).toString('hex');
      const list = Object.entries(store.get('undo', {})).slice(-(UNDO_KEEP - 1));
      store.set('undo', Object.assign(Object.fromEntries(list), { [undoId]: d }));
    }
    const dbError = await store.flush();
    if (rows.length) store.audit({ type: 'change', title, rows, undoId });
    const buttons = [];
    if (undoId) buttons.push(btn('撤销', { op: 'undo', id: undoId }, { style: 'danger', confirm: '撤销这次改动？' }));
    if (b.target && b.op !== 'delete') buttons.push(btn('查看账号', { op: 'account', target: String(b.target) }));
    buttons.push(btn('查看规则', { op: 'rules' }), btn('改动记录', { op: 'history' }), HOME);
    return card({
      title: error ? '执行出错' : rows.length ? '已生效' : '没有变化', subtitle: title + '｜' + time(Date.now()), tone: error || dbError ? 'bad' : 'ok', rows, buttons,
      tip: [error, dbError ? '改动已生效，但写数据库失败（会自动重试）：' + dbError : '', rows.length ? '' : '目标本来就是这个状态。', d.removed.length ? '解除限额后，原来的已用计数不会保留。' : ''].filter(Boolean).join('\n'),
    });
  }

  /** AI 用：只校验不执行，返回待确认卡片 */
  async function propose(body) {
    if (!WRITES.includes(body.op)) throw fail('不认识的操作：' + body.op);
    const text = await describe(body);
    const id = crypto.randomBytes(12).toString('hex');
    for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
    pending.set(id, { body: Object.assign({}, body), text, exp: Date.now() + 10 * 60e3 });
    return card({ title: '待确认的改动', subtitle: '确认前不会生效，10 分钟内有效', tone: 'warn', rows: [{ tag: '待执行', tone: body.op === 'delete' ? 'bad' : 'warn', text }], buttons: [btn('确认执行', { op: 'confirm', id }, { style: body.op === 'delete' ? 'danger' : 'primary' }), btn('取消', { op: 'cancel', id })] });
  }

  /** 卡片按钮 / 聊天快捷指令的统一入口，返回一张卡片 */
  async function run(body) {
    const b = Object.assign({}, body), op = String(b.op || 'home');
    delete b.confirmed;
    if (Object.prototype.hasOwnProperty.call(views, op)) return views[op](b);
    if (op === 'reload') {
      policy.flush(); await store.reload(); policy.load(); hooks.load();
      return views.home();
    }
    if (op === 'cancel') { pending.delete(String(b.id)); return card({ title: '已取消', subtitle: '没有任何改动', buttons: [HOME] }); }
    if (op === 'confirm') {
      const p = pending.get(String(b.id));
      pending.delete(String(b.id));   // 一次性，防重复执行
      if (!p || p.exp < Date.now()) throw fail('这个待确认操作已过期或执行过了，请重新下指令', 410);
      if ((await describe(p.body)) !== p.text) throw fail('数据在确认前发生了变化，请重新下指令', 409);
      return change(Object.assign({}, p.body, { confirmed: true }));
    }
    if (WRITES.includes(op)) return change(b);
    throw fail('不认识的操作：' + op);
  }

  // 返回 true = 这个请求是控制台的，已处理
  async function handle(req, res, { developer, readBody }) {
    if (req.url.split('?')[0] !== '/api/console') return false;
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); return true; };
    if (!developer) return send(404, { error: 'not found' });
    // 自定义头：别的网站没法带着开发者的 Cookie 发出这种请求
    if (req.method !== 'POST' || req.headers['x-baili-console'] !== '1') return send(403, { error: 'forbidden' });
    try { return send(200, { card: await run(await readBody(req)) }); }
    catch (e) { const sc=Number(e.statusCode)||500; return send(sc, { error: sc>=500?'服务器内部错误':String((e && e.message) || e).slice(0, 300) }); }
  }
  return { handle, run, propose };
}
module.exports = { create, diffRules };
