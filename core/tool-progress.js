'use strict';
/* 当前工具的人话状态：由 tool + args 结构化生成（不靠模型自述），敏感值先打码。
 * 供 tool 心跳（working.text）与任务 feed progress 共用。 */
const { redact } = require('./redact');
const clip = (s, n) => { s = redact(String(s == null ? '' : s)).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const hostOf = (u) => { try { return new URL(String(u)).hostname; } catch (_) { return ''; } };

function browserText(args) {
  const acts = Array.isArray(args && args.actions) ? args.actions : [];
  const types = acts.map((a) => String((a && (a.type || a.action)) || '').toLowerCase());
  if (types.includes('form_fill') || types.includes('fill_form')) {
    const f = acts.find((a) => /form_fill|fill_form/.test(String(a.type || a.action || '')));
    let labels = [];
    const fields = f && (f.fields || f.values || f.data);
    if (Array.isArray(fields)) labels = fields.map((x) => x && (x.label || x.autocomplete || x.name)).filter(Boolean);
    else if (fields && typeof fields === 'object') labels = Object.keys(fields);
    return '正在填写表单' + (labels.length ? '（' + clip(labels.slice(0, 4).join('、'), 40) + '）' : '');
  }
  if (types.length && types.every((t) => /^(type|fill)$/.test(t))) return '正在填写输入框';
  const click = acts.find((a) => /^(click|tap)$/.test(String(a.type || a.action || '').toLowerCase()));
  if (click && click.text) return '正在点击「' + clip(click.text, 24) + '」';
  if (types.includes('handoff')) return '等你接管浏览器';
  if (types.includes('close') || (args && args.close)) return '正在关闭浏览器窗口';
  if (types.includes('wait_done')) return '等页面生成完';
  const host = hostOf(args && args.url);
  if (host) return '正在打开 ' + host;
  if (acts.length) return '正在操作浏览器页面';
  return '正在使用浏览器';
}

const TOOL_ZH = {
  web_search: '搜索网页', browser: '操作浏览器', generate_image: '生成图片', generate_video: '生成视频',
  generate_html_page: '生成网页', edit_html_page: '编辑网页', run_code: '运行代码', server_ops: '服务器操作',
  file_library_list: '查看文件库', file_library_read: '读取文件', file_library_send: '发送文件',
  download_to_library: '下载文件', read_file: '读取文件', write_file: '写入文件', edit_file: '编辑文件',
  grep_code: '搜索代码', final_answer: '整理结果', delegate: '派子任务',
};

function humanToolText(tool, args) {
  const name = String(tool || '');
  args = args && typeof args === 'object' ? args : {};
  if (name === 'browser') return browserText(args);
  const base = TOOL_ZH[name] || ('执行 ' + name);
  const q = args.query || args.q || args.keyword;
  if (q) return base + '：' + clip(q, 40);
  const host = hostOf(args.url);
  if (host) return base + '：' + host;
  const path = args.path || args.file || args.filename || args.name;
  if (path && typeof path === 'string') return base + '：' + clip(path.split('/').pop(), 40);
  return '正在' + base.replace(/^执行 /, '执行 ');
}

module.exports = { humanToolText };
