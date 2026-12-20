'use strict';
// v35：实测日志（怀表任务）暴露的问题
//  1) 加载浮层隐藏后文字还在 → 被误判「停在加载提示」→ 好页面被反复「修复」
//  2) 部件修复被非阻断的 [几何提示]（包围盒上限）带偏
//  3) 问题里点名 CapsuleGeometry 却定位不到部件 → 整页不修
//  4) 参考资料每次 generate_html_page 都重查（每次 2～4 分钟）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PB = require('../aegnt/parallel-build');
const PP = require('../aegnt/part-patch');
const PR = require('../aegnt/part-repair');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const mkHtml = (parts) => PB.assemble('<script>var scene={add(){}};\n' + PB.PART_MARK + '\n</script>', parts, {});
const good = 'function(THREE, scene, K, D) { scene.add(1); }';

test('isHint：几何提示 / W_ 开头的不是修复目标，真错误不是', () => {
  assert.ok(PR.isHint('[几何提示] [W_BOUNDS] 部件 lid 第Z维 5.7 是契约上限 0.9 的 6.4 倍'));
  assert.ok(PR.isHint('[W_OVERLAP] 部件 a 与 b 的包围盒重叠 100%'));
  assert.ok(!PR.isHint('[几何] [E_EMPTY] 部件 lugs 没有产出任何网格'));
  assert.ok(!PR.isHint('控制台报错：[part balance] TypeError: x'));
});

test('repairParts：只有几何提示 + 页面没渲染（无法定位）→ 返回 null，不去改 lid / dial', async () => {
  const html = mkHtml([{ id: 'lid', name: '前盖', code: good }, { id: 'dial', name: '表盘', code: good }]);
  const parts = [{ id: 'lid', name: '前盖' }, { id: 'dial', name: '表盘' }];
  let asked = 0;
  const r = await PR.repairParts({ html, parts, ask: async () => { asked++; return good; }, planText: '', partSys: '', issues: [
    '页面停在加载提示上，三维场景没有渲染出来：检查场景、相机、渲染器和渲染循环是否真的启动（不要只改样式）',
    '[几何提示] [W_BOUNDS] 部件 lid 第Z维 5.724 是契约上限 0.9 的 6.4 倍（上限是规划时估的，可能不准）',
    '[几何提示] [W_BOUNDS] 部件 dial 第Z维 4.400 是契约上限 0.25 的 17.6 倍',
  ] });
  assert.equal(r, null);
  assert.equal(asked, 0, '不应该为几何提示调用模型');
});

test('repairParts：真错误照常修，几何提示不跟着带上', async () => {
  const html = mkHtml([{ id: 'lid', name: '前盖', code: good }, { id: 'dial', name: '表盘', code: good }]);
  const parts = [{ id: 'lid', name: '前盖' }, { id: 'dial', name: '表盘' }];
  const seen = [];
  const r = await PR.repairParts({ html, parts, ask: async (m) => { seen.push(m[1].content); return 'function(THREE, scene, K, D, C, M) { scene.add(2); }'; }, planText: '', partSys: '', issues: [
    '控制台报错：[part lid] ReferenceError: caseBackZ is not defined',
    '[几何提示] [W_BOUNDS] 部件 dial 第Z维 4.400 是契约上限 0.25 的 17.6 倍',
  ] });
  assert.deepEqual(r.patched, ['lid']);
  assert.equal(seen.length, 1);
  assert.ok(!/W_BOUNDS/.test(seen[0]));
});

test('locateByIdentifiers：问题点名 RoomEnvironment，只定位到真的用了它的部件', async () => {
  const bad = 'function(THREE, scene, K, D) { const env = new THREE.RoomEnvironment(); scene.add(new THREE.Mesh(new THREE.SphereGeometry(1, 8, 8))); }';
  const html = mkHtml([{ id: 'crown', name: '表冠', code: bad }, { id: 'dial', name: '表盘', code: good }]);
  const parts = [{ id: 'crown', name: '表冠' }, { id: 'dial', name: '表盘' }];
  // [P5] r187 全局包里 OrbitControls / CapsuleGeometry 已可用；examples 里的 RoomEnvironment 等没打进包，静态检查拦的是这类
  const issue = 'three.js r187 全局包里没有 RoomEnvironment：不要用 THREE.RoomEnvironment，改用注入的 KIT';
  const by = new Map();
  PR.locateByIdentifiers(html, parts, [issue], by);
  assert.deepEqual([...by.keys()], ['crown']);
  const r = await PR.repairParts({ html, parts, issues: [issue], ask: async () => 'function(THREE, scene, K, D, C, M) { scene.add(new THREE.Mesh(new THREE.CylinderGeometry(1,1,2,8))); }', planText: '', partSys: '' });
  assert.deepEqual(r.patched, ['crown']);
  assert.ok(!PP.extractPartCode(r.html, 'crown').code.includes('RoomEnvironment'));
});

test('KIT：隐藏加载浮层时清掉文字，再次显示时恢复 display', () => {
  const k = rd('aegnt/three-kit.browser.js');
  const m = k.match(/function hideOverlay\(\) \{[\s\S]*?\n  \}/);
  assert.ok(m, '找不到 hideOverlay');
  assert.match(m[0], /_ov\.textContent = ''/);
  assert.match(k, /_ov\.style\.display = 'flex'; _ov\.style\.opacity = 1/);
});

test('验收：停在加载提示只看看得见的文字，且已画出第一帧（data-ready）就不算', () => {
  const b = rd('aegnt/aegnt-browser.js');
  assert.match(b, /ready: !!\(document\.body && document\.body\.getAttribute\('data-ready'\) === '1'\)/);
  assert.match(b, /visibleText: \(\(\) => \{/);
  assert.match(b, /Number\(cs\.opacity\) === 0/);
  const a = rd('aegnt/aegnt-agent.js');
  assert.match(a, /dg\.ready !== true && \/正在/);
  assert.match(a, /typeof dg\.visibleText === 'string' \? dg\.visibleText : dg\.text/);
});

test('参考资料：同一任务只查一次，之后复用（含验收清单和参考照片）', () => {
  const a = rd('aegnt/aegnt-agent.js');
  assert.match(a, /refState: state/);
  assert.match(a, /if \(rs && rs\.refCache\) \{/);
  assert.match(a, /rs\.refCache = \{ block: refTxt,/);
  assert.match(a, /rememberChecklist\(taskPrompt, rs\.refCache\.checklist\)/);
});
