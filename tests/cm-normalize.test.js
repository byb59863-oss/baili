const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../aegnt/model3d');

test('厘米规格（50cm 轮毂，半径写 18.6）自动换算到模型单位，并通过校验', () => {
  const spec = {
    title: '锻造双五辐合金轮毂', category: 'elongated', realSizeCm: [50, 50, 22],
    parts: [
      { kind: 'lathe', profile: [[21.4, -11], [24.9, -10.4], [24.9, 8.6], [21.4, 11]], position: [0, 0, 0] },
      { kind: 'torus', radius: 18.6, tube: 0.8, position: [0, 0, -8] },
      { kind: 'cylinder', radius: 6.2, height: 6, position: [0, 0, 5] },
    ],
  };
  assert.equal(M.validateSpec(spec).ok, false, '原始 cm 规格应当被拒（这是日志里的情况）');
  const n = M.normalizeRealCm(spec);
  assert.equal(n.scaled, true);
  assert.ok(Math.abs(n.factor - 5 / 50) < 1e-9);
  const v = M.validateSpec(n.spec);
  assert.equal(v.ok, true, v.issues.join(' | '));
  assert.ok(Math.abs(n.spec.parts[1].radius - 18.6 * 0.1) < 1e-9);
  assert.deepEqual(spec.parts[1].radius, 18.6, '原对象不被修改');
});

test('已经在模型单位范围内的规格不动', () => {
  const s = { title: 'x', realSizeCm: [20, 4, 4], parts: [{ kind: 'sphere', radius: 1 }] };
  const n = M.normalizeRealCm(s);
  assert.equal(n.scaled, false);
  assert.equal(n.spec, s);
});

test('没有 realSizeCm 的规格不动', () => {
  const s = { title: 'x', parts: [{ kind: 'sphere', radius: 20 }] };
  assert.equal(M.normalizeRealCm(s).scaled, false);
});
