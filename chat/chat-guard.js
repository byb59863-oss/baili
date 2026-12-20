'use strict';
/* chat-guard.js：聊天线的「出口守卫」。纯函数 + 少量异步，不依赖 server.js，方便单测（见 ../test/chat-guard.test.js）。
 *
 * 为什么需要它：Agent 那条线有自检（verifyHtmlRuntime 实跑验收、失败重写、repair_tool），聊天线以前没有，
 * 模型直接写在回复里的网页不经过任何验收，模型吐出的工具调用文字也会原样显示给用户。
 *
 * 1) 工具调用标记（DeepSeek 等模型在「没给工具 / 输出被截断」时，会把工具调用当文字吐出来：<｜DSML｜invoke ...>）
 *    - hasToolMarkup   ：检测
 *    - parseToolMarkup ：能完整解析的 → 还原成标准 tool_calls，让工具循环照常执行；不完整的（被截断）只标记 incomplete，不执行
 *    - stripToolMarkup ：剥掉（含被截断的半截），保证用户永远看不到
 * 2) HTML 自检门 gateHtml：交付前对回复里的网页文件跑同一个 verifyHtmlRuntime，
 *    不通过就带着报错让模型整份重写（最多 maxRounds 轮）；自检器自己崩了不拦用户；重写没拿到完整文件就保留原版并如实标注。
 *    [v40.8.16] 校验前先跑 fix（确定性修复，如 three.js 旧版本标签 → r187 并内联本体）：这类机械问题不该让模型整份重写，
 *    也不该「重写一次没过就按旧版交付」。fix 每一轮（含重写之后）都会再跑一遍，所以最终交付的文件一定是修过的。
 */

const BAR = '[｜|]';
const OPEN = '<\\s*' + BAR + '\\s*DSML\\s*' + BAR + '\\s*';
const CLOSE = '<\\s*\\/\\s*' + BAR + '\\s*DSML\\s*' + BAR + '\\s*';

const RE_ANY_DSML = new RegExp('<\\s*\\/?\\s*' + BAR + '\\s*DSML\\s*' + BAR, 'i');
const RE_OLD_FMT = /<\s*[｜|]\s*tool[▁_ ]?calls?[▁_ ]?(?:begin|end)\s*[｜|]\s*>/i;   // 旧版 <｜tool▁calls▁begin｜>
const RE_BLOCK = new RegExp(OPEN + 'function_calls\\s*>[\\s\\S]*?' + CLOSE + 'function_calls\\s*>', 'gi');

function hasToolMarkup(text) {
  const s = String(text == null ? '' : text);
  return RE_ANY_DSML.test(s) || RE_OLD_FMT.test(s);
}

function stripToolMarkup(text) {
  let s = String(text == null ? '' : text);
  if (!hasToolMarkup(s)) return s;
  s = s.replace(RE_BLOCK, '');                       // 完整的调用块
  let m = RE_ANY_DSML.exec(s);                       // 剩下的零散 / 被截断的：从第一个标记起到结尾全丢
  if (m) s = s.slice(0, m.index);
  m = RE_OLD_FMT.exec(s);
  if (m) s = s.slice(0, m.index);
  return s.replace(/\s+$/, '');
}

function parseToolMarkup(text) {
  const s = String(text == null ? '' : text);
  const calls = [];
  let incomplete = false;
  const invRe = new RegExp(OPEN + 'invoke\\s+name\\s*=\\s*["“\']([^"”\']+)["”\']\\s*>([\\s\\S]*?)(' + CLOSE + 'invoke\\s*>|$)', 'gi');
  let m;
  while ((m = invRe.exec(s))) {
    const name = m[1];
    const body = m[2];
    const closed = !!m[3];
    const args = {};
    let bad = false;
    const parRe = new RegExp(OPEN + 'parameter\\s+name\\s*=\\s*["“\']([^"”\']+)["”\'](?:\\s+string\\s*=\\s*["“\']?(true|false)["”\']?)?\\s*>([\\s\\S]*?)(' + CLOSE + 'parameter\\s*>|$)', 'gi');
    let p;
    while ((p = parRe.exec(body))) {
      if (!p[4]) { bad = true; break; }              // 参数没闭合 = 输出被截断，这个调用不能执行
      let v = p[3];
      if (p[2] === 'false') { try { v = JSON.parse(v.trim()); } catch (_) { bad = true; } }
      args[p[1]] = v;
    }
    if (!closed || bad) { incomplete = true; continue; }
    calls.push({ id: 'dsml_' + calls.length + '_' + Date.now().toString(36), type: 'function', function: { name, arguments: JSON.stringify(args) } });
  }
  if (!calls.length && hasToolMarkup(s)) incomplete = true;
  return { calls, incomplete, clean: stripToolMarkup(s) };
}

const isHtmlName = (n) => /\.html?$/i.test(String(n || ''));

/**
 * 确定性修复：对回复里每个（未被截断的）网页文件套一遍 fix(html, name)，把改动写回 raw。
 * fix 必须是「字符串 → 字符串」的纯函数且幂等（如 three-kit.injectKit）；抛错 = 这个文件不动。
 * 没有任何文件被改动时，raw 原样返回（字节不变）；有改动时按标准文件标签重建（说明文字在前，文件在后）。
 * @returns { raw, changed: string[] }  changed = 被改动的文件名
 */
