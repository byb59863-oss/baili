'use strict';
// 前端 muse-tasks.js：在假的浏览器环境里跑「点头像 → 任务记录页分组列表 → 点一条升起步骤详情 → 点按钮走接口」
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function env({ tasks, detail }) {
  const calls = [], byId = {}, all = [];
  const mk = (id) => {
    const el = { id, style: {}, classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      _l: {}, firstChild: { innerHTML: '', style: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector() { return null; } }, _html: '', parentNode: null,
      set innerHTML(v) { this._html = v; if (this.firstChild && this.id === 'museSheet') return; }, get innerHTML() { return this._html; },
      setAttribute() {}, appendChild(c) { c.parentNode = this; }, insertBefore() {}, remove() { this.id = ''; },
      addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); },
      querySelector() { return { onclick: null, addEventListener() {}, scrollTop: 0 }; }, textContent: '' };
    all.push(el); if (id) byId[id] = el; return el;
  };
  const list = mk('mpList'), st = mk('mpSt');
  const document = { hidden: false, head: mk(), body: Object.assign(mk(), { insertBefore(c) { c.parentNode = this; } }), createElement: () => mk(), getElementById: (id) => all.filter((x) => x.id === id).pop() || null, querySelector: () => null, addEventListener() {} };
  const origCreate = document.createElement;
  document.createElement = (t) => { const e = origCreate(); e.tag = t; return e; };
  const ctx = { document, window: { addEventListener() {}, MuseUI: null }, history: { pushState() {}, state: null, back() {} }, console, JSON, Date, Promise, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: (f) => f(), alert() {},
    fetch: async (url, opt) => { calls.push({ url, body: opt && opt.body ? JSON.parse(opt.body) : null });
      if (/list$/.test(url)) return { ok: true, status: 200, json: async () => ({ tasks }) };
      if (/detail/.test(url)) return { ok: true, status: 200, json: async () => ({ task: detail }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) }; } };
  ctx.window.confirm = () => true; ctx.confirm = () => true; ctx.window.setTimeout = ctx.setTimeout;
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/muse-tasks.js'), 'utf8'), ctx);
  const byIdProxy = new Proxy({}, { get: (_, id) => all.filter((x) => x.id === id).pop() });
  return { ctx, calls, byId: byIdProxy, list, st };
}
const tick = () => new Promise((r) => setTimeout(r, 15));
const now = Date.now();

test('任务页：按 今天 / 昨天 / 更早 分组，预定任务单独一组，进行中的有状态文字', async () => {
  const tasks = [
    { id: 'a', title: '制作 3D 雨夜便利店场景', status: 'done', memo: '做好了', updatedAt: now, createdAt: now, done: 3, total: 3, schedule: '' },
    { id: 'b', title: '互动烟花夜空', status: 'running', memo: '', updatedAt: now - 1000, createdAt: now - 5000, done: 1, total: 3, schedule: '' },
    { id: 'c', title: '昨天的活', status: 'failed', memo: '没成', updatedAt: now - 864e5, createdAt: now - 864e5, done: 0, total: 2, schedule: '' },
    { id: 'd', title: '很早以前', status: 'done', memo: 'ok', updatedAt: now - 5 * 864e5, createdAt: now - 5 * 864e5, done: 1, total: 1, schedule: '' },
    { id: 'e', title: '每天早上刷新看板', status: 'waiting', memo: '', updatedAt: now - 2000, createdAt: now - 9e6, done: 0, total: 1, schedule: 'daily', nextRunAt: now + 3e6 },
  ];
  const e = env({ tasks });
  e.ctx.window.MuseTasks.open(); await tick();
  const h = e.list.innerHTML;
  assert.match(h, /1项预定任务/); assert.match(h, /data-fold="今天"/); assert.match(h, /data-fold="昨天"/); assert.match(h, /data-fold="更早"/);
  assert.match(h, /制作 3D 雨夜便利店场景/); assert.match(h, /第 2\/3 步/); assert.match(h, /每天 · 下次/);
  assert.ok(h.indexOf('今天') < h.indexOf('昨天') && h.indexOf('昨天') < h.indexOf('更早'));
  const root = e.byId.taskPage.innerHTML;
  assert.ok(!/mpAv|mpName|mpHead|avatar\.jpg/.test(root + h), '头像 / 名字 / 在线状态头部已删除');
});

