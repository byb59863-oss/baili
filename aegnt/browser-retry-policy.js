'use strict';

// Bounded retries for ordinary, reversible browser operations. This policy
// deliberately excludes CAPTCHA solving, authentication codes, submissions,
// purchases, payments, deletes and other non-idempotent actions.
const MAX_ATTEMPTS = 5; // total attempts, including the first one
const RISK_RE = /(登录|登陆|验证码|发送|提交|确认|确定|下一步|继续|完成|删除|购买|支付|付款|下单|注册|授权|退出|发布|评论|点赞|关注|保存|订阅|转账|checkout|sign\s?in|log\s?in|otp|submit|confirm|next|continue|finish|done|delete|remove|purchase|buy|pay|payment|order|register|authorize|logout|send|post|publish|comment|like|follow|subscribe|save)/i;
const TRANSIENT_RE = /(timeout|timed\s*out|waiting for selector|waiting for.*visible|no element found|not found|not visible|not clickable|intercepted|detached|execution context was destroyed|cannot find context|frame was detached|node is detached|protocol error|net::err_|暂时不可用|超时|未找到|找不到|不可见|已分离)/i;
const NON_RETRYABLE_RE = /(captcha|hcaptcha|recaptcha|geetest|人机验证|图形验证|滑块|图块|验证码|支付|付款|下单|购买|删除|提交订单|授权|短信)/i;

function actionType(action) {
  return String(action && (action.type || action.action) || '').trim().toLowerCase();
}

function isRiskyClick(action) {
  const a = action || {};
  const target = [a.text, a.label, a.title, a.selector, a.ariaLabel, a.name].filter(Boolean).join(' ');
  return RISK_RE.test(target);
}

function isRetryableBrowserAction(action, error) {
  const a = action || {};
  const type = actionType(a);
  const message = String(error && (error.message || error) || '');
  if (!type || NON_RETRYABLE_RE.test(type) || NON_RETRYABLE_RE.test(message)) return false;
  if (/^(wait_done|wait_idle|wait_response|wait_generating|wait_finish)$/.test(type)) return false;
  if (type === 'wait' && Number(a.timeout || a.ms || 0) > 12000) return false;
  if (!TRANSIENT_RE.test(message)) return false;

  // Read-only / idempotent actions.
  if (/^(elements|read_reply|read_text|read_answer|get_reply|screenshot|wait|hover|select)$/.test(type)) return true;
  if (type === 'scroll') return !!(a.to === 'top' || a.to === 'bottom' || a.y != null); // only absolute, repeat-safe scroll positions
  // Replacing a field with the same content is repeatable only when clear is enabled.
  if (/^(type|fill)$/.test(type)) return a.clear !== false;
  if (/^(form_fill|fill_form)$/.test(type)) return true;
  // Clicks are retried only for clearly ordinary page controls with a resolvable target.
  if (type === 'click') {
    const hasTarget = !!(a.selector || a.text || a.ref != null);
    return hasTarget && !isRiskyClick(a);
  }
  return false;
}

function retryDelay(attemptNumber) {
  // attemptNumber is the upcoming attempt (2..5)
  return [0, 300, 700, 1300, 2000][Math.max(1, Math.min(4, Number(attemptNumber) - 1))] || 2000;
}

module.exports = { MAX_ATTEMPTS, actionType, isRiskyClick, isRetryableBrowserAction, retryDelay };
