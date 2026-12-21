'use strict';
/* 结果真实性：任务结果声称「页面校验失败 / 已提交」时，必须有页面证据（page_state/actionLog）支撑。
 * 无证据不得断言：结构化比对结果文本与最后的页面证据，不一致改述为未确认。
 * 背景事故：卡还没填完、没点提交，模型却报「校验失败换卡」。 */
const VALIDATION_CLAIM = /(校验失败|验证失败|校验未通过|验证未通过|校验没过|验证没过|卡号不完整|卡号无效|卡号错误|支付失败|付款失败|被银行拒绝|被拒绝|被[^，。；]{0,10}拒了|换了(?:新)?卡|declined|invalid card|card (?:was )?declined)/i;
const SUBMIT_CLAIM = /(已提交|提交成功|已付款|付款成功|支付成功|已支付|下单成功|订单已提交|已完成支付)/;
const VALIDATION_EVIDENCE = /(validationMessages"\s*:\s*\[\s*"|invalidFields"\s*:\s*[1-9]|"valid"\s*:\s*false|卡号不完整|卡号无效|校验失败|验证失败|支付失败|付款失败|declined|invalid card)/i;
const SUBMIT_EVIDENCE = /(支付成功|付款成功|提交成功|下单成功|订单号|order (?:id|number|confirmed)|payment (?:successful|complete)|thank you for your (?:order|payment))/i;

function actionText(a) {
  if (!a) return '';
  return [a.out || '', (a.log && a.log.result) || '', typeof a.args === 'string' ? a.args : JSON.stringify(a.args || {})].join('\n');
}
/** 从动作记录提取页面证据：最后一次浏览器调用的 page_state/字段状态 + 是否真点过提交类按钮。 */
function evidenceFromActions(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const browser = list.filter((a) => a && a.tool === 'browser');
  const lastText = browser.length ? actionText(browser[browser.length - 1]) : '';
  const allText = browser.map(actionText).join('\n');
  // 真提交动作：args 里 click 提交/支付/确认类按钮，或 press Enter
  const submitted = browser.some((a) => {
    const args = typeof a.args === 'string' ? a.args : JSON.stringify(a.args || {});
    return /"type"\s*:\s*"(?:click|tap)"[^}]*"(?:text|label)"\s*:\s*"[^"]*(?:提交|支付|付款|确认|下单|submit|pay|confirm|checkout|place order)/i.test(args)
      || /"type"\s*:\s*"press"[^}]*"key"\s*:\s*"Enter"/i.test(args);
  });
  return {
    hasBrowser: browser.length > 0,
    validationFailed: VALIDATION_EVIDENCE.test(lastText) || VALIDATION_EVIDENCE.test(allText),
    submitEvidence: SUBMIT_EVIDENCE.test(allText),
    submitted,
    lastText: lastText.slice(0, 2000),
  };
}

function rewriteSentences(text, claimRe, replacement) {
  return String(text || '').split(/(?<=[。！？\n])/).map((seg) => (claimRe.test(seg) ? replacement + (seg.endsWith('\n') ? '\n' : '。') : seg)).join('');
}

/** 返回 { text, corrected: [原因…] }。无声称或有证据时原样返回。 */
function verifyResultClaim(summary, actions) {
  let text = String(summary || '');
  const corrected = [];
  if (!text) return { text, corrected };
  const ev = evidenceFromActions(actions);
  if (VALIDATION_CLAIM.test(text) && !ev.validationFailed) {
    text = rewriteSentences(text, VALIDATION_CLAIM, '页面校验结果未确认（没有页面证据表明校验失败，字段可能还没填完或还没提交）');
    corrected.push('validation-claim-without-evidence');
  }
  if (SUBMIT_CLAIM.test(text) && !(ev.submitted && ev.submitEvidence)) {
    text = rewriteSentences(text, SUBMIT_CLAIM, '是否已提交未确认（没有提交动作与页面成功证据）');
    corrected.push('submit-claim-without-evidence');
  }
  return { text, corrected, evidence: ev };
}

module.exports = { verifyResultClaim, evidenceFromActions };
