'use strict';
/* 结果真实性只消费浏览器 DOM 采集的结构化 pageState。
 * memo、deliver、action.out、模型摘要和历史散文都不是页面证据。
 * 页面状态由 aegnt-browser.lightPageState 产生，并沿 observation.meta.pageState 持久化。 */
const VALIDATION_CLAIM = /(?:(?:校验|验证)(?:没(?:有)?过|不过|不通过|未通过|失败)|(?:没过|没通过|未通过|未能通过)(?:了)?(?:校验|验证))/i;
const CARD_VALIDATION_CLAIM = /(?:卡号|信用卡|银行卡).{0,20}(?:校验|验证)?(?:不过|不通过|没过|未通过|失败|无效|错误|不完整)|(?:invalid card|card number.{0,20}(?:invalid|incomplete|failed))/i;
const PAYMENT_REJECTION_CLAIM = /(?:支付|付款|扣款).{0,20}(?:失败|被拒绝|被银行拒绝)|(?:被银行拒绝|被拒绝|被[^，。；]{0,10}拒了|declined|payment (?:failed|rejected)|card (?:was )?declined)/i;
const SUBMIT_CLAIM = /(已提交|提交成功|已付款|付款成功|支付成功|已支付|下单成功|订单已提交|已完成支付)/;
const SUBMIT_SUCCESS = /(提交成功|支付成功|付款成功|订单成功|订单已创建|已收到订单|order confirmed|order placed|payment complete|payment successful)/i;
const CARD_FIELD_HINT = /(card.?number|cc.?number|credit.?card|银行卡|信用卡|卡号)/i;
const CARD_ERROR_MESSAGE = /(?:card|credit.?card|cc.?number|银行卡|信用卡|卡号).{0,60}(?:invalid|declined|fail(?:ed)?|error|incomplete|required|rejected|拒绝|无效|错误|失败|不完整|未通过|不能为空)|(?:invalid|declined|failed|rejected|无效|错误|失败|不完整|未通过).{0,60}(?:card|credit.?card|cc.?number|银行卡|信用卡|卡号)/i;
const PAYMENT_ERROR_MESSAGE = /(?:payment|charge|transaction|付款|支付|扣款|银行|card|信用卡|银行卡).{0,60}(?:declined|failed|rejected|拒绝|失败|不通过)|(?:declined|failed|rejected|拒绝|失败|不通过).{0,60}(?:payment|charge|transaction|付款|支付|扣款|银行|card|信用卡|银行卡)/i;

function pageStateOf(action) {
  const meta = action && action.meta;
  const state = meta && (meta.pageState || meta.page_state);
  return state && typeof state === 'object' && !Array.isArray(state) ? state : null;
}
function parseArgs(action) {
  if (!action) return {};
  if (action.args && typeof action.args === 'object') return action.args;
  if (typeof action.args === 'string') { try { const v = JSON.parse(action.args); return v && typeof v === 'object' ? v : {}; } catch (_) {} }
  return {};
}
function isSubmitAction(action) {
  if (!action || action.tool !== 'browser') return false;
  const args = parseArgs(action), actions = Array.isArray(args.actions) ? args.actions : [];
  return actions.some((x) => {
    if (!x || typeof x !== 'object') return false;
    const type = String(x.type || x.action || '').toLowerCase();
    if (type === 'press' && String(x.key || '').toLowerCase() === 'enter') return true;
    if (type !== 'click' && type !== 'tap') return false;
    return /submit|pay|checkout|place order|提交|支付|付款|确认|下单/i.test(String(x.text || x.label || x.selector || x.sel || ''));
  });
}
function evidenceFromActions(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const browser = list.filter((a) => a && a.tool === 'browser');
  const states = browser.map(pageStateOf).filter(Boolean);
  const messages = states.flatMap((s) => Array.isArray(s.validationMessages) ? s.validationMessages.map(String) : []);
  const invalidFields = states.flatMap((s) => Array.isArray(s.invalidFieldDetails) ? s.invalidFieldDetails : []);
  const invalidFieldNames = invalidFields.map((f) => [f.type, f.name, f.id, f.autocomplete, f.label, f.message].join(' '));
  const validationFailed = states.some((s) => (Array.isArray(s.validationMessages) && s.validationMessages.some((x) => String(x || '').trim()))
    || Number(s.invalidFields) > 0 || s.valid === false);
  const cardFailure = messages.some((x) => CARD_ERROR_MESSAGE.test(x))
    || invalidFieldNames.some((x) => CARD_FIELD_HINT.test(x));
  const paymentFailure = messages.some((x) => PAYMENT_ERROR_MESSAGE.test(x));
  const submitted = browser.some(isSubmitAction);
  const submitEvidence = states.some((s) => Array.isArray(s.successMessages) && s.successMessages.some((x) => SUBMIT_SUCCESS.test(String(x || ''))));
  return { hasBrowser: browser.length > 0, hasPageState: states.length > 0, validationFailed, cardFailure, paymentFailure, submitEvidence, submitted };
}
function rewriteSentences(text, claimRe, replacement) {
  return String(text || '').split(/(?<=[。！？\n])/).map((seg) => (claimRe.test(seg) ? replacement + (seg.endsWith('\n') ? '\n' : '。') : seg)).join('');
}
function verifyResultClaim(summary, actions) {
  let text = String(summary || '');
  const corrected = [];
  const ev = evidenceFromActions(actions);
  if (!text) return { text, corrected, evidence: ev };
  const cardClaim = CARD_VALIDATION_CLAIM.test(text);
  const paymentClaim = PAYMENT_REJECTION_CLAIM.test(text);
  if (cardClaim && !ev.cardFailure) {
    text = rewriteSentences(text, CARD_VALIDATION_CLAIM, '卡号字段校验结果未确认（没有浏览器 DOM 证据表明卡号字段无效）');
    corrected.push('card-validation-claim-without-card-field-evidence');
  }
  if (paymentClaim && !ev.paymentFailure) {
    text = rewriteSentences(text, PAYMENT_REJECTION_CLAIM, '支付是否被拒绝未确认（没有浏览器 DOM 错误信息证明支付或银行拒绝）');
    corrected.push('payment-rejection-claim-without-page-message');
  }
  if (!cardClaim && !paymentClaim && VALIDATION_CLAIM.test(text) && !ev.validationFailed) {
    text = rewriteSentences(text, VALIDATION_CLAIM, '页面校验结果未确认（没有浏览器 DOM 状态证明校验失败，字段可能尚未填完或尚未提交）');
    corrected.push('validation-claim-without-page-state');
  }
  if (SUBMIT_CLAIM.test(text) && !(ev.submitted && ev.submitEvidence)) {
    text = rewriteSentences(text, SUBMIT_CLAIM, '是否已提交未确认（没有提交动作及页面成功状态证据）');
    corrected.push('submit-claim-without-page-state');
  }
  return { text, corrected, evidence: ev };
}
module.exports = { verifyResultClaim, evidenceFromActions, pageStateOf, isSubmitAction };
