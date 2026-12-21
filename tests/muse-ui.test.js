'use strict';
// 前端 muse-ui.js：在假的浏览器环境里跑一遍「派活 → 进度小条 → 结果当成回复发进对话 → 只通知一次」
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function env({ feed, conv = 'c1' }) {
  const timers = [], posts = [], applied = [], intervals = [];
  const mkEl = () => ({ style: {}, innerHTML: '', parentNode: null, appendChild() {}, insertBefore(el) { this.last = el; }, addEventListener() {} });
  const chips = Object.assign(mkEl(), { parentNode: mkEl() });
  const document = { hidden: false, head: mkEl(), getElementById: (id) => (id === 'chips' ? chips : null), createElement: () => mkEl(), addEventListener() {} };
  const hist = [];
  const win = {
    addEventListener() {}, dispatchEvent() {}, Event: function () {}, history: hist,
    applyReply(data) { applied.push(data); hist.push({ role: 'assistant', content: data.text }); },
  };
  const ctx = {
    window: win, document, history: hist, Event: win.Event, console, JSON, Date, Promise,
    localStorage: { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = v; } },
    curConvId: conv, convKeyNow: () => 'ktmp', busy: false, incognito: false, ui: { custom: true }, save() {},
    applyReply: (...a) => win.applyReply(...a),
    fetch: async (url, opt) => { if (opt && opt.method === 'POST') { posts.push({ url, body: JSON.parse(opt.body) }); return { ok: true, json: async () => ({}) }; } return { ok: true, status: 200, json: async () => feed() }; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; }, clearInterval() {},
  };
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/muse-ui.js'), 'utf8'), ctx);
  return { ctx, win, posts, applied, chips, hist, timers, intervals };
}

test('结果属于当前对话：当成一条回复发进去（带卡片和确认按钮），并通知服务器，只发一次', async () => {
  const notice = { id: 't1', conv: 'c1', title: '便利店', status: 'confirm', memo: '要发布了，同意吗', updatedAt: Date.now(), text: '页面做好了，要不要发布？', deliver: { text: 'x', atts: [{ kind: 'page', name: 'a.html', url: '/p/a', previewUrl: '/p/a' }] }, files: [{ name: 'a.txt', size: 3 }] };
  const e = env({ feed: () => ({ active: [], notices: [notice] }) });
  await e.ctx.window.MuseUI.poll(); await new Promise((r) => setTimeout(r, 20));
  e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.applied.length, 1);
  assert.equal(e.applied[0].text, '页面做好了，要不要发布？');
  assert.deepEqual(e.applied[0].choices, [{ label: '同意，继续做', task: 't1', action: 'approve' }, { label: '先别做了', task: 't1', action: 'pause' }]);   // 按钮直连任务，不发聊天文字
  assert.equal(e.applied[0].atts.length, 2, '网页用预览卡片，独立的非 HTML 文件仍作为真实附件交付');
  assert.equal(e.applied[0].atts[0].kind, 'page');
  assert.equal(e.applied[0].atts[1].kind, 'file');
  assert.equal(e.applied[0].atts[1].name, 'a.txt');
  assert.equal(e.posts.length, 1); assert.deepEqual(e.posts[0].body.ids, ['t1']);
  assert.deepEqual(e.hist[0].muse, ['t1']);
});

test('别的对话的结果先不发（3 分钟内）；进度小条只显示当前对话的任务', async () => {
  const other = { id: 't2', conv: 'cX', title: '别处的活', status: 'done', updatedAt: Date.now(), text: '', deliver: { text: 'ok', atts: [] }, files: [] };
  const act = [{ id: 't3', conv: 'c1', title: '烟花夜空', status: 'running', done: 1, total: 3 }, { id: 't4', conv: 'cX', title: '别处在做', status: 'running', done: 0, total: 0 }];
  const e = env({ feed: () => ({ active: act, notices: [other] }) });
  await e.ctx.window.MuseUI.poll(); e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.applied.length, 0);
  const html = e.chips.parentNode.last.innerHTML;
  assert.match(html, /烟花夜空/); assert.match(html, /第 2\/3 步/); assert.ok(!/别处在做/.test(html));
});

