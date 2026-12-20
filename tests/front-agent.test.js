'use strict';
// 对话员（前台）：指令解析 / 后台任务清单 / 对话背景
const test = require('node:test');
const assert = require('node:assert');
const fa = require('../chat/front-agent');

const LIST = [{ id: 'aaa', title: '雨夜便利店', status: 'running', done: 1, total: 4, sec: 200, memo: '正在搭货架' }, { id: 'bbb', title: '烟花夜空', status: 'done', memo: '做好了' }];

test('派活：标记被取出、从回复里拿掉，默认直接做不问', () => {
  const r = fa.extract('好，我去做了，好了发你。\n【派活：做一个互动烟花夜空网页，点哪里放哪里】', LIST);
  assert.equal(r.text, '好，我去做了，好了发你。');
  assert.equal(r.spawn.length, 1);
  assert.match(r.spawn[0].prompt, /烟花夜空/);
});


test('一次最多 3 件，同样的说明只派一次，多出来的告诉调用方', () => {
  const r = fa.extract('【派活：A】【派活：A】【派活：B】【派活：C】【派活：D】', []);
  assert.deepEqual(r.spawn.map((x) => x.prompt), ['A', 'B', 'C']);
  assert.equal(r.dropped, 1);
});

test('定时：每天 / 每周 / 每月', () => {
  const r = fa.extract('每天早上给你发【定时：每天｜查天气发我】', []);
  assert.equal(r.spawn[0].type, 'schedule'); assert.equal(r.spawn[0].schedule, 'daily');
  assert.equal(fa.extract('【定时：每周|写周报】', []).spawn[0].schedule, 'weekly');
});

test('停止 / 继续 / 同意：编号对应清单，清单里没有的编号忽略', () => {
  const r = fa.extract('好【停止：#1】【继续：#2】【同意：#9】', LIST);
  assert.deepEqual(r.stop, ['aaa']); assert.deepEqual(r.resume, ['bbb']); assert.deepEqual(r.approve, []);
  assert.equal(r.text, '好');
});

test('回复被截断、标记没写完：整段拿掉，不露给用户', () => {
  const r = fa.extract('在做了。\n【派活：做一个很长的网页，要求包括', []);
  assert.equal(r.text, '在做了。'); assert.equal(r.spawn.length, 0);
});

test('任务说明里有换行也能取出', () => {
  const r = fa.extract('ok【派活：第一行\n第二行】', []);
  assert.equal(r.spawn[0].prompt, '第一行\n第二行');
});

