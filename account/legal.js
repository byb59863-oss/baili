/* 隐私政策 / 服务条款：公开页面，不需要登录。
 * 地址：https://baili.bond/privacy 和 https://baili.bond/terms（谷歌控制台「品牌」里填这两个地址）
 * 改内容只改这个文件，重启生效。 */
'use strict';

const UPDATED = '2026 年 12 月 21 日';
const SITE = 'baili.bond';

const PRIVACY = (contact) => `
<p class="meta">最后更新：${UPDATED}</p>
<p>欢迎使用 Baili（${SITE}，以下简称“本站”）。本政策说明本站收集哪些信息、怎么用、存在哪里，以及你如何控制它们。使用本站即表示你了解并同意本政策。</p>

<h2>1. 我们收集的信息</h2>
<ul>
<li><b>账号信息：</b>用谷歌账号登录时，我们收到你的谷歌账号 ID、邮箱、昵称和头像；用邮箱注册时，我们保存邮箱、你设置的昵称和头像，以及加密后的密码（只存哈希，看不到明文）。</li>
<li><b>你的内容：</b>你在本站发送的聊天消息、上传的文件、让 AI 生成的图片 / 网页 / 代码等。</li>
<li><b>登录状态：</b>一个用于保持登录的 Cookie（有效期最长 180 天），用来识别这是你的账号。本站不使用广告 Cookie，也不做广告追踪。</li>
<li><b>谷歌云盘授权令牌：</b>你授权云盘后，我们保存一个长期授权令牌（加密存储），用来在你不在线时也能把你的记录读写到你自己的云盘。</li>
</ul>

<h2>2. 谷歌账号与谷歌云盘（Google user data）</h2>
<p>登录时本站会请求以下权限，你可以在谷歌授权页看到：</p>
<ul>
<li><b>邮箱、基本资料（openid / email / profile）：</b>只用来识别你是谁、显示你的昵称和头像。</li>
<li><b>drive.file：</b>只能访问<b>本站自己创建</b>的文件，也就是云盘里的“Baili 文件库”文件夹。本站看不到、也碰不到你云盘里的其他任何文件。</li>
<li><b>drive.appdata：</b>访问云盘里专属于本站的<b>隐藏应用数据目录</b>（你在云盘界面里看不到），用来保存你的聊天记录。</li>
</ul>
<p>我们对这些数据的用途仅限于向你提供本站功能：显示你的账号、保存和读取你的聊天记录、把你的文件同步到你自己的云盘。我们<b>不会</b>出售这些数据，<b>不会</b>用它们做广告，<b>不会</b>把它们提供给无关的第三方，<b>不会</b>用它们训练 AI 模型，除为提供功能、保障安全或法律要求外，工作人员也不会查看你云盘里的内容。</p>
<p class="en">Baili’s use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

<h2>3. 数据存在哪里</h2>
<ul>
<li><b>聊天记录（谷歌账号用户）：</b>保存在你自己云盘的隐藏应用目录里。本站服务器只在内存中临时缓存，一段时间没使用就会清掉，不会写进服务器硬盘或数据库。</li>
<li><b>聊天记录（邮箱账号用户）：</b>邮箱账号没有谷歌云盘，记录保存在本站服务器的数据库里。</li>
<li><b>保存在本站服务器上的：</b>账号资料、加密后的云盘授权令牌、文件库里的文件（当前页面的文件同时会同步一份到你的云盘；缓存的文件 7 天后自动删除）、聊天里的图片、Agent 任务记录。</li>
<li>聊天时，你发送的内容会经过本站服务器，再发给 AI 模型处理，处理完即返回给你。</li>
</ul>

<h2>4. 第三方 AI 服务</h2>
<p>为了生成回复，你输入的内容（以及你附带的图片、文件）会被发送给第三方 AI 模型服务商，例如 DeepSeek、Google Gemini、Kimi（月之暗面）、智谱、阿里云百炼、中国移动云等，具体取决于你选择的模型。这些服务商按各自的隐私政策处理数据。请不要在聊天里发送你不希望第三方看到的敏感信息（如银行卡号、密码）。</p>

<h2>5. 信息的共享</h2>
<p>除上述 AI 服务商（仅限完成你的请求所必需）、谷歌（云盘存储）之外，我们不会向任何第三方出售、出租或共享你的个人信息，法律要求或为保护本站和用户安全的情形除外。</p>

<h2>6. 你的权利和控制方式</h2>
<ul>
<li><b>断开云盘：</b>在右侧“文件”页点“断开”，我们会先把你云盘里的聊天记录取回本站，再收回授权。你云盘里已有的文件不会被删除。</li>
<li><b>在谷歌那边收回授权：</b>打开 <a href="https://myaccount.google.com/permissions" rel="noopener">myaccount.google.com/permissions</a>，找到本站并移除访问权限。</li>
<li><b>删除对话：</b>在“记录”里删除某个对话，对应文件会从你的云盘里删掉。</li>
<li><b>注销账号：</b>在账号页选择注销，我们会删除你的账号资料、服务器上的全部数据，并清空你云盘隐藏目录里的聊天记录、收回云盘授权。</li>
<li>你也可以通过下面的邮箱联系我们，要求查看、更正或删除你的数据。</li>
</ul>

<h2>7. 安全</h2>
<p>云盘授权令牌使用 AES-256-GCM 加密存储，密码只保存哈希，网站全程使用 HTTPS。但没有任何系统能保证绝对安全，请妥善保管你的账号。</p>

<h2>8. 未成年人</h2>
<p>本站不面向 13 岁以下的儿童，我们不会有意收集他们的个人信息。成人主题内容仅供年满 18 周岁的用户使用；本站当前不执行独立的年龄核验，用户须自行确认已达到法定年龄并遵守所在地法律。</p>

<h2>9. 政策的变更</h2>
<p>我们可能更新本政策，更新后会修改页首的“最后更新”日期。重大变化时会在站内提示。</p>

<h2>10. 联系我们</h2>
<p>有任何问题或请求，请发邮件到：<a href="mailto:${contact}">${contact}</a></p>

<p class="en"><b>Summary (English).</b> Baili (${SITE}) signs you in with Google and, with your consent, asks for Google Drive access limited to (a) files the app itself creates and (b) a hidden app-data folder, where your chat history is stored. We use Google user data only to provide these features, we do not sell it, use it for advertising, or use it to train AI models. Chat messages you send are processed by third-party AI model providers to produce replies. You can disconnect Drive in the app, revoke access at myaccount.google.com/permissions, or delete your account at any time. Contact: ${contact}</p>
`;

