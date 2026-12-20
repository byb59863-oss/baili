'use strict';
/**
 * 对话保存的并发校验。
 *
 * 问题：同一个对话可能在好几个标签页 / 设备上打开。每个页面都是拿自己内存里的整段历史去覆盖服务器，
 * 谁最后保存谁说了算。旧标签页一切后台（visibilitychange）就会用过时的历史把新消息覆盖掉。
 *
 * 做法：客户端保存时带上它上次从服务器拿到的 updatedAt（baseUpdatedAt）。
 * 服务器上的版本比它更新 = 别处已经保存过新内容，这次保存必须拒绝，让客户端停下来，而不是覆盖。
 *
 * 没带 baseUpdatedAt（老客户端、第一次保存）时不校验，保持兼容。
 */
function isStaleSave(storedUpdatedAt, baseUpdatedAt) {
  if (baseUpdatedAt === undefined || baseUpdatedAt === null) return false;
  const stored = Number(storedUpdatedAt) || 0;
  const base = Number(baseUpdatedAt) || 0;
  return stored > base;
}

module.exports = { isStaleSave };
