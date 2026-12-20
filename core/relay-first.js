'use strict';
/* 要网上的文件默认「点了才实时中转下载」，只有用户明说要存才先下到服务器。 */
const SAVE_RE = /(存|保存|放|传|收藏|备份)(到|进|在|入)?[^，。,.\n]{0,6}(文件库|云盘|网盘|服务器|当前页面)/;

/** 只看用户要做的事本身：任务提示词里的系统规则、对话背景不算 */
function askOf(prompt) {
  let s = String(prompt || '');
  const m = /【任务】([\s\S]*?)(?=【对话背景|【完成条件】|【全部步骤】|$)/.exec(s);
  if (m) s = m[1];
  return s.split('【对话背景')[0];
}
const wantsSave = (prompt) => SAVE_RE.test(askOf(prompt));

module.exports = { wantsSave, askOf };
