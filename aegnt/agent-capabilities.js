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
  const L = ['【你的能力边界（系统按本轮实际提供给你的工具自动生成，是事实）】'];
  L.push('- 你能做的事，只有下面这些工具做得到的。工具表里没有的动作你做不到：不能答应用户「我来帮你做」，更不能说自己已经做过了。');
  if (by.read.length) L.push('- 只读（查看 / 读取 / 搜索 / 把已有内容发给用户看）：' + by.read.join('、') + '。只读工具不会修改或删除任何东西，不能用来证明「已经改好 / 删掉 / 清空了」。');
  if (by.write.length) L.push('- 会产生新内容或改变状态：' + by.write.join('、') + '。');
  if (by.destructive.length) L.push('- 具有删除/高影响能力的工具：' + by.destructive.join('、') + '。这些工具也可能用于只读检查或普通修改；只有本次具体动作会删除数据时，才先核对删除范围并取得明确授权（用户本轮已明确要求的删除无需重复询问）。用户明确授权过的服务器操作必须实际调用对应工具，不得把工具能力误说成不存在；做完只根据真实返回回答。');
  else L.push('- 删除类工具：本轮没有提供。删除、清空用户已有的文件 / 数据 / 账号内容，你做不到。用户提出时如实说「我做不到」，' + (o.manualHint || '并告诉他该在界面里怎么自己操作') + '；不要说「我来帮你删」，更不能说「已经删了」。');
  L.push('- 回复里每一句「已经做了 X」，都要能在你这一轮的工具调用结果里找到对应的成功记录；找不到就不要这样说。');
  return L.join('\n');
}

module.exports = { TOOL_EFFECT, DESTRUCTIVE_NAME_RE, EFFECT_LABEL, DEVELOPER_ONLY_TOOLS, toolEffect, capabilityFacts, canInvokeTool };
