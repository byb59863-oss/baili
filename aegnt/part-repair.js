'use strict';
/**
 * P1-3 / P2-2：只修有问题的部件，不整页重写。
 *
 *   问题（浏览器报错 / 确定性几何检查 / 看图评审）→ 定位到部件 id → 让模型「在原代码基础上改」
 *   （LL3M 的做法：更新已有脚本，而不是整份重写）→ 语法检查 → part-patch 只替换这一个部件。
 *
 * 模型调用由调用方通过 ask(messages) 注入，本模块不依赖具体服务商，便于测试。
 */

const PB = require('./parallel-build');
const PP = require('./part-patch');
const DB = require('./detail-budget');

/**
 * 从问题文字里找出涉及哪些部件。识别四种写法：
 *   [part cab] ...           部件包装器写的控制台报错
 *   [E_xxx] 部件 cab ...     确定性几何检查
 *   cab：驾驶室挡风玻璃竖直   看图评审要求的「部件id：问题」
 *   提到部件中文名（≥2 个字）  评审没按格式写时的兜底
 * @param {string[]|object[]} issues - 字符串，或 { partId, msg }
 * @param {{id:string,name:string}[]} parts
 * @returns {Map<string,string[]>} partId → 该部件的问题列表（保持出现顺序）
 */
function partsFromIssues(issues, parts) {
  const list = Array.isArray(parts) ? parts : [];
  const ids = new Set(list.map((p) => p.id));
  const out = new Map();
  const add = (id, msg) => { if (!ids.has(id)) return; if (!out.has(id)) out.set(id, []); if (!out.get(id).includes(msg)) out.get(id).push(msg); };
  for (const it of Array.isArray(issues) ? issues : []) {
    const msg = String(it && typeof it === 'object' ? it.msg : it || '').trim();
    if (!msg) continue;
    if (it && typeof it === 'object' && it.partId) { add(it.partId, msg); continue; }
    let hit = false;
    let m;
    const reErr = /\[part ([a-z0-9_]+)\]/g;
    while ((m = reErr.exec(msg))) { add(m[1], msg); hit = true; }
    const reGeo = /部件 ([a-z0-9_]+)/g;
    while ((m = reGeo.exec(msg))) { add(m[1], msg); hit = true; }
    const reLead = /(?:^|[\s\]：:；;，,])([a-z0-9_]{2,}) ?[：:]/g;
    while ((m = reLead.exec(msg))) { add(m[1], msg); hit = true; }
    if (!hit) {
      for (const p of list) {
        const nm = String(p.name || '');
        if (nm.length >= 2 && msg.includes(nm)) { add(p.id, msg); hit = true; }
      }
    }
  }
  return out;
}

/** 给模型的修复提示：原代码 + 问题 + 契约，要求在原代码上改。 */
function buildRepairMessages({ part, oldCode, issues, planText, taskPrompt, partSys, refBlock }) {
  const user = [
    '整页任务：' + String(taskPrompt || ''),
    '',
    String(planText || ''),
    refBlock ? '\n' + String(refBlock).slice(0, 4000) : '',
    '',
    '你负责修复的部件：[' + part.id + '] ' + part.name,
    '这是它当前的代码（只有下面列出的问题需要改，其余保持不变，不要从头重写）：',
    '```js',
    String(oldCode || ''),
    '```',
    '需要修复的问题：',
    ...issues.map((x) => '- ' + x),
    '\n' + DB.describeBudget(part),   // 修的时候也按同一张细节预算（放大后细节要站得住），不要为了修一处把别处的细节降下来
    '\n只输出修正后的完整函数表达式 function(THREE, scene, K, D, C, M) { ... }，不要解释、不要 Markdown。',
  ].filter((x) => x !== '').join('\n');
  return [{ role: 'system', content: partSys }, { role: 'user', content: user }];
}

/**
 * 修复一批部件。
 * @param {object} o
 * @param {string} o.html - 当前整页（已拼装，部件带头尾标记）
 * @param {{id:string,name:string,brief?:string}[]} o.parts - 规划里的部件清单
 * @param {(string|object)[]} o.issues - 验收问题
 * @param {(messages:object[]) => Promise<string>} o.ask - 调模型，返回文本
 * @param {string} o.planText - PB.describePlan 的输出
 * @param {string} o.partSys - 部件作者的系统提示
 * @param {string} [o.taskPrompt]
 * @param {string} [o.refBlock]
 * @param {number} [o.maxParts=3] - 一次最多修几个部件
 * @param {number} [o.concurrency=3]
 * @param {(t:string)=>void} [o.log]
 * @returns {Promise<{ html: string, patched: string[], failed: {id:string,error:string}[], targets: string[] } | null>}
 *   没有任何问题能定位到部件时返回 null（调用方回退到别的修复手段）
 */
