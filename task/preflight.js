'use strict';
/* task/preflight.js — 任务开工前的「做不做得到」预检
 *
 * 问题：对话员 / 任务页一口答应「我去挑个视频发你」「我去重启服务器」，任务跑了好几轮才发现文件库里根本没有视频、
 *      当前账号不是开发者没有 root 权限，白白浪费用户时间和 token，最后才说做不到。
 * 做法：派任务之前，用正则 + 至多一次文件库计数查询（走索引，毫秒级）判断明摆着做不到的事，当场如实告诉用户。
 *      不调用任何模型，所以不增加回复延迟；没命中规则的任务零开销直接放行。
 * 原则：宁可放过也不误拦——拿不准、查询出错、定时任务（到点时文件库可能已经有了）一律放行。 */

const LIB_RE = /文件库|库里|库中|本地(的)?(视频|影片|图片|照片|图|文件|压缩包|安装包|apk)/i;   // 明确说「从文件库 / 本地库里拿现成的」
const MAKE_RE = /生成|制作|录制|录一|录个|转(码|成|换)|下载|上传|保存|新建|创建|剪辑|合成|压缩成|整理|删除|清理|重命名|做一个|写一个|画一|拍一/;   // 是在「造新的 / 处理现有的」，不是「挑现成的发给我」
const TAKE_RE = /发|给我|给你|挑|选|随机|随便|拿|取|找|看看|播放|来一个|来个/;
const KINDS = [
  { kind: 'video', re: /视频|影片|录像|mp4|mov/i, label: '视频' },
  { kind: 'image', re: /图片|照片|相片|截图|图像|壁纸/, label: '图片' },
  { kind: 'zip', re: /压缩包|zip/i, label: '压缩包' },
  { kind: 'apk', re: /apk|安装包/i, label: '安装包' },
  { kind: 'html', re: /网页|html/i, label: '网页' },
];
// 只有开发者账号才能用的服务器能力（见 aegnt/agent-capabilities.js DEVELOPER_ONLY_TOOLS：server_ops / 读写源码 / 改 API 额度 / 控制台…）
const DEV_RE = /\b(root|sudo|ssh|pm2|nginx|systemctl)\b|服务器上?(的)?(命令|终端|日志|进程|磁盘|目录|端口|权限|配置|源码)|重启(一下)?(服务器|服务|网站|站点)|(读取|查看|修改|编辑|改一?下?|删除).{0,8}(源码|源代码|server\.js|\.env|config\.json)|终端命令|执行.{0,6}(shell|命令行)|改.{0,6}(api|API)额度/;

function create({ countKind, log = () => {} }) {
  /** 返回 null = 放行；否则 { code, say }：say 是直接告诉用户的话 */
  async function check(prompt, o) {
    const text = String(prompt || ''), opt = o || {};
    // ① 没有服务器权限：不是开发者就不会有 server_ops 等工具，答应了也只会跑几轮再失败
    if (!opt.developer && DEV_RE.test(text)) {
      return { code: 'no-permission', say: '这件事需要服务器管理员（root）权限，当前账号没有这个权限，所以我做不了，也就不白折腾了。需要的话请用开发者账号来操作。' };
    }
    // ② 从文件库里挑现成的东西发给用户，但库里一个都没有
    if (!opt.schedule && typeof countKind === 'function' && LIB_RE.test(text) && TAKE_RE.test(text) && !MAKE_RE.test(text)) {
      const kinds = KINDS.filter((k) => k.re.test(text));
      if (kinds.length) {
        try {
          const counts = await Promise.all(kinds.map((k) => countKind(opt.owner, k.kind)));
          if (counts.every((n) => !(n > 0))) {
            const names = kinds.map((k) => k.label).join(' / ');
            return { code: 'empty-library', say: '你的文件库里现在没有' + names + '，没东西可挑可发，所以这次没有开始任务。先往文件库里放一个，再叫我挑就行。' };
          }
        } catch (e) { log('[preflight] 文件库计数失败，放行：' + (e && e.message)); }
      }
    }
    return null;
  }
  return { check };
}

module.exports = { create, LIB_RE, MAKE_RE, TAKE_RE, DEV_RE, KINDS };
