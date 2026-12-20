'use strict';
/**
 * three.js 本体（r187）的本地副本：校验 / 安装。
 * 页面内联 three 本体后才是真正的单文件离线（见 three-kit.js 的 inlineThree）。
 * 官方从 r160 起不再发布 build/three.min.js，CDN 上没有 r187 的全局包，所以：
 *  - 本体由我们自己用 esbuild 打成 IIFE 全局包（three + OrbitControls / RoundedBoxGeometry / BufferGeometryUtils / GLTFExporter），
 *    打包步骤见 scripts/build-three-r187.js（需要外网 npm i three@0.187.0 esbuild）；
 *  - 打好的文件放 <项目根>/vendor/three/three.r187.min.js（src 外面），或 `node scripts/vendor-three.js --from <文件>` 安装（会先校验）；
 *  - 不再自动下载（没有可下载的官方单文件）。ensureThree() 只检查本地文件在不在、合不合格。
 * 可选完整性固定：BAILI_THREE_SHA256=<sha256 十六进制>。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const K3 = require('./three-kit');

const WANT_REVISION = K3.THREE_VERSION;           // '187'
const SOURCES = [];                                // 没有官方单文件可下载
const MIN_BYTES = 300000;     // r187 IIFE 包约 800KB；明显偏小多半是错误页
const MAX_BYTES = 6000000;
const REQUIRED_EXPORTS = ['OrbitControls', 'CapsuleGeometry', 'WebGLRenderer', 'GLTFExporter', 'RoundedBoxGeometry', 'mergeGeometries'];

/** 在隔离的 vm 里执行本体，读出 THREE.REVISION 和附加模块（minify 后源码里没有 `REVISION="187"` 字面量，所以必须执行）。 */
function probeThree(text) {
  const sb = { console: { log() {}, warn() {}, error() {} } };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  try {
    vm.runInNewContext(text, sb, { timeout: 15000 });
  } catch (e) {
    return { ok: false, reason: '执行失败：' + String((e && e.message) || e).slice(0, 120) };
  }
  const T = sb.THREE;
  if (!T || typeof T !== 'object' && typeof T !== 'function') return { ok: false, reason: '执行后没有全局 THREE（打包时 --global-name=THREE？）' };
  return { ok: true, revision: String(T.REVISION), missing: REQUIRED_EXPORTS.filter((k) => typeof T[k] !== 'function') };
}

/** 严格校验：REVISION 是 187、体积合理、不是 HTML 错误页、带齐必需导出；设了 BAILI_THREE_SHA256 时还要哈希一致。返回 { ok, reason }。 */
function validateThreeBuffer(buf) {
  if (!Buffer.isBuffer(buf)) return { ok: false, reason: '不是二进制内容' };
  if (buf.length < MIN_BYTES || buf.length > MAX_BYTES) return { ok: false, reason: '体积 ' + buf.length + ' 字节不在合理范围（' + MIN_BYTES + '～' + MAX_BYTES + '）' };
  const text = buf.toString('utf8');
  if (/^\s*</.test(text)) return { ok: false, reason: '内容是 HTML（多半是错误页）' };
  if (!K3.looksLikeThree(text)) return { ok: false, reason: '内容里没有 REVISION，不像 three.js' };
  const pr = probeThree(text);
  if (!pr.ok) return { ok: false, reason: pr.reason };
  if (pr.revision !== WANT_REVISION) return { ok: false, reason: '版本是 r' + pr.revision + '，需要 r' + WANT_REVISION + '（版本锁死 0.' + WANT_REVISION + '.0）' };
  if (pr.missing.length) return { ok: false, reason: '缺少导出：THREE.' + pr.missing.join(' / THREE.') + '（要用 scripts/build-three-r187.js 打的包，不是裸 three.module）' };
  const want = String(process.env.BAILI_THREE_SHA256 || '').trim().toLowerCase();
  if (want) {
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (got !== want) return { ok: false, reason: 'sha256 不一致（期望 ' + want.slice(0, 12) + '…，实际 ' + got.slice(0, 12) + '…）' };
  }
  return { ok: true, reason: '' };
}

function writeAtomic(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

/**
 * 检查本地有没有合格的 three 本体（r187 没有官方单文件可下载，所以不再联网）。
 * 返回 { ok, skipped?, path, errors? }，不抛异常。skipped=true 表示已经就绪。
 */
async function ensureThree(opts) {
  const file = K3.THREE_VENDOR_PATH();
  try {
    const buf = fs.readFileSync(file);
    const v = validateThreeBuffer(buf);
    if (v.ok) return { ok: true, skipped: true, path: file, bytes: buf.length };
    return { ok: false, path: file, errors: [file + '：' + v.reason] };
  } catch (_) {
    return { ok: false, path: file, errors: ['本地没有 ' + file + '（r187 没有官方单文件，请用 scripts/build-three-r187.js 打包后 `node scripts/vendor-three.js --from three.r187.bundle.min.js` 安装）'] };
  }
}

/** 从本地文件安装（给没有外网的服务器用）。返回 { ok, path, bytes?, reason? }。 */
function installFromFile(src, opts) {
  const file = K3.THREE_VENDOR_INSTALL_PATH();
  let buf;
  try { buf = fs.readFileSync(src); } catch (e) { return { ok: false, path: file, reason: '读不到 ' + src + '：' + e.message }; }
  const v = validateThreeBuffer(buf);
  if (!v.ok) return { ok: false, path: file, reason: v.reason };
  writeAtomic(file, buf);
  return { ok: true, path: file, bytes: buf.length };
}

module.exports = { SOURCES, validateThreeBuffer, probeThree, ensureThree, installFromFile };
