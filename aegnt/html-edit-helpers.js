'use strict';
/**
 * edit_html_page 的辅助逻辑（纯函数，不依赖浏览器 / 模型，方便测试）。
 *
 * 解决的问题：模型手里已经没有网页源码（旧工具返回被压缩了），old_str 凭记忆写，空格 / 缩进 / 换行稍有出入就
 * 「在页面里找不到」，于是改一次失败一次，甚至绕去用浏览器 eval 把页面脚本读出来再试（实测 3D 任务因此空转近一小时）。
 * 现在：
 *  1. 只有空白不同的 old_str 自动按「忽略空白差异」唯一匹配；
 *  2. 仍然找不到时，直接把页面里最接近的几行（带行号）回给模型，下一次照抄即可；
 *  3. 提供按行号 / 关键词查看源码的能力（view），不必再绕浏览器。
 */

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineOf(src, index) {
  let n = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

function snippetAround(src, index, before, after, maxChars) {
  const lines = src.split('\n');
  const ln = lineOf(src, index);
  const from = Math.max(1, ln - before), to = Math.min(lines.length, ln + after);
  let out = '';
  for (let i = from; i <= to; i++) out += 'L' + i + ': ' + lines[i - 1].slice(0, 220) + '\n';
  return out.length > maxChars ? out.slice(0, maxChars) + '…' : out;
}

/** 忽略空白差异的唯一匹配；不唯一 / 找不到返回 null。 */
function fuzzyFindUnique(src, o) {
  const parts = String(o).trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts.length > 600) return null;
  let re;
  try { re = new RegExp(parts.map(escRe).join('\\s+'), 'g'); } catch (_) { return null; }
  const found = [];
  let m;
  while ((m = re.exec(src)) && found.length < 2) {
    found.push({ index: m.index, text: m[0] });
    if (m[0].length === 0) re.lastIndex++;
  }
  return found.length === 1 ? found[0] : null;
}

/** 找页面里和 old_str 最接近的位置：用 old_str 里最长的几行 / 词去定位。 */
function nearestHint(src, o) {
  const lines = String(o).split('\n').map((l) => l.trim()).filter((l) => l.length >= 8).sort((a, b) => b.length - a.length);
  // 每个长行：从整行开始逐步缩短前缀（模型常常是行尾的数字 / 注释写错），找到第一个能在页面里定位的前缀
  for (const l of lines.slice(0, 3)) {
    for (let len = Math.min(l.length, 80); len >= 12; len -= 4) {
      const i = src.indexOf(l.slice(0, len));
      if (i >= 0) return snippetAround(src, i, 1, 3, 700);
    }
  }
  const words = (String(o).match(/[A-Za-z_$][\w$]{5,}/g) || []).sort((a, b) => b.length - a.length);
  for (const w of words.slice(0, 3)) {
    const i = src.indexOf(w);
    if (i >= 0) return snippetAround(src, i, 1, 3, 700);
  }
  return '';
}

/**
 * 依次应用替换。返回 { html, applied, fails:[string], fuzzy:数量 }。
 * 每一处失败的说明里带最接近的页面片段（带行号），模型下一次可以直接照抄。
 */
function applyEdits(src, edits, max) {
  let html = String(src || '');
  let applied = 0, fuzzy = 0;
  const fails = [];
  (Array.isArray(edits) ? edits : []).slice(0, max || 40).forEach((e, i) => {
    const o = String((e && e.old_str) || ''), n = String((e && e.new_str) == null ? '' : e.new_str);
    const tag = '第 ' + (i + 1) + ' 处：';
    if (!o) { fails.push(tag + 'old_str 为空'); return; }
    const cnt = html.split(o).length - 1;
    if (cnt === 1) { html = html.replace(o, () => n); applied++; return; }
    if (cnt > 1) {
      const first = html.indexOf(o);
      fails.push(tag + 'old_str 出现了 ' + cnt + ' 次，不唯一（第一处在第 ' + lineOf(html, first) + ' 行）。请多带几行上下文，或用 view 的 from/to 看清楚再改');
      return;
    }
    const fz = fuzzyFindUnique(html, o);
    if (fz) { html = html.slice(0, fz.index) + n + html.slice(fz.index + fz.text.length); applied++; fuzzy++; return; }
    const hint = nearestHint(html, o);
    fails.push(tag + 'old_str 在页面里找不到（空白差异已自动容错，仍对不上，说明文字本身有出入）。'
      + (hint ? '页面里最接近的片段：\n' + hint + '请按这段原样复制再改。' : '没有找到相近片段：先用 view（grep 关键词 或 from/to 行号）看源码，不要凭记忆写。'));
  });
  return { html, applied, fails, fuzzy };
}

/**
 * 按关键词或行号看源码。q = { grep, context, from, to, max }
 * 返回 { ok, total_lines, text }。输出总长有上限，防止一次把整份源码灌回上下文。
 */
