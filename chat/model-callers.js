// GPT / Claude / 移动云 等 OpenAI 兼容接口的调用封装（从 server.js 原样搬出）
// 这些声明只依赖 require 和彼此，不读 server.js 里的任何状态；逻辑与搬出前逐字相同。

function anthropicMessages(messages) {
  const toArr = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
  const out = [];
  for (const m of (Array.isArray(messages) ? messages : [])) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const text = String(m.content || '');
    const imgs = (Array.isArray(m.images) ? m.images : []).slice(0, 8).map((u) => /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,(.+)$/i.exec(String(u))).filter(Boolean)
      .map((mm) => ({ type: 'image', source: { type: 'base64', media_type: mm[1].toLowerCase().replace('image/jpg', 'image/jpeg'), data: mm[2] } }));
    let content;
    if (imgs.length) content = imgs.concat([{ type: 'text', text: text.trim() ? text : '看看这张图' }]);
    else { if (!text.trim()) continue; content = text; }
    const prev = out[out.length - 1];
    if (prev && prev.role === role) prev.content = toArr(prev.content).concat(toArr(content));   // Claude 不允许连续同角色
    else out.push({ role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();   // 必须以用户消息开头
  if (!out.length) out.push({ role: 'user', content: '你好' });
  return out;
}

// 读移动云的流式回复（SSE）：边收边拼。长代码一次生成要一两分钟，不流式的话中间网关会因为"一直没数据"把连接掐断（报 aborted）；
// 流式有数据一直在流，不会被掐。流中途断了但已经收到一部分：当成"被截断"返回，上层会自动续写。
function readEcloudStream(stream) {
  return new Promise((resolve, reject) => {
    let buf = '', content = '', finish = null, done = false;
    const end = (err) => {
      if (done) return; done = true;
      if (content) resolve({ content, finish: err && !finish ? 'length' : finish });
      else reject(err || new Error('移动云：流式回复为空'));
    };
    stream.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d), c = j.choices && j.choices[0];
          if (!c) continue;
          if (c.delta && typeof c.delta.content === 'string') content += c.delta.content;
          if (c.finish_reason) finish = c.finish_reason;
        } catch (_) { /* [P0] 故意忽略：SSE单行JSON解析失败跳过该行 */ }
      }
    });
    stream.on('end', () => end(null));
    stream.on('error', (e) => end(e || new Error('aborted')));
    stream.on('aborted', () => end(new Error('aborted')));
  });
}

module.exports = {
  anthropicMessages,
  readEcloudStream,
};