test('后台任务清单：没有任务 / 有任务', () => {
  assert.match(fa.statusBlock([]), /没有后台任务/);
  const s = fa.statusBlock(LIST);
  assert.match(s, /#1 「雨夜便利店」 执行中 · 第 2\/4 步 · 已跑 3 分钟 · 最新：正在搭货架/);
  assert.match(s, /#2 「烟花夜空」 已完成/);
});

test('对话原文：最近几句，含用户刚说的这一句（以前被丢掉，导致用户点名的 Muse 没了）', () => {
  const msgs = [{ role: 'user', content: '我喜欢赛博朋克' }, { role: 'assistant', content: '【情绪:平静】\n好呀' }, { role: 'user', content: '做个便利店页面' }];
  const p = fa.withContext('做一个赛博朋克便利店页面', msgs);
  assert.match(p, /用户：我喜欢赛博朋克/); assert.match(p, /助手：好呀/); assert.ok(!/助手：【情绪/.test(p));
  assert.match(p, /用户：做个便利店页面/);
  assert.equal(fa.withContext('x', []), 'x');
});

test('只有指令没有话：补一句；结果消息兜底文字', () => {
  assert.match(fa.fallbackSay(1, 0), /好了发你/); assert.match(fa.fallbackSay(2, 0), /几件/); assert.equal(fa.fallbackSay(0, 0), '');
  assert.match(fa.plainNotice({ status: 'done', title: '便利店', deliver: { text: '页面做好了【步骤完成】' } }), /页面做好了/);
  assert.match(fa.plainNotice({ status: 'failed', title: '便利店', memo: '浏览器打不开' }), /没做成：浏览器打不开/);
});

test('派活可以带短标题：【派活：标题｜说明】', () => {
  const r = fa.extract('在做了。\n【派活：制作互动水族箱网页｜单文件 HTML，内联 CSS 和 JS】\n【派活：只有说明没有标题】', []);
  assert.equal(r.spawn[0].title, '制作互动水族箱网页'); assert.equal(r.spawn[0].prompt, '单文件 HTML，内联 CSS 和 JS');
  assert.equal(r.spawn[1].title, ''); assert.equal(r.spawn[1].prompt, '只有说明没有标题');
});

test('对话员提示词：列出执行员能力，禁止说做不到', () => {
  assert.match(fa.FRONT_NOTE, /文件库/); assert.match(fa.FRONT_NOTE, /不要说「我做不到/); assert.match(fa.FRONT_NOTE, /不算对外操作/);
});


test('漏写派活标记：承诺从文件库随机抽视频时自动补派，不能只口头答应', () => {
  const reply = '行，我再从你文件库里随机抽一个视频给你，这次挑个不一样的。';
  const ex = fa.extract(reply, []);
  const miss = fa.missedSpawn(ex, ex.text, '再随机发一个视频');
  assert.equal(miss, '再随机发一个视频');
  const other = fa.extract('我觉得这个方案不错。', []);
  assert.equal(fa.missedSpawn(other, other.text, '你觉得这个方案怎么样？'), '');
});



test('明确的制作 / 下载 / 服务器操作指令可兜底派活', () => {
  for (const q of [
    '做一个HTML游戏给我',
    '下载小岛经济学电子书给我',
    '把服务器的垃圾文件删了',
    '发一个飞机软件给我',
    '随机从文件库抽一个视频发给我',
    '打开小红书消息，查看群聊10分钟',
  ]) assert.equal(fa.inferActionPrompt(q), q, q);
});

test('能力询问、方法问题、否定句、进度询问不自动派活', () => {
  for (const q of [
    '你能不能下载Telegram？',
    '怎么清理服务器垃圾文件？',
    '为什么下载不了？',
    '不要删除服务器文件',
    '这个任务还要多久？',
    '给我一个建议',
    '你可以帮我做什么？',
  ]) assert.equal(fa.inferActionPrompt(q), '', q);
});


test('同标题任务已在执行时必须明确告知沿用现有任务，不能静默吞掉请求', () => {
  const active = { id: 'task-1', title: '清理服务器垃圾文件', status: 'running' };
  assert.equal(fa.findActiveDuplicate('清理服务器垃圾文件', [active]), active);
  assert.equal(fa.findActiveDuplicate('清理服务器垃圾文件', [{ ...active, status: 'done' }]), null);
  assert.equal(fa.findActiveDuplicate('制作贪吃蛇', [active]), null);
});

test('【修改：#编号｜…】改清单里那件任务，不产生新任务；编号不在清单里就忽略', () => {
  const fa = require('../chat/front-agent');
  const list = [{ id: 'T1', title: '找人聊天', status: 'running' }];
  const ex = fa.extract('好~【修改：#1｜群里找人聊｜去「学生党处对象」群里找人聊天】我改了', list);
  assert.deepEqual(ex.amend, [{ id: 'T1', prompt: '去「学生党处对象」群里找人聊天', title: '群里找人聊' }]);
  assert.equal(ex.spawn.length, 0);
  assert.equal(ex.text, '好~我改了');
  assert.equal(fa.extract('【修改：#9｜x】', list).amend.length, 0);
  assert.equal(fa.extract('我这就去【修改：#1｜没写完', list).text, '我这就去');   // 没写完的标记不露给用户
  assert.equal(fa.missedSpawn(ex, '我这就去改', '是学生党处对象群里'), '', '有修改指令就不补派新任务');
});

test('纠正话术识别 + 只有一件刚派出的活在做时才当成改原任务', () => {
  const fa = require('../chat/front-agent');
  for (const t of ['是学生党处对象群里', '不是，是群', '我说错了', '改成每天', '应该是周五']) assert.equal(fa.looksLikeCorrection(t), true, t);
  for (const t of ['打开小红书', '是的', '是不是已经好了？', '做个贪吃蛇', '谢谢']) assert.equal(fa.looksLikeCorrection(t), false, t);
  const now = Date.now();
  const one = [{ id: 'a', status: 'running', createdAt: now - 60000 }, { id: 'z', status: 'done', createdAt: now - 90000 }];
  assert.equal(fa.pickAmendTarget(one, now).id, 'a');
  assert.equal(fa.pickAmendTarget(one.concat([{ id: 'b', status: 'queued', createdAt: now }]), now), null, '有两件在做：分不清说的是哪件');
  assert.equal(fa.pickAmendTarget([{ id: 'a', status: 'running', createdAt: now - 2 * 3600000 }], now), null, '派出太久了不算');
});

// 2026-12-01：用户说「聊600分钟」，对话员回「你确定?」，用户还没回答任务就开跑了；回复中间还漏出「【情绪:平静】」
test('反问用户时：识别为 asking，派活要改成先问我', () => {
  assert.equal(fa.isAskingBack('等下，600分钟是十个小时欸，你确定?'), true);
  assert.equal(fa.isAskingBack('等下，600分钟是十个小时欸，你确定吗～'), true);
  assert.equal(fa.isAskingBack('好，我去做了，好了发你。'), false);
  assert.equal(fa.isConfirming('600分钟是十个小时欸，你确定?'), true);
  assert.equal(fa.isConfirming('我去弄了，你想要什么风格？'), false, '只是追问细节，不拦派活');
  const ex = fa.extract('【派活：群里聊十小时｜去群里聊600分钟】\n你确定要聊十个小时吗？', []);
  assert.equal(ex.spawn.length, 1); assert.equal(ex.confirming, true);
});
test('情绪标签只留开头，中间的拿掉', () => {
  assert.equal(fa.stripMidEmotion('【情绪:平静】\n行吧。\n【情绪:平静】\n我去弄'), '【情绪:平静】\n行吧。\n我去弄');
  assert.equal(fa.stripMidEmotion('没有标签'), '没有标签');
  assert.ok(!/情绪/.test(fa.extract('行吧\n【情绪:平静】\n我去弄', []).text.replace(/^【情绪[^】]*】/, '')));
});
test('用户答了「确定」、对话员答应去做却没写派活：按确认前那件事补派', () => {
  const msgs = [
    { role: 'user', content: '打开小红书，点消息，去学生党处对象群里聊天，聊600分钟' },
    { role: 'assistant', content: '【情绪:平静】\n等下，600分钟是十个小时欸，你确定?' },
    { role: 'user', content: '确定' },
  ];
  const ex = fa.extract('行吧，我去弄，好了跟你说。', []);
  assert.match(fa.confirmedPrompt(ex, ex.text, msgs), /学生党处对象群里聊天/);
  assert.equal(fa.confirmedPrompt(ex, ex.text, msgs.slice(0, 2).concat([{ role: 'user', content: '先别' }])), '', '不是肯定答复不补派');
  assert.equal(fa.confirmedPrompt(ex, ex.text, [{ role: 'user', content: '确定' }]), '');
});

// 2026-12-01：用户说「用muse做一张图给我」，任务说明被改写成别的内容，而用户刚说的那一句因为 slice(-7,-1) 被丢掉了
test('对话原文带上用户刚说的这一句，原样、不加要求', () => {
  const msgs = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '【情绪:平静】\n嗨' }, { role: 'user', content: '用muse做一张图给我' }];
  const full = fa.withContext('生成一张插画', msgs);
  assert.match(full, /用户：用muse做一张图给我/);
  assert.ok(!/硬性|必须|不要换/.test(full), '不往任务里写「怎么做」的要求');
  assert.equal(fa.withContext('做个网页', []), '做个网页');
});


