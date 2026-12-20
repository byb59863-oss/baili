/* [P8] 失败守卫：同一类失败反复出现时，在工具结果后面追加一段提醒，逼模型换路或停下来问用户。
 * 起因：「截图发给点点 ai」任务里，模型在 upload 被拒后，自己编了两个不存在的网址去 analyze_url（都 404），又翻文件库，
 *       白白多跑了 3 步以上、约 36 秒。守卫只追加文字，不改变工具循环的控制流，也不改变 UI 里显示的工具结果。
 * 规则：
 *  - 按「工具名 + 失败类别」计数；同一类第 2 次 → 软提醒（换路 / 别编造网址），第 3 次起 → 硬提醒（别再调这个工具，先向用户汇报）。
 *  - 同一个工具不分类别累计失败 4 次 → 也给一次软提醒（比如 browser 每次报的错不一样，但都在原地打转）。
 *  - 成功不清零：转了一圈回来再失败，依然算「又一次」。
 */
'use strict';

function errClass(obs) {
  const t = String(obs == null ? '' : obs);
  let m = t.match(/HTTP\s*(\d{3})/i); if (m) return 'HTTP ' + m[1];
  m = t.match(/(超时|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND)/i); if (m) return m[1].toLowerCase();
  m = t.match(/✗\s*([A-Za-z_]+)[：:]\s*([^，。（(\n]{0,24})/); if (m) return m[1] + ':' + m[2].trim();   // browser 的 actionLog：哪个动作、什么原因
  m = t.match(/(没有找到[^，。（(\n]{0,16}|找不到[^，。（(\n]{0,16}|不存在|不支持[^，。（(\n]{0,12}|被拒绝|拒收)/); if (m) return m[1].trim();
  return t.replace(/https?:\/\/\S+/g, 'URL').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 32) || 'unknown';
}

function createFailGuard(opts) {
  const o = opts || {};
  const SOFT = o.soft || 2;
  const HARD = o.hard || 3;
  const PER_TOOL = o.perTool || 4;
  const bySig = new Map();
  const byTool = new Map();
  return {
    /** 记一次失败，返回要追加到工具结果后面的提醒文字（没有就返回空串） */
    record(name, obs) {
      const cls = errClass(obs);
      const sig = String(name) + '|' + cls;
      const n = (bySig.get(sig) || 0) + 1; bySig.set(sig, n);
      const tn = (byTool.get(name) || 0) + 1; byTool.set(name, tn);
      if (n >= HARD) return '\n\n【系统提示】工具 ' + name + ' 已经因同一类原因（' + cls + '）失败 ' + n + ' 次。本轮不要再调用它，也不要猜测或编造网址、文件名、ID；现在就用一两句话向用户汇报：已经做到哪一步、卡在哪、需要用户做什么。';
      if (n === SOFT) return '\n\n【系统提示】工具 ' + name + ' 已经因同一类原因（' + cls + '）失败 ' + n + ' 次。不要再用同样的方式重试；不要猜测或编造网址、文件名、ID。请换一条完全不同的路，或者停下来告诉用户卡在哪、需要用户做什么。';
      if (tn === PER_TOOL) return '\n\n【系统提示】工具 ' + name + ' 本轮已经失败 ' + tn + ' 次（原因不完全相同，但一直没成功）。先停一下：换思路，或向用户说明现状和需要的配合。';
      return '';
    },
    stats() { return { bySig: Object.fromEntries(bySig), byTool: Object.fromEntries(byTool) }; },
  };
}

module.exports = { createFailGuard, errClass };
