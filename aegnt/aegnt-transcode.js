/* Aegnt 视频转码工具：transcode_video
 *
 * 把文件库「当前页面」里的视频转成浏览器都能播的 H.264（yuv420p + AAC + faststart），
 * 新文件存回文件库（原文件不动），返回新文件的 id / 名字，页面里改用新文件即可。
 * 主要解决：HEVC(H.265) 视频在电脑 Chrome 等浏览器里放不了。
 *
 * 依赖：服务器装了 ffmpeg / ffprobe（apt install -y ffmpeg）。
 * 依赖 deps.fileLibRaw / deps.fileLibSave（server.js 里已经提供）。
 */
'use strict';
const swallow = require('../core/swallow'); // 允许失败但必须留痕（core/swallow.js）
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const NAME = 'transcode_video';
const TIMEOUT_MS = 8 * 60 * 1000;   // 单个视频最长转 8 分钟

const TOOL = {
  type: 'function',
  function: {
    name: NAME,
    description: '把文件库里的视频转成浏览器通用的 H.264 MP4（yuv420p、AAC、faststart），新文件存回文件库，原文件不动。用于 HEVC/H.265 等电脑 Chrome 放不了的视频：先 file_library_list 拿到 id，再用本工具转，转完用返回的 new_id / new_name 在页面里替换旧视频。已经是 H.264 的会直接告诉你不用转。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'file_library_list 返回的视频 id' },
        name: { type: 'string', description: '没有 id 时用文件名（可部分匹配）' },
        crf: { type: 'integer', description: '画质，18 最好、28 最小，默认 20' },
      },
    },
  },
};

function probe(file) {
  const r = cp.spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'json', file], { timeout: 15000 });
  if (r.error) return { error: r.error.code === 'ENOENT' ? '服务器没有 ffprobe/ffmpeg，需要管理员执行 apt install -y ffmpeg' : String(r.error.message) };
  if (r.status !== 0) return { error: '读不出视频信息（文件可能损坏）：' + String(r.stderr || '').slice(0, 200) };
  try {
    const st = (JSON.parse(String(r.stdout)).streams || [])[0];
    if (!st) return { error: '这个文件里没有视频画面' };
    return { codec: st.codec_name, w: +st.width || 0, h: +st.height || 0, pix: st.pix_fmt };
  } catch (_) { return { error: '解析视频信息失败' }; }
}

function encode(src, out, crf) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-v', 'error', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',   // H.264 要求宽高是偶数
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out];
    const c = cp.spawn('nice', ['-n', '10', 'ffmpeg'].concat(args), { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-transcode 辅助操作失败不影响主流程 */ } reject(new Error('转码超时（超过 ' + Math.round(TIMEOUT_MS / 60000) + ' 分钟）')); }, TIMEOUT_MS);
    c.on('error', (e) => { clearTimeout(t); reject(e); });
    c.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error('ffmpeg 转码失败：' + err.trim().slice(0, 300))); });
  });
}

async function run(deps, state, args) {
  args = args || {};
  const owner = String((state && state.owner) || '');
  if (!owner || owner === 'anon') return { ok: false, error: '没有登录账号，用不了文件库' };
  if (typeof deps.fileLibRaw !== 'function' || typeof deps.fileLibSave !== 'function') return { ok: false, error: '服务器没有开放文件库读写' };
  if (!args.id && !args.name) return { ok: false, error: '要给 id 或文件名（先 file_library_list 看一下）' };
  const crf = Math.min(28, Math.max(16, parseInt(args.crf, 10) || 20));

  let raw = null, dir = '';
  try {
    raw = await deps.fileLibRaw(owner, args.id ? { id: String(args.id) } : { name: String(args.name) });
    if (raw.kind && raw.kind !== 'video') return { ok: false, error: '「' + raw.name + '」不是视频（类型：' + raw.kind + '）' };
    const pr = probe(raw.path);
    if (pr.error) return { ok: false, error: pr.error };
    const info = pr.codec + ' ' + pr.w + 'x' + pr.h;
    if (pr.codec === 'h264' && pr.pix === 'yuv420p') {
      return { ok: true, skipped: true, name: raw.name, codec: pr.codec, note: '这个视频已经是 H.264，浏览器都能播，不用转码，继续用原文件。' };
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-'));
    const base = String(raw.name || 'video').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || 'video';
    const newName = base + '_h264.mp4';
    const out = path.join(dir, 'out.mp4');
    await encode(raw.path, out, crf);
    const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
    if (size < 10 * 1024) return { ok: false, error: '转码结果是空的，已放弃' };
    const saved = await deps.fileLibSave(owner, newName, out);
    return {
      ok: true,
      from: { name: raw.name, codec: info },
      new_id: saved && saved.id, new_name: newName, new_size: size,
      where: saved && saved.tier === 'stash' ? '缓存（7 天后自动删除）' : '文件库当前页面',
      note: '已转成 H.264 并存进文件库（原文件没动）。页面里原来引用「' + raw.name + '」的地方，请改成 ' + newName + '（new_id=' + (saved && saved.id) + '），再验收能不能播。',
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  } finally {
    try { if (raw && raw.cleanup) raw.cleanup(); } catch (_) { /* [P0] 故意忽略：aegnt/aegnt-transcode 辅助操作失败不影响主流程 */ }
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch (__e) { /* [P0] 故意忽略：aegnt/aegnt-transcode 辅助操作失败不影响主流程 */ swallow('aegnt-transcode.rmSync', __e); }
  }
}

module.exports = { NAME, TOOL, run, probe };