const TERMS = (contact) => `
<p class="meta">最后更新：${UPDATED}</p>
<p>欢迎使用 Baili（${SITE}，以下简称“本站”）。注册、登录或使用本站，即表示你同意以下条款。如果不同意，请不要使用。</p>

<h2>1. 服务内容</h2>
<p>本站是一个 AI 聊天与智能体工具，提供对话、文件库、网页和代码生成、行情与量化研究等功能。功能可能随时调整、增加或下线。</p>

<h2>2. 账号</h2>
<ul>
<li>你可以用谷歌账号或邮箱注册。请提供真实有效的信息，并对账号下发生的一切行为负责。</li>
<li>每个账号同时只能在一台手机和一台电脑上保持登录，同类设备新登录会让旧设备下线。</li>
<li>请勿把账号借给他人或转让、出售。发现被盗用请尽快联系我们。</li>
</ul>

<h2>3. 谷歌云盘</h2>
<p>使用谷歌账号登录需要授权谷歌云盘的有限权限（仅限本站创建的文件和隐藏的应用数据目录），你的聊天记录会保存在你自己的云盘里。你的云盘空间、授权状态由你自己和谷歌管理：如果你撤销授权或云盘空间已满，聊天记录可能无法读取或保存。详情见<a href="/privacy">隐私政策</a>。</p>

<h2>4. 你的内容</h2>
<ul>
<li>你发送和上传的内容，权利仍属于你。你授权本站为了向你提供服务（保存、处理、发送给 AI 模型、显示给你）而使用这些内容。</li>
<li>你保证你的内容不侵犯他人权利，并且符合法律法规。</li>
<li>AI 生成的内容可能不准确、不完整，甚至有错误，请自行判断后再使用。</li>
</ul>

<h2>5. 使用规范</h2>
<p>你不得利用本站：</p>
<ul>
<li>从事违法违规活动，或生成、传播违法、侵权、欺诈、骚扰、暴力等内容。本站允许年满 18 周岁的用户创作和处理合法的成人主题内容，但不得涉及未成年人、未经同意的私密影像或性内容、性剥削、胁迫、骚扰、侵犯隐私或其他违法行为；</li>
<li>攻击、入侵、干扰本站或他人的系统，爬取数据，绕过使用限制或额度；</li>
<li>对服务做反向工程、批量注册账号，或用于其他损害本站及其他用户的行为。</li>
</ul>
<p>违反规范时，我们可以不经通知限制、暂停或终止你的账号。</p>

<h2>6. 免费模型与额度</h2>
<p>本站提供的部分免费模型（例如 Gemini 的免费模型）使用站长提供的接口额度，由所有用户共用。额度有限，可能因限流、用完或服务商调整而暂时不可用，我们不保证随时可用。你也可以在“API”页填入自己的 Key 使用其他模型，费用由你与对应服务商结算。</p>

<h2>7. 第三方服务</h2>
<p>本站依赖谷歌、各 AI 模型服务商、币安等第三方服务。它们的可用性、价格和条款由其各自决定，本站不对第三方服务的中断或变化负责。</p>

<h2>8. 行情与量化功能的风险提示</h2>
<p>本站中涉及加密货币行情、回测、策略等内容仅供研究和学习，<b>不构成任何投资建议</b>。数字资产价格波动剧烈，回测结果不代表未来收益，你据此做出的任何交易决定及盈亏由你自行承担。</p>

<h2>9. 免责声明</h2>
<p>本站按“现状”和“可用”提供，不对服务不中断、无错误、或结果准确可靠作出保证。在法律允许的最大范围内，本站对因使用或无法使用本站造成的间接损失、数据丢失、利润损失等不承担责任。</p>

<h2>10. 终止</h2>
<p>你可以随时在账号页注销账号并停止使用。我们也可以在你违反本条款或为维护服务安全时，暂停或终止你的使用。</p>

<h2>11. 条款的变更</h2>
<p>我们可能更新本条款，更新后会修改页首日期。更新后你继续使用本站，视为接受新的条款。</p>

<h2>12. 联系我们</h2>
<p>邮箱：<a href="mailto:${contact}">${contact}</a>　·　<a href="/privacy">隐私政策</a></p>
`;

