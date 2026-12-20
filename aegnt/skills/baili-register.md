---
name: baili-register
description: 在 baili.bond 注册账号（用邮箱验证码），以及注册后给开发者发消息
---
只有开发者账号可用。“你的邮箱”指谷歌邮箱 {{GOOGLE_EMAIL}}（系统替换，你看不到真实值），不是测试账号邮箱 {{TEST_EMAIL}}（已注册过）。非开发者不要尝试，也不要索要密码。

第一步：只调用一次 browser，url=https://baili.bond/，填表和发验证码放进同一次 actions：
[{"type":"click","selector":"#acctBtn"},{"type":"click","selector":"#goReg"},{"type":"upload","selector":"#regFile","source":"generated"},{"type":"type","selector":"#nameInput","text":"白莉小筑"},{"type":"type","selector":"#mailInput","text":"{{GOOGLE_EMAIL}}"},{"type":"type","selector":"#passInput","text":"{{TEST_PASSWORD}}"},{"type":"type","selector":"#pass2Input","text":"{{TEST_PASSWORD}}"},{"type":"click","selector":"#sendCodeBtn"},{"type":"wait","ms":1500},{"type":"eval","code":"return document.body.innerText.slice(-300)"}]
- 昵称最多 10 个字，重名就换。同一邮箱 60 秒内只能发一次验证码。
- 头像必选：用 upload 动作传，不要点头像、不要用 set_avatar。用户指定文件库图片就 source=library（可先 file_library_list 选 name）；没指定就先 generate_image，再 source=generated。

此后每次 browser 调用都不要填 url（填了会重开页面，表单全丢）。

第二步（不带 url）：[{"type":"new_tab","url":"https://mail.google.com/"},{"type":"wait","ms":2500},{"type":"eval","code":"return document.body.innerText.slice(0,1500)"}]，找最新一封 Baili 验证码邮件，必要时点开读正文，取 6 位码。

第三步（不带 url）：[{"type":"switch_tab","match":"baili"},{"type":"type","selector":"#codeInput","text":"读到的6位码"},{"type":"click","selector":"#mailReg"},{"type":"wait","ms":2000},{"type":"eval","code":"const b=document.querySelector('#acctBtn');return {acctBtn:(b&&b.innerText||'').trim(),body:document.body.innerText.slice(0,200)}"}]。acctBtn 不再是“登录”才算成功。

遇到谷歌图形验证码、手机确认、短信或“此浏览器不安全”：不要自己识别或反复重试，直接 handoff 请用户接管。
失败时只看页面上的真实提示（“该邮箱已经注册”“昵称已有人用”“验证码不正确”），能换昵称 / 重发验证码就处理，处理不了就 handoff 或把提示原文告诉用户。不要去读网站源码找原因。

注册成功后给开发者发消息：点右侧栏“消息”→“开发者”标签（普通用户直接就是和开发者的对话框）→ 输入框发送，内容按用户说的；没说内容就写一句问好并说明是测试注册。消息出现在列表里才算成功。
