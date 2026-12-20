/* task-templates.js — 悬赏任务模板库
 *
 * 预定义常见任务类型的识别规则和执行步骤模板。
 * AI 在执行任务前先匹配模板，命中后按模板步骤执行，避免从零探索。
 *
 * 用法：
 *   const { matchTemplate, getTemplateHint } = require('./task-templates');
 *   const tpl = matchTemplate(taskTitle, taskDesc);
 *   if (tpl) systemPrompt += getTemplateHint(tpl);
 */
'use strict';

const TEMPLATES = [
  {
    id: 'screenshot_submit',
    name: '截图提交类',
    keywords: ['一张图', '截图', '截屏', '秒起来', '秒过', '秒审', '纯截图'],
    excludeKeywords: ['注册', '下载', '实名认证'],
    estimatedSteps: 5,
    steps: [
      { action: 'tap', args: { text: '{{TASK_TITLE}}' }, note: '点击进入任务详情' },
      { action: 'tap', args: { text: '立即报名' }, note: '报名任务' },
      { action: 'tap', args: { text: '打开链接' }, note: '打开任务要求的页面' },
      { action: 'key', args: { name: 'take_screenshot' }, note: '系统截屏存相册' },
      { action: 'tap', args: { text: '添加验证图' }, note: '回到平台上传截图' },
    ],
    notes: '截图前确认页面内容符合任务要求；上传后核对选中图片是否正确',
  },
  {
    id: 'contact_sales',
    name: '联系销售类',
    keywords: ['联系销售', '找销售', '咨询销售', '留资'],
    excludeKeywords: [],
    estimatedSteps: 12,
    steps: [
      { action: 'tap', args: { text: '{{TASK_TITLE}}' }, note: '进入任务详情' },
      { action: 'tap', args: { text: '立即报名' }, note: '报名' },
      { action: 'tap', args: { text: '打开链接' }, note: '打开目标App/页面' },
      { action: 'tap', args: { text: '{{CITY_NAME}}' }, note: '切换到要求的城市' },
      { action: 'tap', args: { text: '{{SALES_NAME}}' }, note: '找到指定销售', scroll: 'up' },
      { action: 'tap', args: { text: '咨询', nth: '{{SALES_NTH}}' }, note: '点该销售的咨询按钮' },
      { action: 'input_text', args: { text: '{{PHONE}}' }, note: '输入手机号留资' },
      { action: 'wait_for_text', args: { text: '已读', timeout_ms: 30000 }, note: '等待消息已读' },
      { action: 'wait_for_text', args: { text: '收到', timeout_ms: 60000 }, note: '等待销售回复' },
      { action: 'key', args: { name: 'take_screenshot' }, note: '截取含已读+回复的画面' },
      { action: 'tap', args: { text: '添加验证图' }, note: '上传截图' },
    ],
    notes: '必须等销售回复"收到"且消息显示"已读"才能截图；其他方式留资无效',
  },
  {
    id: 'simple_register',
    name: '简单注册类',
    keywords: ['注册', '新用户', '首次'],
    excludeKeywords: ['实名', '身份证', '人脸'],
    estimatedSteps: 8,
    steps: [
      { action: 'tap', args: { text: '{{TASK_TITLE}}' }, note: '进入任务详情' },
      { action: 'tap', args: { text: '立即报名' }, note: '报名' },
      { action: 'tap', args: { text: '打开链接' }, note: '打开注册页面' },
      { action: 'input_text', args: { text: '{{PHONE}}' }, note: '输入手机号' },
      { action: 'sms_code', args: {}, note: '获取验证码' },
      { action: 'input_text', args: { text: '{{SMS_CODE}}' }, note: '填入验证码' },
      { action: 'tap', args: { text: '注册' }, note: '提交注册' },
      { action: 'key', args: { name: 'take_screenshot' }, note: '截取注册成功页面' },
    ],
    notes: '遇到实名认证/人脸识别立即放弃',
  },
  {
    id: 'browse_content',
    name: '浏览体验类',
    keywords: ['看', '浏览', '阅读', '体验', '轻松看', '只看'],
    excludeKeywords: ['注册', '下载'],
    estimatedSteps: 4,
    steps: [
      { action: 'tap', args: { text: '{{TASK_TITLE}}' }, note: '进入任务详情' },
      { action: 'tap', args: { text: '立即报名' }, note: '报名' },
      { action: 'tap', args: { text: '打开链接' }, note: '打开内容页' },
      { action: 'swipe', args: { dir: 'up', count: '{{SWIPE_COUNT}}' }, note: '浏览内容' },
    ],
    notes: '按要求浏览足够数量的内容后截图提交',
  },
];

/**
 * 根据任务标题和描述匹配最佳模板
 * @param {string} title - 任务标题
 * @param {string} desc - 任务描述/详情文本
 * @returns {object|null} 匹配的模板或 null
 */
function matchTemplate(title, desc) {
  const combined = ((title || '') + ' ' + (desc || '')).toLowerCase();
  let best = null;
  let bestScore = 0;

  for (const tpl of TEMPLATES) {
    // 检查排除词
    if (tpl.excludeKeywords.some((kw) => combined.includes(kw.toLowerCase()))) continue;

    // 计算匹配分数
    let score = 0;
    for (const kw of tpl.keywords) {
      if (combined.includes(kw.toLowerCase())) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = tpl;
    }
  }

  return bestScore > 0 ? best : null;
}

/**
 * 生成给 AI 的模板提示文本（嵌入 system prompt 或作为工具返回的 hint）
 * @param {object} tpl - matchTemplate 返回的模板对象
 * @returns {string}
 */
function getTemplateHint(tpl) {
  if (!tpl) return '';
  let hint = '\n\n【任务模板匹配：' + tpl.name + '】\n';
  hint += '预估步骤数：' + tpl.estimatedSteps + '\n';
  hint += '参考步骤：\n';
  tpl.steps.forEach((s, i) => {
    hint += '  ' + (i + 1) + '. ' + s.action;
    if (s.args && Object.keys(s.args).length) {
      const a = Object.entries(s.args)
        .map(([k, v]) => k + '=' + v)
        .join(', ');
      hint += '(' + a + ')';
    }
    if (s.note) hint += ' — ' + s.note;
    hint += '\n';
  });
  if (tpl.notes) hint += '注意：' + tpl.notes + '\n';
  hint += '以上为参考模板，请根据实际屏幕内容灵活调整。变量 {{xxx}} 需替换为实际值。\n';
  return hint;
}

module.exports = { TEMPLATES, matchTemplate, getTemplateHint };
