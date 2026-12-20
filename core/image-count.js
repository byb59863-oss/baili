'use strict';

function taskTextOf(prompt) {
  const s = String(prompt || '');
  const m = /【任务】([\s\S]*?)(?=【对话背景|【完成条件】|【全部步骤】|【当前步骤】|$)/.exec(s);
  return (m ? m[1] : s).trim();
}

function requestedImageCount(prompt) {
  const t = taskTextOf(prompt);
  const nums = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6 };
  // 数量短语可能出现在动词前后：「发两张图」「把两张图片发给我」「给我生成 3 张照片」。
  const re = /(一|二|两|三|四|五|六|\d{1,2})\s*(张|幅|个)\s*(?:(?:不同的|高质量的|高清的|清晰的)\s*)?(?:图片|图|照片|插画|壁纸|海报)/i;
  const m = re.exec(t);
  if (m) { const n = nums[m[1]] || Number(m[1]); return Math.max(1, Math.min(6, n || 1)); }
  if (/(?:多张|几张|多幅)(?:图|图片|照片)?/.test(t)) return 2;
  return 1;
}

function isStandaloneImageRequest(prompt) {
  const t = taskTextOf(prompt);
  if (!t || !/(图片|图像|照片|插画|壁纸|海报|生图|画图|画|绘制)/i.test(t)) return false;
  if (/(网页|网站|页面|html|前端|落地页|游戏|程序|应用界面)/i.test(t) && !/(单独|另外|再画|单独画|图片发给我|图发给我)/i.test(t)) return false;
  return /(画|绘制|生成|制作|做|给我|发我|发给我|发|来一张)/i.test(t);
}

function capBrowserImageActions(args, prompt, alreadyDownloaded) {
  if (!isStandaloneImageRequest(prompt)) return { args, limited: false, blocked: 0 };
  const target = requestedImageCount(prompt);
  let remaining = Math.max(0, target - Math.max(0, Number(alreadyDownloaded) || 0));
  const out = Object.assign({}, args || {});
  const input = Array.isArray(out.actions) ? out.actions : (out.type ? [out] : []);
  if (!input.length) return { args: out, limited: false, blocked: 0, target };
  const actions = [];
  let limited = false, blocked = 0;
  for (const original of input) {
    const a = Object.assign({}, original);
    if (/^(download_image|save_image|download|get_image)$/i.test(String(a.type || ''))) {
      const asked = Math.max(1, Math.min(4, parseInt(a.count, 10) || 1));
      if (remaining <= 0) { blocked += asked; limited = true; continue; }
      const allowed = Math.min(asked, remaining);
      if (allowed !== asked) limited = true;
      a.count = allowed;
      remaining -= allowed;
    }
    actions.push(a);
  }
  if (Array.isArray(out.actions)) out.actions = actions;
  else if (actions.length) Object.assign(out, actions[0]);
  else delete out.type;
  return { args: out, limited, blocked, target, remaining };
}

module.exports = { taskTextOf, requestedImageCount, isStandaloneImageRequest, capBrowserImageActions };
