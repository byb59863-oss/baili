'use strict';
/**
 * 细节预算 + 近景体检（放大后每个部件都要站得住）
 *
 * 为什么需要：
 *   以前「放大后细节要好」只写在提示词里，而同一份提示词里还有「首帧前 ≤ 2 秒、分段 ≤ 256×192、贴图 ≤ 1024」这类硬数字，
 *   模型按硬数字走，细节被压掉；验收也只拍正 / 侧 / 俯 / 斜四张全景图，放大才出现的毛边、低面数、噪点、闪面根本没人看。
 *
 * 做法（通用机制，不针对某个物体写规则）：
 *   1. 每个部件有一个「档位」tier：hero（主视觉大件）/ major（大件）/ minor（中小件）/ micro（螺栓、铭牌、卡扣这类小件）。
 *      每个档位有一张统一的预算表：圆周段数、倒角段数、贴图最小边长、最大允许的相邻面夹角……
 *   2. 部件作者拿到的是「自己这个部件的预算」，不是一堆互相冲突的全局数字。
 *   3. 浏览器里跑一遍「近景探针」（parallel-build.DETAIL_PROBE_CODE），读回每个部件的真实指标；
 *      本模块按同一张预算表把指标翻译成问题（带部件 id、带可执行的修法），交给现有的「只修这个部件」流程。
 *
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const TIERS = ['hero', 'major', 'minor', 'micro'];

// 预算表。facetDeg：同一曲面上相邻三角面法线夹角的 90 分位上限（度）。越大越允许「看得出棱」。
// 这个数反映的是：把相机推近到刚好填满画面时，轮廓和高光是否还圆滑。
const BUDGET = {
  hero:  { radialSegs: 64, curveSegs: 16, bevelSegs: 3, texMin: 256,  facetDeg: 6,  noise: 0.55, label: '主视觉大件' },   // [P2] 原 96 段 / 1024 贴图：CPU 生成一张要 3.8 秒（实测）
  major: { radialSegs: 48, curveSegs: 12, bevelSegs: 2, texMin: 0,    facetDeg: 9,  noise: 0.6,  label: '大件' },        // [P2] 大件共用材质，不再每件生成 512 贴图
  minor: { radialSegs: 32, curveSegs: 8,  bevelSegs: 2, texMin: 0,    facetDeg: 12, noise: 0.65, label: '中小件' },
  micro: { radialSegs: 24, curveSegs: 6,  bevelSegs: 2, texMin: 0,    facetDeg: 16, noise: 0.7,  label: '小件' },
};

function normalizeTier(t, fallback) {
  const s = String(t || '').toLowerCase().trim();
  if (TIERS.includes(s)) return s;
  // 常见同义写法
  if (/^(main|primary|主|核心|主体)/.test(s)) return 'hero';
  if (/^(large|big|大)/.test(s)) return 'major';
  if (/^(small|medium|中|小)/.test(s)) return 'minor';
  if (/^(tiny|detail|fine|细|微)/.test(s)) return 'micro';
  return fallback || 'major';
}

function budgetFor(part) {
  const tier = normalizeTier(part && part.tier);
  const b = Object.assign({}, BUDGET[tier]);
  // 规划员可以给单个部件写更严的数（只能更严，不能比档位更松）
  const d = part && part.detail && typeof part.detail === 'object' ? part.detail : null;
  if (d) {
    for (const k of ['radialSegs', 'curveSegs', 'bevelSegs', 'texMin']) {
      const v = Number(d[k]);
      if (isFinite(v) && v > b[k]) b[k] = Math.min(v, k === 'texMin' ? 2048 : 512);
    }
  }
  b.tier = tier;
  return b;
}

/** 写给部件作者的预算说明（一段话，替代全局那堆互相冲突的数字）。 */
function describeBudget(part) {
  const b = budgetFor(part);
  const lines = [
    `【本部件细节预算：${b.label}（${b.tier}）——放大到填满画面也要经得起看】`,
    `· 圆形 / 旋转体截面的圆周段数 ≥ ${b.radialSegs}；弯曲面（环、管、圆角）沿曲线段数 ≥ ${b.curveSegs}；`,
    `· 所有外露棱边带倒角，倒角段数 ≥ ${b.bevelSegs}，并调用 K.smoothNormals（曲面）让高光连续；`,
  ];
  if (b.texMin) lines.push(`· 自己生成的贴图边长 ≥ ${b.texMin}，不要自己 new 低分辨率 CanvasTexture；颜色 / 粗糙度 / 凹凸只用多层 fbm（大块 + 中块 + 细纹），不要像素级白噪声；`);
  else lines.push('· 本部件不单独生成贴图：只用 MeshStandardMaterial 的 color / metalness / roughness（颜色取自 C 色板），细节靠几何（倒角、台阶、InstancedMesh 重复件）；不要调用 K.pbr / 写 CanvasTexture（每张要占主线程几秒，整页会卡死）；');
  lines.push('· 重复件（螺栓、铆钉、散热片、齿、字母）用 THREE.InstancedMesh 一次画完，不要几十上百个独立 Mesh；');
  lines.push('· 禁止同位置重叠的面（贴花 / 文字面沿法线抬高 0.002~0.01，否则放大会闪烁）。');
  lines.push('· 这些数字是下限；但整页要在手机上几秒内出图，所以也不要超过下限的 1.5 倍，细节靠倒角和重复件，不靠堆段数。');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 近景体检：把浏览器读回的指标翻译成问题
//
// report（DETAIL_PROBE_CODE 写在 body[data-detail-report]）：
//   { parts: { [partId]: { meshes, tris, minRadial?, facetP90?, flat?, tex:[{w,h,aniso,kind,noise}], zf?, glitter? } },
//     partial?: true }   // 部件太多时只带有嫌疑 / 最大的一批
// partsMeta：规划里的部件 [{id,name,tier,detail}]，用来取预算
// ---------------------------------------------------------------------------
function checkDetailReport(report, partsMeta, opts) {
  const o = opts || {};
  const limit = o.limit || 40;
  const out = [];
  if (!report || typeof report !== 'object' || !report.parts || typeof report.parts !== 'object') return out;
  const meta = new Map((Array.isArray(partsMeta) ? partsMeta : []).map((p) => [p.id, p]));
  for (const id of Object.keys(report.parts)) {
    const m = report.parts[id] || {};
    const part = meta.get(id) || { id, tier: 'major' };
    const b = budgetFor(part);
    const add = (code, msg, fix) => out.push({ partId: id, code, severity: 'error', msg: `[${code}] 部件 ${id} ${msg}`, fix });

    if (!(m.meshes > 0)) continue;   // 空部件由几何检查负责，这里不重复

    // 1) 圆周段数 / 面片感：相邻面夹角 p90 超过预算 = 放大后轮廓一棱一棱的
    if (typeof m.facetP90 === 'number' && m.facetP90 > b.facetDeg && m.tris >= 24) {
      add('D_FACET', `曲面有明显棱面：相邻面夹角 p90 = ${m.facetP90.toFixed(1)}°，预算 ≤ ${b.facetDeg}°（放大后轮廓不圆、高光断成一条条）`,
        `把该部件里的圆形 / 旋转体 / 曲面分段数提到 ≥ ${b.radialSegs}（球 ≥ 192×128，lathe ≥ 128），倒角 bevelSegments ≥ ${b.bevelSegs}，并对曲面调用 K.smoothNormals`);
    }
    if (typeof m.minRadial === 'number' && m.minRadial > 0 && m.minRadial < Math.max(12, b.radialSegs / 2)) {
      add('D_SEGS', `有圆形截面只有 ${m.minRadial} 段（预算 ≥ ${b.radialSegs}）`, `圆周段数提到 ≥ ${b.radialSegs}`);
    }
    // 2) 平直着色的曲面（看起来像糖豆 / 多面体）
    if (m.flat && m.flat > 0.5 && m.tris >= 48) {
      add('D_FLAT', `约 ${Math.round(m.flat * 100)}% 的网格是逐面着色（flatShading 或未平滑法线），放大后是一块块的多面体`,
        '曲面用 K.smoothNormals / 去掉 flatShading；确实是硬边（螺栓六角、折边）的才保留，并给棱加倒角');
    }
    // 3) 贴图：太小 / 没开各向异性 / 噪点
    for (const t of Array.isArray(m.tex) ? m.tex : []) {
      if (!t) continue;
      if (b.texMin && t.kind === 'map' && Math.max(t.w, t.h) > 0 && Math.max(t.w, t.h) < b.texMin) {
        add('D_TEXRES', `颜色贴图只有 ${t.w}×${t.h}，预算边长 ≥ ${b.texMin}（放大后发糊、有马赛克）`, `贴图边长提到 ≥ ${b.texMin}（K.pbr 的 w、h，或自己画的 canvas），文字类 ≥ 1024 宽`);
      }
      if (typeof t.noise === 'number' && t.noise > b.noise) {
        add('D_NOISE', `${t.kind} 贴图像素级噪声过强（高频占比 ${t.noise.toFixed(2)}，预算 ≤ ${b.noise}）：放大后是一粒一粒闪的噪点`,
          '去掉 Math.random / 高频白噪声；用多层 fbm：大块（频率 1~3）+ 中块（6~12）+ 细纹（20~30，幅度 ≤ 0.15）；bumpScale ≤ 0.08');
      }
    }
    // 4) 闪面（共面重叠）
    if (m.zf && m.zf > 0) {
      add('D_ZFIGHT', `有 ${m.zf} 组共面重叠的面，放大或转动时会闪烁（z-fighting）`, '重叠的贴花 / 文字面沿法线抬高 0.002~0.01，或合并成同一个面');
    }
    // 5) 粗糙度太低又叠高频法线 = 高光闪成颗粒
    if (m.glitter) {
      add('D_GLITTER', '金属 / 高光面粗糙度过低（< 0.25）又带高频法线 / 凹凸，放大后高光会闪成颗粒', '粗糙度不低于 0.25，或降低 normalScale / bumpScale（≤ 0.08），高频细节改成多层 fbm');
    }
  }
  // 同一部件的问题合并到前面，错误按严重度（段数 / 面片优先）排序
  const rank = { D_FACET: 0, D_SEGS: 1, D_FLAT: 2, D_NOISE: 3, D_TEXRES: 4, D_ZFIGHT: 5, D_GLITTER: 6 };
  out.sort((a, b) => (rank[a.code] ?? 9) - (rank[b.code] ?? 9));
  return out.slice(0, limit);
}

/** 把检查结果整理成修复提示里的文字（带修法）。 */
function formatIssueForRepair(issue) {
  return issue.fix ? `${issue.msg}；修法：${issue.fix}` : issue.msg;
}

module.exports = { TIERS, BUDGET, normalizeTier, budgetFor, describeBudget, checkDetailReport, formatIssueForRepair };