/** 非阻断的几何提示（[几何提示] / [W_BOUNDS] / [W_OVERLAP]）：包围盒上限是规划时随手估的，不是错误，不拿它当修复目标
 *  （实测一个「页面没渲染」的失败被连续 4 轮拿去改 lid / lug / dial 的尺寸，改了也不会通过，每轮白耗 1 分钟）。 */
const isHint = (m) => /^\s*\[几何提示\]/.test(String(m || '')) || /\[W_[A-Z_]+\]/.test(String(m || ''));

/** 问题里点名了某个 three.js 标识符（如「没有 RoomEnvironment / GLTFLoader」）但没写部件 id：在各部件代码里找谁用了它。 */
function locateByIdentifiers(html, parts, issues, byPart) {
  const located = new Set(); for (const arr of byPart.values()) for (const m of arr) located.add(m);
  for (const it of Array.isArray(issues) ? issues : []) {
    const msg = String(it && typeof it === 'object' ? it.msg : it || '').trim();
    if (!msg || located.has(msg)) continue;
    const names = [...new Set((msg.match(/\b(?:THREE\.)?[A-Z][A-Za-z0-9]*(?:Geometry|Material|Helper|Loader|Controls|Pass|Environment|Composer)\b/g) || []).map((x) => x.replace(/^THREE\./, '')))];
    if (!names.length) continue;
    for (const p of parts || []) {
      const code = PP.extractPartCode(html, p.id).code;
      if (code && names.some((n) => code.includes(n))) { if (!byPart.has(p.id)) byPart.set(p.id, []); if (!byPart.get(p.id).includes(msg)) byPart.get(p.id).push(msg); }
    }
  }
}

async function repairParts(o) {
  const log = o.log || (() => {});
  const real = (Array.isArray(o.issues) ? o.issues : []).filter((it) => !isHint(it && typeof it === 'object' ? it.msg : it));
  const byPart = partsFromIssues(real, o.parts);
  locateByIdentifiers(String(o.html || ''), o.parts, real, byPart);
  if (!byPart.size) return null;
  const partOf = (id) => o.parts.find((p) => p.id === id);
  // 部件很多时一次修不完：主视觉大件优先（hero → major → minor → micro），同档位里问题多的优先；没轮到的记在 deferred 里，如实告诉调用方
  const rank = { hero: 0, major: 1, minor: 2, micro: 3 };
  const ordered = [...byPart.keys()].sort((a, b) => { const pa = partOf(a) || {}, pb2 = partOf(b) || {}; return ((rank[pa.tier] == null ? 1 : rank[pa.tier]) - (rank[pb2.tier] == null ? 1 : rank[pb2.tier])) || (byPart.get(b).length - byPart.get(a).length); });
  const targets = ordered.slice(0, o.maxParts || 3);
  const deferred = ordered.slice(targets.length);
  let html = String(o.html || '');
  const results = await PB.runPool(targets, o.concurrency || 3, async (id) => {
    const part = partOf(id);
    const old = PP.extractPartCode(html, id);
    if (!old.found) throw new Error('页面里找不到部件 ' + id + ' 的代码块（可能不是并行建模生成的页面）');
    const msgs = buildRepairMessages({ part, oldCode: old.code, issues: byPart.get(id), planText: typeof o.planTextFor === 'function' ? o.planTextFor(part) : o.planText, taskPrompt: o.taskPrompt, partSys: o.partSys, refBlock: o.refBlock });
    const text = await o.ask(msgs);
    const ex = PB.extractPartCode(text);
    if (!ex.ok) throw new Error(ex.error);
    const c = PB.compileCheck(ex.code);
    if (!c.ok) throw new Error('语法错误：' + c.error);
    const rc = PB.referenceCheck(ex.code);
    if (!rc.ok) throw new Error('运行时错误：' + rc.error);
    return ex.code;
  });
  const patched = [], failed = [];
  results.forEach((r, i) => {
    const id = targets[i];
    if (!r.ok) { failed.push({ id, error: r.error }); return; }
    const p = PP.patchPart(html, id, r.value);   // 逐个应用：每次都基于上一次的结果，互不覆盖
    if (!p.ok) { failed.push({ id, error: p.error }); return; }
    html = p.html; patched.push(id);
  });
  log('部件修复：已改 ' + (patched.length > 12 ? patched.slice(0, 12).join('、') + '…等 ' + patched.length + ' 个' : (patched.join('、') || '无')) + (deferred.length ? '；还有 ' + deferred.length + ' 个部件留到下一轮' : '') + (failed.length ? '；失败 ' + failed.map((f) => f.id + '（' + String(f.error).slice(0, 40) + '）').join('、') : ''));
  return { html, patched, failed, targets, deferred };
}

module.exports = { partsFromIssues, buildRepairMessages, repairParts, isHint, locateByIdentifiers };