test('回答助手刚才追问的任务参数：短答案识别为补充，不当成新动作', () => {
  const msgs = [
    { role: 'user', content: '使用muse给我做一张图' },
    { role: 'assistant', content: '好，我用 Muse 给你画一张。不过你还没说要画什么内容，给我个方向吧——比如橘猫在窗台看雨。你说了我就直接开工。' },
    { role: 'user', content: '赛博朋克城市' },
  ];
  assert.equal(fa.clarificationReply(msgs), '赛博朋克城市');
  const tasks = [
    { id: 'same', conv: 'c1', title: '用Muse生成图片', status: 'running', createdAt: Date.now() - 60000 },
    { id: 'other', conv: 'c2', title: '另一个任务', status: 'running', createdAt: Date.now() - 30000 },
  ];
  assert.equal(fa.pickConversationTarget(tasks, 'c1').id, 'same');
  assert.equal(fa.pickConversationTarget(tasks, 'c2').id, 'other');
  assert.equal(fa.pickConversationTarget(tasks, 'c3'), null);
  assert.equal(fa.pickConversationTarget(tasks.concat([{ id: 'second', conv: 'c1', status: 'queued', createdAt: Date.now() }]), 'c1'), null, '同一对话有多个活跃任务时不瞎合并');
});

test('没有助手追问时不把普通用户短句误合并到已有任务', () => {
  assert.equal(fa.clarificationReply([{ role: 'user', content: '做图' }, { role: 'assistant', content: '我去做。' }, { role: 'user', content: '赛博朋克城市' }]), '');
});

