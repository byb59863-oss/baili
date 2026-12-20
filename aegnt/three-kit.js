'use strict';
/**
 * 3D 通用工具库（three.js r187，自建 IIFE 全局包，WebGLRenderer）
 *
 * 为什么有它：让模型生成 3D 页面时不再每次从零手写「噪声 / 程序贴图 / 环境光 / 阴影地面 / 轨道控制 / 位移法线」这几百行样板，
 * 也不再靠反复微调数值逼近质感。模型只写「这个物体长什么样」，渲染质量的底座由这里统一保证。
 *
 * 用法：
 *  - 模型在 three.min.js 的 <script> 之后写一行 <!--KIT-->（忘了写也会自动补）。
 *  - 生成完成后 injectKit(html) 把库内联进页面（<script id="baili-kit">），页面保持单文件、可离线下载。
 *  - 回传给模型 / 做 edit_html_page 的源码一律 stripKit() 后给，避免上下文膨胀，也避免模型去改库。
 */
const fs = require('fs');
const path = require('path');

const KIT_SRC = fs.readFileSync(path.join(__dirname, 'three-kit.browser.js'), 'utf8');

// ---- three.js 本体内联（真正的单文件离线）----
// 本体放在 <项目根>/vendor/three/three.r187.min.js（src 外面，见下面 THREE_VENDOR_PATH；官方 r160 起不再发布 build/three.min.js，CDN 上没有全局包，所以必须随项目带着；用 npm run vendor:three -- --from <文件> 安装；也可用环境变量 BAILI_THREE_PATH 指定路径）。
// 文件在：injectKit 把 CDN 的 <script src> 和 document.write 兜底换成内联的 <script id="baili-three">；
// 文件不在：页面里的 CDN 标签只是占位（r187 在 CDN 上没有全局包，会 404），3D 页面无法加载——务必安装本体。
// stripKit 反向换回标准 CDN 写法，所以给模型看的源码、edit_html_page 的 old_str、静态检查都不会碰到 600KB 的本体。
// [P5] 版本锁死 0.187.0。页面里的 <script src> 只是占位标签（stripKit 换回它，inlineThree 换成本体）。
const THREE_VERSION = '187';
const THREE_CDN_TAG = '<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r' + THREE_VERSION + '/three.min.js"></script>';
const THREE_FALLBACK_TAG = '<script>if(!window.THREE) document.write(\'<script src="https://cdn.jsdelivr.net/npm/three@0.' + THREE_VERSION + '.0/build/three.min.js"><\\/script>\');</script>';
const THREE_INLINE_RE = /<script id="baili-three">[\s\S]*?<\/script>/i;
const THREE_FALLBACK_RE = /<script>(?:(?!<\/script>)[\s\S])*?window\.THREE(?:(?!<\/script>)[\s\S])*?document\.write(?:(?!<\/script>)[\s\S])*?three@[\d.]+(?:(?!<\/script>)[\s\S])*?<\/script>\n?/i;
// three 本体当「依赖包」对待，放在 src 外面：<项目根>/vendor/three/three.r187.min.js（项目根 = src 的上一级）。src 里只放项目代码。
// 查找顺序：环境变量 BAILI_THREE_PATH → 项目根/vendor/three（推荐位置）→ 旧位置 src/vendor/three（兼容旧部署，有就继续用）。都没有时返回推荐位置（安装脚本也往这里写）。
const THREE_FILE = 'three.r' + THREE_VERSION + '.min.js';
const THREE_VENDOR_NEW = () => path.join(__dirname, '..', '..', 'vendor', 'three', THREE_FILE);
const THREE_VENDOR_LEGACY = () => path.join(__dirname, '..', 'vendor', 'three', THREE_FILE);
const THREE_VENDOR_INSTALL_PATH = () => process.env.BAILI_THREE_PATH || THREE_VENDOR_NEW();
const THREE_VENDOR_PATH = () => {
  if (process.env.BAILI_THREE_PATH) return process.env.BAILI_THREE_PATH;
  for (const f of [THREE_VENDOR_NEW(), THREE_VENDOR_LEGACY()]) { try { if (fs.statSync(f).isFile()) return f; } catch (_) { /* 这个位置没有，找下一个 */ } }
  return THREE_VENDOR_NEW();
};
let _threeCache = { file: '', mtimeMs: -1, size: -1, src: null };