test('点一条：升起详情抽屉（徽标 + 步骤 + 工具调用；没有按钮 / 附件 / 过程记录）', async () => {
  const d = { id: 'a', title: '制作 3D 雨夜便利店场景', prompt: '做一个 3D 雨夜便利店', status: 'failed', verification: 'partial', updatedAt: now, createdAt: now, sec: 125, tin: 800, tout: 400, resumes: 1, model: 'x',
    deliver: { text: '做到一半失败了', atts: [] }, fileInfo: [{ name: 'index.html', size: 10, step: 1 }],
    steps: [{ idx: 0, title: '写页面', status: 'done', result: '写好了 <b>', attempts: 1, actions: [{ tool: 'generate_html_page', args: { path: 'index.html' }, ok: true, out: 'index.html 已写入' }, { tool: 'browser', args: { url: 'http://127.0.0.1:3000/p' }, ok: true, out: '{"page_state":"\\nURL: http://127.0.0.1:3000/preview-' }] },
      { idx: 1, title: '检查', status: 'failed', result: '', attempts: 2, actions: [{ tool: 'audit', ok: false, out: '加载失败' }] }],
    logs: [{ at: now, text: '任务失败：x' }, { at: now - 1000, text: '任务已创建' }] };
  const e = env({ tasks: [{ id: 'a', title: 't', status: 'failed', updatedAt: now, createdAt: now, done: 1, total: 2, schedule: '' }], detail: d });
  e.ctx.window.MuseTasks.open(); await tick();
  const row = { getAttribute: () => 'a' };
  const click = e.byId.taskPage._l.click[0];
  click({ target: { closest: (s) => (s === '.mpRow' ? row : null) } }); await tick();
  const sheet = e.byId.museSheet; assert.ok(sheet, '应该出现详情层');
  const html = sheet.firstChild.innerHTML;
  assert.match(html, /失败（做了一部分）/); assert.match(html, />MAIN</); assert.match(html, /步骤 01 · 操作记录/); assert.match(html, /步骤 02 · 操作记录/);
  assert.match(html, /写页面/); assert.match(html, /生成网页 · index\.html/); assert.match(html, /浏览器操作 · http:\/\/127\.0\.0\.1:3000\/p/);
  assert.match(html, /页面 http:\/\/127\.0\.0\.1:3000\/preview-/); assert.ok(!/page_state/.test(html), '工具结果里的原始 JSON 不能露出来');
  assert.ok(!/<b>generate_html_page<\/b>/.test(html) && !/执行步骤/.test(html), '不再显示原始工具名和「执行步骤」标题');
  assert.match(html, /加载失败/);
  assert.ok(!/显示过程记录|任务已创建/.test(html), '抽屉里没有过程记录');
  assert.ok(!/用时|消耗|name=index\.html|class="att"/.test(html), '没有用时 / token / 附件');
  assert.ok(!/<b>写好了 <b>/.test(html) && /写好了 &lt;b&gt;/.test(html), '结果文字必须转义');
  assert.ok(!/data-act="(resume|delete|again|pause)"|再做一遍|删除/.test(html), '再做一遍 / 删除 / 暂停等按钮都没有了');
  assert.ok(sheet.firstChild.style.transform !== undefined, '抽屉用 translateY 停靠（半高 / 全屏 / 关闭）');
});

test('空记录有提示', async () => {
  const e = env({ tasks: [] });
  e.ctx.window.MuseTasks.open(); await tick();
  assert.match(e.list.innerHTML, /还没有任务记录/);
});

test('步骤很多时只露出最近 10 步，点「显示之前的 N 步」展开，不调接口', async () => {
  const acts = Array.from({ length: 14 }, (_, i) => ({ tool: 'browser', args: { url: 'http://x/' + i }, ok: true, out: '第' + i + '次' }));
  const d = { id: 'a', title: 't', status: 'done', updatedAt: now, createdAt: now, tin: 0, tout: 0, deliver: { text: '好了', atts: [] },
    steps: [{ idx: 0, title: '全部', status: 'done', result: 'ok', attempts: 1, actions: acts }], logs: [] };
  const e = env({ tasks: [{ id: 'a', title: 't', status: 'done', updatedAt: now, createdAt: now, done: 1, total: 1, schedule: '' }], detail: d });
  e.ctx.window.MuseTasks.open(); await tick();
  e.byId.taskPage._l.click[0]({ target: { closest: (s) => (s === '.mpRow' ? { getAttribute: () => 'a' } : null) } }); await tick();
  const sheet = e.byId.museSheet;
  let html = sheet.firstChild.innerHTML;
  assert.match(html, /显示之前的 4 条记录/); assert.ok(!/http:\/\/x\/0</.test(html) && /http:\/\/x\/13/.test(html));
  const n = e.calls.length;
  await sheet._l.click[0]({ target: Object.assign({}, sheet, { closest: (s) => (s === '[data-act]' ? { getAttribute: () => 'more' } : null) }) }); await tick();
  html = sheet.firstChild.innerHTML;
  assert.match(html, /收起较早记录/); assert.match(html, /http:\/\/x\/0</); assert.strictEqual(e.calls.length, n, '展开只是前端动作，不该发请求');
});
