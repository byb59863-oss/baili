'use strict';

/*
 * A structural task profiler, not a task-type router.
 * It only skips the extra planning-model round when the request is clearly one
 * cohesive operation. Any ambiguity, dependency, attachment, or multi-action
 * signal keeps the existing model planner.
 */
const ACTION_RE = /搜索|搜集|检索|查找|查询|检查|查|打开|登录|访问|点击|填写|提交|发送|发布|发帖|评论|回复|上传|下载|安装|生成|制作|创建|编写|撰写|写作|写|修改|编辑|删除|清理|运行|执行|部署|测试|构建|编译|分析|整理|统计|计算|转换|导出|导入|备份|恢复|迁移|配置|设置|修复|排查|监控|购买|支付|付款|转账|分享|同步|抓取|读取|提取|总结|翻译|解释|说明|设计|渲染|回测|对比|核验|核对|验证|查看|浏览|画图|绘制|改写|压缩|解压|归档|启动|停止|重启|更新|升级|发布|安装|卸载|处理|导出|导入|compare|search|find|open|log\s*in|click|fill|submit|send|publish|upload|download|install|generate|create|write|edit|delete|clean|run|execute|deploy|test|build|compile|analyze|organize|calculate|convert|export|import|backup|restore|migrate|configure|fix|debug|monitor|buy|pay|share|sync|extract|summarize|translate|explain|describe|render|verify|check|review|browse|update|upgrade|archive|unzip|compress|restart|process/gi;
const MULTI_INTENT_RE = /然后|接着|随后|之后|完成后|再(?:去|把|将|给|对|用|从|到)|先.{0,30}再|同时|并且|并|以及|另外|顺便|还要|也要|一起|分别|各自|每个|每一项|逐一|一边.{0,30}一边|如果|否则|除非|直到|等到|每隔|每天|每周|每月|定期|循环|持续|第一步|第二步|最后|(?:and then|then|after that|before that|after|before|also|in addition|as well as|followed by|first|second|finally|if|unless|until|every day|every week|every month|periodically|repeatedly|one by one|respectively)\b/i;
const LIST_RE = /(?:^|\n)\s*(?:[-*•]|\d+[.、)]|[一二三四五六七八九十]+[、.)])/m;
const ATTACHMENT_RE = /【附件[:：]|【文件包#|\battachment\b/i;
const BROWSER_RE = /浏览器|网页|网站|页面|网址|登录|扫码|验证码|点击|按钮|填写|表单|发布|发帖|评论|私信|社交平台|账号|账户|微信|微博|抖音|小红书|邮件|邮箱|短信|telegram|discord|browser|website|webpage|web site|url|log\s*in|captcha|click|form|post|profile/i;
const FILE_DELIVERY_RE = /下载|安装包|电子书|文件库|附件|发给我|发我|传给我|传我|交付|download|installer|ebook|attachment|file library|deliver/i;
const ARTIFACT_RE = /网页|页面|游戏|小工具|应用|程序|代码|脚本|文档|报告|表格|图片|海报|插画|视频|模型|设计稿|源文件|生成|制作|创建|编写|撰写|write|code|script|document|report|spreadsheet|image|poster|video|model|design|create|generate|build/i;
// 单个动词不代表工作量简单：完整网站、应用、代码产物等通常需要模型拆出设计 / 实现 / 验收。
// 只做结构保护，不按领域写死执行路径；真正是否直跑仍由句式、动作数、依赖和元数据共同决定。
const COMPLEX_DELIVERABLE_RE = /网页|网站|小游戏|游戏|应用|软件|项目|系统|数据库|视频|动画|海报|报告|表格|图片|插画|代码|脚本|程序|模型|pipeline|workflow|website|webpage|application|software|project|system|database|game|video|animation|poster|report|spreadsheet|image|code|script|program|model/i;
const EXISTING_PAGE_RE = /已有网页|现有网页|原网页|原来的页面|之前的网页|上次做的|之前生成的|在.{0,16}(?:网页|页面|代码|项目).{0,12}基础上|保留原有|沿用原有|existing (?:web)?page|previously (?:made|generated) page/i;
const SERVER_RE = /服务器|主机|源码|源代码|项目目录|项目文件|项目备份|项目根目录|SRC目录|src目录|部署|pm2|ssh|root|终端|shell|命令行|磁盘|数据库|环境变量|\.env|server_ops|api_settings|console_ops|read_file|edit_file|write_file|grep_code|server|source code|project files|deploy|terminal|command line|database|environment variable/i;
const SERVER_CLEAN_RE = /(清理|删除|清除|移除|清空|释放|cleanup|remove|delete|purge)/i;
const SERVER_RESOURCE_RE = /(服务器|主机|项目目录|项目文件|项目备份|备份(?:压缩包|\s*(?:zip|包))|压缩包|\.zip|磁盘|垃圾文件|\/www\/|\/tmp\/|src目录|server|host|project directory|project files|backup|disk|cache|log files)/i;