// ---- 回归：3 个请求 ≤ 3 个任务；同意 / 继续不新开任务；先问我只认用户亲口说 ----
test('派活关口：纯确认语不新建任务，只批准当前对话里等确认的那一件', () => {
  const list = [{ id: 'a', conv: 'c1', title: '核查服务器根目录文件', status: 'confirm' }, { id: 'b', conv: 'c2', title: '别的对话', status: 'confirm' }];
  const ex = fa.extract('好的，我继续。【派活：核查服务器根目录文件｜检查根目录】', list);
  const g = fa.gateSpawns(ex, { list, conv: 'c1', userText: '同意，继续做' });
  assert.equal(ex.spawn.length, 0);
  assert.deepEqual(ex.approve, ['a']); assert.deepEqual(g.approved, ['a']);
});
test('派活关口：指代已有任务的「继续执行…」被丢弃', () => {
  const list = [{ id: 'a', conv: 'c1', title: '画两张猫的图', status: 'running' }];
  const ex = fa.extract('【派活：继续执行制图与检查任务｜继续把上面的图做完】', list);
  fa.gateSpawns(ex, { list, conv: 'c1', userText: '做完它' });
  assert.equal(ex.spawn.length, 0);
});
test('派活关口：换个说法重复派同一件事 → 并入已有任务；3 个不同请求保持 3 个', () => {
  const list = [{ id: 'a', conv: 'c1', title: '制作互动水族箱网页', status: 'running' }];
  const dup = fa.extract('【派活：做一个互动水族箱网页｜x】', list);
  fa.gateSpawns(dup, { list, conv: 'c1', userText: '再做个水族箱' });
  assert.equal(dup.spawn.length, 0);
  const three = fa.extract('【派活：制作互动水族箱网页｜a】\n【派活：整理本周比特币新闻｜b】\n【派活：核查服务器根目录文件｜c】', []);
  fa.gateSpawns(three, { list: [], conv: 'c1', userText: '做水族箱、整理比特币新闻、查服务器根目录' });
  assert.equal(three.spawn.length, 3);
});

