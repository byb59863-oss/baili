// 聊天发言节奏闸：复现 2026-12-01「群里没人理它，它照样一条接一条发」的场景
const assert = require('assert');
const P = require('../aegnt/chat-pacer');
const T0 = 1_700_000_000_000, S = 1000, M = 60 * S;
const known = (streak) => ({ known: true, streak, mine: streak, others: 1 });

// 1) 第一条：放行
assert.strictEqual(P.decide({ now: T0, text: '哈哈在的', sends: [], sense: known(0), memo: {} }).ok, true);
// 2) 长短不管：只管节奏
assert.strictEqual(P.decide({ now: T0, text: '字'.repeat(200), sends: [], sense: known(0), memo: {} }).ok, true);
// 3) 连发太快：拦，并告诉要等几秒
d = P.decide({ now: T0 + 10 * S, text: '嗯', sends: [{ at: T0, text: 'a' }], sense: known(1), memo: {} });
assert.strictEqual(d.ok, false); assert(d.waitMs > 0 && /还要等/.test(d.message));
// 4) 隔够久、但连发 2 条没人理：拦（这是截图里的核心问题）
const two = [{ at: T0, text: 'a' }, { at: T0 + 40 * S, text: 'b' }];
const memo = {};
d = P.decide({ now: T0 + 90 * S, text: '有人吗', sends: two, sense: known(2), memo });
assert.strictEqual(d.ok, false); assert(/还没有别人的回应/.test(d.message));
// 5) 别人开口了（streak 归零）：立刻放行，并清掉计时
d = P.decide({ now: T0 + 100 * S, text: '哈哈真的', sends: two, sense: known(0), memo });
assert.strictEqual(d.ok, true); assert.strictEqual(memo.streakSince, 0);
// 6) 一直没人理：等满 10 分钟才放行一条「搭话」，放行后重新计时
const memo2 = {};
assert.strictEqual(P.decide({ now: T0 + 90 * S, text: 'x', sends: two, sense: known(2), memo: memo2 }).ok, false);
d = P.decide({ now: T0 + 40 * S + 11 * M, text: '在吗', sends: two, sense: known(2), memo: memo2 });
assert.strictEqual(d.ok, true); assert(/放行/.test(d.note));
assert.strictEqual(P.decide({ now: T0 + 40 * S + 11 * M + 60 * S, text: '再来', sends: two.concat([{ at: T0 + 40 * S + 11 * M, text: '在吗' }]), sense: known(3), memo: memo2 }).ok, false);
// 7) 重启后账本是空的：不会永远拦，从第一次发现没人理开始计时
const memo3 = {};
assert.strictEqual(P.decide({ now: T0, text: 'x', sends: [], sense: known(3), memo: memo3 }).ok, false);
assert.strictEqual(P.decide({ now: T0 + 11 * M, text: 'x', sends: [], sense: known(3), memo: memo3 }).ok, true);
// 8) 10 分钟窗口最多 6 条（即使对方一直在回、streak 为 0）
const many = Array.from({ length: 6 }, (_, i) => ({ at: T0 + i * 40 * S, text: 'm' + i }));
d = P.decide({ now: T0 + 6 * 40 * S, text: '嗯', sends: many, sense: known(0), memo: {} });
assert.strictEqual(d.ok, false); assert(/达到上限/.test(d.message));
// 9) 读不出聊天布局：只限频 / 限长，不按「没人理」拦
assert.strictEqual(P.decide({ now: T0 + 90 * S, text: '嗯', sends: two, sense: { known: false }, memo: {} }).ok, true);
// 10) 判断是不是聊天输入框
assert.strictEqual(P.isChatInput({ ph: '发消息…' }, null), true);
assert.strictEqual(P.isChatInput({ ph: '搜索' }, { known: false }), false);
assert.strictEqual(P.isChatInput({ ph: '' }, { known: true }), true);
console.log('ok chat-pacer decide');

// 11) 页面里读头像布局（需要 playwright；没有就跳过）
(async () => {
  let chromium; try { chromium = require('playwright').chromium; } catch (_) { console.log('skip sense（没有 playwright）'); return; }
  const b = await chromium.launch().catch(() => null); if (!b) { console.log('skip sense（浏览器启动不了）'); return; }
  try {
    const pg = await b.newPage({ viewport: { width: 390, height: 800 } });
    const av = (side, i) => '<div class="r ' + side + '"><img class="av" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40"><span class="b">msg' + i + '</span></div>';
    const page = (rows) => '<style>body{margin:0}.hd{position:fixed;top:0;left:0;right:0;height:60px}.hd img{position:absolute;left:10px;top:10px}.r{display:flex;align-items:center;margin:10px 8px}.r.mine{flex-direction:row-reverse}.av{width:40px;height:40px}</style>'
      + '<div class="hd"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="44" height="44"></div><div style="height:70px"></div>' + rows;
    await pg.setContent(page(av('other', 1) + av('mine', 2) + av('mine', 3) + av('mine', 4)));
    let s = await pg.evaluate(P.senseChatInPage);
    assert.strictEqual(s.known, true); assert.strictEqual(s.streak, 3, '末尾连续 3 条是我的（吸顶标题栏头像不算）');
    await pg.setContent(page(av('mine', 1) + av('other', 2)));
    s = await pg.evaluate(P.senseChatInPage); assert.strictEqual(s.streak, 0, '别人说了最后一句');
    await pg.setContent('<p>普通网页</p>');
    s = await pg.evaluate(P.senseChatInPage); assert.strictEqual(s.known, false);
    console.log('ok chat-pacer sense');
  } finally { await b.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
