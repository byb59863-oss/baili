'use strict';

// Detect visible human-verification challenges. This module only detects and
// routes the page to a human; it never attempts to solve or submit a challenge.
const TEXT_RE = /(依次点击|按顺序点击|点击.{0,10}(?:图中|图片中|下图)|请在.{0,12}(?:下图|图片|图中).{0,12}(?:点击|选择)|点选图片|选择所有.{0,10}(?:图片|图块)|选中所有.{0,10}(?:图片|图块)|拖动.{0,8}(?:滑块|拼图)|向右滑动.{0,8}(?:完成|验证)|请完成.{0,8}(?:人机|图形|安全)?验证|人机验证|图形验证|验证你是人类|(?:complete|solve|verify|enter).{0,24}(?:the\\s+)?captcha|captcha.{0,24}(?:challenge|verification|required|to continue)|hcaptcha.{0,24}(?:challenge|verification)|recaptcha.{0,24}(?:challenge|verification)|geetest.{0,24}(?:challenge|verification))/i;
const ATTR_RE = /(captcha|hcaptcha|recaptcha|geetest|yidun|nc[-_]?captcha)/i;
const SAFE_ACTIONS = new Set([
  'screenshot', 'elements', 'read_reply', 'read_text', 'get_reply',
  'wait', 'wait_done', 'wait_idle', 'wait_response', 'wait_generating', 'wait_finish',
  'handoff', 'list_tabs', 'close_tab', 'close', 'close_page', 'viewport',
]);

function detectHumanVerification(signals) {
  const s = signals && typeof signals === 'object' ? signals : {};
  const texts = Array.isArray(s.texts) ? s.texts : [s.text || ''];
  for (const value of texts) {
    const text = String(value || '');
    const match = TEXT_RE.exec(text);
    if (match) {
      const at = match.index;
      return { detected: true, kind: 'human_verification', source: 'visible_text', evidence: text.slice(Math.max(0, at - 35), Math.min(text.length, at + match[0].length + 50)).replace(/\s+/g, ' ').slice(0, 140) };
    }
  }
  const attrs = Array.isArray(s.attributes) ? s.attributes : [];
  for (const value of attrs) {
    const attr = String(value || '');
    const match = ATTR_RE.exec(attr);
    if (match) return { detected: true, kind: 'human_verification', source: 'visible_widget', evidence: attr.slice(0, 140) };
  }
  return null;
}

function mayOperateDuringHumanVerification(actionType) {
  return SAFE_ACTIONS.has(String(actionType || '').toLowerCase());
}

module.exports = { detectHumanVerification, mayOperateDuringHumanVerification };
