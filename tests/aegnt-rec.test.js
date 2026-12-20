// 录屏模块测试：PNG 尺寸解析、开关状态、concat 末帧停留、MP4 / 无损 MKV 编码（假页面，只要 ffmpeg）；端到端录制需要 puppeteer-core + Chrome，没有就跳过
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const REC = require('../aegnt/aegnt-rec');

function fakePng(w, h) {   // 只要头部的宽高正确即可（pngSize 只读 IHDR）
  const b = Buffer.alloc(24);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

test('pngSize：读出 PNG 头里的宽高；不是 PNG 就报错', () => {
  assert.deepEqual(REC.pngSize(fakePng(1280, 800)), { w: 1280, h: 800 });
  assert.throws(() => REC.pngSize(Buffer.from('not a png, definitely not a png!')), /不是 PNG/);
});

test('frameName 按序号补零，保证 concat 列表顺序正确', () => {
  assert.equal(REC.frameName(0), '0000000.png');
  assert.equal(REC.frameName(152), '0000152.png');
  assert.ok(REC.frameName(9) < REC.frameName(10));
});

test('safeLabel 去掉文件名里不能用的字符', () => {
  assert.equal(REC.safeLabel('a/b:c?d'), 'a_b_c_d');
  assert.equal(REC.safeLabel(''), 'recording');
});

test('没有页面 / 没有在录屏时 stop 直接报错', async () => {
  await assert.rejects(REC.stop({}), /没有在录屏/);
  assert.equal(REC.isRecording({}), false);
});

const CHROME = process.env.AEGNT_TEST_CHROME || '';
let puppeteer = null;
try { puppeteer = require('puppeteer-core'); } catch (_) { /* 没装就跳过端到端 */ }
const canE2E = !!(puppeteer && CHROME && fs.existsSync(CHROME) && REC.hasFfmpeg());

test('端到端：录一段会动的页面 → FFV1 无损 MKV，抽出首帧与 PNG 逐像素一致', { skip: !canE2E && '需要 puppeteer-core、AEGNT_TEST_CHROME 和 ffmpeg' }, async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-gpu'], defaultViewport: { width: 640, height: 400, deviceScaleFactor: 1 } });
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body style="margin:0"><div id="b" style="position:absolute;width:80px;height:80px;background:#c45ce6"></div><script>let x=0;setInterval(()=>{x=(x+5)%500;document.getElementById("b").style.left=x+"px"},30);</script></body></html>');
    await REC.start(page, { label: 'test', lossless: true });
    assert.equal(REC.isRecording(page), true);
    await assert.rejects(REC.start(page), /已经在录屏/, '重复开始要拒绝');
    await new Promise((r) => setTimeout(r, 1500));
    const r = await REC.stop(page);
    try {
      assert.equal(REC.isRecording(page), false);
      assert.ok(r.frames > 5, '应当抓到多帧，实际 ' + r.frames);
      assert.ok(fs.statSync(r.path).size > 0);
      assert.match(r.name, /^test-\d{14}\.mp4$/, '主文件默认是 MP4');
      const mkv = r.files.find((f) => f.kind === 'mkv');
      assert.ok(mkv, 'lossless:true 时另有一份无损 MKV');
      assert.match(mkv.name, /^test-\d{14}\.mkv$/);
      // 不丢帧：视频里的帧数必须等于录到的帧数（需要 ffprobe；没有就只跳过这一条）
      try {
        const n = Number(cp.execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', mkv.path]).toString().trim());
        assert.ok(n === r.frames || n === r.frames + 1, '无损 MKV 帧数 = 录到的帧数（末帧为了保留停留时间会多重复 1 帧）：实际 ' + n + ' / ' + r.frames);
      } catch (e) { if (!/ENOENT/.test(String(e.code || e.message))) throw e; }
      // 首帧：解码成 RGB 原始字节，和源 PNG 解码后的字节逐字节相同
      const dec = path.join(r.dir, 'first.png');
      cp.execFileSync(REC.hasFfmpeg() ? 'ffmpeg' : 'false', ['-y', '-v', 'error', '-i', mkv.path, '-frames:v', '1', dec]);
      const rawOf = (p) => cp.execFileSync('ffmpeg', ['-v', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const src = path.join(r.dir, REC.frameName(0));
      assert.ok(rawOf(src).equals(rawOf(dec)), '无损：首帧解码后应与原始 PNG 逐字节一致');
    } finally { REC.discard(r.dir); }
  } finally { await browser.close(); }
});


// ---------- 以下用假页面（EventEmitter 冒充 puppeteer Page / CDP），不需要 Chrome，只要 ffmpeg ----------
const EventEmitter = require('events');
const canFfmpeg = REC.hasFfmpeg();
function solidPng(i, w, h) {   // ffmpeg 生成纯色 PNG 帧（rgb24，保证宽高原样）
  const c = [(i * 70) % 256, 255 - ((i * 50) % 256), 128].map((x) => x.toString(16).padStart(2, '0')).join('');
  return cp.execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x' + c + ':s=' + w + 'x' + h + ',format=rgb24', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']);
}
function fakePage() {
  const cdp = new EventEmitter(); cdp.acks = [];
  cdp.send = async (m, p) => { if (m === 'Page.screencastFrameAck') cdp.acks.push(p.sessionId); };
  cdp.detach = async () => {};
  const page = new EventEmitter(); page.createCDPSession = async () => cdp;
  return { page, cdp };
}
const probe = (f, what) => cp.execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', what, '-of', 'default=nw=1:nk=1', f]).toString().trim();

