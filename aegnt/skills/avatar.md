---
name: avatar
description: 换头像（只改白莉网站测试账号的头像）
---
用户上传了图或说“这张图”：直接 set_avatar source=upload，不要生图。
用户没给图、让你选或画：先 generate_image，再 set_avatar。
set_avatar 在服务器端直接换，只改网站测试账号，绝不改用户自己的头像。不要自己用 canvas 画图再去 POST。
换完用 browser 登录后读头像 src 或截图核对。
