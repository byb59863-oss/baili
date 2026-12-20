'use strict';
/* 主聊天合并（mainchat）：只有一个主聊天，旧对话的消息按时间并进来，旧对话本身不删、保留可查。
 * 纯函数方便单测：输入全部对话（含已有的 main），输出合并后的主聊天消息。 */
const MAIN_ID = 'main';
const MAIN_TITLE = '主聊天';

const msgKey = (m) => [m && m.role, m && m.t, String((m && (m.show !== undefined ? m.show : m.content)) || '').slice(0, 120)].join('|');

/** 把所有对话的消息合并成一条时间线：按消息时间 t 排序（没 t 的用所在对话的 updatedAt 兜底、保持原顺序），
 *  完全相同的消息（同角色/同时间/同开头）去重，最后只留最近 cap 条。 */
function mergeMessages(convs, cap) {
  const seen = new Set();
  const all = [];
  (Array.isArray(convs) ? convs : []).forEach((c, ci) => {
    const msgs = c && Array.isArray(c.messages) ? c.messages : [];
    msgs.forEach((m, mi) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) return;
      const k = msgKey(m);
      if (seen.has(k)) return;
      seen.add(k);
      all.push({ m, t: Number(m.t) || Number(c.updatedAt) || 0, ci, mi });
    });
  });
  all.sort((a, b) => (a.t - b.t) || (a.ci - b.ci) || (a.mi - b.mi));
  const out = all.map((x) => x.m);
  return cap > 0 && out.length > cap ? out.slice(-cap) : out;
}

module.exports = { MAIN_ID, MAIN_TITLE, mergeMessages };
