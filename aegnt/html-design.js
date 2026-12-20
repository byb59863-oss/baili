'use strict';

/**
 * High-Craft HTML Aesthetic Engine & Prompt Router
 *
 * Upgrades HTML generation from a coarse showcase-vs-game binary into 4 specialized
 * engineering & design tracks:
 * - '3d': Three.js spatial 3D experiences (integrated with three-skills + KIT)
 * - 'game': Playable arcade / board / puzzle / AI opponent games
 * - 'webapp': Dashboards, analytics, K-line finance views, calculators, utilities, CRUD tools
 * - 'showcase': Brand landing pages, portfolios, editorials, galleries, showcases
 *
 * Zero artificial token truncation limits; enforces clean visual hierarchy, contrast,
 * tabular numerals, zero pill bloat, responsive PC + 390px mobile craft, and real JS interactivity.
 */

const R3 = require('./route3d');

const REAL_GAME_RE = /(游戏|对战|贪吃蛇|俄罗斯方块|五子棋|象棋|围棋|军棋|跳棋|扫雷|打砖块|飞机大战|太空射击|跑酷|消消乐|拼图|卡牌|扑克|2048|数独|棋盘|连连看|华容道|小游戏|rpg|arcade|puzzle|shooter|chess|tetris|snake|game)/i;
const WEBAPP_TASK_RE = /(看板|仪表盘|仪表板|dashboard|图表|可视化|行情|K线|计算器|计时器|倒计时|番茄钟|待办|todo|日程|日历|表格|数据表|工具|编辑器|工作台|控制台|监控|analytics|converter|换算|汇率|记账|预算|表单|筛选|排序|管理后台|crm|kanban|记事本|笔记|markdown|对比器|生成器|面板)/i;
const SHOWCASE_TASK_RE = /(官网|落地页|着陆页|展示页|宣传页|作品集|品牌|写真|汉服|美女|画廊|海报|网页制作|个人主页|主页|landing|portfolio|杂志|画册|展览|展馆|商店|商城|茶室|咖啡|建筑|摄影|工作室|studio|gallery|showcase|高级.{0,6}(网页|页面|网站)|(网页|页面|网站).{0,8}(高级|精美|好看|大气|质感))/i;

// 去掉"只是视觉描述"的 3D 字样：CSS 伪 3D（rotate3d / perspective / "3D 感"）、配图提示词（@@IMG:…@@）、"3D 渲染风格"。
// 这些只是网页里的一个装饰元素，不是要建 three.js 模型；模型自己写的 generate_html_page 提示词里很常见。
function stripDecorative3d(s) {
  return String(s || '')
    .replace(/@@IMG:[^@]*@@/g, ' ')
    .replace(/\{\{IMG:[^}]*\}\}/g, ' ')
    .replace(/(rotate|translate|scale|matrix)3d\s*\(?/gi, ' ')
    .replace(/(css\s*)?(perspective|transform-style|preserve-3d)/gi, ' ')
    .replace(/3\s?-?d\s*(感|效果|风格|质感|视觉|渲染风格|渲染|几何体渲染|悬浮|倾斜|翻转|卡片)/gi, ' ')
    .replace(/(伪|类|仿|css\s*做的|用\s*css\s*做的)\s*3\s?-?d/gi, ' ');
}
// 整页是"作品集 / 官网 / 落地页 / 展示页"这类普通网页，且没有明确要 three.js / WebGL / 建模，就不是 3D 任务
const PLAIN_SITE_RE = /作品集|个人网站|个人主页|官网|落地页|landing|portfolio|博客|简历|展示页|着陆页/i;
const REAL_3D_RE = /three(\.?js)?|webgl|建模|3d\s*模型|三维模型|glb|gltf|obj\s*模型/i;

// 「技能：HTML/CSS、JavaScript、Three.js 等」这种只是把 three.js 当作一个技能名/标签列在页面里，不是要建 three.js 场景。
// 先把列表里的陪衬提及去掉，再判断。
function stripListedTech(s) {
  return String(s || '')
    .replace(/[、,，\/／|｜]\s*(three(\.?js)?|webgl)\s*(等|[、,，\/／|｜）)」』\s]|$)/gi, ' ')
    .replace(/(three(\.?js)?|webgl)\s*[、,，\/／|｜]/gi, ' ');
}
// 普通作品集 / 官网：必须有「用 three.js 做…」「3D 场景/模型」「建模」「glb」这类明确动作才算 3D
const EXPLICIT_3D_ACTION_RE = /((用|使用|基于|采用|借助|通过|加入|嵌入|实现|做|制作|搭建|渲染|use|using|with)\s*(一个|个)?\s*(three(\.?js)?|webgl))|((3d|三维|3\s?维)\s*(场景|模型|背景|展示|地球|粒子|立方体|物体))|建模|glb|gltf|obj\s*模型/i;

const WEBAPP_STRONG_RE = /(看板|仪表盘|仪表板|dashboard|行情|K线|计算器|计时器|待办|todo|记账|管理后台|crm|kanban)/i;

