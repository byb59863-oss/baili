/* 智能体读「文件包」的桥：用户上传的 zip / 大文本存在服务器内存里（chat/chatfiles.js），
 * 对话里只有一份文件清单。智能体自带的 list_files / read_file 读的是服务器项目目录，读不到文件包，
 * 所以把 read_attachment 扩成：附件是文件包时，按 action（list / read / grep）转给 chatfiles 的只读工具。
 * 纯函数，不碰磁盘；chatfiles 自己负责按账号隔离。 */
'use strict';

function bundleIdsOf(chatfiles, text) {
  return chatfiles.idsInText(String(text || '').slice(0, 4000));
}

function findAttachment(attachments, name) {
  const q = String(name || '').toLowerCase();
  const files = Array.isArray(attachments) ? attachments : [];
  return files.find((f) => String(f.name || '').toLowerCase() === q)
    || (q && files.find((f) => String(f.name || '').toLowerCase().includes(q)))
    || null;
}

/* 返回 JSON 字符串；不是文件包时返回 null（调用方走原来的整段读取） */
function readBundleAttachment(chatfiles, owner, attachments, args) {
  const a = args && typeof args === 'object' ? args : {};
  let hit = findAttachment(attachments, a.name);
  let ids = hit ? bundleIdsOf(chatfiles, hit.text) : [];
  if (!ids.length && !hit) {   // 名字对不上：只有一个文件包时直接用它
    const bundles = (Array.isArray(attachments) ? attachments : []).filter((f) => bundleIdsOf(chatfiles, f.text).length);
    if (bundles.length === 1) { hit = bundles[0]; ids = bundleIdsOf(chatfiles, hit.text); }
  }
  if (!ids.length) return null;
  const action = String(a.action || (a.pattern ? 'grep' : a.path ? 'read' : 'list')).toLowerCase();
  const map = { list: 'list_files', read: 'read_file', grep: 'grep' };
  const tool = map[action];
  if (!tool) return JSON.stringify({ ok: false, error: 'action 只能是 list / read / grep' });
  const out = chatfiles.exec(String(owner || ''), ids, tool, {
    prefix: a.prefix, offset: a.file_offset, path: a.path, start_line: a.start_line, end_line: a.end_line,
    pattern: a.pattern, regex: a.regex, case_sensitive: a.case_sensitive,
  });
  return JSON.stringify({ ok: true, bundle: hit.name, action, content: String(out) });
}

const NOTE = '文件包类附件（zip / 大文本）内容不在对话里：用 read_attachment 的 action 读取——list（看文件清单，可加 prefix）、grep（pattern 搜关键词定位）、read（path + start_line / end_line 按行读）。不要用 list_files / read_file / grep_code（那些读的是服务器项目，读不到文件包）。';

module.exports = { readBundleAttachment, bundleIdsOf, findAttachment, NOTE };
