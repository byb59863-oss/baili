/* 通用规则引擎：控制台改的所有权限都是这里的一条「规则」。
 * 规则放在内存里，每次请求现查，所以改完立即生效、不用重启；同时写到 DATA_DIR/admin/ 里，重启后还在。
 * 只支持单进程部署（多进程/集群的话要改成放数据库）。开发者账号永远不受任何规则限制。
 *
 * 规则：{ id, effect: 'deny'|'limit'|'grant', resource, subjects: 'all' | [sub...], except: [sub...],
 *         limit, period: 'day'|'month'|'total', note, createdAt }
 */
'use strict';
const store = require('./store');
const tokenStore = require('./tokenstore');   // 每个账号累计 token：连上数据库后单独存一张表
const crypto = require('crypto');

const EFFECTS = ['deny', 'limit', 'grant'];
const PERIODS = ['day', 'month', 'total'];
// 这些名字之外的资源没有执行点，写了也不会生效，所以直接拒绝
const RESOURCE_RE = /^(login|chat|image|video|tokens|tokens\.dev|key:(\*|[a-z0-9_-]+)|cookie:[a-z0-9.-]+\.[a-z]{2,}|tool:(\*|[A-Za-z0-9_.-]+)|route:\/[A-Za-z0-9_\/.*-]*)$/;

let isDev = () => false;
let rules = [];
let usage = { counters: {}, stats: {} };
let timer = null;

function flush() { if (timer) clearTimeout(timer); timer = null; store.set('usage', usage); }
function saveUsageSoon() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; try { store.set('usage', usage); } catch (e) { console.warn('[admin] 用量保存失败：' + e.message); } }, 1000);
  if (timer.unref) timer.unref();
}
function load() {
  rules = store.get('rules', []);
  usage = Object.assign({ counters: {}, stats: {} }, store.get('usage', {}));
}
function init(dataDir, opts) {
  isDev = (opts && opts.isDeveloper) || (() => false);
  store.init(dataDir);
  load();
}

const bjNow = () => new Date(Date.now() + 8 * 3600e3).toISOString();   // 按北京时间换天/换月
const periodKey = (p) => (p === 'day' ? bjNow().slice(0, 10) : p === 'month' ? bjNow().slice(0, 7) : 'total');

function matches(pattern, resource) {
  return pattern === resource || (pattern.endsWith('*') && resource.startsWith(pattern.slice(0, -1)));
}
function applies(r, sub) {
  if ((r.except || []).includes(sub)) return false;
  return r.subjects === 'all' || (Array.isArray(r.subjects) && r.subjects.includes(sub));
}
function find(sub, resource, effect) {
  if (!sub || isDev(sub)) return [];
  return rules.filter((r) => r.effect === effect && matches(r.resource, resource) && applies(r, sub));
}
// 同一资源有多条限额时：点名账号的优先于「所有人」，同级取最新的一条
function limitRule(sub, resource) {
  const hit = find(sub, resource, 'limit');
  const named = hit.filter((r) => Array.isArray(r.subjects));
  const pool = named.length ? named : hit;
  return pool[pool.length - 1] || null;
}
function used(rule, sub) {
  const c = usage.counters[rule.id] && usage.counters[rule.id][sub];
  return c && c.k === periodKey(rule.period) ? c.n : 0;
}
function add(rule, sub, n) {
  const m = usage.counters[rule.id] || (usage.counters[rule.id] = {});
  m[sub] = { k: periodKey(rule.period), n: Math.max(0, used(rule, sub) + n) };
  saveUsageSoon();
}
const LABEL = { chat: '对话次数', image: '生成图片次数', video: '生成视频次数', tokens: 'token', 'tokens.dev': '开发者模型 token', login: '登录' };
function fail(msg, status) { return Object.assign(new Error(msg), { statusCode: status, policy: true }); }

// 不通过就抛错；不计数
function check(sub, resource) {
  if (find(sub, resource, 'deny').length) throw fail(resource === 'login' ? '这个账号已被禁止使用' : '管理员已禁止使用：' + (LABEL[resource] || resource), 403);
  const r = limitRule(sub, resource);
  if (r && used(r, sub) >= r.limit) {
    const per = { day: '今天', month: '本月', total: '' }[r.period];
    throw fail(`${per}${LABEL[resource] || resource}已达上限（${r.limit}）`, 429);
  }
}
// 检查并计数；返回「退回」函数，操作失败时调用
function consume(sub, resource, n = 1) {
  check(sub, resource);
  const r = limitRule(sub, resource);
  if (!r) return () => {};
  add(r, sub, n);
  return () => add(r, sub, -n);
}
// token 是调用完才知道多少：事后累加（最后一次调用允许超出一点）
function recordTokens(sub, tokensIn, tokensOut, devKey) {
  const id = sub || '_system';
  const n = (Number(tokensIn) || 0) + (Number(tokensOut) || 0);
  if (tokenStore.attached()) tokenStore.add(id, tokensIn, tokensOut, devKey);   // 有数据库：累计数只进专用表（按增量加，不会被覆盖）
  else {
    const s = usage.stats[id] || (usage.stats[id] = { in: 0, out: 0, total: 0, devKey: 0, calls: 0, since: Date.now() });
    s.in += Number(tokensIn) || 0; s.out += Number(tokensOut) || 0; s.total += n; s.calls++;
    if (devKey) s.devKey += n;
  }
  for (const res of devKey ? ['tokens', 'tokens.dev'] : ['tokens']) { const r = limitRule(sub, res); if (r) add(r, sub, n); }
  saveUsageSoon();
}
const isBanned = (sub) => find(String(sub || ''), 'login', 'deny').length > 0;
const granted = (sub, resource) => find(sub, resource, 'grant').length > 0 && !find(sub, resource, 'deny').length;
// 这个账号被授权共享的开发者资源，例如 grantsOf(sub, 'cookie:') → ['muse.ai']
function grantsOf(sub, prefix) {
  if (!sub || isDev(sub)) return [];
  return rules.filter((r) => r.effect === 'grant' && r.resource.startsWith(prefix) && (!r.expiresAt || r.expiresAt > Date.now()) && applies(r, sub) && !find(sub, r.resource, 'deny').length)
    .map((r) => r.resource.slice(prefix.length));
}

