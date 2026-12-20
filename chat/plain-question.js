// 纯问答判断：宁可漏判（走完整流程只是慢一点），不可错判（把要动手 / 要查实时数据的事当成聊天）
function isPlainQuestion(text) {
  const t = String(text || '').replace(/【附件：[^】]*】[\s\S]*?【附件结束：[^】]*】/g, ' ').trim();
  if (!t || t.length > 120) return false;
  if (/https?:\/\/|www\.|```|<baili-|【文件包/i.test(t)) return false;
  if (/搜|查|找|最新|最近|近况|现状|动态|公司|网址|链接|域名|今天|今日|昨天|明天|现在|目前|当前|实时|价格|行情|天气|新闻|股|币|btc|eth|量化|回测|vpn|订阅|节点|打开[网页站链文]|访问|浏览|网站|网页|页面|下载|上传|发给|截图|视频|图片|生图|画|生成|制作|做一?个|写一?个|写个|帮我|给我|替我|代码|脚本|程序|文件|文档|修改|改成|改一下|删除|运行|执行|部署|安装|读取|分析一下|翻译|总结|记住|提醒|定时|任务|百里|baili|服务器|你的(?:代码|文件|项目)/i.test(t)) return false;
  return /[?？吗呢]\s*$|为什么|为啥|什么是|是什么|怎么(?:理解|回事|看)|如何理解|区别|原理|原因|意思|有什么用|好处|坏处|优缺点|是不是|能不能|可不可以/.test(t);
}
// 只对确定不需要外部事实的短闲聊使用无搜索通道；不把「某人怎么样」等实体问题泛化成免搜索。
function isSearchFreeTurn(text) {
  const t = String(text || '').replace(/【附件：[^】]*】[\s\S]*?【附件结束：[^】]*】/g, ' ').trim();
  if (!t || t.length > 50 || /https?:\/\/|www\.|```|<baili-|【文件包/i.test(t)) return false;
  const q = t.replace(/[，。！？!?、,.\s~～]+$/g, '').toLowerCase();
  return /^(?:你好|您好|嗨|哈喽|hello|hi|hey|早上好|中午好|下午好|晚上好|晚安|在吗|有人吗|谢谢|谢谢你|感谢|多谢|好的|好|行|可以|明白|明白了|懂了|收到|知道了|嗯+|哦+|啊+|哈哈+|呵呵+|你是谁|你叫什么|介绍一下你自己|介绍下你自己|你能做什么|你有什么能力|what are you|who are you|what can you do)[～~!！。,.，]*$/i.test(q);
}
function fileTools0(allMessages) {   // 对话里带文件包标记 = 要用文件工具，不走快速通道
  try { return allMessages.some((m) => m && m.role === 'user' && /【文件包#/.test(String(m.content || ''))); } catch (_) { return false; }
}
// 手动明确开启搜索时必须尊重用户选择，即使内容看起来像普通问题 / 闲聊。
function shouldUseFastTurn(options) {
  const o = options || {};
  return !o.search && !o.fileTools && (o.plainQa || (o.museFront && isSearchFreeTurn(o.lastUserText)));
}

module.exports = { isPlainQuestion, isSearchFreeTurn, fileTools0, shouldUseFastTurn };
