// 聊天配图 / 画图 / 图片落盘的辅助函数（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const aegntLive = require('../aegnt/aegnt-live');
const wenjian = require('../files/wenjian');
const { DATA_DIR, migrateDirFiles } = require('../core/datadir');
const { loadUserDataSync } = require('../core/db-helpers');

const WEB_IMG_DIR = path.join(DATA_DIR, 'web-images');

const WEB_IMG_INDEX_FILE = path.join(WEB_IMG_DIR, '_index.json');

const WEB_IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

// 看图片宽高判断比例（横/竖/方），旧图没有描述时用来生成占位符
function imgRatioOf(buf, ext) {
  try {
    let w = 0, h = 0;
    if (ext === 'png' && buf.length > 24) { w = buf.readUInt32BE(16); h = buf.readUInt32BE(20); }
    else if (ext === 'jpg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xFF) { i++; continue; }
        const mk = buf[i + 1];
        if (mk >= 0xC0 && mk <= 0xCF && mk !== 0xC4 && mk !== 0xC8 && mk !== 0xCC) { h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
    if (w && h) { const r = w / h; return r > 1.3 ? '横' : (r < 0.77 ? '竖' : '方'); }
  } catch (_) { /* [P0] 故意忽略：图片目录创建失败后续操作会报错 */ }
  return '方';
}

const DATA_IMG_RE = /data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+\/=]{2000,}/g;

function parseWanxPh(raw) {
  const e = /^\s*改\s*[|｜]\s*([\s\S]+?)\s*=>\s*([\s\S]+)$/.exec(String(raw));
  if (e) return { edit: true, src: e[1].trim(), instr: e[2].trim(), ratio: '方', desc: String(raw).trim() };
  const m = String(raw).match(/^\s*([横竖方])\s*[|｜]\s*([\s\S]+)$/);
  return m ? { ratio: m[1], desc: m[2].trim() } : { ratio: '方', desc: String(raw).trim() };
}

// 用户要「把网页里的图发给我」：从最近一次带配图的网页文件里，把真实图片原样取出来作为图片附件返回（不重画、不调模型）。
// 以前模型看到的网页只剩 @@IMG:…@@ 占位符（见 stripEmbeddedImages），真实文件路径它看不到、系统提示也禁止它写路径，又没有「发已有图片」的工具，只能重画。
const WEBIMG_SEND_RE = /(图|图片|照片|配图|素材)[^，。！？\n]{0,12}(发给我|发我|发一下|发出来|单独发|导出|提取|取出|拿出来|下载|发送|给我)|(发给我|发我|导出|提取|取出|拿出来|下载|发送)[^，。！？\n]{0,12}(图|图片|照片|配图|素材)/;

const WEBIMG_NOT_RE = /(画|重画|重新|生成|修改|改成|换成|优化|做成|制作|做一个|修复|放大)/;

function webImagesFromHistory(msgs) {
  for (const m of [...msgs].reverse()) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.files) || !m.files.length) continue;
    const found = [];
    for (const f of m.files) {
      const c = String((f && f.content) || '');
      (c.match(/\/web-images\/[a-f0-9]{24}\.(?:png|jpg|webp|gif)/g) || []).forEach((u) => { if (!found.includes(u)) found.push(u); });
      (c.match(/data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+\/=]{2000,}/g) || []).forEach((u) => { if (!found.includes(u)) found.push(u); });
    }
    if (found.length) return found;   // 只取最近一次带配图的回复
  }
  return [];
}