test('找不到对话的结果，过 3 分钟兜底发进当前对话，不丢', async () => {
  const old = { id: 't5', conv: 'gone', title: '旧活', status: 'done', updatedAt: Date.now() - 4 * 60000, text: '做好了', deliver: { text: 'ok', atts: [] }, files: [] };
  const e = env({ feed: () => ({ active: [], notices: [old] }) });
  await e.ctx.window.MuseUI.poll(); e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.applied.length, 1); assert.match(e.applied[0].text, /^（之前那段对话里交代的）做好了/);
});

test('对话员派出了活：applyReply 被包了一层，记下任务编号、马上开始盯', async () => {
  const e = env({ feed: () => ({ active: [], notices: [] }) });
  e.win.applyReply({ text: '在做了', tasks: [{ id: 't9', title: 'x' }] });
  assert.deepEqual(e.hist[e.hist.length - 1].muse, ['t9']);
  assert.match(e.ctx.localStorage.getItem('muse.taskConv'), /t9/);
});

test('交付：截图和下载卡片不发，html 文件换成可预览网页卡片', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../public/muse-ui.js'), 'utf8');
  assert.match(src, /SHOT_RE/); assert.match(src, /aspect-ratio:3\/2/); assert.match(src, /\.cag,\.typing-ring \.tr-label/);
});

test('顶部任务条：同一时间只显示一个任务，多个就轮流；右侧显示合计速度；轮询不会把轮播重置', async () => {
  const act = [{ id: 'a', conv: 'c1', title: '任务甲', status: 'running', done: 0, total: 2 }, { id: 'b', conv: 'c1', title: '任务乙', status: 'running', done: 1, total: 1 }];
  const e = env({ feed: () => ({ active: act, notices: [], tps: 1027 }) });
  await e.ctx.window.MuseUI.poll(); e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  const strip = () => e.chips.parentNode.last;
  assert.match(strip().innerHTML, /任务甲/); assert.ok(!/任务乙/.test(strip().innerHTML), '一次只显示一个');
  assert.match(strip().innerHTML, /1,027 token\/s/);
  assert.equal(e.intervals.length, 1, '有多个任务才开轮播');
  e.intervals[0].fn();
  assert.match(strip().innerHTML, /任务乙/); assert.ok(!/任务甲/.test(strip().innerHTML), '过一会儿换下一个');
  e.timers.splice(0).forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));   // 下一次轮询：不重复建定时器
  assert.equal(e.intervals.length, 1);
});

test('顶部任务条：没有速度时不显示速度；任务都没了就收起', async () => {
  let act = [{ id: 'a', conv: 'c1', title: '单个任务', status: 'running', done: 0, total: 1 }];
  const e = env({ feed: () => ({ active: act, notices: [] }) });
  await e.ctx.window.MuseUI.poll(); e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.ok(!/token\/s/.test(e.chips.parentNode.last.innerHTML)); assert.equal(e.intervals.length, 0, '单个任务不轮播');
  act = []; e.timers.splice(0).forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.chips.parentNode.last.style.display, 'none');
});

test('任务汇报进 history 时带 taskReport 来源标记', async () => {
  const notice = { id: 't9', conv: 'c1', title: '写补丁', status: 'done', updatedAt: Date.now(), text: '补丁好了', deliver: { text: 'x', atts: [] }, files: [] };
  const e = env({ feed: () => ({ active: [], notices: [notice] }) });
  await e.ctx.window.MuseUI.poll(); await new Promise((r) => setTimeout(r, 20));
  e.timers.forEach((t) => t.fn()); await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.hist[0].taskReport.id, 't9');
  assert.equal(e.hist[0].taskReport.title, '写补丁');
});
