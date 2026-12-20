---
name: baili-login
description: 登录白莉自己的网站 baili.bond（用户说“登录 / 登陆 / 登录你的网站”）
---
账号密码用占位符 {{TEST_EMAIL}} / {{TEST_PASSWORD}}，系统会自动替换，不要向用户索要。

一次 browser 调用完成：url=https://baili.bond/，actions=[{"type":"login"}]。login 动作会按页面和 /api/me 判定，失败直接显示 ✗；返回“已确认登录账号「…」”就是完成了，只要求登录时直接回复用户，不要再点头像、开菜单或 eval 核对。

login 动作不可用时才用旧写法：
[{"type":"click","selector":"#acctBtn"},{"type":"click","selector":"#goLogin"},{"type":"type","selector":"#mailInput","text":"{{TEST_EMAIL}}"},{"type":"type","selector":"#passInput","text":"{{TEST_PASSWORD}}"},{"type":"click","selector":"#mailLogin"},{"type":"wait","ms":1500},{"type":"eval","code":"const p=document.querySelector('#passInput');const b=document.querySelector('#acctBtn');return {formOpen:!!(p&&p.offsetParent),acctBtn:(b&&b.innerText||'').trim()}"}]

判定：返回的 formOpen 为 false 且 acctBtn 不再是“登录”才算成功，否则不许说登录成功。失败就看 actionLog 里哪一步 ✗，只修那一步。#goLogin 点不到，说明已是登录状态或弹窗不同，看返回的页面文字再判断。
