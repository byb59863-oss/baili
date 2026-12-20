'use strict';
/**
 * 录屏（无头浏览器）。
 *
 * 做法：CDP Page.startScreencast 以 PNG 逐帧取回浏览器渲染的原始像素（不经过 JPEG 压缩、不缩放），
 *       帧按浏览器给的时间戳写进临时目录；停止时用 ffmpeg 按时间戳合成。
 *       默认出 H.264 MP4（手机浏览器 / 聊天里能直接播放，crf 14 肉眼无损，几百 KB～几 MB）；
 *       record_start / record_stop 带 lossless:true 时另外再出一份 FFV1 无损 MKV（解码后与原始 PNG 逐像素一致，
 *       但文件很大，而且手机和浏览器都播不了，只适合下载后用专业播放器 / 逐帧分析）。
 *
 * v40.8.15 修正：
 *   1. 最后一帧的停留时间被 concat 丢掉（画面静止收尾时，视频比真实录制短）→ 末帧重复写一次 + 补到停止时刻；
 *   2. 只有无损 MKV，手机播不了、没有缩略图 → 默认再出 MP4；
 *   3. 文件名时间戳是 UTC（和用户看到的时间差 8 小时）→ 用服务器本地时间；
 *   4. 每一帧同步写盘（writeFileSync）会卡住整个服务器事件循环 → 异步写，写完才回 ack（天然限流）；
 *   5. 忘了 record_stop（任务超时 / 出错）会一直录、临时目录无限增长 → 单次录制最长 REC_MAX_SEC（默认 300 秒），到点停止取帧。
 *
 * 约束：只录显式开启（record_start）之后的画面；不设文件大小上限（按产品要求，仅有时长保险）。
 *       需要服务器安装 ffmpeg。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const swallow = require('../core/swallow');   // 允许失败但必须留痕（core/swallow.js）

const sessions = new WeakMap();   // page -> session
const bin = () => process.env.FFMPEG_BIN || 'ffmpeg';
const maxSec = () => Math.max(1, Number(process.env.REC_MAX_SEC) || 300);   // 单次录制最长时长（忘了 record_stop 时的保险）

function hasFfmpeg() {
  try { return cp.spawnSync(bin(), ['-version'], { stdio: 'ignore' }).status === 0; } catch (_) { return false; }
}

// PNG 头：第 16–23 字节是宽、高（大端 32 位）
function pngSize(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 帧');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function frameName(i) { return String(i).padStart(7, '0') + '.png'; }

function safeLabel(s) {
  return String(s || 'recording').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'recording';
}

// 文件名里的时间戳：服务器本地时间（以前用 toISOString 是 UTC，和用户看到的时间差几个小时）
function stamp(d) {
  d = d || new Date();
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
}

/** 开始录屏。page 是 puppeteer Page。opts: { label, lossless } */
async function start(page, opts) {
  opts = opts || {};
  if (!page) throw new Error('没有浏览器页面，无法录屏');
  if (sessions.has(page)) throw new Error('这个页面已经在录屏中（先 record_stop 结束）');
  if (!hasFfmpeg()) throw new Error('服务器没有安装 ffmpeg，无法录屏（安装后即可：apt install -y ffmpeg）');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegnt-rec-'));
  const cdp = await page.createCDPSession();
  const s = { cdp, dir, frames: [], bad: new Set(), writes: new Set(), size: null, t0: Date.now(), done: false, capped: false, label: safeLabel(opts.label), lossless: !!opts.lossless, timer: null };
  const stopCapture = async () => {   // 停止取帧（不删已有的帧）
    s.done = true;
    try { await cdp.send('Page.stopScreencast'); } catch (_) { /* 页面可能已经关了 */ }
  };
  cdp.on('Page.screencastFrame', (f) => {
    // 停止之后到达的帧直接丢弃；帧先落盘再确认：写完才回 ack，磁盘慢时 Chrome 自己会降帧，内存里不会堆原始像素
    let wrote = null;
    if (!s.done) {
      try {
        const buf = Buffer.from(f.data, 'base64');
        if (!s.size) s.size = pngSize(buf);
        const i = s.frames.length;
        s.frames.push(f.metadata && f.metadata.timestamp ? f.metadata.timestamp : Date.now() / 1000);
        wrote = fs.promises.writeFile(path.join(dir, frameName(i)), buf).catch((e) => { s.bad.add(i); swallow('aegnt-rec.frameWrite', e); });   // 单帧写失败就跳过这一帧，但留痕
        s.writes.add(wrote);
        wrote.then(() => s.writes.delete(wrote));
      } catch (e) { swallow('aegnt-rec.frameWrite', e); }
    }
    Promise.resolve(wrote).then(() => cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId })).catch(() => {});
  });
  // 页面关掉时自动收尾（丢弃，不留半截文件）
  const onClose = () => { if (sessions.get(page) === s) { sessions.delete(page); s.done = true; clearTimeout(s.timer); discard(dir); } };
  try { page.once('close', onClose); } catch (_) { /* 不支持的页面对象就不挂 */ }
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  sessions.set(page, s);
  s.timer = setTimeout(() => { if (sessions.get(page) === s && !s.done) { s.capped = true; stopCapture().catch(() => {}); } }, maxSec() * 1000);   // 到点只停止取帧，已录到的照常出片
  if (s.timer.unref) s.timer.unref();
  return { started: true, label: s.label, lossless: s.lossless, max_seconds: maxSec() };
}

