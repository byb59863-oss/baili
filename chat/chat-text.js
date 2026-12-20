// 回复文本处理：界面控制标签、模型发文件的标签、续写拼接（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。
const crypto = require('crypto');

const CTL_PROMPT = `

【选项】
1. 对方的要求有多种做法、需要对方拿主意时，可以在回复最后单独一行写【选项:A|B|C】，最多4个选项，每个不超过8个字，选项里不要出现"|"。没必要选择时不要写。
2. 这个标签只在需要时才写，不要向对方解释标签。
（语速由用户自己在界面上调：【语速】标签已于 2026-12-06 删除，不要再写，写了也会被摘掉且不生效。）`;

function extractCtl(raw) {
  const ctl = {};
  let t = String(raw || '');
  t = t.replace(/【语速[:：]\s*([^】]+?)】/g, '');   // 语速标签已废除（2026-12-06）：只摘掉不执行，免得残留标签露进气泡
  t = t.replace(/【选项[:：]\s*([^】]+?)】/g, (_, v) => {
    const list = v.split(/[|｜]/).map((x) => x.trim()).filter(Boolean).slice(0, 4);
    if (list.length >= 2) ctl.choices = list;
    return '';
  });
  return { text: t.trim(), ctl };
}

// 模型（尤其 GLM）偶尔会把思考过程漏进正文，形如 “草稿……</think>【情绪:撒娇】正文”。
// 规则：删掉成对的 <think>…</think>；若还有孤立的 </think>，只保留最后一个之后的内容；
// 如果之后什么都没有，就退回使用它之前的内容，避免回复变空。
function stripThinkLeak(t) {
  const orig = String(t == null ? '' : t);
  let s = orig.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  const re = /<\/think(?:ing)?>/gi;
  let last = -1, len = 0, m;
  while ((m = re.exec(s))) { last = m.index; len = m[0].length; }
  if (last >= 0) {
    const after = s.slice(last + len);
    s = after.trim() ? after : s.slice(0, last);
  }
  s = s.replace(/<\/?think(?:ing)?>/gi, '').replace(/^\s+/, '');
  return s.trim() ? s : orig.replace(/<\/?think(?:ing)?>/gi, '');
}

// 模型把写好的文件放进 <标签 name="xx.py">…</标签>，服务器把它从聊天文字里拆出来，前端做成下载按钮
// 标签名里带一段每次请求随机生成的字符（例如 baili-file-3f9a1c2e）：这样即使用户发来的代码、
// 或模型讲解代码时的文字里出现"<baili-file name=...>"这种字样，也不会被误当成文件
const newFileTag = () => 'baili-file-' + crypto.randomBytes(4).toString('hex');

function cleanFileName(n) {
  const s = String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim().slice(0, 100);
  return s || 'file.txt';
}