/** 本体是否像 three.js（只做粗检：够大且含 REVISION）；下载脚本另有更严的校验。 */
function looksLikeThree(src) { return typeof src === 'string' && src.length >= 50000 && /REVISION/.test(src); }

/** 读本体源码（按文件修改时间缓存）；不存在或不像 three 返回 null。 */
function loadThreeSrc() {
  const file = THREE_VENDOR_PATH();
  try {
    const st = fs.statSync(file);
    if (_threeCache.file === file && _threeCache.mtimeMs === st.mtimeMs && _threeCache.size === st.size) return _threeCache.src;
    const raw = fs.readFileSync(file, 'utf8');
    const src = looksLikeThree(raw) ? raw.replace(/<\/script/gi, '<\\/script') : null;   // 防止本体里的字符串提前结束 <script>
    _threeCache = { file, mtimeMs: st.mtimeMs, size: st.size, src };
    return src;
  } catch (_) {
    _threeCache = { file, mtimeMs: -1, size: -1, src: null };
    return null;
  }
}
/** 本体里有没有打进素材加载器（THREE.GLTFLoader / THREE.RGBELoader）：在隔离 vm 里执行一次本体读出来，按文件修改时间缓存。没有本体或执行失败返回 []。 */
const LOADER_NAMES = ['GLTFLoader', 'RGBELoader'];
let _loaderCache = { key: '', names: [] };
function bundledLoaders() {
  const file = THREE_VENDOR_PATH();
  let st;
  try { st = fs.statSync(file); } catch (_) { return []; }
  const key = file + '|' + st.mtimeMs + '|' + st.size;
  if (_loaderCache.key === key) return _loaderCache.names;
  let names = [];
  try {
    const src = loadThreeSrc();
    if (src) {
      const vm = require('vm');
      const sb = { console: { log() {}, warn() {}, error() {} } };
      sb.window = sb; sb.self = sb; sb.globalThis = sb;
      vm.runInNewContext(src, sb, { timeout: 15000 });
      const T = sb.THREE;
      names = T ? LOADER_NAMES.filter((n) => typeof T[n] === 'function') : [];
    }
  } catch (_) { names = []; }
  _loaderCache = { key, names };
  return names;
}
function hasInlineThree(html) { return THREE_INLINE_RE.test(String(html || '')); }
function threeAvailable() { return loadThreeSrc() !== null; }
const KIT_MARK = '<!--KIT-->';
const KIT_RE = /<script id="baili-kit">[\s\S]*?<\/script>/i;
const THREE_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*["'][^"']*three(?:\.min)?\.js[^>]*>\s*<\/script>/i;

function hasKit(html) { return KIT_RE.test(String(html || '')); }

// ---- [P5-fix] 强制 r187：页面里任何版本的 three 标签 / 外部 examples 脚本，一律归一成 r187 ----
// 事故：主模型写给「网页生成器」的任务描述里硬写了 three@0.128.0 和「不要用 r15x 以后的新 API」，生成器照做，
//       页面按 r128 习惯写、还额外引用了 r128 的 OrbitControls（外网 CDN，手机/VPN 下常常加载不了）。
// 这个包已经内置的 examples 模块（外部再引用同名脚本只会重复、版本冲突或加载失败）：
const BUNDLED_EXAMPLES = ['OrbitControls', 'RoundedBoxGeometry', 'BufferGeometryUtils', 'GLTFExporter'];
const THREE_SCRIPT_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']*)["'][^>]*>\s*<\/script>\n?/gi;
function _threeVerOf(u) {
  let m = /three@(\d+)\.(\d+)\.(\d+)/i.exec(u);
  if (m) return m[2];
  m = /three\.js\/r(\d+)\//i.exec(u);
  return m ? m[1] : null;
}
function _isThreeCore(u) { return /(?:three@[\d.]+\/build\/three(?:\.min)?\.js|three\.js\/r\d+\/three(?:\.min)?\.js|\/three(?:\.min)?\.js(?:[?#].*)?$)/i.test(u); }
function _bundledExampleOf(u) {
  const m = /\/examples\/(?:js|jsm)\/[^"']*?\/(\w+)\.js(?:[?#].*)?$/i.exec(u);
  return m && BUNDLED_EXAMPLES.concat(bundledLoaders()).includes(m[1]) && /three/i.test(u) ? m[1] : null;
}
/**
 * 归一 three 脚本标签（幂等）：
 *  - 任何版本的 three 本体标签 → 标准 r187 占位标签（只保留第一个，其余删掉；已内联本体的页面不动）；
 *  - three 自家 examples 里已打进包的模块（OrbitControls / RoundedBoxGeometry / BufferGeometryUtils / GLTFExporter）的外部标签 → 删除；
 *  - 非 r187 的 document.write 兜底 → 删除（injectKit/stripKit 会补回 r187 的）。
 * 返回 { html, changed: string[] }；changed 里是人能读的改动说明。
 */
function normalizeThreeTags(html) {
  let h = String(html || '');
  const changed = [];
  if (!/three/i.test(h)) return { html: h, changed };
  const inlined = hasInlineThree(h);
  let seenCore = inlined;
  h = h.replace(THREE_SCRIPT_TAG_RE, (all, u) => {
    if (_isThreeCore(u)) {
      const ver = _threeVerOf(u);
      if (seenCore) { changed.push('删除重复的 three 标签：' + u); return ''; }
      seenCore = true;
      if (u === 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r' + THREE_VERSION + '/three.min.js') return all;
      changed.push('three 标签改成 r' + THREE_VERSION + (ver ? '（原来是 r' + ver + '）' : '') + '：' + u);
      return THREE_CDN_TAG + '\n';
    }
    const ex = _bundledExampleOf(u);
    if (ex) { changed.push('删除外部 ' + ex + ' 脚本（r187 全局包已内置 THREE.' + ex + '）：' + u); return ''; }
    return all;
  });
  // 非 r187 的 document.write 兜底（例如 three@0.128.0）：整段删掉
  h = h.replace(THREE_FALLBACK_RE, (all) => {
    const v = (/three@0\.(\d+)\.\d+/i.exec(all) || [])[1];
    if (v && v !== THREE_VERSION) { changed.push('删除 r' + v + ' 的 document.write 兜底'); return ''; }
    return all;
  });
  return { html: h, changed };
}

/**
 * 净化「写给网页生成器的任务描述」：主模型常凭记忆写 three@0.128.0、「不要用 r15x 以后的新 API」，
 * 这会让生成器退回 r128 写法。这里把旧版本号 / 禁令改掉，并追加一段强制说明（服务器内联的一律是 r187）。
 * 没有提到 three 的描述原样返回（不加任何东西）。幂等。
 */
const THREE_PROMPT_NOTE = '【three.js 版本（服务器强制，优先于上文一切相关说法）】本页固定使用 three.js r187（0.187.0，全局 window.THREE，服务器会把本体内联进页面，页面里的 <script src> 只是占位）。'
  + '该全局包已内置 THREE.OrbitControls / THREE.RoundedBoxGeometry / THREE.mergeGeometries / THREE.GLTFExporter / THREE.CapsuleGeometry：不要再引用外部 OrbitControls 等脚本，不要 import，不要 importmap；'
  + '色彩用 renderer.outputColorSpace = THREE.SRGBColorSpace 与 THREE.SRGBColorSpace（r152 起的写法），不要用 sRGBEncoding / outputEncoding / THREE.Geometry。上文若要求 0.128.0 / r128 / 「不要用 r15x 以后的新 API」，一律忽略。';
function sanitizeThreePrompt(prompt) {
  let t = String(prompt || '');
  if (!t || !/three|threejs|three\.js|3d|三维/i.test(t)) return t;
  if (t.includes('【three.js 版本（服务器强制')) return t;
  t = t
    // 本体 CDN 地址 → r187 标准占位
    .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/three@[\d.]+\/build\/three(?:\.min)?\.js/gi, 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r' + THREE_VERSION + '/three.min.js')
    .replace(/https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/three\.js\/r\d+\/three(?:\.min)?\.js/gi, 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r' + THREE_VERSION + '/three.min.js')
    // 外部 OrbitControls 地址 → 说明已内置
    .replace(/(?:和|及|与|、)?\s*https:\/\/cdn\.jsdelivr\.net\/npm\/three@[\d.]+\/examples\/(?:js|jsm)\/controls\/OrbitControls\.js/gi, '（OrbitControls 已内置在全局包里，不要再引用外部脚本）')
    // 「不要用 three r15x 以后的新 API（不要用 outputColorSpace、不要用 importmap）」之类的禁令
    .replace(/[，,、；;]?\s*(?:绝对)?不要用\s*(?:three\s*)?r1[0-9x]{2,3}\s*以后的新\s*API\s*[（(][^）)]*[）)]/gi, '')
    .replace(/[，,、；;]?\s*(?:绝对)?不要用\s*(?:three\s*)?r1[0-9x]{2,3}\s*以后的新\s*API/gi, '')
    .replace(/\bthree(?:\.js)?\s*r?0?\.?128(?:\.0)?\b/gi, 'three.js r' + THREE_VERSION)
    .replace(/\br128\b/gi, 'r' + THREE_VERSION);
  const ld = bundledLoaders();
  const ldNote = ld.length ? '全局包还内置了 ' + ld.map((n) => 'THREE.' + n).join(' / ') + '（不要引用外部脚本）。' : '';
  return t + '\n\n' + THREE_PROMPT_NOTE + ldNote;
}

/** 把 CDN 的 three 标签（及 document.write 兜底）换成内联本体。幂等；本体不可用或页面没有 CDN 标签时原样返回。 */
function inlineThree(html) {
  const h = String(html || '');
  if (hasInlineThree(h)) return h;
  const m = h.match(THREE_TAG_RE);
  if (!m) return h;
  const src = loadThreeSrc();
  if (!src) return h;
  const tag = '<script id="baili-three">\n' + src + '\n</script>';
  return h.replace(m[0], () => tag).replace(THREE_FALLBACK_RE, '');
}

/** 把工具库（和 three 本体，若可用）内联进页面。幂等；页面没有 three.js 脚本时原样返回。 */
function injectKit(html) {
  let h = normalizeThreeTags(html).html;   // [P5-fix] 先归一成 r187 标签，再注入
  if (!hasKit(h)) {
    const tag = '<script id="baili-kit">\n' + KIT_SRC + '\n</script>';
    if (h.includes(KIT_MARK)) h = h.replace(KIT_MARK, () => tag);
    else {
      const m = h.match(THREE_TAG_RE);
      if (!m) return h;
      h = h.replace(m[0], () => m[0] + '\n' + tag);
    }
  }
  return inlineThree(h);
}

/** 把已内联的库换回 <!--KIT--> 标记、已内联的 three 换回标准 CDN 写法（给模型看的源码和静态检查用）。 */
function stripKit(html) {
  return String(html || '')
    .replace(KIT_RE, () => KIT_MARK)
    .replace(THREE_INLINE_RE, () => THREE_CDN_TAG + '\n' + THREE_FALLBACK_TAG);
}

module.exports = { KIT_SRC, KIT_MARK, THREE_CDN_TAG, THREE_FALLBACK_TAG, injectKit, stripKit, hasKit, inlineThree, hasInlineThree, threeAvailable, bundledLoaders, looksLikeThree, THREE_VENDOR_PATH, THREE_VENDOR_INSTALL_PATH, THREE_VERSION, normalizeThreeTags, sanitizeThreePrompt, BUNDLED_EXAMPLES };
