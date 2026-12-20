'use strict';
/**
 * 查看 / 清理「永不结束」任务的落盘记录（DATA_DIR/.baili/forever-jobs/*.json）。
 *
 * 为什么需要：服务器每次重启都会把这些任务自动恢复，并在用户最后一条消息后面追加
 * 「服务器刚重启过…先读一次屏幕」之类的系统提示。误判成任务的聊天（比如角色扮演）留下的记录，
 * 会一直被恢复，让聊天里的回复答非所问。
 *
 * 用法：
 *   node scripts/forever-jobs-cleanup.js                 只列出，不删除（默认）
 *   node scripts/forever-jobs-cleanup.js --delete <id>   删除指定的一条
 *   node scripts/forever-jobs-cleanup.js --delete-all    删除全部（删之前先看一遍列表）
 *
 * 数据目录同服务器：优先 DATA_DIR 环境变量，否则 config.json 的 DATA_DIR，否则项目同级的 baili-data。
 */
const FJ = require('../core/forever-jobs');
const { DATA_DIR } = require('../core/datadir');

const dir = FJ.init(DATA_DIR);
const args = process.argv.slice(2);

function lastUserText(rec) {
  const msgs = (rec.body && Array.isArray(rec.body.messages)) ? rec.body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') return String(msgs[i].content || '').replace(/\s+/g, ' ').slice(0, 60);
  }
  return '（无用户消息）';
}

function listAll() {
  return FJ.list().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

function show(rec) {
  const started = rec.startedAt ? new Date(rec.startedAt).toLocaleString('zh-CN', { hour12: false }) : '未知';
  console.log('- id: ' + rec.id);
  console.log('  账号: ' + rec.owner + '  开始于: ' + started + '  已恢复: ' + (rec.resumes || 0) + ' 次');
  console.log('  最后一句用户话: ' + lastUserText(rec));
  console.log('  备忘: ' + String(rec.memo || '（无）').slice(0, 120));
}

const del = args.indexOf('--delete');
if (del >= 0) {
  const id = args[del + 1];
  if (!FJ.okId(id)) { console.error('id 格式不对（应为 16 位十六进制）：' + id); process.exit(1); }
  const ok = FJ.remove(id);
  console.log(ok ? '已删除 ' + id : '删除失败（文件不存在或无权限）：' + id);
  process.exit(ok ? 0 : 1);
}

if (args.includes('--delete-all')) {
  const all = listAll();
  all.forEach((rec) => FJ.remove(rec.id));
  console.log('已删除 ' + all.length + ' 条落盘任务。');
  process.exit(0);
}

const all = listAll();
console.log('数据目录：' + dir);
if (!all.length) { console.log('没有落盘的永不结束任务。'); process.exit(0); }
console.log('共 ' + all.length + ' 条（只列出，未删除）：');
all.forEach(show);
console.log('\n确认是误判的聊天，就用 --delete <id> 删掉；服务器下次重启就不会再恢复它。');