function viewSource(src, q) {
  const s = String(src || ''), lines = s.split('\n'), total = lines.length;
  const cap = Math.max(1000, Math.min(Number(q && q.max) || 6000, 12000));
  const fmt = (a, b) => { let o = ''; for (let i = a; i <= b; i++) o += 'L' + i + ': ' + lines[i - 1].slice(0, 240) + '\n'; return o; };
  const grep = q && q.grep != null ? String(q.grep) : '';
  if (grep) {
    const ctx = Math.max(0, Math.min(Number(q.context) || 3, 12));
    let hits = [];
    lines.forEach((l, i) => { if (l.includes(grep)) hits.push(i + 1); });
    if (!hits.length) { const g = grep.toLowerCase(); lines.forEach((l, i) => { if (l.toLowerCase().includes(g)) hits.push(i + 1); }); }
    if (!hits.length) return { ok: true, total_lines: total, text: '没有包含「' + grep.slice(0, 40) + '」的行。换个更短 / 更独特的关键词再试。' };
    let out = '', shown = 0, lastEnd = 0;
    for (const h of hits) {
      if (shown >= 6 || out.length > cap) break;
      const a = Math.max(lastEnd + 1, h - ctx), b = Math.min(total, h + ctx);
      if (a > b) continue;
      out += (lastEnd && a > lastEnd + 1 ? '…\n' : '') + fmt(a, b); lastEnd = b; shown++;
    }
    return { ok: true, total_lines: total, matches: hits.length, text: (out.length > cap ? out.slice(0, cap) + '…' : out) + (hits.length > shown ? '（共 ' + hits.length + ' 处命中，只显示前 ' + shown + ' 处）' : '') };
  }
  if (!total) return { ok: true, total_lines: 0, text: '页面源码为空，无法按行查看。' };
  const requestedFrom = Math.max(1, Math.floor(Number(q && q.from) || 1));
  if (requestedFrom > total) {
    return { ok: true, total_lines: total, text: '请求起始行 ' + requestedFrom + ' 超出页面总行数 ' + total + '。请把 from/to 调整到 1–' + total + ' 范围内，或用 grep 关键词定位。' };
  }
  const from = Math.min(total, requestedFrom);
  const to = Math.min(total, Math.max(from, Math.floor(Number(q && q.to) || from + 79)));
  let out = fmt(from, to);
  if (out.length > cap) out = out.slice(0, cap) + '…（过长已截断，缩小 from/to 范围）';
  return { ok: true, total_lines: total, text: out };
}

// ---------- 没有看图验收时限制连续微调（v34）----------
// 3D 页面改了脚本却没有经过看图验收（截图没成功 / 熔断 / 被关掉）时，改得好不好谁也看不见：
// 允许「批量改一次」，之后不再允许连续改参数（以前是盖子角度在 40°~100° 之间来回改了 7 次）。
// 看图验收真的做成了（pass / fail 都算）就清零；只改标记/样式/文字（not_needed）既不算盲改也不清零。
const BLIND_EDIT_LIMIT = Math.max(0, Number(process.env.BAILI_BLIND_EDIT_LIMIT == null ? 1 : process.env.BAILI_BLIND_EDIT_LIMIT) || 0);   // 0 = 不限制

/** 要不要拦这次改动：返回 null（放行）或 { error, note }。只在 3D 页面上调用。 */
function blindEditGate(state, limit) {
  const lim = limit == null ? BLIND_EDIT_LIMIT : limit;
  const n = (state && state.blindEdits) || 0;
  if (!(lim > 0) || n < lim) return null;
  return {
    error: '上一次改动没有经过看图验收，已经连续改了 ' + n + ' 次没有验收结果的 3D 页面，不再允许继续微调（看不见效果的改动没有依据，只会来回改参数）。',
    note: '现在就 final_answer 交付当前版本，并如实说明「最近几处改动未经看图验收，请在真机上确认」，把还想调的点列给用户，等用户看过再说。只有在你要修的是明确的报错 / 白屏时才可以再改一次：把这次要改的所有处一次放进 edits。',
  };
}

/** 一次改动成功保存后记录：visStatus 取值 pass / fail / skipped / not_needed / undefined（非 3D）。 */
function recordEditVisual(state, visStatus) {
  if (!state) return;
  if (visStatus === 'skipped') state.blindEdits = (state.blindEdits || 0) + 1;
  else if (visStatus === 'pass' || visStatus === 'fail') state.blindEdits = 0;
}


/** 把「文件库里以前做过的网页」读回来，让 edit_html_page 能直接局部修改（新任务 / 新对话的 state.artifacts 一开始是空的）。
 *  want：文件名（可部分匹配）或 24 位文件 id。返回 { ok:true, filename, content } 或 { ok:false, error }。 */
async function loadLibraryHtml(deps, owner, want, maxChars) {
  const cap = maxChars || 800000;
  const w = String(want || '').trim();
  if (!w) return { ok: false, error: '没有写文件名' };
  if (!deps || typeof deps.fileLibRead !== 'function' || !owner || owner === 'anon') return { ok: false, error: '没有登录账号或服务器没开放文件库读取' };
  try {
    const first = /^[a-f0-9]{24}$/.test(w) ? { id: w, limit: 60000 } : { name: w, limit: 60000 };
    let r = await deps.fileLibRead(owner, first);
    if (!r || r.kind !== 'html' || typeof r.text !== 'string') return { ok: false, error: '文件库里的「' + (r && r.name || w) + '」不是网页，不能当网页改' };
    const id = r.id, name = r.name;
    let text = r.text, n = 0;
    while (r.next != null && n++ < 40 && text.length < cap) {
      r = await deps.fileLibRead(owner, { id, offset: r.next, limit: 60000 });
      text += String((r && r.text) || '');
    }
    if (r && r.next != null) return { ok: false, error: '网页「' + name + '」太大（超过 ' + cap + ' 字符），没法完整读进来，不能局部修改' };
    if (text.length < 20) return { ok: false, error: '网页「' + name + '」是空的' };
    return { ok: true, filename: name, content: text };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

module.exports = { applyEdits, viewSource, fuzzyFindUnique, nearestHint, lineOf, blindEditGate, recordEditVisual, loadLibraryHtml, BLIND_EDIT_LIMIT };
