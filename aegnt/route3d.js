'use strict';
/**
 * 3D 请求路由：整个项目只在这里判断「这是不是 3D 请求」「要不要强制走 build_3d_model」。
 * 之前同一份关键词表复制在 shape-spec.js / model3d.js / aegnt-agent.js 三处，而且含「渲染」「车」「果」「石」这类单字或泛词，
 * 「优化 React 渲染效果」会被强制走 3D 规格并隐藏网页工具。现在的规则（两层，不靠物体名单）：
 *
 *   1) isThreeDTask（是 3D 请求）：用户原话里出现明确的 3D 词——3D / 三维 / 建模 / three(.js) / webgl / 三渲二 / 立体模型。
 *      「建模」前面带数据 / 金融 / 量化 等限定词时不算（数据建模、量化建模不是 3D）。
 *   2) isModelTask（强制走规格、隐藏 generate_html_page）：是 3D 请求，并且
 *      - 不是游戏 / 网页 / 动画 / 场景 / 交互 / 看板这类需要整页代码的请求；
 *      - 不是维护类动作（优化 / 修复 / 调试 / 重构 / 迁移 / 升级…），那些要改现有代码，不是新做一个物体。
 *      物体是什么（土豆、香蕉、长颈鹿…）不参与判断：不在名单里的物体同样走得到。
 *
 * 纯逻辑模块，不依赖浏览器和模型。
 */

// 明确的 3D 词。ASCII 词用字母边界，避免 threesome / 3Dprinter 这类误伤；「建模」排除常见的非 3D 限定词。
const STRONG_3D = new RegExp([
  '(?<![a-z0-9])3\\s?-?d(?![a-z])',                                   // 3D / 3d / 3-D
  '三维', '3维', '三渲二', '立体模型',
  '(?<!数据|数据库|业务|领域|金融|财务|需求|统计|风险|量化|数学|预测|机器学习|算法)建模',
  '(?<![a-z])three\\s?\\.?\\s?js(?![a-z])',                           // three.js / threejs / three js
  '(?<![a-z])three(?![a-z\\s])',                                      // 「使用three做…」；Three Kingdoms 这种后面跟空格的不算
  '(?<![a-z])webgl(?![a-z])',
].join('|'), 'i');

// 需要整页代码的请求：保留 generate_html_page 等网页工具
const PAGE_LIKE = /游戏|game|网页|页面|动画|场景|交互|仪表|图表|看板|dashboard|落地页|官网|小程序|app\b/i;

// 维护类动作：改现有代码，不是新建一个物体
const MAINTENANCE = /优化|修复|修改|调试|排查|重构|迁移|升级|部署|审查|review|fix|debug|refactor|optimi[sz]e|upgrade|migrate|性能|卡顿|报错/i;

function isThreeDTask(text) {
  return STRONG_3D.test(String(text || ''));
}

function isModelTask(text) {
  const t = String(text || '');
  if (process.env.BAILI_3D_FORCE_SPEC === '0') return false;   // 总开关：关掉强制（build_3d_model 仍然提供，只是不再隐藏手写网页工具）
  if (!isThreeDTask(t)) return false;
  if (PAGE_LIKE.test(t)) return false;
  if (MAINTENANCE.test(t)) return false;
  return true;
}

// 要导出 glb / 要在 Blender、Unity 等软件里导入：这类请求才需要结构化规格（build_3d_model 能导出 glb）。
// 其余「新做一个物体」直接让模型写 three.js 单文件页面（浏览器渲染 + 视觉验收），省掉整套 JSON 规格的反复重写。
const GLB_RE = /\bglb\b|\bgltf\b|导出.{0,8}(成|为|到)?.{0,4}(3d|三维|模型)文件|3d\s*模型文件|模型文件|可导入|导入.{0,10}(blender|unity|unreal|建模软件|3d\s*查看器)/i;

function wantsGlb(text) { return GLB_RE.test(String(text || '')); }

// 这条请求要不要走 JSON 规格（build_3d_model）。默认 false：直接写 three.js。
// BAILI_3D_FORCE_SPEC=1 恢复旧行为（新建物体一律走规格）。
function isSpecRoute(text) {
  const t = String(text || '');
  if (process.env.BAILI_3D_FORCE_SPEC === '1') return isModelTask(t);
  return isModelTask(t) && wantsGlb(t);
}

/** 给评测与日志用：说明为什么这样路由。 */
function explain(text) {
  const t = String(text || '');
  const strong = isThreeDTask(t);
  const m = strong ? t.match(STRONG_3D) : null;
  let reason = strong ? '命中 3D 词：' + (m && m[0]) : '没有明确的 3D 词';
  let force = false;
  if (strong) {
    if (process.env.BAILI_3D_FORCE_SPEC === '0') reason += '；BAILI_3D_FORCE_SPEC=0，不强制';
    else if (PAGE_LIKE.test(t)) reason += '；含网页/游戏/场景类词，保留网页工具';
    else if (MAINTENANCE.test(t)) reason += '；含维护类动作，保留网页工具';
    else if (process.env.BAILI_3D_FORCE_SPEC !== '1' && !wantsGlb(t)) { reason += '；未要求 glb，直接写 three.js'; }
    else { force = true; reason += '；要求导出 glb，走规格'; }
  }
  return { is3d: strong, force, reason };
}

module.exports = { isThreeDTask, isModelTask, wantsGlb, isSpecRoute, explain, STRONG_3D, PAGE_LIKE, MAINTENANCE };
