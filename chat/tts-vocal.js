/**
* Baili — TTS 真人感发声层（tts-vocal）
*
* 解决的问题（旧链路为什么听起来像机器人、发不出"人声"）：
* 1. 旧 handleTTS 用 stripActions() 处理朗读文本，把所有括号内容一律删掉——
* 模型写出的（轻笑）（叹气）（喘息）这类非语言声音在合成前就被删光了，引擎根本没机会发出来。
* 2. 情绪只剩一个标签，前端传了 emotion 服务器却不用：语速/音调/音量写死，
* "撒娇"和"平静"读出来一个样。
*
* 本模块做两件事（纯函数，无副作用，可单测）：
* A. prepareTtsText()：朗读专用文本预处理。把非语言声音标记转成神经 TTS 能直接
* "演"出来的发声文本（笑声、叹气、喘息、呼吸、抽泣、咳嗽、哈欠、惊呼、亲吻等），
* 叙事性动作描写（站起来、走到窗边）仍然删掉——那种声音发不出来，硬读更出戏；
* markdown、emoji、链接照常清理。
* B. parseVocalTag()：解析回复开头的元数据标签（由 parseReply 调用），
* 白名单过滤后交给前端，前端只在第一段朗读时带给 /api/tts，声音出现在这句话的开头。
*
* 注意（真实感的上限）：最终像不像真人，取决于 TTS 模型档位和音色克隆质量。
* flash 档是速度优先；想要最真，把 config 里的 QWEN_TTS_MODEL 换成非 flash 的高档模型，
* 并用带笑声/气息的录音重新克隆音色——代码层能做的（把声音 cues 送到引擎嘴边）都在这里了。
*/
'use strict';

/** 非语言声音白名单：标记名（可多个别名）→ 发声方式
 * tag = qwen-audio-3.1-tts-flash 官方情感/富语言标签（2026-12-18 实测：写进文本即在该位置
 * 真发出笑声/叹息/倒吸气等声音，不是把「呵呵」当字念；mo 试听确认满意）。
 * 官方标签覆盖不到的（喘息、哈欠）继续走 instruct 整句表演指令；
 * 两者都没有的（亲吻、打嗝、吞咽）才拼发声字。 */
const VOCAL_CUES = [
{ names: ['大笑', '哈哈大笑'], render: '哈哈哈', tag: '[laughing]'},
{ names: ['轻笑', '微笑', '笑', '笑声', '咯咯笑'], render: '呵呵', tag: '[giggles]'},
{ names: ['苦笑', '嗤笑'], render: '呵……', tag: '[snorts]'},
{ names: ['偷笑', '坏笑'], render: '嘿嘿', tag: '[giggles]'},
{ names: ['叹气', '长叹'], render: '唉——', tag: '[sighing]'},
{ names: ['喘息', '喘气', '气喘吁吁', '娇喘'], render: '哈…哈…哈…', instruct: '气喘吁吁地，带着明显的喘息声，断断续续地说'},
{ names: ['呼吸', '深呼吸', '喘口气', '倒吸气', '吸气'], render: '呼……', tag: '[gasp]'},
{ names: ['抽泣', '哭泣', '哭', '呜咽', '委屈'], render: '呜…呜…', tag: '[crying]'},
{ names: ['咳嗽', '咳嗽声'], render: '咳咳', tag: '[cough]'},
{ names: ['清嗓子', '清嗓'], render: '咳咳', tag: '[clears throat]'},
{ names: ['哈欠', '打哈欠'], render: '哈——啊…', instruct: '困倦地打着哈欠，含糊地说'},
{ names: ['惊呼', '惊叫', '吓一跳'], render: '啊！', tag: '[gasp]'},
{ names: ['耳语', '低语', '小声', '悄悄话'], render: '', tag: '[whispers]'},
{ names: ['兴奋', '激动'], render: '', tag: '[excited]'},
{ names: ['生气', '愤怒'], render: '', tag: '[angry]'},
{ names: ['惊慌', '害怕', '慌张'], render: '', tag: '[panicked]'},
{ names: ['颤抖', '发抖'], render: '', tag: '[trembling]'},
{ names: ['大喊', '喊叫'], render: '', tag: '[shouting]'},
{ names: ['难过', '悲伤'], render: '', tag: '[sad]'},
{ names: ['亲吻', '亲亲', '亲一下'], render: '啵'},
{ names: ['哼', '哼声', '撒娇哼'], render: '哼', tag: '[snorts]'},
{ names: ['打嗝'], render: '嗝'},
{ names: ['吞咽', '咽口水'], render: '咕咚'},
// 语气词本身也是声音：模型常把它们写进括号/【声】标签（如（嗯）（啊）），以前不在白名单里会被当叙事动作删掉，
// 等于声音根本没送到引擎。这几个只许整段精确命中（exact），不参与 includes 匹配，免得「哈尔滨」之类被误伤。
{ names: ['嗯'], render: '嗯', exact: true},
{ names: ['啊'], render: '啊', exact: true},
{ names: ['哈'], render: '哈哈', exact: true},
{ names: ['哈哈'], render: '哈哈', tag: '[laughing]', exact: true},
{ names: ['欸', '诶'], render: '欸', exact: true},
{ names: ['哦'], render: '哦', exact: true},
{ names: ['唔'], render: '唔', exact: true},
{ names: ['嘻'], render: '嘻嘻', exact: true},
{ names: ['呵'], render: '呵呵', exact: true},
{ names: ['嘿'], render: '嘿嘿', exact: true},
];