const PAGES = {
  privacy: { title: '隐私政策 · Baili', h1: '隐私政策', body: PRIVACY },
  terms: { title: '服务条款 · Baili', h1: '服务条款', body: TERMS },
};

function page(kind, contact) {
  const p = PAGES[kind];
  if (!p) return null;
  const other = kind === 'privacy' ? '<a href="/terms">服务条款</a>' : '<a href="/privacy">隐私政策</a>';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${p.title}</title><meta name="robots" content="index,follow">
<style>
:root{--bg:#faf8fd;--card:#fff;--tx:#241c33;--sub:#7d7590;--ln:#ece6f5;--ac:#8a4fd6}
@media (prefers-color-scheme:dark){:root{--bg:#15121c;--card:#1d1928;--tx:#ece8f5;--sub:#a59db8;--ln:#2e2840;--ac:#b98cff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:760px;margin:0 auto;padding:20px 16px 60px}
.top{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;font-size:14px}
.top a{color:var(--ac);text-decoration:none;font-weight:600}
.card{background:var(--card);border:1px solid var(--ln);border-radius:20px;padding:26px 22px;box-shadow:0 10px 30px rgba(90,60,150,.07)}
h1{margin:0 0 4px;font-size:26px;letter-spacing:.3px}
h2{margin:28px 0 8px;font-size:17.5px}
p,li{font-size:15.5px}
ul{padding-left:1.3em;margin:8px 0}li{margin:5px 0}
a{color:var(--ac)}
.meta{color:var(--sub);font-size:13.5px;margin:0 0 14px}
.en{color:var(--sub);font-size:14px;border-left:3px solid var(--ln);padding-left:12px;margin:14px 0}
.foot{margin-top:22px;text-align:center;color:var(--sub);font-size:13px}
</style></head><body><div class="wrap">
<div class="top"><a href="/">← 返回 Baili</a><span>${other}</span></div>
<div class="card"><h1>${p.h1}</h1>${p.body(contact)}</div>
<div class="foot">© Baili · ${SITE}</div>
</div></body></html>`;
}

function body(kind, contact) {
  const p = PAGES[kind];
  return p ? p.body(contact) : '';
}

module.exports = { page, body };
