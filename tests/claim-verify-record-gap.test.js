'use strict';
// 核对员「记录被截断」「未交付」两类条目的处理
const test = require('node:test');
const assert = require('node:assert');
const { claimItemInDraft } = require('../chat/chat-tool-helpers');

const draft = '你上传的压缩包中 env 文件位于 src/.env，内容如下：RESEND_API_KEY=xxx PORT=3000';

test('「读取记录里被截断」是核对员自己没看全，不算回复的错', () => {
  assert.strictEqual(claimItemInDraft('所贴 RESEND_API_KEY 之后的内容在读取记录中被截断，无依据', draft), false);
  assert.strictEqual(claimItemInDraft('执行记录不完整，看不到后半段', draft), false);
});
test('「未交付」「违背意图」照旧保留', () => {
  assert.strictEqual(claimItemInDraft('未交付：用户要的是 .env 文件本身，草稿只贴文本、没发出文件', draft), true);
  assert.strictEqual(claimItemInDraft('违背意图：实际做了X，用户要的是Y', draft), true);
});
test('草稿里真有的说法照旧能匹配', () => {
  assert.strictEqual(claimItemInDraft('env 文件位于 src/.env', draft), true);
  assert.strictEqual(claimItemInDraft('已经把整个服务器重启了', draft), false);
});
