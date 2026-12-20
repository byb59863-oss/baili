'use strict';
/* 聊天发言节奏闸（代码层，不靠提示词）。
 *
 * 为什么要有：智能体在群聊 / 私聊输入框里发言时，原来只有「同一条评论别重复发」的账本（sendGuard），
 * 没有任何东西管「现在该不该说话」。于是出现：群里没人理它，它每一轮循环照发一条；一条几十上百字；连着发十几条。
 * 这不是模型笨，而是发消息这个动作本身没有对话状态、没有节奏约束——模型再会写，只要工具允许，它就会发。
 *
 * 这里把「像人那样说话」里能量化的部分变成发送前的硬检查（在浏览器 type 动作里执行，模型绕不过去）：
 *   1. 两条之间至少隔 MIN_GAP_MS；
 *   2. WINDOW_MS 内最多 WINDOW_MAX 条；
 *   3. 我连续发了 MAX_STREAK 条、中间没有任何别人说话 → 停下，等别人开口；等满 NUDGE_AFTER_MS 才允许再发一条；
 * 「有没有人接话」从页面里读：聊天界面每条消息旁有头像，头像在右边 = 我发的，在左边 = 别人发的，
 * 按从上到下的顺序数出末尾连续有几条是我的（senseChat）。读不出来（不是聊天界面 / 没有头像）就只做 1、2，不瞎拦。
 *
 * 纯函数 + 一段页面脚本，不碰网络和数据库，方便单测。 */

const MIN_GAP_MS = 30 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const WINDOW_MAX = 6;
const MAX_STREAK = 2;
const NUDGE_AFTER_MS = 10 * 60 * 1000;
const CHAT_PH_RE = /(发消息|发送消息|输入消息|说点什么|聊天|私信|message|chat|say something)/i;

const secText = (ms) => (ms < 90000 ? Math.max(1, Math.ceil(ms / 1000)) + ' 秒' : Math.ceil(ms / 60000) + ' 分钟');

/** 这个输入框像不像聊天输入框：提示语像聊天，或页面里读出了「左右头像」的聊天布局 */
function isChatInput(target, sense) {
  return CHAT_PH_RE.test(String((target && target.ph) || '')) || !!(sense && sense.known);
}

/** 发送前判断。
 *  sends：这个聊天里我已经发出去的 [{at,text}]（按时间升序）；sense：senseChat 的结果；memo：这个聊天的可变记忆 { streakSince }。
 *  返回 { ok, note?, message?, waitMs? }：ok=false 时 message 是给模型看的拦截原因（事实 + 还要等多久）。 */
function decide({ now, sends, sense, memo }) {
  now = now || Date.now(); sends = Array.isArray(sends) ? sends : []; memo = memo || {};
  const last = sends.length ? sends[sends.length - 1] : null;
  const known = !!(sense && sense.known);
  const streak = known ? Number(sense.streak) || 0 : 0;
  if (last && now - last.at < MIN_GAP_MS) {
    const w = MIN_GAP_MS - (now - last.at);
    return { ok: false, waitMs: w, message: '聊天节奏拦截：' + secText(now - last.at) + '前刚发过一条，距离下一条还要等 ' + secText(w) + '。' };
  }
  const recent = sends.filter((s) => now - s.at < WINDOW_MS);
  if (recent.length >= WINDOW_MAX) {
    const w = WINDOW_MS - (now - recent[0].at);
    return { ok: false, waitMs: w, message: '聊天节奏拦截：' + Math.round(WINDOW_MS / 60000) + ' 分钟内已经发了 ' + recent.length + ' 条，达到上限，还要等 ' + secText(w) + '。' };
  }
  let note = '';
  if (known && streak >= MAX_STREAK) {
    if (!memo.streakSince) memo.streakSince = last ? last.at : now;   // 重启后账本空了：从第一次发现「没人理」开始计时，不会永远拦
    const since = memo.streakSince;
    if (now - since < NUDGE_AFTER_MS) {
      const w = NUDGE_AFTER_MS - (now - since);
      return { ok: false, waitMs: w, message: '聊天节奏拦截：最近连续发了 ' + streak + ' 条，页面上还没有别人的回应；有人说话后可继续，一直没人说话的话还要等 ' + secText(w) + '。' };
    }
    memo.streakSince = now;   // 放行这一条「轻轻搭话」，再重新计时
    note = '（已经很久没人接话，这一条放行）';
  } else if (known && streak < MAX_STREAK) {
    memo.streakSince = 0;
  }
  if (known && streak >= 1 && !note) note = '（群里现状：最近连续发了 ' + streak + ' 条，后面还没有别人说话）';
  return { ok: true, note };
}

/** 在页面里读聊天布局：返回 { known, streak, mine, others }。
 *  做法：找出视口里的头像（近似正方形的 img，宽高 28~96px），不在固定 / 吸顶的标题栏里；中心点在左 25% = 别人，在右 25% = 我；
 *  按从上到下排序，末尾连续的「我」的个数 = 还没人接话的连发条数。少于 2 个头像就认为读不出来。
 *  这个函数会被序列化后在浏览器里执行，不能引用外面的变量。 */
function senseChatInPage() {
  try {
    const vw = window.innerWidth || document.documentElement.clientWidth, vh = window.innerHeight || document.documentElement.clientHeight;
    const out = [], seen = new Set();
    const fixedAncestor = (el) => {
      for (let p = el, i = 0; p && i < 8; p = p.parentElement, i++) {
        const pos = getComputedStyle(p).position;
        if (pos === 'fixed' || pos === 'sticky') return true;
      }
      return false;
    };
    for (const el of document.querySelectorAll('img, [class*="avatar" i], [class*="head-img" i], [class*="headimg" i]')) {
      const r = el.getBoundingClientRect();
      if (r.width < 28 || r.width > 96 || r.height < 28 || r.height > 96) continue;
      const asp = r.width / r.height; if (asp < 0.8 || asp > 1.25) continue;
      if (r.bottom < 0 || r.top > vh) continue;
      const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      if (fixedAncestor(el)) continue;
      const cx = r.left + r.width / 2, key = Math.round(r.top / 4) + ':' + Math.round(cx / 8);
      if (seen.has(key)) continue; seen.add(key);
      const side = cx < vw * 0.25 ? 'other' : (cx > vw * 0.75 ? 'mine' : '');
      if (side) out.push({ top: r.top, side });
    }
    out.sort((a, b) => a.top - b.top);
    const mine = out.filter((x) => x.side === 'mine').length, others = out.length - mine;
    if (out.length < 2 || !mine) return { known: false, streak: 0, mine, others };
    let streak = 0;
    for (let i = out.length - 1; i >= 0 && out[i].side === 'mine'; i--) streak++;
    return { known: true, streak, mine, others };
  } catch (_) { return { known: false, streak: 0, mine: 0, others: 0 }; }
}

module.exports = { decide, isChatInput, senseChatInPage, MIN_GAP_MS, WINDOW_MS, WINDOW_MAX, MAX_STREAK, NUDGE_AFTER_MS, CHAT_PH_RE };