function normalizeRule(input) {
  const r = Object.assign({ subjects: 'all', except: [] }, input);
  if (!EFFECTS.includes(r.effect)) throw new Error('effect 只能是 ' + EFFECTS.join('/'));
  if (!RESOURCE_RE.test(String(r.resource))) throw new Error('没有这种资源，写了也不会生效：' + r.resource);
  if (r.subjects !== 'all' && !(Array.isArray(r.subjects) && r.subjects.length && r.subjects.every((s) => typeof s === 'string' && s))) throw new Error("subjects 要么是 'all'，要么是非空的账号 sub 数组");
  if (!Array.isArray(r.except)) throw new Error('except 必须是数组');
  if (r.effect === 'grant' && !/^(key|cookie):/.test(r.resource)) throw new Error('grant 只用于 key:* 和 cookie:*');
  if (r.effect === 'grant' && r.resource.startsWith('cookie:') && r.subjects === 'all') throw new Error('cookie 借用不能授权给所有人，必须指定账号');
  const expiresAt = r.effect === 'grant' && r.resource.startsWith('cookie:') ? (Number(r.expiresAt) || Date.now() + 30 * 86400000) : undefined;
  if (r.effect === 'limit') {
    if (!/^(chat|image|video|tokens|tokens\.dev|tool:)/.test(r.resource)) throw new Error('这种资源不支持限额：' + r.resource);
    if (!(Number.isFinite(r.limit) && r.limit >= 0)) throw new Error('limit 必须是非负数字');
    r.period = r.period || 'day';
    if (!PERIODS.includes(r.period)) throw new Error('period 只能是 ' + PERIODS.join('/'));
  }
  return { effect: r.effect, resource: r.resource, subjects: r.subjects, except: r.except, expiresAt, limit: r.effect === 'limit' ? r.limit : undefined, period: r.effect === 'limit' ? r.period : undefined, note: String(r.note || '').slice(0, 200) };
}
const sameTarget = (a, b) => a.effect === b.effect && a.resource === b.resource && JSON.stringify(a.subjects) === JSON.stringify(b.subjects);
// 同一「效果+资源+对象」只保留一条：再设一次就是修改（保留 id，已用掉的次数不清零）
function setRule(input) {
  const r = normalizeRule(input);
  const old = rules.find((x) => sameTarget(x, r));
  const rule = Object.assign({ id: old ? old.id : 'r' + crypto.randomBytes(4).toString('hex'), createdAt: Date.now() }, r);
  const next = rules.filter((x) => x !== old).concat(rule);
  store.set('rules', next); rules = next;
  return JSON.parse(JSON.stringify(rule));
}
function removeRule(id) {
  const next = rules.filter((r) => r.id !== id);
  if (next.length === rules.length) throw new Error('没有这条规则：' + id);
  store.set('rules', next); rules = next;
  delete usage.counters[id]; saveUsageSoon();
}
// 数据库就绪后调用：建 token_usage 表、读出所有账号的累计数，并把老版本存在 usage 里的累计数补进去（只补表里没有的账号）
async function attachTokenDb(pool, prefix) {
  const r = await tokenStore.attachDb(pool, prefix, usage.stats);
  console.log('[token] 累计 token 已改存数据库表 ' + prefix + 'token_usage：' + r.accounts + ' 个账号' + (r.seeded ? '，其中 ' + r.seeded + ' 个是从旧数据搬过来的' : ''));
  return r;
}
function resetUsage(sub, resource) {
  for (const r of rules) if ((!resource || r.resource === resource) && usage.counters[r.id]) delete usage.counters[r.id][sub];
  saveUsageSoon();
}
const copy = (v) => JSON.parse(JSON.stringify(v));

function purgeUser(sub) { sub=String(sub||'');
  rules = rules.filter((r) => !(Array.isArray(r.subjects) && r.subjects.length===1 && r.subjects[0]===sub));
  for (const r of rules) { if (Array.isArray(r.subjects)) r.subjects = r.subjects.filter((x)=>x!==sub); if (Array.isArray(r.except)) r.except = r.except.filter((x)=>x!==sub); }
  store.set('rules', rules);
  delete usage.stats[sub];
  for (const k of Object.keys(usage.counters)) if (k.endsWith('|'+sub) || k===sub) delete usage.counters[k];
  flush();
}
module.exports = {
  purgeUser,
  init, load, flush, attachTokenDb, flushTokens: () => tokenStore.flush(), check, consume, recordTokens, isBanned, granted, grantsOf, setRule, removeRule, resetUsage, normalizeRule,
  listRules: () => copy(rules),
  stats: () => (tokenStore.attached() ? tokenStore.all() : copy(usage.stats)),
  tokensOf: (sub) => { if (tokenStore.attached()) return tokenStore.totalOf(sub); const s = usage.stats[String(sub || '')]; return s ? s.total : 0; },   // 这个账号累计消耗的 token（每次模型调用返回就记，实时）
  usageOfRules: (sub) => rules.filter((r) => r.effect === 'limit' && applies(r, sub)).map((r) => ({ ruleId: r.id, resource: r.resource, used: used(r, sub), limit: r.limit, period: r.period })),
};