/** 名字 → 声音条目 的查表（长名优先，避免"大笑"被"笑"抢先匹配）
 * 发声优先级：tag（官方拟声标签，原位真发声）> instruct（整句表演指令）> render（拼发声字）。 */

/** 官方标签全集：模型若直接把 [laughing] 这类标签写进正文，原样保留送引擎，不能当括号内容删掉 */
const OFFICIAL_TAGS = new Set([
'gasp', 'sighing', 'clears throat', 'giggles', 'laughing', 'cough', 'snorts',
'sad', 'amazed', 'deep and loud shouting', 'trembling', 'angry', 'excited', 'sarcastic',
'curious', 'like dracula', 'bored', 'tired', 'scornful', 'shouting', 'asmr', 'panicked',
'mischievously', 'empathetic', 'whispers', 'reluctantly', 'crying', 'serious',
'very slowly', 'very fast',
]);
const _cueByName = new Map();
const _exactNames = new Set();   // 只许整段精确命中的名字（单字语气词），不参与 includes 匹配
VOCAL_CUES.slice()
.sort((a, b) => Math.max(...b.names.map((n) => n.length)) - Math.max(...a.names.map((n) => n.length)))
.forEach((c) => c.names.forEach((n) => { if (!_cueByName.has(n)) _cueByName.set(n, c); if (c.exact) _exactNames.add(n); }));

/** 一段括号文字命中的声音条目（没有返回 null）。太长的是叙事动作，不是声音 */
function _cueOf(segment) {
const s = String(segment || '').trim();
if (!s || s.length > 10) return null;
if (_cueByName.has(s)) return _cueByName.get(s);
for (const [name, cue] of _cueByName) {
if (_exactNames.has(name)) continue; // 单字语气词不参与包含匹配，免得"哈尔滨"被误判成笑声
if (s.includes(name)) return cue; // 如"轻轻一笑"命中"笑"
}
return null;
}

/** 一段括号文字是不是"能发出来的声音"：命中白名单返回发声文本，否则返回 null */
function cueRenderOf(segment) {
const c = _cueOf(segment);
return c ? (c.tag || c.render) : null;
}

