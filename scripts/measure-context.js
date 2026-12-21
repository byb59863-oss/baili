'use strict';

const fs = require('fs');
const path = require('path');
const stats = require('../aegnt/context-stats');
const defer = require('../aegnt/tool-defer');
const agent = require('../aegnt/aegnt-agent');

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function replaceCapabilityFacts(messages, tools) {
  return messages.map((message) => {
    if (!message || message.role !== 'system' || typeof message.content !== 'string') return message;
    let content = message.content;
    const oldStart = '【你的能力边界（系统按本轮实际提供给你的工具自动生成，是事实）】';
    const newStart = '【本轮能力边界：按实际提供的工具生成】';
    const start = Math.max(content.indexOf(oldStart), content.indexOf(newStart));
    if (start < 0) return message;
    const oldHint = content.slice(start).match(/如实说「我做不到」，([^；]+)；不要/);
    const manualHint = oldHint ? oldHint[1].replace(/^并告诉他/, '') : undefined;
    const updated = agent.capabilityFacts(tools, { manualHint });
    const endMarkers = ['找不到就不要这样说。', '依据。'];
    let end = -1;
    for (const marker of endMarkers) {
      const found = content.indexOf(marker, start);
      if (found >= 0 && (end < 0 || found < end)) end = found + marker.length;
    }
    if (end > start) content = content.slice(0, start) + updated + content.slice(end);
    return Object.assign({}, message, { content });
  });
}

function applyPr1Deferral(tools, taskText) {
  const viewTool = tools.find((tool) => tool && tool.function && tool.function.name === 'generate_view');
  const before = tools.length;
  const withoutView = tools.filter((tool) => tool !== viewTool);
  const deferred = defer.apply(withoutView, taskText);
  if (viewTool) {
    const loadIndex = withoutView.findIndex((tool) => tool && tool.function && tool.function.name === 'load_tools');
    withoutView.splice(loadIndex < 0 ? withoutView.length : loadIndex, 0, viewTool);
  }
  tools.splice(0, tools.length, ...withoutView);
  return deferred || (tools.length < before ? { names: ['generate_view'] } : null);
}

function report(messages, tools, taskText, maxContextChars) {
  const baselineMessages = copy(messages);
  const baselineTools = copy(tools);
  const optimizedMessages = copy(messages);
  const optimizedTools = copy(tools);
  const taskAndRecent = [taskText].concat(optimizedMessages.slice(-6).map((m) => typeof m.content === 'string' ? m.content.slice(0, 600) : '')).join('\n');
  applyPr1Deferral(baselineTools, taskAndRecent);
  defer.apply(optimizedTools, taskAndRecent);
  const rewritten = replaceCapabilityFacts(optimizedMessages, optimizedTools);
  optimizedMessages.splice(0, optimizedMessages.length, ...rewritten);
  agent.compactHistory(optimizedMessages, 'measure-context');
  if (Number.isFinite(maxContextChars) && maxContextChars > 0) {
    agent.fitContextBudget(optimizedMessages, maxContextChars);
  }
  const rawToolChars = JSON.stringify(tools).length;
  const before = stats.measure(baselineMessages, baselineTools, { toolDefBaselineChars: rawToolChars });
  const after = stats.measure(optimizedMessages, optimizedTools, { toolDefBaselineChars: rawToolChars });
  const decrease = (a, b) => ({
    chars: a.totalChars - b.totalChars,
    charsPercent: a.totalChars ? Number(((a.totalChars - b.totalChars) * 100 / a.totalChars).toFixed(1)) : 0,
    estimatedTokens: a.estimatedTokens.total - b.estimatedTokens.total,
    estimatedTokensPercent: a.estimatedTokens.total ? Number(((a.estimatedTokens.total - b.estimatedTokens.total) * 100 / a.estimatedTokens.total).toFixed(1)) : 0,
  });
  return {
    methodology: '基线已模拟 PR #1 的工具按需加载；优化版额外延迟 generate_view、压缩能力提示并折叠历史。--demo 是按给定字符基线构造的合成样本，不是线上采样；--input 用于本地原始快照。字符为消息文本内容与 JSON 工具定义长度，不含图片载荷；token 为启发式估算（CJK 字符约 1 token、ASCII 字符约 4 字符/token），接口 usage 才是实测 token。',
    unfilteredSnapshot: { toolCount: tools.length, toolDefChars: rawToolChars },
    baseline: before,
    optimized: after,
    reduction: decrease(before, after),
  };
}

