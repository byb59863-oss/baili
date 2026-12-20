'use strict';
// form_fill 确定性多字段填写：label/autocomplete 匹配、回字段状态、不回显值。用最小假 DOM 跑页内函数。
const test = require('node:test');
const assert = require('node:assert');
global.HTMLInputElement = function () {}; global.HTMLTextAreaElement = function () {};
Object.defineProperty(global.HTMLInputElement.prototype, 'value', { set(v) { this._v = v; }, get() { return this._v || ''; }, configurable: true });

function mkEl(props) {
  const el = Object.assign(Object.create(global.HTMLInputElement ? global.HTMLInputElement.prototype : Object.prototype), {
    tagName: 'INPUT', type: 'text', name: '', id: '', placeholder: '',
    labels: [], validity: { valid: true }, validationMessage: '',
    getAttribute(k) { return this['_a_' + k] || null; },
    setAttribute(k, v) { this['_a_' + k] = v; },
    closest() { return null; },
    focus() {}, blur() {}, click() {},
    dispatchEvent() { return true; },
    getBoundingClientRect() { return { width: 100, height: 20 }; },
  }, props || {});
  return el;
}

test('form_fill 按 label/autocomplete 匹配多字段并回状态（不回显值）', () => {
  const card = mkEl({ autocomplete: 'cc-number', name: 'cardNumber' });
  card.setAttribute('autocomplete', 'cc-number');
  const cvv = mkEl({ placeholder: '安全码', name: 'cvv' });
  const exp = mkEl({ id: 'exp', name: 'expiry' });
  exp.labels = [{ innerText: '有效期' }];
  global.document = {
    querySelectorAll(sel) {
      if (sel.startsWith('input')) return [card, cvv, exp];
      return [];
    },
    querySelector() { return null; },
  };
  global.Event = function (t) { this.type = t; };
  global.getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
  const { _formFillInPage } = require('../aegnt/aegnt-browser');
  const out = _formFillInPage([
    { label: '卡号', autocomplete: 'cc-number', value: '6222020202020202020' },
    { label: '安全码', value: '123' },
    { label: '有效期', value: '12/28' },
    { label: '不存在', value: 'x' },
  ]);
  assert.equal(out.length, 4);
  assert.deepEqual(out.slice(0, 3).map((f) => f.filled), [true, true, true]);
  assert.equal(out[0].via, 'autocomplete');
  assert.equal(out[3].matched, false);
  const json = JSON.stringify(out);
  assert.ok(!json.includes('6222020202020202020') && !json.includes('12/28'), '状态不回显字段值');
  delete global.document;
});