/** 把这类标签内容解析成白名单内的声音名数组（最多 2 个） */
function parseVocalTag(content) {
const parts = String(content || '').split(/[、,，·\s]+/).map((x) => x.trim()).filter(Boolean);
const out = [];
for (const p of parts) {
for (const c of VOCAL_CUES) {
if (c.names.includes(p) || (!c.exact && c.names.some((n) => p.includes(n)))) { out.push(c.names[0]); break;}
}
if (out.length >= 2) break;
}
return out;
}

/** 声音名数组 → 拼在句首的发声内容，如 ['轻笑','叹气'] → '[giggles][sighing]'；拼字型带逗号停顿 */
function vocalPrefix(vocal) {
if (!Array.isArray(vocal) ||!vocal.length) return '';
const parts = [];
for (const name of vocal.slice(0, 2)) {
const r = cueRenderOf(name);
if (r &&!parts.includes(r)) parts.push(r.startsWith('[') ? r : r + '，');
}
return parts.join('');
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu;

/**
* 朗读文本预处理（替代 TTS 路径上的 stripActions）。
* @param {string} raw 原始回复文本（可含括号动作、markdown、emoji）
* @param {{vocal?: string[]}} [opts] vocal: 开头要加的非语言声音（来自标签）
* @returns {{text: string, instruction: string}} text 是可以直接送合成的纯文本；
* instruction 是喘息/哈欠等无官方标签声音的整句表演指令，没命中时为空串；其余声音以官方标签原位写进 text
*/
function prepareTtsFull(raw, opts = {}) {
let instruction = '';
// 0) 句首声音标签（opts.vocal）：强表演型的成为整句表演指令，轻量的照旧拼发声文本到句首
const lightVocal = [];
for (const name of (Array.isArray(opts.vocal) ? opts.vocal : []).slice(0, 2)) {
const c = _cueByName.get(name);
if (c && c.instruct) { if (!instruction) instruction = c.instruct; }
else lightVocal.push(name);
}
let t = String(raw || '');
// 1) 先摘掉开头的元数据标签（情绪/声音），它们不是正文
t = t.replace(/^\s*【(?:情绪|声音|声)[:：][^】]*】\s*/gm, '');
// 2) 括号/方括号片段：有官方标签的原位插入标签真发声；喘息/哈欠记下表演指令整句演；
 // 其余轻量声音拼发声字；叙事动作删掉。模型直写的官方标签（[laughing] 等）原样保留。
const swap = (seg) => {
const raw = String(seg || '').trim();
if (OFFICIAL_TAGS.has(raw.toLowerCase())) return '[' + raw.toLowerCase() + ']';
const c = _cueOf(seg);
if (!c) return '';
if (c.tag) return c.tag;
if (c.instruct) { if (!instruction) instruction = c.instruct; return ''; }
return '，' + c.render + '，';
};
t = t
.replace(/[（(]([^（）()]*)[）)]/g, (m, seg) => swap(seg))
.replace(/\[([^\[\]]*)\]/g, (m, seg) => swap(seg))
.replace(/【([^】]*)】/g, (m, seg) => swap(seg));
// 3) 清理 markdown、链接、emoji、波浪号（和显示侧 stripActions 保持一致的洁净度）
t = t
.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
.replace(/https?:\/\/\S+/g, '')
.replace(/[#>*`_]+/g, '')
.replace(EMOJI_RE, '')
.replace(/~+/g, '');
// 3.5) 英文词换中文读法：克隆音色读英文时音色漂移、像换了个人（2026-12-18 实测 zip/Claude/bug/API 密集句）。
// 只换常见词的发音，显示文本不动；官方标签 [laughing] 等不含这些词，不受影响。
const EN_READ = { zip:'压缩包', claude:'克劳德', bug:'巴格', api:'接口', gmail:'谷歌邮箱', qq:'扣扣', token:'令牌', github:'给特哈布', x:'埃克斯', twitter:'推特', youtube:'油管', google:'谷歌', openai:'欧喷爱', chatgpt:'聊天吉皮提', deepseek:'深度求索', gemini:'杰米尼', vpn:'梯子', html:'网页', pdf:'皮迪艾夫', ios:'苹果系统', android:'安卓', windows:'视窗', linux:'林纳克斯', mac:'麦克', ip:'地址', url:'链接', wifi:'无线网', usb:'优盘', cpu:'处理器', gpu:'显卡', ai:'人工智能', app:'应用', src:'源码', ok:'好的', hi:'嗨', com:'康姆', cn:'西恩', net:'奈特', org:'欧格', www:'三达不溜', http:'超文本', https:'超文本' };
// 邮箱/网址/长数字：克隆音色读英文符号串必漂移，全部转中文读法（只影响发音，显示不动）
const DIGIT_CN = '零一二三四五六七八九';
const digitsCn = (d) => String(d).split('').map((c) => DIGIT_CN[Number(c)] || c).join('');
const wordCn = (w) => EN_READ[String(w).toLowerCase()] || String(w).split('').join(' ');
const hostCn = (h) => String(h).split('.').map((seg) => /^\d+$/.test(seg) ? digitsCn(seg) : wordCn(seg)).join('点');
// 邮箱：39991423@qq.com → 三九九九一四二三艾特扣扣点康姆
t = t.replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m, local, host) => {
  const l = /^\d+$/.test(local) ? digitsCn(local) : local.split(/[._%+-]/).filter(Boolean).map((seg) => /^\d+$/.test(seg) ? digitsCn(seg) : wordCn(seg)).join('');
  return l + '艾特' + hostCn(host);
});
// 裸域名：www.example.com / baili.bond → 三达不溜点…（须带已知后缀，避免误伤小数/版本号）
t = t.replace(/\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|net|org|bond|io|ai|me|top|xyz|site|app|dev)\b/gi, (m) => hostCn(m));
// 长数字串（≥5 位，如手机号/账号）：逐位中文读，11 位按 3-4-4 分组停顿
t = t.replace(/\d{5,}/g, (d) => d.length === 11
  ? digitsCn(d.slice(0, 3)) + '，' + digitsCn(d.slice(3, 7)) + '，' + digitsCn(d.slice(7))
  : digitsCn(d));
t = t.replace(/@/g, '艾特');
t = t.replace(/[A-Za-z]+/g, (w) => EN_READ[w.toLowerCase()] || w);
// 4) 句首声音（标签里的轻量声音）拼到最前面
t = vocalPrefix(lightVocal) + t.trim();
// 5) 收尾：合并重复标点和多余空格，避免引擎读出怪停顿
t = t
.replace(/\s+/g, ' ')
.replace(/，{2,}/g, '，')
.replace(/^[，,、；;：:\s]+/, '')
.replace(/，([。！？!?])/g, '$1')
.trim();
// 6) 整条回复只有一个语气词时（如就回一个「嗯」）：单字送给引擎容易被读得又短又平，
// 扩成叠字更像真人发出的声音（嗯→嗯嗯、哈→哈哈）。只处理整条就是一个语气词的情况，句子里的不动。
const solo = t.match(/^(嗯|哈)([…。．.!！?？]*)$/);
if (solo) t = solo[1] + solo[1] + solo[2];
return { text: t, instruction };
}

/** 只要文本的旧接口（调用方不关心表演指令时用） */
function prepareTtsText(raw, opts = {}) {
return prepareTtsFull(raw, opts).text;
}

/* 情绪 → 语音参数（EMOTION_VOICE / emotionVoice）已于 2026-12-06 按用户要求删除：
 * 克隆音色对 rate/pitch 偏移极敏感，情绪一变参数就变，听起来像换了个人。
 * 合成参数从此恒定（见 server.js handleTTS），情绪只体现在文本和声音标记里。 */

module.exports = { VOCAL_CUES, cueRenderOf, parseVocalTag, vocalPrefix, prepareTtsText, prepareTtsFull};
