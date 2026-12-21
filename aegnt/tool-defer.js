'use strict';
// 按任务裁剪工具：少用而说明又长的工具默认不发定义；任务里提到相关词就直接给，否则模型可用 load_tools 随时取回。
// 关掉：AEGNT_TOOL_DEFER=0

const DEFERRABLE = {
  phone_control: ['操控用户的安卓手机', /手机|安卓|android/i],
  api_settings: ['查看 / 修改 API 与模型设置', /api|接口|密钥|额度|模型|key/i],
  console_ops: ['站点控制台管理', /控制台|后台|用户管理|限额|禁用|封禁|console/i],
  server_ops: ['在服务器上执行运维操作', /服务器|终端|命令|运维|pm2|日志|部署|重启|nginx|进程|磁盘|内存|server/i],
  generate_video: ['生成视频', /视频|动画|动起来|video/i],
  download_video: ['下载视频链接', /视频|抖音|douyin|b站|哔哩|youtube|https?:\/\/|video/i],
  video_status: ['查视频下载进度', /视频|抖音|下载进度|video/i],
  transcode_video: ['视频转码 / 压缩', /转码|视频|mp4|mkv|压缩|video/i],
  media_special: ['语音、音乐等特殊媒体生成', /语音|配音|音乐|音频|歌|唱|朗读|数字人|tts|music|audio/i],
  generate_view: ['生成图表或可视化视图', /图表|可视化|数据图|看板|仪表盘|地图|流程图|曲线图|饼图|柱状图|dashboard|chart|graph|visualization/i],
  douyin_login: ['抖音扫码登录', /抖音|douyin/i],
  set_avatar: ['换测试账号头像', /头像|avatar/i],
  generate_image: ['生成或编辑图片', /图片|插画|插图|海报|封面|配图|生图|画图|画一|画个|picture|photo|poster|illustration/i],
  run_code: ['运行代码或计算数据', /代码|脚本|运行|计算|数据|行情|回测|量化|股票|币安|binance|python|javascript|sql/i],
};

function loadDef(list) {
  return {
    type: 'function',
    function: {
      name: 'load_tools',
      description: '取回本轮暂未加载的工具，取回后下一步就能直接调用。可取：' + list.map((n) => n + '（' + DEFERRABLE[n][0] + '）').join('、'),
      parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } }, required: ['names'] },
    },
  };
}

// 原地从 tools 里拿掉用不上的；返回 null（没裁）或 { names, load(args, offered) }
function apply(tools, text) {
  if (process.env.AEGNT_TOOL_DEFER === '0') return null;
  const t = String(text || '');
  const held = new Map();
  for (let i = tools.length - 1; i >= 0; i--) {
    const n = tools[i] && tools[i].function && tools[i].function.name;
    if (!Object.prototype.hasOwnProperty.call(DEFERRABLE, n) || DEFERRABLE[n][1].test(t)) continue;
    held.set(n, tools[i]);
    tools.splice(i, 1);
  }
  if (!held.size) return null;
  const names = [...held.keys()].reverse();
  tools.push(loadDef(names));
  return {
    names,
    load(args, offered) {
      const want = [].concat((args && (args.names || args.name)) || []).map(String);
      const got = [];
      for (const n of want) {
        if (!held.has(n)) continue;
        if (!offered.has(n)) { tools.push(held.get(n)); offered.add(n); }
        got.push(n);
      }
      return JSON.stringify(got.length ? { ok: true, loaded: got, note: '下一步直接调用' } : { ok: false, error: '没有可取的这个工具。可取：' + names.join('、') });
    },
  };
}

module.exports = { apply, DEFERRABLE };