test('确定性直达：「查一下GitHub」这类没说查什么的已知站走 open_site，不派任务', () => {
  assert.deepEqual(fa.directIntent('查一下GitHub'), { kind: 'open_site', url: 'https://github.com/', name: 'GitHub', via: 'registry' });
  assert.equal(fa.directIntent('看一下小红书').kind, 'open_site');
  assert.equal(fa.directIntent('查看知乎').kind, 'open_site');
  assert.deepEqual(fa.directIntent('打开X网站'), { kind: 'open_site', url: 'https://x.com/', name: 'X', via: 'registry' });
  assert.equal(fa.directIntent('打开Instagram').kind, 'open_site');
  assert.deepEqual(fa.directIntent('打开微软'), { kind: 'open_site', url: 'https://www.microsoft.com/', name: '微软', via: 'registry' });
  assert.equal(fa.directIntent('打开苹果').kind, 'open_site');
  assert.equal(fa.directIntent('打开美团').kind, 'open_site');
  assert.equal(fa.directIntent('查一下GitHub上热门的AI项目'), null, '带具体目标的不直达，照旧派活');
});
test('派活关口：说明自认「需求待补充」的派活被丢弃，不空转烧 token', () => {
  const ex = fa.extract('好，我去查。【派活：查看 GitHub 信息｜打开 GitHub 网站，根据用户说的具体想看的内容去查看对应页面。用户具体需求待补充。】', []);
  const g = fa.gateSpawns(ex, { list: [], conv: 'c1', userText: '查一下GitHub' });
  assert.equal(ex.spawn.length, 0);
  assert.match(g.dropped[0], /^vague:/);
});

test('派活关口：用户说打开x、对话员派成小红书时按原话改回 X', () => {
  const ex = fa.extract('好。【派活：打开小红书网页版并登录｜用浏览器打开小红书网页版 https://www.xiaohongshu.com，完成登录操作】', []);
  fa.gateSpawns(ex, { list: [], conv: 'c1', userText: '打开x登录好' });
  assert.equal(ex.spawn.length, 1);
  assert.match(ex.spawn[0].title, /X/);
  assert.doesNotMatch(ex.spawn[0].prompt, /小红书|xiaohongshu/);
  assert.match(ex.spawn[0].prompt, /x\.com/);
});

// 随机发文件承接上文：再发一个/发啊 继承上一次随机指令的类型
{
  const hist = [
    { role: 'user', content: '文件库随机发一个HTML给我' },
    { role: 'assistant', content: '随机给你挑了一个：「青黛商城首页.html」，原文件发你了。' },
  ];
  assert.deepEqual(fa.directIntent('再发一个', hist), { kind: 'random_file', randomKind: 'html', continuation: true });
  assert.deepEqual(fa.directIntent('发啊', hist), { kind: 'random_file', randomKind: 'html', continuation: true });
  assert.deepEqual(fa.directIntent('再来一个', hist), { kind: 'random_file', randomKind: 'html', continuation: true });
  assert.equal(fa.directIntent('再发一个', [{ role: 'user', content: '你好' }]), null, '上文没有随机发文件不触发');
  assert.equal(fa.directIntent('发啊', []), null);
  const histV = [{ role: 'user', content: '随机发一个视频' }, { role: 'assistant', content: '随机给你挑了一个视频：「a.mp4」' }];
  assert.equal(fa.directIntent('换一个', histV).randomKind, 'video');
}
console.log('front-agent continuation tests passed');

