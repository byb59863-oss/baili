/* 控制台桥：聊天里的 AI 在同一进程调用控制台（查看 / 提出改动），不走 HTTP。
 * 只能由开发者会话触发（调用方负责检查 developer）。server.js 启动时 set() 一次。 */
'use strict';
let impl = null;
function set(x) { impl = x; }
const ready = () => !!(impl && impl.run);
async function run(body) { if (!ready()) throw new Error('控制台还没就绪'); return impl.run(body); }
async function propose(body) { if (!ready()) throw new Error('控制台还没就绪'); return impl.propose(body); }
module.exports = { set, ready, run, propose };