function fixHtmlFiles(raw, tag, extractFiles, fix) {
  const src = String(raw || '');
  if (typeof fix !== 'function') return { raw: src, changed: [] };
  let ex;
  try { ex = extractFiles(src, tag); } catch (_) { return { raw: src, changed: [] }; }
  const changed = [];
  const files = ex.files.map((f) => {
    if (!isHtmlName(f.name) || f.truncated) return f;   // 被截断的由「自动续写」负责
    let c;
    try { c = fix(String(f.content || ''), f.name); } catch (_) { return f; }   // 修复器自己出错：不动这个文件，不拦用户
    if (typeof c !== 'string' || c === f.content) return f;
    changed.push(f.name);
    return Object.assign({}, f, { content: c });
  });
  if (!changed.length) return { raw: src, changed };
  const parts = [String(ex.text || '').trim()];
  files.forEach((f) => parts.push('<' + tag + ' name="' + f.name + '">\n' + f.content + (f.truncated ? '' : '\n</' + tag + '>')));
  return { raw: parts.filter(Boolean).join('\n'), changed };
}

/**
 * HTML 自检门。
 * @param raw          模型回复（含文件标签）
 * @param tag          本次请求的文件标签名
 * @param extractFiles server.js 的 extractFiles（raw, tag）→ { files:[{name,content,truncated?}] }
 * @param verify       (html) → { ok, issues }，传 aegntAgentCore.verifyHtmlRuntime
 * @param rewrite      async (curRaw, bad[{name,issues}], round) → 新的 raw（整份重写）
 * @param fix          可选。(html, name) → html：校验前对每个网页文件做的确定性修复（见 fixHtmlFiles），每一轮都会再跑
 * @returns { raw, ok, rounds, bad, error? }
 */
async function gateHtml({ raw, tag, extractFiles, verify, rewrite, fix, maxRounds = 2, onEvent }) {
  let cur = String(raw || '');
  const emit = (type, d) => { if (typeof onEvent === 'function') { try { onEvent(type, d || {}); } catch (_) { /* [P0] 故意忽略：事件回调异常不影响自检流程 */ } } };   // 只用来给界面推日志，出错不影响自检
  const findBad = (text) => {
    const { files } = extractFiles(text, tag);
    const bad = [];
    for (const f of files) {
      if (!isHtmlName(f.name) || f.truncated) continue;        // 被截断的由「自动续写」负责，这里不重复判
      let v;
      try { v = verify(String(f.content || '')); } catch (_) { continue; }   // 自检器自己出错：不拦用户
      if (v && v.ok === false) bad.push({ name: f.name, issues: (v.issues || []).slice(0, 6).map(String) });
    }
    return { bad, files };
  };
  let checked = false;
  try {
    const names = extractFiles(cur, tag).files.filter((f) => isHtmlName(f.name) && !f.truncated).map((f) => f.name);
    if (names.length) { checked = true; emit('check', { names }); }   // 有网页文件才推「自检中」；普通聊天回复一个事件都不推，不会冒出日志卡片
  } catch (_) { /* [P0] 故意忽略：网页自检辅助操作失败 */ }
  for (let round = 0; ; round++) {
    // 先做确定性修复再验收（重写回来的文件也一样）：修得好的问题不进「让模型重写」，giveup 时返回的也是修过的版本
    if (typeof fix === 'function') {
      const fx = fixHtmlFiles(cur, tag, extractFiles, fix);
      if (fx.changed.length) { cur = fx.raw; emit('autofix', { names: fx.changed, round }); }
    }
    const { bad } = findBad(cur);
    if (!bad.length) { if (checked) emit('pass', { rounds: round }); return { raw: cur, ok: true, rounds: round, bad: [] }; }
    emit('fail', { round: round + 1, bad });
    if (round >= maxRounds || typeof rewrite !== 'function') { emit('giveup', { rounds: round, bad }); return { raw: cur, ok: false, rounds: round, bad }; }
    let next;
    emit('rewrite', { round: round + 1 });
    try { next = await rewrite(cur, bad, round + 1); }
    catch (e) { emit('giveup', { rounds: round, bad }); return { raw: cur, ok: false, rounds: round, bad, error: String((e && e.message) || e) }; }
    next = String(next || '');
    // 重写必须真的带回完整的网页文件，否则保留原版（不能因为重写失败反而把文件弄丢）
    let nf;
    try { nf = extractFiles(next, tag).files; } catch (_) { nf = []; }
    const html = nf.filter((f) => isHtmlName(f.name));
    if (!html.length || html.some((f) => f.truncated)) { emit('giveup', { rounds: round + 1, bad }); return { raw: cur, ok: false, rounds: round + 1, bad, error: '重写没有拿到完整的网页文件' }; }
    cur = next;
  }
}

/** 重写时发给模型的说明 */
function rewriteNote(bad) {
  const lines = bad.map((b) => '- ' + b.name + '：' + (b.issues.length ? b.issues.join('；') : '运行自检未通过'));
  return '你刚发的网页文件在交付前的自检里没通过：\n' + lines.join('\n') +
    '\n请修好后把完整文件重新用同样的文件标签输出（整份重写，不要只发改动，不要解释）。' +
    '常见原因：输出被截断、括号 / 引号不配对、模板字符串里有没转义的反引号或 ${、脚本里取了页面里不存在的 id。代码写精简一点，少写注释。';
}

module.exports = { hasToolMarkup, stripToolMarkup, parseToolMarkup, gateHtml, fixHtmlFiles, rewriteNote };