function legacyFacts(tools) {
  const by = { read: [], write: [], destructive: [] };
  for (const tool of tools) {
    const name = tool && tool.function && tool.function.name;
    if (name && name !== 'final_answer') by[agent.toolEffect(name)].push(name);
  }
  const lines = [
    '【你的能力边界（系统按本轮实际提供给你的工具自动生成，是事实）】',
    '- 你能做的事，只有下面这些工具做得到的。工具表里没有的动作你做不到：不能答应用户「我来帮你做」，更不能说自己已经做过了。',
  ];
  if (by.read.length) lines.push('- 只读（查看 / 读取 / 搜索 / 把已有内容发给用户看）：' + by.read.join('、') + '。只读工具不会修改或删除任何东西，不能用来证明「已经改好 / 删掉 / 清空了」。');
  if (by.write.length) lines.push('- 会产生新内容或改变状态：' + by.write.join('、') + '。');
  if (by.destructive.length) lines.push('- 具有删除/高影响能力的工具：' + by.destructive.join('、') + '。这些工具也可能用于只读检查或普通修改；只有本次具体动作会删除数据时，才先核对删除范围并取得明确授权（用户本轮已明确要求的删除无需重复询问）。用户明确授权过的服务器操作必须实际调用对应工具，不得把工具能力误说成不存在；做完只根据真实返回回答。');
  else lines.push('- 删除类工具：本轮没有提供。删除、清空用户已有的文件 / 数据 / 账号内容，你做不到。用户提出时如实说「我做不到」，并告诉他该在界面里怎么自己操作；不要说「我来帮你删」，更不能说「已经删了」。');
  lines.push('- 回复里每一句「已经做了 X」，都要能在你这一轮的工具调用结果里找到对应的成功记录；找不到就不要这样说。');
  return lines.join('\n');
}

function demoInput() {
  const names = [
    'browser', 'web_search', 'analyze_url', 'generate_image', 'generate_view', 'run_code',
    ...Array.from({ length: 29 }, (_, i) => 'tool_' + String(i + 1).padStart(2, '0')),
  ];
  const tools = names.map((name) => ({
    type: 'function',
    function: {
      name,
      description: name === 'generate_image' ? 'Image generation instructions. '.repeat(55)
        : (name === 'generate_view' ? 'Visualization instructions. '.repeat(22) : 'Tool description. '.repeat(2)),
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
  }));
  const jsonChars = () => JSON.stringify(tools).length;
  const toolPad = tools[tools.length - 1].function;
  toolPad.description += 'x'.repeat(Math.max(0, 31400 - jsonChars()));
  if (jsonChars() < 31400) toolPad.description += 'x'.repeat(31400 - jsonChars());

  const oldFacts = legacyFacts(tools);
  const system = oldFacts + ' ' + 'stable system policy. '.repeat(1000);
  const systemContent = system.slice(0, 10300).padEnd(10300, ' ');
  const messages = [{ role: 'system', content: systemContent }, { role: 'user', content: '请核对这些历史任务结果。' }];
  for (let i = 0; i < 24; i++) {
    messages.push({ role: 'user', content: '历史需求摘要。'.repeat(7) });
    messages.push({ role: 'assistant', content: '此前回复摘要。'.repeat(7) });
    messages.push({ role: 'tool', name: 'tool_01', content: '历史工具结果。'.repeat(145) + String(i % 4) });
  }
  return { taskText: '请核对这些历史任务结果。', messages, tools };
}

function main(argv) {
  let input;
  if (argv[0] === '--demo') {
    input = demoInput();
  } else if (argv[0] === '--input' && argv[1]) {
    const inputPath = path.resolve(argv[1]);
    input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } else {
    throw new Error('用法：node scripts/measure-context.js --demo | --input <request.json>');
  }
  if (!Array.isArray(input.messages) || !Array.isArray(input.tools)) throw new Error('输入需包含 messages 和 tools 数组');
  process.stdout.write(JSON.stringify(report(input.messages, input.tools, input.taskText || '', input.maxContextChars), null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { report, demoInput };
