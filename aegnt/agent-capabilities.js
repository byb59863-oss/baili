'use strict';

const TOOL_EFFECT = {
  web_search: 'read', analyze_url: 'read', send_images: 'read', read_attachment: 'read', load_skill: 'read', load_tools: 'read', recall_conversation: 'read', final_answer: 'read',
  file_library_list: 'read', file_library_read: 'read', file_library_send: 'read', file_library_delete: 'destructive', download_to_library: 'write', send_download_link: 'write', transcode_video: 'write',
  read_file: 'read', grep_code: 'read', project_map: 'read', list_files: 'read',
  generate_image: 'write', generate_video: 'write', media_special: 'write', generate_view: 'write', generate_html_page: 'write',
  run_code: 'write', forge_tool: 'write', repair_tool: 'write', browser: 'write', set_avatar: 'write',
  // server_ops exposes unrestricted root/sudo shell only after server-side developer authorization.
  // Treat it as destructive-capable so capabilityFacts never tells a developer that delete tools are absent.
  server_ops: 'destructive',
  account_lookup: 'read', account_save: 'write',
};
const DESTRUCTIVE_NAME_RE = /(^|_)(delete|remove|clear|purge|drop|wipe)(_|$)/i;
function toolEffect(name) {
  const n = String(name || '');
  if (Object.prototype.hasOwnProperty.call(TOOL_EFFECT, n)) return TOOL_EFFECT[n];
  return DESTRUCTIVE_NAME_RE.test(n) ? 'destructive' : 'write';
}
const EFFECT_LABEL = { read: '只读', write: '可改动', destructive: '删除类' };
// Tools that can inspect or mutate the Baili server/project or operate the developer phone.
// The role must come from the verified server session, never from model arguments.
const DEVELOPER_ONLY_TOOLS = new Set(['server_ops', 'phone_control', 'api_settings', 'console_ops', 'douyin_login', 'list_files', 'read_file', 'grep_code', 'project_map', 'check_syntax', 'edit_file', 'write_file', 'restore_file']);
function canInvokeTool(name, developer) {
  return !DEVELOPER_ONLY_TOOLS.has(String(name || '')) || developer === true;
}

// 给模型的「能力边界」：由本轮真正提供的工具自动生成，不手写。opts.manualHint = 做不到时告诉用户去哪里自己操作
function capabilityFacts(tools, opts) {
  const o = opts || {};
  const names = (tools || []).map((t) => t && t.function && t.function.name).filter((n) => n && n !== 'final_answer');
  const by = { read: [], write: [], destructive: [] };
  names.forEach((n) => by[toolEffect(n)].push(n));
  const L = ['【本轮能力边界：按实际提供的工具生成】'];
  L.push('- 只能做工具表支持的事；未提供的动作做不到，不承诺代做或声称已完成。');
  if (by.read.length) L.push('- 只读工具：' + by.read.join('、') + '（不能证明已修改或删除）。');
  if (by.write.length) L.push('- 可创建内容或改变状态：' + by.write.join('、') + '。');
  if (by.destructive.length) L.push('- 删除/高影响工具：' + by.destructive.join('、') + '。也可用于只读或普通修改；仅具体动作会删除数据时才核对范围并获授权，本轮已明确要求的删除无需重复确认。获授权的服务器操作必须实际调用，且只按真实返回汇报。');
  else L.push('- 本轮没有删除工具，不能删除或清空已有文件、数据或账号内容；如实说明做不到，并告知用户如何自行操作：' + (o.manualHint || '在界面中操作') + '。');
  L.push('- 每句「已经做了 X」都必须有本轮工具成功返回作为依据。');
  return L.join('\n');
}

module.exports = { TOOL_EFFECT, DESTRUCTIVE_NAME_RE, EFFECT_LABEL, DEVELOPER_ONLY_TOOLS, toolEffect, capabilityFacts, canInvokeTool };