// 承诺一致性：答应派活必须能识别（2026-12-21 grok 一例：只答应没派活）
{
  const cases = [
    ['使用grok发一句你好', '好，我就用 Grok 去发一句「你好」。发完跟你说一声。'],
    ['在小红书发个帖子', '在做了，好了发你。'],
    ['给张三发个消息', '好，马上发。'],
    ['用claude写个网页', '好，我这就去做。'],
  ];
  for (const [u, r] of cases) {
    const ex = fa.extract(r, []);
    assert.equal(fa.isCommitPromise(r), true, r);
    assert.ok(fa.missedSpawn(ex, ex.text, u) || fa.inferActionPrompt(u), u + ' 必须能补派');
  }
  assert.equal(fa.isCommitPromise('今天天气不错。'), false);
  assert.equal(fa.isCommitPromise('要我去做吗？'), false, '反问不是承诺');
  assert.equal(fa.inferActionPrompt('你好'), '');
  assert.match(fa.plainNotice({ status: 'failed', title: '邮件', memo: '登录状态失效了' }), /再试一次/);
  assert.match(fa.plainNotice({ status: 'failed', title: 'x', memo: 'Insufficient Balance' }), /余额不足/);
}
console.log('front-agent commit-promise tests passed');

// 当前站点结构化承接：打开Claude后「发一句你好」= 在Claude发，旧话题Grok不覆盖
{
  const hist = [
    { role: "user", content: "使用grok发一句你好" },
    { role: "assistant", content: "好，我就用 Grok 去发一句「你好」。" },
    { role: "user", content: "打开Claude" },
    { role: "assistant", content: "好，已经在浏览器里打开「Claude」了，画面在上面。" },
  ];
  assert.deepEqual(fa.currentSiteFromHistory(hist), { name: "Claude", url: "https://claude.ai/" });
  const act = fa.resolvePageAction("发一句你好", hist, null);
  assert.equal(act.site.name, "Claude"); assert.equal(act.explicit, false);
  assert.equal(fa.resolvePageAction("搜一下天气", hist, null).site.name, "Claude");
  assert.equal(fa.resolvePageAction("点一下发送", hist, null).site.name, "Claude");
  // 点名别的站以点名为准
  const ex1 = fa.resolvePageAction("使用grok发一句你好", hist, null);
  assert.equal(ex1.site.name, "Grok"); assert.equal(ex1.explicit, true);
  // 发文件给我不是页面指令
  assert.equal(fa.resolvePageAction("发给我一个文件", hist, null), null);
  // 模型派成Grok：关口按当前站点改回，回复也改
  const ex = fa.extract("刚才那句是让我用 Grok 发出去的吧？我去发。【派活：用 Grok 发一句你好｜在 Grok https://grok.com/ 发一句你好】", []);
  fa.gateSpawns(ex, { list: [], conv: "main", userText: "发一句你好", history: hist });
  assert.equal(ex.spawn.length, 1);
  assert.match(ex.spawn[0].title, /Claude/); assert.doesNotMatch(ex.spawn[0].title, /Grok/i);
  assert.match(ex.spawn[0].prompt, /claude\.ai/); assert.doesNotMatch(ex.spawn[0].prompt, /grok/i);
  assert.match(ex.text, /Claude/); assert.doesNotMatch(ex.text, /Grok/i);
  // 打开X后发帖 = X；再打开小红书后发帖 = 小红书（最近打开赢）
  const histX = [{ role: "user", content: "打开x" }, { role: "assistant", content: "好，已经在浏览器里打开「x」了" }];
  assert.equal(fa.resolvePageAction("发个帖子", histX, null).site.name, "X");
  const histXhs = histX.concat([{ role: "user", content: "打开小红书" }, { role: "assistant", content: "好，已经在浏览器里打开「小红书」了" }]);
  assert.equal(fa.resolvePageAction("发个帖子", histXhs, null).site.name, "小红书");
  // 浏览器实时状态优先于历史
  assert.equal(fa.resolvePageAction("发一句你好", hist, { name: "ChatGPT", url: "https://chatgpt.com/" }).site.name, "ChatGPT");
  assert.match(fa.currentSiteBlock({ name: "Claude", url: "https://claude.ai/" }), /Claude/);
  assert.equal(fa.siteNameOfUrl("https://claude.ai/chat/1"), "Claude");
}
console.log("front-agent current-site tests passed");

