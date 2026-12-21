'use strict';
// 支付信息脱敏：假号测试（非真实卡）。卡号邻近 12-19 位不管 Luhn、安全码邻近 3-4 位、有效期 MMYY。
const test = require('node:test');
const assert = require('node:assert');
const { redact, redactDeep } = require('../core/redact');
const { humanToolText } = require('../core/tool-progress');
const { verifyResultClaim } = require('../task/result-evidence');

test('卡号/安全码/有效期邻近打码', () => {
  const out = redact('卡号 6222 0202 0202 0202 020 安全码 123 有效期 12/28');
  assert.ok(!out.includes('6222') && !/\b123\b/.test(out) && !out.includes('12/28'), out);
  assert.match(out, /\[card redacted\]/); assert.match(out, /\[cvv redacted\]/); assert.match(out, /\[expiry redacted\]/);
});
test('英文与 JSON label/value 形态', () => {
  assert.ok(!redact('card number: 4111111111111111 cvv=987 exp 0329').includes('411111'));
  const j = redact(JSON.stringify({ label: '卡号', value: '6222020202020202020' }));
  assert.ok(!j.includes('6222020202020202020'), j);
  const j2 = redact(JSON.stringify({ label: '安全码', value: '456' }));
  assert.ok(!j2.includes('456'), j2);
});
test('无标签分组卡号打码，普通长数字不误伤', () => {
  assert.ok(!redact('5500-0055-5555-5559').includes('5500'));
  const keep = redact('订单号 123456789012 电话 13800138000');
  assert.ok(keep.includes('123456789012') && keep.includes('13800138000'), keep);
});
test('redactDeep 敏感键与字符串内容', () => {
  const out = JSON.stringify(redactDeep({ fields: [{ label: '卡号', value: '6222020202020202020' }, { cvv: '123', expiry: '1228' }] }));
  assert.ok(!out.includes('6222020202020202020') && !out.includes('"123"') && !out.includes('1228'), out);
});
test('工具人话状态不带敏感值', () => {
  const t = humanToolText('browser', { actions: [{ type: 'form_fill', fields: [{ label: '卡号', value: '6222020202020202020' }, { label: '安全码', value: '123' }] }] });
  assert.match(t, /填写表单/); assert.ok(!t.includes('6222'));
});
test('结果真实性：无页面证据的校验失败断言改述未确认', () => {
  const r = verifyResultClaim('卡号校验失败，请换一张卡。', [{ tool: 'browser', args: JSON.stringify({ actions: [{ type: 'form_fill' }] }), out: '"validationMessages":[]' }]);
  assert.match(r.text, /未确认/); assert.ok(r.corrected.length);
  const ok = verifyResultClaim('页面提示卡号不完整。', [{ tool: 'browser', args: '{}', out: '"validationMessages":["卡号不完整"]' }]);
  assert.ok(ok.corrected.length, '非结构化工具返回不能证明卡号字段校验失败');
  assert.match(ok.text, /未确认/);
  const sub = verifyResultClaim('已支付成功。', [{ tool: 'browser', args: JSON.stringify({ actions: [{ type: 'form_fill' }] }), out: 'filled' }]);
  assert.match(sub.text, /未确认/);
});