function cleanFileBody(c) {
  let s = String(c);
  // 模型有时会在标签里又包一层 ``` 代码块，去掉
  const m = s.match(/^```[\w+.-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (m) s = m[1];
  return s.endsWith('\n') ? s : s + '\n';
}

// 只答应不交付：模型回"好嘞我这就给你写 / 我重新发给你"却没带文件标签（人设聊天风格下，弱一点的模型常见）。
// 命中且用户最近几句确实是在要东西时，调用方带强制指令重来一次（最多一次，重来的结果没带文件就丢掉，不影响原回复）
function looksLikeEmptyPromise(raw, messages) {
  const t = String(raw || '').replace(/^\s*【情绪[:：][^】]*】/, '').trim();
  if (!t || t.length > 400) return false;
  if (!/(这就|马上|立刻|现在就|重新|再给|再发|等着|稍等|一次全给).{0,14}(写|发|给|做|生成)|(给你|发给你|发你).{0,6}(写|发|做)|被吞|没发出去|重发/.test(t)) return false;
  const recentUser = (messages || []).filter((m) => m && m.role === 'user').slice(-3).map((m) => String(m.content || '')).join('\n');
  return /(写|做|生成|导出|代码|软件|程序|脚本|网页|游戏|apk|安装包|项目|文件|html|重新发|发给我|发我)/i.test(recentUser);
}

const FORCE_DELIVER_NOTE = '\n\n【本轮必须交付】对方在等你交东西：这一条回复里不要再答应、不要寒暄、不要解释为什么上次没发成，先用一句话说明，然后立刻按【文件规则】把完整文件用标签输出。要做安卓软件就把项目源码按文件拆成多个标签（如 MainActivity.kt、activity_main.xml、AndroidManifest.xml、build.gradle 等），每个文件写完整（安卓项目一律用传统 View + XML，不要用 Jetpack Compose，详见文件规则第 11 条）。只回一句话不带文件是错误的。';

// 回复里的代码/文件没写完（输出被截断）。
// 以前只数「文件标签开了没关」和「``` 围栏是奇数个」，两种都会把完整回复误判成被截断，然后让模型「继续」，
// 模型又把整份网页重发一遍，被拼在原来那份后面，中间还夹着说明文字，白白多花一轮 token：
//   1. 围栏：网页文件里本来就可能有 ```（示例代码、模板字符串），说明文字里带一个也会数成奇数；
//   2. 模型正常结束（finish=stop），页面已经以 </html> 收尾，只是漏写了文件关闭标签。
// 现在：先把已经闭合的文件块去掉再数围栏；模型自己说「说完了」（finish 不是 length）时，围栏不平衡不算截断；
// 标签没关只有在网页没有以 </html> 收尾时才算截断。
const CUT_FINISH_RE = /^(length|max_tokens)$/i;

function unfinishedCode(raw, tag, finish) {
  const t = String(raw || '');
  const cutByLimit = CUT_FINISH_RE.test(String(finish || ''));
  const stopped = !!finish && !cutByLimit;   // 模型自己结束的（stop 等）
  const openRe = new RegExp('<' + tag + '\\s+name=["“]([^"”\\n]{1,200})["”]', 'g');
  let last = null, m, opens = 0;
  while ((m = openRe.exec(t))) { opens++; last = m; }
  const closes = (t.match(new RegExp('</' + tag + '>', 'g')) || []).length;
  if (opens > closes) {
    if (stopped && last && /\.html?$/i.test(last[1])) {
      const body = t.slice(last.index).replace(/^<[^>]*>\r?\n?/, '').trim();
      if (/<\/html>\s*(```)?\s*$/i.test(body)) return false;   // 网页已经完整收尾，只是漏写了关闭标签
    }
    return true;
  }
  const outside = t.replace(new RegExp('<' + tag + '\\s+name=[^>]*>[\\s\\S]*?</' + tag + '>', 'g'), '');   // 已闭合文件里的 ``` 不算
  const fences = (outside.match(/```/g) || []).length;
  if (fences % 2 === 1) {
    // 围栏里是一份已经以 </html> 收尾的完整网页：不是截断（以前这里会触发续写，模型回「已完整」，那句废话被拼进了网页）
    const lastFence = outside.lastIndexOf('```');
    if (/<\/html>\s*$/i.test(outside.slice(lastFence + 3).replace(/```\s*$/, ''))) return false;
    return !stopped;
  }
  return false;
}

const CONTINUE_NOTE = '继续。从你上一条被截断的地方一个字不差地接着写：不要重复已经写过的内容，不要加任何解释或开场白，不要重新开始，直接输出后面的代码；写完后把文件标签 / 代码块正常关闭。';

// 续写的几段拼成一份：模型有时不听话——开头加一句说明、多带一个代码围栏、重复上一段结尾、甚至把整份文件从头再发一遍，
// 或者干脆回一句「上一条已经完整，不需要续写」。处理顺序：
//   0. 「已经完整 / 无需续写」且没带新文档 → 整段丢弃（返回 prev 原样）；
//   1. 去掉开场白 / 围栏（围栏后面直接跟中文说明也算）；
//   2. 带了完整的新文档（<!DOCTYPE html>）= 整份重发：从文档起点开始，替换 prev 里没写完 / 已写完的那份（不是接在后面）；
//   3. 其余的去掉重复的结尾后再接上。
const NO_CONT_RE = /(没有|无|不)(需要)?(被)?截断|无需续写|不需要续写|不用续写|已(经)?完整(结束|输出|了)?|没有(内容)?需要(续写|补充)/;
const DOC_RE = /<!doctype\s+html|<html[\s>]/i;
function isNoContinuation(piece) {
  const head = String(piece || '').slice(0, 240);
  return NO_CONT_RE.test(head) && !DOC_RE.test(piece);
}
function mergeContinuation(prev, piece, tag) {
  prev = String(prev || '');
  if (isNoContinuation(piece)) return prev;
  const INTRO = /^[ \t]*(?:好的|好|继续|接着|接上|续写|以下是|下面是)[^\n<`{};]{0,80}\r?\n+/;
  const FENCE = /^\s*```[a-zA-Z]*[ \t]*\r?\n/;
  let p = String(piece || '').replace(INTRO, '').replace(FENCE, '').replace(INTRO, '');   // 开场白 / 多带的开头围栏
  p = p.replace(/^\s*```[a-zA-Z]*[^\n`]{0,200}?```[a-zA-Z]*[ \t]*\r?\n?/, '');            // 「```说明文字：```html」这种围栏夹说明
  const openRe = new RegExp('<' + tag + '\\s+name=["“]([^"”\\n]{1,200})["”]\\s*>', 'g');
  let lastOpen = null, m;
  while ((m = openRe.exec(prev))) lastOpen = m;
  const unclosed = !!lastOpen && !new RegExp('</' + tag + '>').test(prev.slice(lastOpen.index));
  if (unclosed) {
    const nm = lastOpen[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const again = new RegExp('<' + tag + '\\s+name=["“]' + nm + '["”]\\s*>').exec(p);
    if (again) return prev.slice(0, lastOpen.index) + p.slice(again.index);   // 带着文件标签整份重发：替换
  }
  // 整份重发：不管前面带了什么说明，只要出现完整文档起点，就从文档起点替换 prev 里最后一份文档
  const restart = DOC_RE.exec(p);
  if (restart && restart.index < 400) {
    let full = p.slice(restart.index).replace(/\r?\n?```[ \t]*$/, '');
    const bodyFrom = unclosed ? lastOpen.index + lastOpen[0].length : 0;
    const prevDoc = prev.slice(bodyFrom);
    const pi = prevDoc.search(DOC_RE);
    if (!unclosed && pi >= 0 && /<\/html>/i.test(prevDoc)) return prev;   // 上一份已经完整收尾：重发的整份不要了（以免弄丢文件关闭标签）
    if (pi >= 0 && (pi < 400 || unclosed)) {
      const head = prev.slice(0, bodyFrom + pi);
      return head + full;
    }
  }
  let bodyStart = -1;
  if (unclosed) bodyStart = lastOpen.index + lastOpen[0].length;
  else {
    const fi = prev.lastIndexOf('```');
    if (fi >= 0 && ((prev.match(/```/g) || []).length % 2 === 1)) { const nl = prev.indexOf('\n', fi); bodyStart = nl < 0 ? prev.length : nl + 1; }
  }
  const restart2 = DOC_RE.exec(p);
  if (bodyStart >= 0 && restart2 && restart2.index < 400 && DOC_RE.test(prev.slice(bodyStart, bodyStart + 400))) {
    return prev.slice(0, bodyStart) + (/\n$/.test(prev.slice(0, bodyStart)) ? '' : '\n') + p.slice(restart2.index);   // 没带标签但从 <!DOCTYPE html> 重来：替换正文
  }
  const maxK = Math.min(400, prev.length, p.length);
  for (let k = maxK; k >= 20; k--) { if (prev.endsWith(p.slice(0, k))) { p = p.slice(k); break; } }   // 重复了上一段的结尾
  return prev + p;
}

// 从模型原始回复里拆出文件；返回 { text: 剩下的聊天文字, files: [{name, content, truncated?}] }
function extractFiles(raw, tag) {
  const files = [];
  const q = '["“]([^"”\\n]{1,200})["”]';
  const closed = new RegExp('<' + tag + '\\s+name=' + q + '\\s*>\\r?\\n?([\\s\\S]*?)\\r?\\n?</' + tag + '>', 'g');
  const opened = new RegExp('<' + tag + '\\s+name=' + q + '\\s*>\\r?\\n?([\\s\\S]*)$');
  let text = String(raw || '').replace(closed, (_, name, content) => {
    files.push({ name: cleanFileName(name), content: cleanFileBody(content) });
    return '';
  });
  // 只有开头标签没有结束标签 = 输出被截断了：文件照样给，但标记"可能不完整"
  const open = text.match(opened);
  if (open) {
    files.push({ name: cleanFileName(open[1]), content: cleanFileBody(open[2]), truncated: true });
    text = text.slice(0, open.index);
  }
  // 兜底：模型没按约定用文件标签、直接吐了 ```html 代码块（DeepSeek 偶发）→ 把完整的 HTML 文档拆成网页文件
  // 只认完整文档（含 <!DOCTYPE html> 或 <html>，且够长），讲解用的零散片段不动；没结束围栏 = 被截断，标记不完整
  if (!files.length) {
    const isDoc = (c) => c.length > 500 && /<!doctype\s+html|<html[\s>]/i.test(c);
    const fenceClosed = /```(?:html?|HTML)[^\n]*\r?\n([\s\S]*?)\r?\n```/g;
    let n = 0;
    text = text.replace(fenceClosed, (all, content) => {
      if (!isDoc(content)) return all;
      files.push({ name: n++ ? 'index' + n + '.html' : 'index.html', content: cleanFileBody(content) });
      return '';
    });
    if (!files.length) {
      const fenceOpen = /```(?:html?|HTML)[^\n]*\r?\n([\s\S]*)$/.exec(text);
      if (fenceOpen && isDoc(fenceOpen[1])) {
        files.push({ name: 'index.html', content: cleanFileBody(fenceOpen[1]), truncated: true });
        text = text.slice(0, fenceOpen.index);
      }
    }
  }
  // 再兜底：模型既没用文件标签、也没加代码围栏，直接把整份 HTML 当普通文字吐出来（Gemini Flash-Lite 常见，助手模式提示词又写了「不要使用 markdown」）
  // 只认从 <!DOCTYPE html> / <html 开头的完整文档（够长）；没有 </html> 结尾 = 被截断，标记不完整；前后的说明文字留在聊天里
  if (!files.length) {
    const st = text.search(/<!doctype\s+html|<html[\s>]/i);
    if (st >= 0) {
      const endTag = text.toLowerCase().lastIndexOf('</html>');
      if (endTag > st) {
        const body = text.slice(st, endTag + 7);
        if (body.length > 500) {
          files.push({ name: 'index.html', content: cleanFileBody(body) });
          text = text.slice(0, st) + text.slice(endTag + 7);
        }
      } else if (text.length - st > 500) {
        files.push({ name: 'index.html', content: cleanFileBody(text.slice(st)), truncated: true });
        text = text.slice(0, st);
      }
    }
  }
  // 段落之间不留空行：把两个及以上的连续换行都压成一个，聊天气泡看着更紧凑，不会莫名其妙空一大块
  text = text.replace(/\n{2,}/g, '\n').trim();
  return { text, files };
}

module.exports = {
  CTL_PROMPT,
  extractCtl,
  stripThinkLeak,
  newFileTag,
  cleanFileName,
  cleanFileBody,
  looksLikeEmptyPromise,
  FORCE_DELIVER_NOTE,
  CUT_FINISH_RE,
  unfinishedCode,
  CONTINUE_NOTE,
  mergeContinuation,
  isNoContinuation,
  extractFiles,
};