function webImageToDataUrl(u) {
  if (/^data:image\//.test(u)) return u;
  const n = u.slice('/web-images/'.length);
  const ext = n.split('.').pop();
  try { return 'data:' + WEB_IMG_MIME[ext] + ';base64,' + fs.readFileSync(path.join(WEB_IMG_DIR, n)).toString('base64'); } catch (_) { return ''; }
}

// Agent / 聊天的 send_images 工具：把服务器上已有的网页配图读出来（支持 /web-images/xxx.png 或带域名的完整地址），返回 data URL；找不到返回空串
function webImageData(ref) {
  const m = /\/web-images\/([a-f0-9]{24}\.(?:png|jpg|webp|gif))/.exec(String(ref || ''));
  return m ? webImageToDataUrl('/web-images/' + m[1]) : '';
}

// 万相本身没有记忆、也看不懂对话，只会照一段提示词画。所以这里先让聊天模型看完整对话，再决定：
//   ask  = 用户只发了图没说要干嘛 → 问他想怎么处理，不画
//   draw = 要画/要改 → 聊天模型写好提示词，并决定用哪张图当参考（刚上传的 / 上一张画出来的 / 不用）
//   chat = 在追问或闲聊（比如"你画的什么东西"）→ 按上一次真实用的提示词回答，不再重新画
// 服务器给每个账号记住：最近上传的图、上一张生成的图、上一次的提示词（内存里，6 小时过期，重启清空）。
// [P1] 内存管理：LRU淘汰防止内存泄漏 — 使用 LRUMap 替代手动 TTL 遍历删除
const LRUMap = require('../core/lru-map');
const imgMem = new LRUMap({ maxSize: 500, ttlMs: 6 * 3600 * 1000 }); // owner -> { upload: [dataUrl], result: dataUrl, prompt, t }；最多500用户，6小时TTL

const IMG_MEM_TTL = 6 * 3600 * 1000;

function imgMemGet(owner) {
  if (!owner) return { upload: [], result: '', prompt: '', t: 0 };
  const now = Date.now();
  // [P1] 性能优化：LRUMap 已内置 TTL 惰性淘汰，无需手动遍历清理
  let m = imgMem.get(owner);
  if (!m) { m = { upload: [], result: '', prompt: '', t: now }; imgMem.set(owner, m); } // [P1] 内存管理：LRUMap自动处理容量上限
  m.t = now;
  return m;
}

const IMG_DIRECTOR_SYS = `你是"绘图导演"。画图模型没有记忆，只会照一段提示词作画，由你理解用户、写提示词。只输出一个 JSON，不要任何别的文字：
{"action":"ask"|"draw"|"chat","reply":"对用户说的话","prompt":"单张提示词","prompts":["用户明确要求多张时每张图一条提示词"],"ref":"upload"|"result"|"none","quality":"draft"|"normal"|"high","text":true|false,"ratio":"横"|"竖"|"方"}
字段含义：
- action：draw=要生成或修改图片；chat=在追问或闲聊（reply 按【上一次画图提示词】如实回答，不要重画）；ask=意图含糊没法动手（reply 里问清楚，举 2~3 个例子）。
- ref：upload=基于用户上传的图；result=在上一张生成的图上接着改；none=纯文字新画。【状态】里没有的图不能选。
- prompt（draw 时写）：图生图写成编辑指令，先说要保持不变的，再说要改什么；文生图写清主体、场景、风格、光线、构图；严格按用户要求，不加用户没要的元素。
- reply：draw 时是图旁边的一句话，用"已经做好"的口吻说明做了什么；ask/chat 时是完整回答。
- quality：draft=草图/占位，high=高清/商用/要求很细，其余 normal；text=画面里要出现清晰文字时 true；ratio：横=横幅/电脑壁纸，竖=手机壁纸/竖版人像，方=头像/不确定。`;

// 用户没有手动选画图模型、是普通聊天里自动判断时，多一个 other 选项：不是画图相关的事，交还给普通聊天处理
const IMG_DIRECTOR_AUTO_RULE = `
【场景】用户在普通聊天里，没有专门选画图模型，你只判断这条是不是画图/改图需求：是 → draw；明显想处理图片但太含糊 → ask；其余（闲聊、提问、看图识图、评价或追问刚画的图、写代码、要网页/文章）→ action=other，其它字段留空。拿不准就 other。`;

// 普通聊天里要不要先交给"绘图导演"判断：带图一定判断；不带图时，明显是画图话题或在追问刚画的图才判断（省一次模型调用）
const IMG_AUTO_DRAW_RE = /^[\s，,。.!！]*(请|麻烦|帮我|给我|帮忙|能不能|可以|想)?[\s，,]*(画|绘制?|生成|制作|创作)|(画|绘制?|生成|制作|创作|设计).{0,6}(图|图片|照片|插画|壁纸|头像|海报|画像|美女|帅哥|女孩|男孩|少女|人物|角色|风景|场景|动漫|漫画|二次元)|(画|绘制?|生成|制作|创作|设计)(一|个|张|幅|副|只|套)|修复|画质|清晰|高清|超分|放大|修图|P图|水印|抠图|(换|改).{0,3}(背景|衣服|风格|颜色|发型|表情)|(变成|转成|改成).{0,8}(风格|动漫|油画|素描|二次元|漫画)/;

const IMG_AUTO_FOLLOW_RE = /(再|更|调|变|改|换|重新|继续|刚才|上一张|这张|那张|你画|画的|提示词|亮|暗|大一|小一|多一|少一|不对|不是)/;

function imgMemPeek(owner) {
  const m = owner ? imgMem.get(owner) : null;
  return m && Date.now() - m.t < IMG_MEM_TTL ? m : null;
}

// 上一条助手消息带网页/代码文件，或用户话里明说是改网页/文件 → 这是改文件，不是画图（否则"只保留清黛…其他删除"会被当成改图重画）
const WEB_TALK_RE = /html|网页|页面|网站|代码|文件|标签|板块|布局|排版|样式|按钮|css|\bjs\b/i;

function isWebEditTurn(allMessages) {
  const lu = [...allMessages].reverse().find((m) => m.role === 'user');
  const text = String((lu && lu.content) || '');
  if (WEB_TALK_RE.test(text)) return true;
  const la = [...allMessages].reverse().find((m) => m.role === 'assistant');
  const hasWeb = !!(la && Array.isArray(la.files) && la.files.some((f) => /\.(html?|css|js|jsx|vue|svg)$/i.test(String((f && f.name) || ''))));
  return hasWeb && !IMG_AUTO_DRAW_RE.test(text);
}

// 「换成手机 / 电脑画面」「关闭浏览器」这类话里带「画面」，以前被判成画图（调万相生成一张假的手机谷歌图）。
// 现在：话里没有明确的画图意图时，浏览器窗口开着、或话本身就是在控制浏览器窗口 → 一律走聊天工具里的 browser，不进绘图导演
const BROWSER_VIEW_RE = /(浏览器|网页|窗口).{0,12}(手机|电脑|PC|桌面).{0,4}(画面|模式|版|端|尺寸|屏)|(换|切|改|变|转).{0,3}(成|到|为)?.{0,2}(手机|电脑|PC|桌面)(画面|模式|版|端)|(手机|电脑)画面/i;

const BROWSER_CTRL_RE = /(关闭|关掉|关了|退出).{0,4}(浏览器|窗口)|(浏览器|窗口).{0,4}(关闭|关掉|退出)/;

// 用户在把东西「转交给浏览器里的网站」：发给他 / 让他 / 传到 Copilot / 上传到网页……（浏览器窗口开着时，这类话是让 browser 工具去操作，不是让万相画图）
const BROWSER_FORWARD_RE = /(发|传|上传|交|丢|贴|送|转|给).{0,10}(给|到)\s*(他|它|她|copilot|chatgpt|gemini|grok|豆包|微软|浏览器|网页|页面|窗口)|(给|让)\s*(他|它|她|copilot|chatgpt|gemini|grok|豆包|微软\s*ai|微软)(参考|看|做|生成|画)|让(他|它|她|copilot|chatgpt|gemini|grok|豆包|微软ai)/i;

// 点名了要去的网站 / AI（微软AI、Copilot、ChatGPT、Gemini、Grok、豆包、浏览器）
const BROWSER_TARGET_RE = /微软\s*ai|copilot|chatgpt|gemini|grok|豆包|浏览器/i;

// 「转交给浏览器里的网站」意图：句式像「发给他 / 让他做 / 给微软ai参考」，并且【浏览器窗口开着】或【话里点名了要去的网站 / 说了打开浏览器】。
// 没点名、窗口也没开时，「让他」可能指别的东西，不拦（照旧走画图）。
function wantsBrowserForward(text, owner) {
  const t = String(text || '');
  if (!BROWSER_FORWARD_RE.test(t) && !(BROWSER_TARGET_RE.test(t) && /(打开|发给|发到|发这|传|上传|参考|让他|让它|去)/.test(t))) return false;
  return BROWSER_TARGET_RE.test(t) || !!(owner && aegntLive.byOwner(String(owner)));
}

const EXPLICIT_DRAW_RE = /(画|绘制?|生成|制作|创作|设计).{0,6}(图|图片|照片|插画|壁纸|头像|海报|画像)|画一|文生图|生图|绘图/;

function wantsImageFlow(allMessages, owner, voice) {
  // 不再用关键词筛：登录用户的每条消息都交给导演（聊天模型）自己判断是不是画图/修图需求，不是就照常聊天。
  // 只跳过不可能是画图的情况：语音对话（要快）、带文件包/附件的消息。
  const last = [...allMessages].reverse().find((m) => m.role === 'user');
  if (!last || voice) return false;
  const text = String(last.content || '');
  if (!text.trim() && !(last.images && last.images.length)) return false;
  if (/【附件：|【文件包#/.test(text)) return false;
  if (isWebEditTurn(allMessages)) return false;
  if (wantsBrowserForward(text, owner)) return false;   // 浏览器窗口开着，用户说的是「把图 / 要求发给浏览器里的那个网站」：不管有没有带图、有没有「生成」二字，都交给 browser 工具（带图时以前会被导演当成画图请求拦走，反过来问用户「想怎么处理」）
  if (!EXPLICIT_DRAW_RE.test(text)) {
    if (BROWSER_VIEW_RE.test(text) || BROWSER_CTRL_RE.test(text)) return false;
    if (owner && !(last.images && last.images.length) && aegntLive.byOwner(owner)) return false;   // 浏览器窗口开着，这条又没明说要画图：交给聊天里的 browser 工具
  }
  return true;
}

const IMG_PROMPT_RULES = `
补充约束：
- 用户要 N 张不同的图（"4 张图""每个朝代一张""多张"）时，不能画成一张拼图/四宫格/分镜：输出 prompts 数组，每个元素是一张图独立、完整的提示词（最多 6 张）；只要一张时 prompts 留空数组，写 prompt。
- 用户给了统一要求（风格、年龄气质、"严格不要…"）时，完整写进每一张图的提示词；负面要求改写成正面描述（如"皮肤光滑细腻、神情柔和"）。
- 用户要的其实是网页/代码/文章/改文件，而不是图片 → action=other，其它字段留空。`;

// 判断用户是不是在要「网页 / 代码」而不是「一张图」：选了万相也别直接画（例：做一个汉服图鉴网页，4 张图 + 轮播 + 瀑布流…）
function wantsPageBuild(text) {
  const t = String(text || '');
  return /(网页|网站|页面|落地页|单文件\s*html|\bhtml\b|前端|css|javascript|轮播|瀑布流|组件|小程序|app界面|写(个|一个)?(代码|脚本))/i.test(t) && /(做|写|生成|搭|设计|开发|制作|实现|来一个|要一个|改)/.test(t);
}


// 图片数量规则共用在聊天绘图和浏览器图片下载两条链路。
const { requestedImageCount } = require('../core/image-count');

// 同一响应的同一图片可能被模型/附件整理流程重复挂载。按图片字节而不是随机落盘后的 URL 去重。
function dedupeAttachments(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const kind = String(a.kind || 'file');
    if (kind !== 'image') { out.push(a); continue; }
    let key = '';
    const u = String(a.url || '');
    if (/^data:image\//i.test(u)) {
      const m = /^data:image\/[^;]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(u);
      if (m) key = kind + ':sha256:' + crypto.createHash('sha256').update(Buffer.from(m[1].replace(/\s/g, ''), 'base64')).digest('hex');
    }
    if (!key && u) key = kind + ':url:' + u;
    if (!key) { out.push(a); continue; }
    if (seen.has(key)) continue;
    seen.add(key); out.push(a);
  }
  return out;
}

const CHAT_IMG_DIR = path.join(DATA_DIR, 'chat-images');          // 放到项目目录之外，打包/上传源码不会带上用户图片

const CHAT_IMG_KEEP_MS = 30 * 24 * 3600 * 1000;

const CHAT_IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

function saveChatImage(dataUrl) {
  try {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+\/=\s]+)$/.exec(String(dataUrl || ''));
    if (!m) return '';
    const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
    if (!buf.length || buf.length > 15 * 1024 * 1024) return '';
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    fs.mkdirSync(CHAT_IMG_DIR, { recursive: true });
    const id = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(path.join(CHAT_IMG_DIR, id + '.' + ext), buf);
    return '/chat-images/' + id + '.' + ext;
  } catch (e) { console.warn('⚠️ 聊天图片保存失败：', e.message); return ''; }
}

