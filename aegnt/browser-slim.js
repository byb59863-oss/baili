'use strict';
// 浏览器工具返回的瘦身：整页诊断只在做网页测试时给；旧轮次的返回折叠成摘要。
// 关掉：AEGNT_BROWSER_SLIM=0（不瘦身）/ AEGNT_BROWSER_FOLD=0（不折叠）

const TEST_TASK_RE = /测试|测一下|排版|布局|样式|溢出|适配|错位|遮挡|控制台|报错|bug|UI|检查.{0,8}(页面|网页|网站)|(页面|网页|网站).{0,8}(问题|检查)/i;
const LOCAL_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]|\/preview-page\//i;

// 这次调用要不要给整页诊断
function wantsFull(out, args, taskText) {
  const a = args || {};
  if (a.diagnose === true || a.full_page === true) return true;
  if (LOCAL_URL_RE.test(String((out && out.finalUrl) || a.url || ''))) return true;   // 自己生成 / 本机的网页：就是在验收
  return TEST_TASK_RE.test(String(taskText || ''));
}

// 原地修改 out.diagnosis
function slimResult(out, o) {
  const dg = out && out.diagnosis;
  if (!dg || typeof dg !== 'object' || dg.error || process.env.AEGNT_BROWSER_SLIM === '0') return out;
  const pageText = typeof dg.visibleText === 'string' ? dg.visibleText : dg.text;
  if (wantsFull(out, o && o.args, o && o.taskText)) {
    if (typeof dg.visibleText === 'string') delete dg.text;   // text 和 visibleText 基本是同一段文字
    return out;
  }
  const inter = (Array.isArray(dg.interactive) ? dg.interactive : []).filter((x) => x && (x.text || /^#|data-testid/.test(x.sel || ''))).slice(0, 15).map((x) => ({ sel: x.sel, text: x.text || undefined, disabled: x.disabled }));
  const lay = dg.layout || {};
  const problems = {};
  if (lay.horizontalOverflow) { problems.horizontalOverflow = true; problems.overflowingElements = lay.overflowingElements; }
  if (lay.brokenImages && lay.brokenImages.length) problems.brokenImages = lay.brokenImages;
  out.diagnosis = {
    title: dg.title,
    visibleText: String(pageText || '').slice(0, 800),
    interactive: inter,
    layout: Object.keys(problems).length ? problems : undefined,
    note: '精简版页面信息；做网页测试需要完整诊断时传 diagnose:true',
  };
  return out;
}

const folded = new WeakSet();
const { clip: clipS } = require('../core/util');

// 一条旧返回 → 摘要。结尾追加的段落（页面回复原文、系统提示）原样保留
function brief(content) {
  const cut = content.indexOf('\n\n【');
  const head = cut >= 0 ? content.slice(0, cut) : content;
  const tail = cut >= 0 ? content.slice(cut) : '';
  let o = null;
  try { o = JSON.parse(head); } catch (_) { o = null; }
  if (!o || typeof o !== 'object') return clipS(head, 500) + '\n（旧的浏览器返回已折叠）' + tail;
  const dg = o.diagnosis || {};
  const keep = {
    digest: o.digest, ok: o.ok, error: o.error, finalUrl: o.finalUrl, title: dg.title || o.title, page_state: o.page_state,
    actionLog: Array.isArray(o.actionLog) ? o.actionLog.slice(-6).map((l) => clipS(l, 200)) : undefined,
    verify: o.verify ? { changed: o.verify.changed } : undefined,
    login_state: o.login_state, files_saved: o.files_saved, images_sent: o.images_sent, screenshots_saved: o.screenshots_saved,
    consoleErrors: Array.isArray(o.consoleErrors) && o.consoleErrors.length ? o.consoleErrors.slice(0, 3).map((x) => clipS(typeof x === 'string' ? x : JSON.stringify(x), 200)) : undefined,
    pageText: clipS(dg.visibleText || dg.text, 150) || undefined,
    note: '旧的浏览器返回已折叠；需要当前页面内容请重新读取',
  };
  return JSON.stringify(keep) + tail;
}

// 把除最近 keepLast 条以外的浏览器返回折叠。返回折叠了几条
function foldOld(messages, keepLast) {
  if (process.env.AEGNT_BROWSER_FOLD === '0') return 0;
  const keep = keepLast == null ? 1 : keepLast;
  let seen = 0, n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'tool' || m.name !== 'browser') continue;
    if (seen++ < keep || folded.has(m) || typeof m.content !== 'string' || m.content.length <= 800) continue;
    const b = brief(m.content);
    if (b.length < m.content.length) { m.content = b; n++; }
    folded.add(m);
  }
  return n;
}

module.exports = { wantsFull, slimResult, foldOld, brief };
