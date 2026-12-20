'use strict';
/* 后台任务的交付附件：聊天回复里有什么附件，任务结果里就要带什么。
 * 以前只放行 image / video / file / page / html，下载卡片（card）、直链卡片（rfile）、应用卡片（app）等全被丢掉，
 * 结果是 AI 说「安装包在卡片里」，聊天里却什么都没有。 */
const SAFE_URL = /^(?:\/(?!\/)|https?:\/\/|data:image\/(?:png|jpe?g|webp|gif);base64,)/i;
const NEED_URL = new Set(['image', 'video', 'file', 'page', 'html', 'rfile', 'app']);
const NO_URL = new Set(['card', 'vpn_sub', 'perm', 'api']);   // 没有顶层 url 的卡片
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

function cleanAtt(a) {
  if (!a || typeof a !== 'object') return null;
  const kind = String(a.kind || '');
  if (kind === 'cookie_import') {
    const site = str(a.site, 190).trim().toLowerCase();
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(site)) return null;
    return { kind, site, title: str(a.title, 40), subtitle: str(a.subtitle, 120), body: str(a.body, 300) };
  }
  if (kind === 'card') {
    const buttons = (Array.isArray(a.buttons) ? a.buttons : []).slice(0, 6)
      .filter((b) => b && b.label && b.value && !(b.action === 'open' && /^\s*(javascript|data|vbscript|file|blob|about):/i.test(String(b.value))));
    if (!buttons.length) return null;
    return { kind, title: str(a.title, 40), subtitle: str(a.subtitle, 200), body: str(a.body, 300), tip: str(a.tip, 160), client: str(a.client, 80), buttons };
  }
  if (NO_URL.has(kind)) return JSON.stringify(a).length <= 20000 ? Object.assign({}, a) : null;
  if (!NEED_URL.has(kind)) return null;
  const url = String(a.url || '').trim();
  if (!SAFE_URL.test(url) || (/^data:/i.test(url) ? url.length > 2000000 : url.length > 8000)) return null;   // 截断链接等于坏链接：太长就整个不要
  const o = { kind, name: str(a.name || a.filename, 150), url, size: Number(a.size) || 0 };
  for (const k of ['previewUrl', 'zipUrl']) if (typeof a[k] === 'string' && SAFE_URL.test(a[k])) o[k] = a[k];
  if (a.zipSize) o.zipSize = Number(a.zipSize) || 0;
  if (kind === 'rfile') { o.mode = str(a.mode, 10); o.host = str(a.host, 190); }
  return o;
}
const cleanAtts = (list) => (Array.isArray(list) ? list : []).map(cleanAtt).filter(Boolean).slice(0, 20);
const attKey = (a) => a.url || JSON.stringify(a);
/** 对话里实际看得到的交付物（过程截图不算） */
const visibleCount = (n) => cleanAtts(n && n.deliver && n.deliver.atts).filter((a) => !(a.kind === 'image' && /^(screenshot-|douyin-login-|webimg-|markup_)/i.test(a.name || ''))).length
  + ((n && n.files) || []).filter((f) => f && /\.html?$/i.test(String(f.name))).length;
/** 一个附件都没有，回复却说「在附件 / 卡片里」= 编的 */
const claimsMissing = (text, n) => visibleCount(n) === 0 && /附件|卡片/.test(String(text || '')) && !/(没|未|无法|不能)[^。！？\n]{0,12}(附件|卡片)|(附件|卡片)[^。！？\n]{0,8}(没|失败)/.test(String(text || ''));

module.exports = { cleanAtt, cleanAtts, attKey, visibleCount, claimsMissing, SAFE_URL };