// 登录用户：回复里的 data: 图片换成短链接，并把这次用户发的图也存下来（userImages），前端据此在记录里还原显示
function attachSavedImages(body, out, sess) {
  if (!sess || !out) return out;
  if (Array.isArray(out.atts)) out.atts = dedupeAttachments(out.atts);
  try { wenjian.archiveChatOut(String(sess.sub), out); } catch (_) { /* [P0] 故意忽略：聊天产物存档失败不影响回复 */ }   // 文件库：这次回复生成的图 / 视频 / 网页自动存档（必须在 data: 图片被换成短链接之前）
  try {
    if (Array.isArray(out.atts)) out.atts = out.atts.map((a) => (a && a.kind === 'image' && /^data:image\//.test(String(a.url || '')) ? Object.assign({}, a, { url: saveChatImage(a.url) || a.url }) : a));
    const ms = Array.isArray(body && body.messages) ? body.messages : [];
    const lu = [...ms].reverse().find((m) => m && m.role !== 'assistant');
    const imgs = lu && Array.isArray(lu.images) ? lu.images.slice(0, 6) : [];
    if (imgs.length) { const dataImgs = imgs.filter((u) => /^data:image\//.test(String(u || ''))); if (dataImgs.length) { try { wenjian.archiveUserImages(String(sess.sub), dataImgs); } catch (_) { /* [P0] 故意忽略：用户图片存档失败不影响聊天 */ } } out.userImages = imgs.map((u) => (/^\/chat-images\//.test(String(u || '')) ? u : saveChatImage(u))); }   // 用户发的图也进文件库（缓存）；短链接原样回（刷新后追问不重复存）
  } catch (e) { console.warn('⚠️ 附加聊天图片出错：', e.message); }
  return out;
}


module.exports = {
  WEB_IMG_DIR,
  WEB_IMG_INDEX_FILE,
  WEB_IMG_MIME,
  imgRatioOf,
  DATA_IMG_RE,
  parseWanxPh,
  WEBIMG_SEND_RE,
  WEBIMG_NOT_RE,
  webImagesFromHistory,
  webImageToDataUrl,
  webImageData,
  imgMem,
  IMG_MEM_TTL,
  imgMemGet,
  IMG_DIRECTOR_SYS,
  IMG_DIRECTOR_AUTO_RULE,
  IMG_AUTO_DRAW_RE,
  IMG_AUTO_FOLLOW_RE,
  imgMemPeek,
  WEB_TALK_RE,
  isWebEditTurn,
  BROWSER_VIEW_RE,
  BROWSER_CTRL_RE,
  BROWSER_FORWARD_RE,
  BROWSER_TARGET_RE,
  wantsBrowserForward,
  EXPLICIT_DRAW_RE,
  wantsImageFlow,
  IMG_PROMPT_RULES,
  wantsPageBuild,
  CHAT_IMG_DIR,
  CHAT_IMG_KEEP_MS,
  CHAT_IMG_MIME,
  requestedImageCount,
  dedupeAttachments,
  saveChatImage,
  attachSavedImages,
};