test('站点解析：openai/gpt 直达 ChatGPT，不开搜索页；注册表覆盖常见站', () => {
  assert.deepEqual(fa.directIntent('打开openai'), { kind: 'open_site', url: 'https://chatgpt.com/', name: 'openai', via: 'registry' });
  assert.deepEqual(fa.directIntent('打开gpt'), { kind: 'open_site', url: 'https://chatgpt.com/', name: 'gpt', via: 'registry' });
  assert.equal(fa.directIntent('打开ChatGPT').url, 'https://chatgpt.com/');
  assert.equal(fa.directIntent('打开Claude').url, 'https://claude.ai/');
  assert.equal(fa.directIntent('打开gemini').url, 'https://gemini.google.com/');
  assert.equal(fa.directIntent('打开grok').url, 'https://grok.com/');
  assert.equal(fa.directIntent('打开闲鱼').url, 'https://www.goofish.com/');
  assert.equal(fa.directIntent('打开豆包').url, 'https://www.doubao.com/chat/');
  assert.equal(fa.directIntent('打开kimi').url, 'https://www.kimi.com/');
  assert.equal(fa.directIntent('打开通义').url, 'https://www.qianwen.com/');
  assert.equal(fa.directIntent('打开deepseek').url, 'https://chat.deepseek.com/');
  assert.equal(fa.directIntent('打开12306').url, 'https://www.12306.cn/');
});
test('站点解析：注册表是零模型快速路径；未知站不靠代码猜，放行给模型语义解析', () => {
  assert.equal(fa.directIntent('打开foobarxyz'), null, '未知站放行对话员，由模型给结构化目标');
  assert.equal(fa.directIntent('打开某个不存在的站'), null);
  assert.equal(fa.resolveSiteName('foobarxyz').via, 'guess', '猜 .com 只作模型没给 URL 时的兜底');
  assert.match(fa.resolveSiteName('某个不存在的站').url, /bing\.com\/search/);
  assert.equal(fa.resolveSiteName('example.org').via, 'domain');
  assert.equal(fa.resolveSiteName('openai').via, 'registry');
});
test('模型结构化目标：【打开：名称｜URL】解析+代码校验，派活带 target_url', () => {
  const r = fa.extract('好，打开了。【打开：ChatGPT｜https://chatgpt.com/】', []);
  assert.deepEqual(r.openSite, { name: 'ChatGPT', target_url: 'https://chatgpt.com/' });
  assert.equal(r.text, '好，打开了。');
  assert.equal(fa.extract('【打开：推特｜x.com】', []).openSite.target_url, 'https://x.com/');
  assert.equal(fa.extract('【打开：某站】', []).openSite.target_url, '', '没给 URL 走兜底解析');
  assert.equal(fa.sanitizeTargetUrl('https://127.0.0.1:3000/'), '', 'IP 字面量拒绝');
  assert.equal(fa.sanitizeTargetUrl('http://localhost/admin'), '');
  assert.equal(fa.sanitizeTargetUrl('javascript:alert(1)'), '');
  assert.equal(fa.sanitizeTargetUrl('https://user:pass@evil.com/'), '', '内嵌凭据拒绝');
  const sp = fa.extract('【派活：在X发帖｜打开 https://x.com/ 发一句你好】', []);
  assert.equal(sp.spawn[0].target_url, 'https://x.com/');
});
test('点名站点识别：ASCII 站名按词边界，gpt 不误伤 chatgpt、poe 不误伤 poem', () => {
  assert.equal(fa.explicitSiteIn('使用grok发一句').url, 'https://grok.com/');
  assert.equal(fa.explicitSiteIn('在openai里发').name, 'ChatGPT');
  assert.equal(fa.explicitSiteIn('发一首poem给我'), null);
});
