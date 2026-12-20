const test = require('node:test');
const assert = require('node:assert/strict');
const PB = require('../aegnt/parallel-build');

test('规划员按真实米数写怀表(0.05)：整体放大到 2~4 单位，角度/个数/倍率不动', () => {
  const obj = { dims: { dialR: 0.0225, lidDiameter: 0.0515, lidOpenAngleDeg: 75, minuteTickCount: 60, tickHourScale: 1.4, tickW: 0.0002 },
    bounds: { casering: { size: [0.052, 0.052, 0.009] } }, mounts: { hinge: { part: 'a', position: [0, 0.0262, 0.0024] } } };
  const f = PB.rescaleTinyPlan(obj);
  assert.equal(f, 100);
  assert.equal(obj.dims.lidDiameter, 5.15);
  assert.equal(obj.dims.tickW, 0.02);
  assert.equal(obj.dims.lidOpenAngleDeg, 75);
  assert.equal(obj.dims.minuteTickCount, 60);
  assert.equal(obj.dims.tickHourScale, 1.4);
  assert.deepEqual(obj.bounds.casering.size, [5.2, 5.2, 0.9]);
  assert.deepEqual(obj.mounts.hinge.position, [0, 2.62, 0.24]);
});
test('尺寸本来就合适（汽车 4.5m）不缩放', () => {
  const obj = { dims: { length: 4.5, width: 1.9 } };
  assert.equal(PB.rescaleTinyPlan(obj), 1);
  assert.equal(obj.dims.length, 4.5);
});