function requestText(task) {
  const raw = typeof task === 'string' ? task : String((task && task.prompt) || '');
  // Only the user's own words define the task shape/deliverable. The front
  // agent's supplement and conversation history must not expand scope
  // (2026-12-21: supplement invented an HTML page for a search task).
  const m = raw.match(/【用户原话】([\s\S]*?)(?:\n【以上原话为准|\n【对话原文】|\n【对话背景|$)/);
  if (m) return m[1].trim();
  return raw.split(/【对话原文】|【对话背景\s*[：:]/, 1)[0].trim();
}

const PAGE_ARTIFACT_RE = /网页|网站|落地页|展示页|官网|作品集|小游戏|游戏|可视化|html|页面(?!上|里|中)|做个[^，。]{0,12}(?:页|站|应用|工具|游戏)|制作[^，。]{0,12}(?:页|站|应用|工具|游戏)|生成[^，。]{0,12}(?:页|站|应用|工具|游戏)/i;
function pageArtifact(task) {
  return PAGE_ARTIFACT_RE.test(requestText(task)) || EXISTING_PAGE_RE.test(requestText(task));
}

function countActions(text) {
  // 「安装包」是目标文件类型，不代表同时要求「安装」和另一项操作。
  const normalized = String(text || '').replace(/安装包/g, '资源包');
  const hits = normalized.match(ACTION_RE);
  return hits ? hits.length : 0;
}

function classifyTask(task) {
  const text = requestText(task);
  const meta = typeof task === 'object' && task ? task : {};
  const reasons = [];
  if (!text) reasons.push('empty');
  if (meta.type === 'goal' || String(meta.goal || '').trim()) reasons.push('goal_contract');
  // 需要用户逐步确认的任务保留规划器：规划器可能补出独立验收步骤，不能擅自把确认边界压成一步。
  if (meta.ask_before === true || Number(meta.ask_before) === 1) reasons.push('confirmation_boundary');
  if (meta.type === 'schedule') reasons.push('scheduled_task');
  if (ATTACHMENT_RE.test(text)) reasons.push('attachment_context');
  if (text.length > 180) reasons.push('long_request');
  if (/[\n\r]/.test(text) || LIST_RE.test(text)) reasons.push('list_or_multiline');
  const sentences = text.split(/[。！？!?；;\n]+/).map((x) => x.trim()).filter(Boolean);
  if (sentences.length > 1) reasons.push('multiple_clauses');
  if (MULTI_INTENT_RE.test(text)) reasons.push('dependency_or_sequence');
  const actions = countActions(text);
  if (actions === 0) reasons.push('unclear_operation');
  if (actions > 1) reasons.push('multiple_actions');
  if (COMPLEX_DELIVERABLE_RE.test(text)) reasons.push('complex_deliverable');
  return {
    direct: reasons.length === 0,
    text,
    actionCount: actions,
    sentenceCount: sentences.length,
    reasons,
  };
}

function relevantPolicies(task, stepTitle, developer) {
  const text = requestText(task) + ' ' + String(stepTitle || '');
  const browser = BROWSER_RE.test(text);
  const fileDelivery = FILE_DELIVERY_RE.test(text);
  const artifact = ARTIFACT_RE.test(text);
  const existingPage = EXISTING_PAGE_RE.test(text);
  const serverOps = !!developer && SERVER_RE.test(text);
  const serverCleanup = serverOps && SERVER_CLEAN_RE.test(text) && SERVER_RESOURCE_RE.test(text);
  return { browser, fileDelivery, artifact, existingPage, serverOps, serverCleanup };
}

module.exports = { classifyTask, countActions, requestText, relevantPolicies, pageArtifact };
