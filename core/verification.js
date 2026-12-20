/*
 * 交付结论的验收状态（审计 QA-01 / QA-02）。
 * 核对器出错时依然放行，但必须把「没核对」如实标出来，不能显示成「通过」。
 *
 *   passed     核对器实际跑过并通过（注意：模型复核是模型判断，不等于实测证据）
 *   partial    核对器指出问题，重试次数用完后仍然交付
 *   unverified 核对器没跑 / 出错 / 超时 / 看不懂输出
 *   failed     任务本身失败
 *   stopped    用户停止
 */
'use strict';

const LABEL = { passed: '模型复核通过', partial: '复核仍有问题，按现状交付', unverified: '结论未经复核', failed: '任务未完成', stopped: '已停止' };

function decide({ stopped, ok, verdict }) {
  const make = (status, reason) => ({ status, label: LABEL[status], reason: String(reason || '').slice(0, 300) });
  if (stopped) return make('stopped', '');
  if (!ok) return make('failed', verdict && verdict.retry ? verdict.reason : '');
  if (!verdict) return make('unverified', '这次交付没有经过复核');
  if (verdict.checked === false) return make('unverified', verdict.reason);
  if (verdict.retry) return make('partial', verdict.reason);
  return make('passed', verdict.reason);
}

module.exports = { decide, LABEL };