function classifyHtmlTask(prompt) {
  const raw = String(prompt || '');
  const s = raw;
  const cleaned = stripListedTech(stripDecorative3d(raw));
  const plainSite = PLAIN_SITE_RE.test(cleaned);
  const real3d = R3.isThreeDTask(cleaned) && !(plainSite && !EXPLICIT_3D_ACTION_RE.test(cleaned));
  if (real3d) return '3d';
  if (REAL_GAME_RE.test(s)) return 'game';
  if (plainSite && !WEBAPP_STRONG_RE.test(s)) return 'showcase';   // 作品集 / 官网里带「表单、筛选」只是页面元素，不是工具型应用
  if (SHOWCASE_TASK_RE.test(s) && !WEBAPP_TASK_RE.test(s)) return 'showcase';
  if (WEBAPP_TASK_RE.test(s)) return 'webapp';
  if (SHOWCASE_TASK_RE.test(s)) return 'showcase';
  // General interactive web requests default to webapp if functional/interactive cues appear, else showcase
  if (/(统计|数据|列表|查询|输入|计算|控制|状态|进度|分析)/.test(s)) return 'webapp';
  return 'showcase';
}

// 以前靠提示词要求模型做的事，改成代码保证：charset、viewport。
function ensureBasics(html) {
  let h = String(html || '');
  if (!/<meta[^>]+charset/i.test(h)) h = h.replace(/<head([^>]*)>/i, '<head$1><meta charset="utf-8">');
  if (!/<meta[^>]+name=["']viewport["']/i.test(h)) h = h.replace(/<head([^>]*)>/i, '<head$1><meta name="viewport" content="width=device-width,initial-scale=1">');
  return h;
}

function isShowcaseTask(prompt) {
  return classifyHtmlTask(prompt) === 'showcase';
}

function buildHtmlSystemPrompt({ track, when, threeSkillsText, has3dImages }) {
  const mode = track || 'showcase';
  if (mode === '3d') {
    let sys = `【当前真实时间：${when}，页面里涉及日期以此为准】
你是顶级图形工程师兼 WebGL/Three.js 技术美术专家。只输出完整单文件 HTML 源码（从 <!DOCTYPE html> 开始，到 </html> 结束），不要 Markdown 围栏、不要解释。
硬性要求：CSS 内联；唯一允许的外部脚本是 three.js r187（全局包，window.THREE，不要 import；这里的标签只是占位，服务器会把本体内联进页面）：先原样使用 <script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>，紧跟一段内联脚本：若 window.THREE 未定义，用 document.write 加载 https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.min.js（版本号不改，不换其他 CDN）；除此之外无外部依赖；必须至少包含一个非空 <script>...</script> 实现完整三维构建与交互；PC 与移动端均可用；UI 中文，不留 TODO/伪代码。
【视觉与模型质感】尽量写出完整、细腻、层次丰富的结构零件、材质细节与自然比例，不要为了省长度简化几何与贴图。`
      + (threeSkillsText ? '\n' + threeSkillsText : '');
    if (has3dImages) {
      sys += '\n【3D 里用真图】要把给定图片贴到 3D 物体（相机屏幕、画框等）上：必须用 new THREE.TextureLoader().setCrossOrigin(\'anonymous\').load(\'{{IMG:文件名}}\', onLoad, undefined, onError)，贴图用 tex.colorSpace = THREE.SRGBColorSpace（旧写法 sRGBEncoding 也兼容）、按图片比例做 cover 裁切；onError 时画一个明显的占位并 console.error。不要留空 src，不要用 fetch 读图，不要把图片 base64 写进代码。';
    }
    return sys;
  }

  // 非 3D：只说输出格式和素材占位符协议（占位符由代码替换，模型必须知道写法）。
  // 审美、响应式、交互完整性不再用提示词要求，改由 ensureBasics + 真实浏览器验收（verifyHtmlFull）用代码检查。
  return `当前时间：${when}。输出一份完整的单文件 HTML（从 <!DOCTYPE html> 到 </html>），不要 Markdown 围栏，不要解释。CSS 和 JS 内联，不引用外部资源。用到给定图片/视频时，原样写 {{IMG:文件名}} / {{VIDEO:文件名}}，系统会替换。`;
}

function visualReviewRubric(track) {
  // 只描述截图里能看到的客观问题，不做审美评分
  return '描述这张真实渲染截图里可见的问题：元素重叠、文字被截断、内容溢出屏幕、大片空白、图片损坏、控件缺失。逐条写出位置；没有就说没有。';
}

function judgeCompareRubric() {
  return [
    '你是严格挑剔的视觉设计师与产品架构师。对比图1 与 图2 哪一张更符合【用户原始需求】，并显著优于另一张：',
    '评估维度：1) 对用户需求的完整度与真实形态还原度；2) 排版层级、间距对齐与视觉平衡；3) 文字可读性、色彩对比度与图像/图表清晰度；4) 有无重叠、截断、溢出、坏图、黑屏或空白区域；5) 细节丰富度与整体高级质感。',
    '要求：忽略微小的抗锯齿差异，只在有实质性视觉/结构提升时才判分高者胜出；两张差不多或各有微小优劣就选 same。',
  ].join('\n');
}

/** 真实浏览器验收开关：默认开启（所有网页，不只 3D），AEGNT_HTML_BROWSER_VERIFY=0 关闭 */
function browserVerifyEnabled() {
  return process.env.AEGNT_HTML_BROWSER_VERIFY !== '0';
}

module.exports = {
  browserVerifyEnabled,
  classifyHtmlTask,
  ensureBasics,
  isShowcaseTask,
  buildHtmlSystemPrompt,
  visualReviewRubric,
  judgeCompareRubric,
  REAL_GAME_RE,
  WEBAPP_TASK_RE,
  SHOWCASE_TASK_RE,
};
