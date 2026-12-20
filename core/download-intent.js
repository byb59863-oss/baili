'use strict';
const { askOf } = require('./relay-first');

// 任务说明里的【对话原文】是之前聊过的内容（可能是别的事：清理服务器、发过 zip……），不是这次的要求；判断「这是不是下载任务」只看要求本身
function requestOf(prompt) {
  let s = askOf(prompt);
  const i = s.indexOf('【对话原文】');
  if (i >= 0) {
    const j = s.indexOf('【用户中途修正', i);
    s = s.slice(0, i) + (j >= 0 ? s.slice(j) : '');
  }
  return s;
}
function isUserFacingDownloadTask(prompt) {
  const text = requestOf(prompt).toLowerCase();
  if (!text) return false;
  // Explicit server deployment / dependency / maintenance work should remain available to developers.
  if (/(部署|安装依赖|更新项目|构建服务|服务器垃圾|清理服务器|诊断服务器|运维|项目源码|源码仓库)/i.test(text)) return false;
  return /(下载|获取|找一下|找.*(电子书|安装包|软件|文件)|电子书|epub|mobi|apk|安装包|pdf|zip|msi|exe)/i.test(text)
    && /(给我|发我|发送|交付|下载|电子书|安装包|软件|epub|mobi|apk|pdf|zip|msi|exe)/i.test(text);
}

function isShellDownloadOrSleep(args) {
  if (!args || String(args.action || '').toLowerCase() !== 'run') return false;
  const shell = String((args.args && (args.args.cmd || args.args.command)) || args.cmd || args.command || '');
  return /(^|[;&|\s])(curl|wget|aria2c)(?:\s|$)/i.test(shell)
    || /(^|[;&|\s])sleep\s+\d/i.test(shell)
    || /\b(Invoke-WebRequest|Invoke-RestMethod|requests\.get|urllib\.request|axios\.get|fetch\s*\()/i.test(shell)
    || /\b(node|python3?|python)\s+-c\s+[\"']?[\s\S]*(?:https?:|fetch\s*\(|requests\.|urllib\.)/i.test(shell);
}

function shouldBlockServerShellDownload(prompt, args) {
  return isUserFacingDownloadTask(prompt) && isShellDownloadOrSleep(args);
}

module.exports = { isUserFacingDownloadTask, isShellDownloadOrSleep, shouldBlockServerShellDownload };
