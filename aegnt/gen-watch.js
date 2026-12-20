'use strict';
/**
 * 网页生成的辅助逻辑（纯函数，无外部依赖，便于单测）
 *  - trimReportSections：生成网页时，去掉「资料收集 / 验收 / 汇报 / 分段执行」这类与页面无关的流程段落。
 *    这些段落让模型把汇报写进了页面输出流（见 2026-11-21 日志），而且把提示词撑得过大。
 *  - 原话仍完整保存在任务记录里；这里只影响发给生成模型的那一份。
 */

// 只删「给用户看的汇报」与「流程排期」类段落。资料收集、开工前检查、验收里往往含有页面必须遵守的工具与参考图要求
//（例如「用 image_search / browser 截图参考图」），这些不能删，否则页面生成模型看不到。
const REPORT_TITLE_RE = /分段执行|最终回复|汇报|规格表输出/;

function trimReportSections(text) {
  const src = String(text || '');
  const out = [];
  const dropped = [];
  let skipping = false;
  for (const line of src.split('\n')) {
    const h = line.match(/^\s*【([^】]{1,40})】/);
    if (h) {
      skipping = REPORT_TITLE_RE.test(h[1]);
      if (skipping) { dropped.push(h[1]); continue; }
    }
    if (!skipping) out.push(line);
  }
  let body = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // 保护：裁完后太短（说明结构不是这种格式），就原样返回，不冒险删内容
  if (!dropped.length || body.length < 300) return { text: src, dropped: [] };
  body += '\n\n（以上省略了与页面无关的流程要求：' + dropped.join('、')
    + '。页面只实现上面的建模、材质、灯光与交互；不要在页面里写资料来源、规格表或汇报文字。）';
  return { text: body, dropped };
}

module.exports = { trimReportSections, REPORT_TITLE_RE };