function run(args, input) {
  return new Promise((resolve, reject) => {
    const p = cp.spawn(bin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg 退出码 ' + code + '：' + err.trim().slice(-300)))));
    if (input) p.stdin.end(input);
  });
}

/** 生成 concat 列表：每帧持续到下一帧的时间戳为止；最后一帧停留到停止时刻（至少 1/30 秒）。
 *  ffmpeg concat 的坑：最后一个 file 的 duration 会被忽略，必须把它再写一遍才生效（不重复的话，静止收尾的那几秒会整段消失）。 */
function concatList(names, ts, endTs) {
  const n = names.length;
  const lines = [];
  for (let i = 0; i < n; i++) {
    let d;
    if (i + 1 < n) d = Math.max(0.001, ts[i + 1] - ts[i]);
    else { const hold = endTs - ts[i]; d = hold > 1 / 30 && hold < 3600 ? hold : 1 / 30; }
    lines.push("file '" + names[i] + "'", 'duration ' + d.toFixed(6));
  }
  lines.push("file '" + names[n - 1] + "'");
  return lines.join('\n') + '\n';
}

/** 停止录屏并编码。opts: { lossless }（也可以在 start 时指定）。
 *  返回 { path, name, dir, frames, seconds, bytes, width, height, files:[{name,path,bytes,kind}], capped }；
 *  path / name 是主文件（默认 MP4）；files 是要交给用户的全部文件。调用方存完文件后用 discard(dir) 清理。 */
async function stop(page, opts) {
  opts = opts || {};
  const s = sessions.get(page);
  if (!s) throw new Error('这个页面没有在录屏');
  sessions.delete(page);
  clearTimeout(s.timer);
  const endTs = Date.now() / 1000;
  s.done = true;
  try { await s.cdp.send('Page.stopScreencast'); } catch (_) { /* 页面可能已经关了 */ }
  try { await s.cdp.detach(); } catch (_) { /* 同上 */ }
  await Promise.all([...s.writes]);   // 等已经收到的帧全部落盘
  // 去掉写失败的帧，重新按顺序编号（concat 列表按文件名顺序）
  const keep = []; s.frames.forEach((t, i) => { if (!s.bad.has(i)) keep.push(i); });
  const n = keep.length;
  if (!n || !s.size) { discard(s.dir); throw new Error('录屏期间没有抓到画面（页面没有变化，或截帧失败）'); }
  const ts = keep.map((i) => s.frames[i]);
  const names = keep.map((i) => frameName(i));
  fs.writeFileSync(path.join(s.dir, 'list.txt'), concatList(names, ts, s.capped ? ts[n - 1] : endTs));
  const { w, h } = s.size;
  // 尺寸统一成第一帧的尺寸（中途改过视口时，多出来的部分补黑边，不拉伸）
  const fit = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease,pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2:black';
  const base = s.label + '-' + stamp();
  const files = [];
  // ① MP4（默认）：H.264 yuv420p，要求宽高是偶数（奇数会直接编码失败）→ 向上补到偶数；固定 30fps，进度条 / 拖动 / 手机播放都正常
  const mp4 = path.join(s.dir, base + '.mp4');
  const vfMp4 = fit + ',pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0:black,fps=30,scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p';
  await run(['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(s.dir, 'list.txt'), '-vf', vfMp4,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', mp4]);
  files.push({ name: base + '.mp4', path: mp4, bytes: fs.statSync(mp4).size, kind: 'mp4' });
  // ② 无损 MKV（只在要求 lossless 时才出）：不做 fps 重采样，每一张源帧原样保留
  if (opts.lossless || s.lossless) {
    const mkv = path.join(s.dir, base + '.mkv');
    await run(['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(s.dir, 'list.txt'), '-vf', fit + ',format=bgr0',
      '-vsync', 'passthrough', '-c:v', 'ffv1', '-level', '3', '-coder', '1', '-context', '1', mkv]);   // passthrough：每张源帧原样写入、时间戳不改（vfr/cfr 会合并或丢掉间隔很近的帧）
    files.push({ name: base + '.mkv', path: mkv, bytes: fs.statSync(mkv).size, kind: 'mkv' });
  }
  const seconds = Math.max(1 / 30, (s.capped ? ts[n - 1] : endTs) - ts[0]) + (s.capped ? 1 / 30 : 0);
  return { path: files[0].path, name: files[0].name, dir: s.dir, frames: n, seconds, bytes: files[0].bytes, width: w, height: h, files, capped: s.capped };
}

function discard(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { swallow('aegnt-rec.discard', e); }   // 清理失败不影响结果，但留痕
}

function isRecording(page) { return sessions.has(page); }

module.exports = { start, stop, discard, isRecording, pngSize, frameName, safeLabel, hasFfmpeg, concatList, stamp };