test('concatList：最后一帧要再写一遍，停留时间才会生效（否则静止收尾的几秒整段消失）', () => {
  const txt = REC.concatList(['a.png', 'b.png', 'c.png'], [10, 10.5, 11], 15);
  const lines = txt.trim().split('\n');
  assert.deepEqual(lines, ["file 'a.png'", 'duration 0.500000', "file 'b.png'", 'duration 0.500000', "file 'c.png'", 'duration 4.000000', "file 'c.png'"]);
  assert.match(REC.concatList(['a.png'], [10], 10), /duration 0\.033333/, '末帧至少停 1/30 秒');
});

test('stamp 用本地时间，14 位数字', () => {
  assert.equal(REC.stamp(new Date(2026, 10, 25, 11, 42, 3)), '20261125114203');
});

test('停止时画面已静止 5 秒：MP4 / MKV 时长都包含静止的尾巴（修正前只有约 1.5 秒）', { skip: !canFfmpeg && '需要 ffmpeg' }, async () => {
  const { page, cdp } = fakePage();
  await REC.start(page, { label: 'tail', lossless: true });
  const t0 = Date.now() / 1000 - 5;
  for (let i = 0; i < 4; i++) cdp.emit('Page.screencastFrame', { data: solidPng(i, 320, 200).toString('base64'), sessionId: i, metadata: { timestamp: t0 + i * 0.5 } });
  await new Promise((r) => setTimeout(r, 100));
  const r = await REC.stop(page);
  try {
    assert.equal(cdp.acks.length, 4, '每一帧写完都要回 ack');
    assert.equal(r.files.length, 2);
    for (const f of r.files) assert.ok(Number(probe(f.path, 'format=duration')) >= 4.9, f.name + ' 时长应 ≥ 4.9s，实际 ' + probe(f.path, 'format=duration'));
    assert.equal(probe(r.files[0].path, 'stream=codec_name'), 'h264');
    assert.equal(probe(r.files[0].path, 'stream=pix_fmt'), 'yuv420p');
    assert.equal(probe(r.files[1].path, 'stream=codec_name'), 'ffv1');
  } finally { REC.discard(r.dir); }
});

test('奇数宽高（641×401）也能出 MP4（补成偶数 642×402），MKV 保持原尺寸；默认不出 MKV', { skip: !canFfmpeg && '需要 ffmpeg' }, async () => {
  const a = fakePage();
  await REC.start(a.page, { label: 'odd', lossless: true });
  const t0 = Date.now() / 1000 - 1;
  for (let i = 0; i < 3; i++) a.cdp.emit('Page.screencastFrame', { data: solidPng(i, 641, 401).toString('base64'), sessionId: i, metadata: { timestamp: t0 + i * 0.2 } });
  const r = await REC.stop(a.page);
  try {
    assert.equal(probe(r.files[0].path, 'stream=width') + 'x' + probe(r.files[0].path, 'stream=height'), '642x402');
    assert.equal(probe(r.files[1].path, 'stream=width') + 'x' + probe(r.files[1].path, 'stream=height'), '641x401');
  } finally { REC.discard(r.dir); }
  const b = fakePage();
  await REC.start(b.page, { label: 'plain' });
  b.cdp.emit('Page.screencastFrame', { data: solidPng(0, 320, 200).toString('base64'), sessionId: 1, metadata: { timestamp: Date.now() / 1000 } });
  const r2 = await REC.stop(b.page);
  try { assert.equal(r2.files.length, 1); assert.equal(r2.files[0].kind, 'mp4'); } finally { REC.discard(r2.dir); }
});

test('没抓到任何帧：stop 报错并清掉临时目录', { skip: !canFfmpeg && '需要 ffmpeg' }, async () => {
  const a = fakePage();
  await REC.start(a.page, { label: 'empty' });
  await assert.rejects(REC.stop(a.page), /没有抓到画面/);
});

test('忘了 stop：到 REC_MAX_SEC 自动停止取帧，之后到的帧丢弃，stop 照常出片并标 capped', { skip: !canFfmpeg && '需要 ffmpeg' }, async () => {
  process.env.REC_MAX_SEC = '1';
  const b = fakePage();
  const sent = []; const origSend = b.cdp.send; b.cdp.send = async (m, p) => { sent.push(m); return origSend(m, p); };
  try {
    const s = await REC.start(b.page, { label: 'cap' });
    assert.equal(s.max_seconds, 1);
    b.cdp.emit('Page.screencastFrame', { data: solidPng(0, 320, 200).toString('base64'), sessionId: 1, metadata: { timestamp: Date.now() / 1000 } });
    await new Promise((r) => setTimeout(r, 1400));
    assert.ok(sent.includes('Page.stopScreencast'), '到点应停止取帧');
    b.cdp.emit('Page.screencastFrame', { data: solidPng(1, 320, 200).toString('base64'), sessionId: 2, metadata: { timestamp: Date.now() / 1000 } });
    const r = await REC.stop(b.page);
    try { assert.equal(r.frames, 1, '到点之后的帧不收'); assert.equal(r.capped, true); assert.ok(fs.statSync(r.path).size > 0); } finally { REC.discard(r.dir); }
  } finally { delete process.env.REC_MAX_SEC; }
});
