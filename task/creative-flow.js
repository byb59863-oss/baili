'use strict';

const EXTERNAL_AI = /豆包|copilot|chatgpt|chat\s*gpt|gemini|grok|claude|muse|通义|kimi|deepseek|文心(?:一言)?|元宝|海螺|midjourney|suno|udio|外部\s*ai|ai\s*(?:网站|平台|工具)/i;
const GENERATION = /生成|制作|创作|做(?:一个|一张|一段|一首|个|张|段|首)?|画(?:一个|一张|一幅|个|张|幅)?|写(?:一个|一篇|一段|一首|个|篇|段|首)?|作曲|编曲|绘制|generate|create|make|compose|draw|write/i;
const CREATIVE_TASK = /视频|短片|影像|画|图|图片|插画|海报|封面|文案|文章|故事|歌词|音乐|歌曲|配乐|提示词|video|image|illustration|poster|copy|story|lyrics|music/i;
const DELEGATE_CREATION = /(?:让|叫)\s*(?:豆包|copilot|chat\s*gpt|chatgpt|gemini|grok|claude|muse|通义|kimi|deepseek|文心(?:一言)?|元宝|海螺|midjourney|suno|udio|它|他|外部\s*ai)[^，。；;！？?\n]{0,14}(?:自己|自由发挥|自行|随便想|随便写|自行创作)/i;
const ASSISTANT_CREATION = /(?:提示词|内容|创意|主题|文案|歌词|脚本|画面).{0,12}(?:你|由你|你来|你自己).{0,8}(?:自由发挥|看着办|随便|决定|发挥|构思|写|创作)|(?:你|由你|你来|你自己).{0,8}(?:自由发挥|看着办|自己决定|自己想|自己写|自己创作|自行构思)/i;
const EXECUTION_STAGE = '【智能体定稿已存在：分阶段任务第2步】';

function isAssistantAuthoredExternalCreativeTask(prompt) {
  const text = String(prompt || '');
  return EXTERNAL_AI.test(text)
    && GENERATION.test(text)
    && CREATIVE_TASK.test(text)
    && ASSISTANT_CREATION.test(text)
    && !DELEGATE_CREATION.test(text);
}

function targetName(prompt) {
  const m = String(prompt || '').match(EXTERNAL_AI);
  return m ? m[0] : '外部 AI';
}

function createSteps(prompt) {
  if (!isAssistantAuthoredExternalCreativeTask(prompt)) return null;
  const target = targetName(prompt);
  return [
    { title: '智能体先定稿创作内容', external: false },
    { title: '将定稿交给' + target + '执行生成', external: true },
  ];
}

function authoringInstruction(prompt) {
  return [
    '这是一个分阶段任务的创作准备阶段。只产出最终可交付给目标生成器的完整内容，不要调用工具，不要打开或向任何外部 AI 发送内容。',
    '依据用户原始任务自行选择合适的创意方向，并完成成品：如果是视频提示词，写全主体、场景、动作、镜头运动、光线、风格、时长和画幅；如果是图像提示词，写全主体、构图、场景、光线、风格与画幅；如果是文案、文章、歌词或音乐，则直接写出完整成品，而不是要求另一个 AI 来创作。',
    '输出格式必须是以下两行包围的纯文本成品，分隔标记之间只放成品，不要解释：',
    '--- FINAL CREATIVE PAYLOAD BEGIN ---',
    '（在此写完整成品）',
    '--- FINAL CREATIVE PAYLOAD END ---',
    '用户原始任务：',
    String(prompt || '').slice(0, 6000),
    '创作完成后，在结束标记之后另起一行输出【步骤完成】。',
  ].join('\n');
}

function executionInstruction(prompt, authoredResult) {
  const result = String(authoredResult || '');
  const match = result.match(/--- FINAL CREATIVE PAYLOAD BEGIN ---\s*([\s\S]*?)\s*--- FINAL CREATIVE PAYLOAD END ---/);
  const payload = match ? match[1].trim() : '';
  if (!payload) return '';
  return [
    EXECUTION_STAGE,
    '前置创作步骤已产出最终成品。使用用户指定的目标生成器「' + targetName(prompt) + '」执行生成，选择与成品相符的生成模式。不要把用户原话转交给目标生成器。',
    '【必须提交的智能体定稿内容】',
    payload,
    '【数据交接】将上面的定稿内容原样输入目标生成器；如界面必须带指令，只能表达“按此成品生成”，不可让目标生成器改写、补写或另行创作。',
  ].join('\n');
}

module.exports = {
  EXECUTION_STAGE,
  isAssistantAuthoredExternalCreativeTask,
  createSteps,
  authoringInstruction,
  executionInstruction,
};
