/* [P9] 永不结束任务的落盘：服务器重启 / 被杀之后，能从备忘接着做。
 * 每个任务一个文件：DATA_DIR/.baili/forever-jobs/<jobId>.json
 * 内容：谁的任务（owner + 会话负载，恢复时重新签名）、请求体（去掉图片和内部字段）、进度备忘、已恢复次数。
 * 用户点「停止」/ 任务自己结束 → 删文件；服务器正常停机（SIGTERM）时不删 —— 这正是要靠它恢复的情形。 */
'use strict';
const fs = require('fs');
const path = require('path');
const { swallow } = require('./swallow');

let _dir = null;
function init(dataDir) {
  _dir = path.join(dataDir || path.join(process.cwd(), 'data'), '.baili', 'forever-jobs');
  try { fs.mkdirSync(_dir, { recursive: true }); } catch (e) { swallow('forever-jobs.mkdir', e, { level: 'error' }); } // 建不了目录=任务恢复落盘全失效，必须留痕
  return _dir;
}
const okId = (id) => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id);
const fileOf = (id) => path.join(_dir, id + '.json');

/** 请求体 → 可落盘的精简版：去掉 __ 开头的内部字段、图片、附件正文；消息只留最近 40 条文本 */
function cleanBody(body) {
  const out = {};
  for (const k of Object.keys(body || {})) {
    if (k.startsWith('__') || k === 'jobId' || k === 'images' || k === 'files' || k === 'attachments') continue;
    const v = body[k];
    if (k === 'messages') continue;
    if (typeof v === 'function') continue;
    out[k] = v;
  }
  const msgs = Array.isArray(body && body.messages) ? body.messages.slice(-40) : [];
  out.messages = msgs.map((m) => ({ role: m && m.role === 'assistant' ? 'assistant' : 'user', content: String((m && m.content) == null ? '' : m.content).slice(0, 20000) }));
  let s = JSON.stringify(out);
  if (s.length > 400 * 1024) { out.messages = out.messages.slice(-6).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) })); }
  return out;
}

function save(id, rec) {
  if (!_dir || !okId(id)) return false;
  try {
    let old = null; try { old = JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch (_) { /* 第一次保存 */ }
    const merged = Object.assign({ resumes: 0, quickResumes: 0 }, old || {}, rec, { id, savedAt: Date.now() });
    const tmp = fileOf(id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged));
    fs.renameSync(tmp, fileOf(id));
    return true;
  } catch (e) { swallow('forever-jobs.save', e, { level: 'error' }); return false; } // 落盘失败=重启后任务丢，必须留痕
}
function remove(id) { if (!_dir || !okId(id)) return false; try { fs.unlinkSync(fileOf(id)); return true; } catch (e) { swallow('forever-jobs.remove', e); return false; } }
function list() {
  if (!_dir) return [];
  const out = [];
  try {
    for (const f of fs.readdirSync(_dir)) {
      if (!/^[a-f0-9]{16}\.json$/.test(f)) continue;
      try { out.push(JSON.parse(fs.readFileSync(path.join(_dir, f), 'utf8'))); } catch (e) { swallow('forever-jobs.parse', e); try { fs.unlinkSync(path.join(_dir, f)); } catch (e2) { swallow('forever-jobs.unlink', e2); } }
    }
  } catch (e) { swallow('forever-jobs.list', e); }
  return out;
}

/** 恢复时给最后一条用户消息追加系统提示（原话保留：永不结束 / 终点的判断要靠原话里的措辞） */
function withResumeNote(messages, memo, downtimeMin) {
  const note = '\n\n【系统提示（用户看不到）：服务器刚重启过' + (downtimeMin != null ? '（中断约 ' + downtimeMin + ' 分钟）' : '') + '，这个任务被中断后自动恢复。从中断处接着做，不要从头来过，不要先向用户汇报；先读一次屏幕确认手机现在在哪个界面。'
    + (memo ? '你中断前记下的备忘：' + memo : '你中断前没有留下备忘，凭上面的对话和手机当前界面判断做到哪了。') + '】';
  const msgs = (messages || []).map((m) => ({ role: m.role, content: m.content }));
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') { msgs[i] = { role: 'user', content: String(msgs[i].content) + note }; return msgs; }
  }
  msgs.push({ role: 'user', content: '继续之前的任务。' + note });
  return msgs;
}

module.exports = { init, save, remove, list, cleanBody, withResumeNote, okId };
