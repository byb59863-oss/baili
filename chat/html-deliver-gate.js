'use strict';
/**
 * 网页交付闸门。
 *
 * 问题：自检没通过的页面（比如 3D 页面没有任何内联 <script>，实际是空壳）以前仍会被「兜底」附在回复里，
 *       用户拿到的是一个 200 多字节、打开全黑的文件，回复还写着「已附上」。
 * 规则：
 *   - 硬失败（没有内联脚本 / 运行报错 / 白屏全黑）：不交付，并在回复里如实说明；
 *   - 软问题（布局、细节、文案）：仍然交付，并在回复里列出问题；
 *   - 通过自检的页面照常交付。
 */

const HARD_FAIL = /没有任何内联 <script>|运行出错|页面报错|白屏|全黑|语法错误|SyntaxError|ReferenceError|TypeError/;

function hasInlineScript(html) {
  return /<script(?![^>]*\bsrc\s*=)[^>]*>\s*\S/i.test(String(html || ''));
}

function looksLike3d(html) {
  return /\bTHREE\b|three\.js|three\.min/i.test(String(html || ''));
}

// 自检没通过、且属于硬失败的页面 = 不交付
function isBrokenHtml(a) {
  if (!a || a.type !== 'html' || typeof a.content !== 'string') return false;
  if (!a.quality || a.quality.passed !== false) return false;
  const issues = (a.quality.issues || []).map(String);
  if (issues.some((s) => HARD_FAIL.test(s))) return true;
  // 3D 页面却没有任何内联脚本：渲染不出任何东西，就是空壳
  if (looksLike3d(a.content) && !hasInlineScript(a.content)) return true;
  return false;
}

/**
 * 从本轮生成的网页里挑出要附在回复里的版本。
 * 返回 { deliver: [...], dropped: [...] }，deliver 最多 limit 份。
 */
function pickDeliverableHtml(htmls, limit = 5) {
  const list = (htmls || []).filter((a) => a && a.type === 'html' && typeof a.content === 'string' && a.content);
  const passed = list.filter((a) => !a.quality || a.quality.passed !== false);
  const softFailed = list.filter((a) => a.quality && a.quality.passed === false && !isBrokenHtml(a));
  const pool = passed.length ? passed : softFailed;   // 有通过的就只给通过的；都没通过就给软失败的
  return {
    deliver: pool.slice(-limit),
    dropped: list.filter(isBrokenHtml),
  };
}

// 给用户看的说明：哪些页面因为自检硬失败没有附上
function droppedNote(dropped) {
  if (!dropped || !dropped.length) return '';
  const parts = dropped.map((d) => (d.filename || '网页') + '：' + ((d.quality.issues || [])[0] || '运行出错'));
  return '\n\n网页没有通过自检，这一版没有附上（不交付空白页面）：' + parts.join('；') + '。我会接着修，修好再交付。';
}

/**
 * 模型在回复里自己写的网页文件标签，如果是空壳（几乎没内容）、或者和工具已生成的网页同名，
 * 就从回复里剥掉，交给后面用工具产物（已验收的最新一版）补上。
 * 事故：模型收尾时写了一个空的 <file name="apple-3d.html"></file>，withArtifacts 看到回复里已经有文件标签就不再附工具产物，
 *       extractFiles 把空内容补成 "\n"（1 字节），自检报「没有任何内联 <script>」→ 重写也没拿到文件 → 把 1 B 空壳交给用户，真正的 40KB 页面被丢掉。
 * @returns {{ out: string, stripped: string[] }}
 */
function stripStubFileTags(out, tag, htmlArtifacts) {
  const names = new Set((htmlArtifacts || []).map((a) => a && a.filename).filter(Boolean));
  const stripped = [];
  if (!tag || !names.size) return { out: String(out || ''), stripped };
  const re = new RegExp('<' + tag + '\\s+name=["“]([^"”\\n]{1,200})["”]\\s*>([\\s\\S]*?)</' + tag + '>', 'g');
  const res = String(out || '').replace(re, (all, name, body) => {
    const fname = String(name).trim();
    if (!/\.html?$/i.test(fname)) return all;
    const bare = String(body).replace(/```[\w+.-]*/g, '').replace(/\s+/g, '');
    const stub = bare.length < 200;                  // 空 / 只有一对围栏 / 占位文字：不是真页面
    if (stub || names.has(fname)) { stripped.push(fname + (stub ? '（空壳）' : '（用工具产物的最新版替换）')); return ''; }
    return all;
  });
  return { out: res, stripped };
}

/**
 * [P5-fix] 交付了「没通过自检」的页面（软失败）时，回复里必须如实写出没过的原因。
 * 事故：重写一次仍未通过 → 「按现有版本交付」，回复却写「已完成」「确认渲染成立」，用户拿到的是带运行错误的旧版，
 *       而浏览器里测通的是模型另外手写在服务器上的页面，两者根本不是同一个文件。
 * 只对 quality.passed === false 的交付页生成说明；通过的页面返回空串。
 */
function softFailNote(delivered) {
  const bad = (delivered || []).filter((a) => a && a.quality && a.quality.passed === false);
  if (!bad.length) return '';
  const parts = bad.map((d) => (d.filename || '网页') + '：' + ((d.quality.issues || []).slice(0, 3).map(String).join('；') || '自检未通过'));
  return '\n\n⚠️ 注意：这份网页没有完全通过自检，下面是实际没过的问题，不是已验证可用的版本：' + parts.join(' | ') + '。把页面上看到的问题发给我，我接着按部件修。';
}

module.exports = { HARD_FAIL, isBrokenHtml, pickDeliverableHtml, droppedNote, softFailNote, hasInlineScript, stripStubFileTags };
