// TTS 真人感发声层（chat/tts-vocal）单元测试
'use strict';
const { describe, test} = require('node:test');
const assert = require('node:assert/strict');

const { prepareTtsText, prepareTtsFull, parseVocalTag, vocalPrefix, cueRenderOf} = require('../chat/tts-vocal');

describe('tts-vocal 非语言声音转换', () => {
test('括号里的声音标记转成官方拟声标签，不再拼字死读', () => {
const out = prepareTtsText('（轻笑）哥哥，你回来啦');
assert.ok(out.includes('[giggles]'), out);
assert.ok(!out.includes('呵呵'), out);
assert.ok(out.includes('哥哥，你回来啦'), out);
});

test('叹气、咳嗽等标记转成官方标签原位发声', () => {
assert.ok(prepareTtsText('唉（叹气）今天好累').includes('[sighing]'));
assert.ok(prepareTtsText('[咳嗽]我没事').includes('[cough]'));
assert.ok(prepareTtsText('（惊呼）你吓我一跳').includes('[gasp]'));
assert.ok(prepareTtsText('（耳语）我小声跟你说').includes('[whispers]'));
});

test('大笑、哭走官方标签；喘息无标签仍走整句表演指令', () => {
const pant = prepareTtsFull('（喘息）跑不动了');
assert.equal(pant.text, '跑不动了');
assert.ok(pant.instruction.includes('喘'), pant.instruction);
const cry = prepareTtsFull('（抽泣）我真的好难过');
assert.ok(cry.text.includes('[crying]'), cry.text);
assert.ok(!cry.text.includes('呜'), cry.text);
const laugh = prepareTtsFull('（大笑）太逗了');
assert.ok(laugh.text.includes('[laughing]'), laugh.text);
assert.ok(!laugh.text.includes('哈哈哈'), laugh.text);
});

test('模型直写的官方标签原样保留，不被当括号内容删掉', () => {
assert.equal(prepareTtsText('[laughing]太逗了'), '[laughing]太逗了');
assert.ok(prepareTtsText('哥哥[giggles]别闹').includes('[giggles]'));
});

test('句首声音标签：喘息走指令，标签型拼到句首', () => {
const byTag = prepareTtsFull('跑不动了', { vocal: ['喘息'] });
assert.ok(byTag.instruction.includes('喘'), byTag.instruction);
const light = prepareTtsFull('哥哥回来了', { vocal: ['轻笑'] });
assert.ok(light.text.startsWith('[giggles]'), light.text);
assert.equal(light.instruction, '');
});

test('叙事性动作描写仍然删掉（发不出声的不能硬读）', () => {
const out = prepareTtsText('（站起来走到窗边，望着远处的洱海发呆了很久）你看，月亮出来了');
assert.equal(out, '你看，月亮出来了');
});

test('普通括号内容（短、非声音）删掉，不误读', () => {
const out = prepareTtsText('这个功能（测试版）还不稳定');
assert.equal(out, '这个功能还不稳定');
});

test('开头的情绪/声音元数据标签被摘掉，不读出来', () => {
const L = '【', R = '】';
    const out = prepareTtsText(L + '情绪：撒娇' + R + '\n' + L + '声：轻笑' + R + '\n哥哥最好了');
assert.equal(out, '哥哥最好了');
});

test('vocal 参数把声音拼到句首', () => {
const out = prepareTtsText('我想你了', { vocal: ['叹气']});
assert.ok(out.startsWith('[sighing]'), out);
});

test('markdown 和 emoji 被清理', () => {
const out = prepareTtsText('**重点**是这个😊，看 https://example.com 这里');
assert.ok(!out.includes('*') &&!out.includes('http'), out);
assert.ok(out.includes('重点是这个'), out);
});
});

describe('tts-vocal 声音标签解析', () => {
test('parseVocalTag 只保留白名单、最多 2 个', () => {
assert.deepEqual(parseVocalTag('轻笑、喘息'), ['轻笑', '喘息']);
assert.deepEqual(parseVocalTag('轻笑,叹气,大笑'), ['轻笑', '叹气']);
assert.deepEqual(parseVocalTag('跳舞、唱歌'), []);
assert.deepEqual(parseVocalTag(''), []);
});

test('cueRenderOf 长名优先、未知返回 null', () => {
assert.equal(cueRenderOf('大笑'), '[laughing]');
assert.equal(cueRenderOf('轻轻一笑'), '[giggles]');
assert.equal(cueRenderOf('走到窗边'), null);
});

test('vocalPrefix 空数组返回空串', () => {
assert.equal(vocalPrefix([]), '');
assert.equal(vocalPrefix(['轻笑']), '[giggles]');
});
});


describe('tts-vocal 语气词发声', () => {
test('括号里的语气词转成发声文本，不再被当叙事动作删掉', () => {
assert.ok(prepareTtsText('（嗯）我知道了').includes('嗯'));
assert.ok(prepareTtsText('（啊）你来了').includes('啊'));
assert.equal(prepareTtsText('（哈）太逗了').includes('哈哈'), true);
assert.ok(prepareTtsText('（嘻）被你发现啦').includes('嘻嘻'));
});

test('单字语气词不误伤普通词', () => {
assert.equal(cueRenderOf('哈尔滨'), null);
assert.equal(cueRenderOf('嗯'), '嗯');
assert.equal(cueRenderOf('哈'), '哈哈');
});

test('parseVocalTag 能解析语气词标签', () => {
assert.deepEqual(parseVocalTag('嗯'), ['嗯']);
assert.deepEqual(parseVocalTag('哈'), ['哈']);
});

test('整条只有一个语气词时扩成叠字', () => {
assert.equal(prepareTtsText('嗯'), '嗯嗯');
assert.equal(prepareTtsText('哈'), '哈哈');
assert.equal(prepareTtsText('嗯，我知道了'), '嗯，我知道了');
});
});

// 邮箱/网址/长数字读法（2026-12-21：含邮箱的句子克隆音色漂移）
assert.equal(prepareTtsText('发到 39991423@qq.com 了'), '发到 三九九九一四二三艾特扣扣点康姆 了');
assert.ok(!/@|\.com/.test(prepareTtsText('邮箱是 abc123@gmail.com')));
assert.ok(prepareTtsText('打开 baili.bond 看看').includes('点'));
assert.ok(!/\d{5,}/.test(prepareTtsText('手机号 13800001111')));
assert.equal(prepareTtsText('验证码 654321'), '验证码 六五四三二一');
assert.ok(prepareTtsText('[laughing]发到 a@b.com').includes('[laughing]'));
