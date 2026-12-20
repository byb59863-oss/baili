#!/usr/bin/env node
'use strict';
/**
 * 3D 评测集。两件事：
 *   node scripts/eval-3d.js            离线评测（不调模型、不开浏览器，几百毫秒）：
 *                                      ① 路由：一批说法该不该走 3D / 强制走规格；
 *                                      ② 建模：有机 / 硬表面 / 场景三类的「标准规格」跑 校验 → 编译 → 注入 → 脚本语法与结构检查。
 *                                      每个用例有预期（pass / xfail / route-only）：该过的没过 = 回退，退出码 1；
 *                                      预期失败的过了 = 改进了，提示把 expect 改成 pass。
 *   node scripts/eval-3d.js report     线上指标：读 build_3d_model 每次调用的记录（<DATA_DIR>/metrics/3d-builds.jsonl），
 *                                      汇总成功率 / 平均重试 / token / 耗时，并对比最近 10 次和之前 10 次，出现明显回退就标出来。
 * 离线评测验证「规格 → 页面」这一段是否稳定；「像不像」要靠渲染后的视觉验收，那部分的成功率只能从线上指标里看。
 * 选项：--json 输出 JSON；report 可加 --file <路径> --last <N>。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const R = require('../aegnt/route3d');
const M3 = require('../aegnt/model3d');
const K3 = require('../aegnt/three-kit');
const EV = require('../aegnt/eval3d-metrics');

const CASES_FILE = path.join(__dirname, '..', 'evals', '3d', 'cases.json');
const loadCases = () => JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));

function runRouting(list) {
  return list.map((c) => {
    const got = R.explain(c.prompt);
    const ok = got.is3d === c.is3d && got.force === c.force;
    return { prompt: c.prompt, why: c.why, ok, want: { is3d: c.is3d, force: c.force }, got: { is3d: got.is3d, force: got.force }, reason: got.reason };
  });
}

/** 一个建模用例：校验 → 编译 → 注入 → 检查。返回 { outcome: 'pass'|'fail', stage, issues, ms, bytes }。 */
function runBuild(c) {
  const t0 = Date.now();
  const done = (outcome, stage, issues, extra) => Object.assign({ id: c.id, group: c.group, outcome, stage, issues: issues || [], ms: Date.now() - t0 }, extra || {});
  const v = M3.validateSpec(c.spec);
  if (!v.ok) return done('fail', 'validate', v.issues);
  let html;
  try { html = K3.injectKit(M3.compileSpec(c.spec)); } catch (e) { return done('fail', 'compile', ['编译抛错：' + e.message]); }
  const issues = [];
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((x) => x.trim());
  blocks.forEach((b, i) => { try { new vm.Script(b); } catch (e) { issues.push('第 ' + (i + 1) + ' 段脚本语法错误：' + e.message); } });
  if (!K3.hasKit(html)) issues.push('没有注入 KIT');
  if (!/KIT\.boot\(/.test(html)) issues.push('缺少 KIT.boot');
  if (!/__MODEL_STATS__/.test(html)) issues.push('缺少渲染统计（验收读不到几何数据）');
  const ext = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  if (K3.hasInlineThree(html) && ext.length) issues.push('three 已内联但仍有外部脚本：' + ext.join('、'));
  const bad = ext.filter((u) => !/^https:\/\/cdnjs\.cloudflare\.com\//i.test(u) && !new RegExp('^https://cdn\\.jsdelivr\\.net/npm/three@0\\.' + K3.THREE_VERSION + '\\.0/', 'i').test(u));   // 与 aegnt-agent 的白名单一致
  if (bad.length) issues.push('外部脚本不在白名单：' + bad.join('、'));
  const meshes = M3.expectedMeshes(c.spec);   // 阵列、镜像展开后的网格数
  const synth = { meshes, triangles: 1000, bbox: [1, 1, 1] };
  const st = M3.checkStats(Object.assign({}, c.spec, c.spec.body && !(c.spec.parts || []).length ? { body: Object.assign({}, c.spec.body, { axes: [1, 1, 1] }) } : {}), synth);
  issues.push(...st);
  return issues.length ? done('fail', 'check', issues, { bytes: html.length }) : done('pass', 'ok', [], { bytes: html.length });
}

/** 把结果对照预期归类：ok / xfail（预期失败且确实失败）/ xpass（预期失败却过了：改进）/ regress（该过的没过）。 */
function classify(c, r) {
  if (c.expect === 'route-only') return 'ok';
  if (c.expect === 'pass') return r.outcome === 'pass' ? 'ok' : 'regress';
  if (c.expect === 'xfail') return r.outcome === 'fail' ? 'xfail' : 'xpass';
  return 'regress';
}

function runOffline() {
  const data = loadCases();
  const routing = runRouting(data.routing);
  const builds = data.cases.map((c) => {
    if (c.expect === 'route-only') {
      const got = R.explain(c.prompt);
      const r = { id: c.id, group: c.group, outcome: got.is3d && !got.force ? 'pass' : 'fail', stage: 'route', issues: got.is3d && !got.force ? [] : ['路由应是「3D 请求但不强制走规格」，实际：' + got.reason], ms: 0 };
      return Object.assign(r, { status: r.outcome === 'pass' ? 'ok' : 'regress', expect: c.expect, why: c.why });
    }
    const r = runBuild(c);
    return Object.assign(r, { status: classify(c, r), expect: c.expect, why: c.why });
  });
  const groups = {};
  for (const b of builds) { const g = groups[b.group] || (groups[b.group] = { total: 0, pass: 0 }); g.total++; if (b.outcome === 'pass') g.pass++; }
  const summary = {
    routingPass: routing.filter((r) => r.ok).length, routingTotal: routing.length,
    buildPass: builds.filter((b) => b.outcome === 'pass').length, buildTotal: builds.length,
    regress: builds.filter((b) => b.status === 'regress').length + routing.filter((r) => !r.ok).length,
    xpass: builds.filter((b) => b.status === 'xpass').length, xfail: builds.filter((b) => b.status === 'xfail').length, groups,
    threeInlined: K3.threeAvailable(),
  };
  return { routing, builds, summary };
}

function printOffline(res) {
  const s = res.summary;
  console.log('— 路由 ' + s.routingPass + '/' + s.routingTotal);
  res.routing.filter((r) => !r.ok).forEach((r) => console.log('  ✗ ' + JSON.stringify(r.prompt) + ' 期望 ' + JSON.stringify(r.want) + ' 实际 ' + JSON.stringify(r.got) + '（' + r.reason + '）'));
  console.log('— 建模（规格 → 页面）' + s.buildPass + '/' + s.buildTotal + '，three 本体' + (s.threeInlined ? '已就绪（页面会内联）' : '未就绪（页面走 CDN）'));
  for (const b of res.builds) {
    const mark = { ok: '✓', xfail: '△ 预期失败', xpass: '↑ 预期失败但通过了', regress: '✗ 回退' }[b.status];
    console.log('  ' + mark + '  [' + b.group + '] ' + b.id + (b.status === 'xfail' || b.status === 'regress' ? '  ← ' + (b.issues[0] || '') : '') + (b.status === 'xfail' && b.why ? '\n        ' + b.why : ''));
    if (b.status === 'xpass') console.log('        把 cases.json 里 ' + b.id + ' 的 expect 改成 "pass"');
  }
  console.log('— 分组通过率：' + Object.entries(s.groups).map(([g, v]) => g + ' ' + v.pass + '/' + v.total).join('，'));
  console.log(s.regress ? '结果：有 ' + s.regress + ' 项回退' : '结果：无回退（预期失败 ' + s.xfail + ' 项，是 P1 要补的能力）');
}

function runReport(opts) {
  const o = opts || {};
  const entries = EV.readAll(o.file);
  const runs = EV.groupRuns(entries).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const recent = runs.slice(-(o.last || 10)), prev = runs.slice(-(o.last || 10) * 2, -(o.last || 10));
  const sR = EV.summarize(recent), sP = EV.summarize(prev);
  const warns = [];
  if (prev.length >= 3 && recent.length >= 3) {
    if (sR.successRate < sP.successRate - 0.2) warns.push('成功率下降：' + pct(sP.successRate) + ' → ' + pct(sR.successRate));
    if (sP.avgTokens && sR.avgTokens > sP.avgTokens * 1.5) warns.push('token 上涨：' + sP.avgTokens + ' → ' + sR.avgTokens);
    if (sP.avgMinutes && sR.avgMinutes > sP.avgMinutes * 1.5) warns.push('耗时上涨：' + sP.avgMinutes + ' → ' + sR.avgMinutes + ' 分钟');
  }
  return { total: runs.length, all: EV.summarize(runs), recent: sR, previous: sP, warnings: warns, file: o.file || EV.metricsFile() };
}
const pct = (x) => Math.round(x * 100) + '%';

function printReport(r) {
  if (!r.total) { console.log('还没有线上记录（' + (r.file || '指标文件未启用') + '）。build_3d_model 每次被调用都会记一行，用一阵再来看。'); return; }
  const line = (name, s) => console.log(name + '：' + s.runs + ' 个任务，成功率 ' + pct(s.successRate) + '，平均重试 ' + s.avgRetries.toFixed(1) + ' 次，平均 token ' + (s.avgTokens || '—') + '，平均耗时 ' + (s.avgMinutes || '—') + ' 分钟，放弃 ' + s.gaveUp + ' 次');
  line('全部', r.all); line('最近', r.recent); if (r.previous.runs) line('之前', r.previous);
  r.warnings.forEach((w) => console.log('⚠ ' + w));
  if (!r.warnings.length) console.log('没有发现明显回退。');
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const val = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  if (args[0] === 'report') {
    const r = runReport({ file: val('--file'), last: Number(val('--last')) || 10 });
    if (json) console.log(JSON.stringify(r, null, 1)); else printReport(r);
    return;
  }
  const res = runOffline();
  if (json) console.log(JSON.stringify(res, null, 1)); else printOffline(res);
  if (res.summary.regress) process.exit(1);
}

if (require.main === module) main();
module.exports = { runOffline, runBuild, runRouting, runReport, classify, loadCases };
