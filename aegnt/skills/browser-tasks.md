---
name: browser-tasks
description: 浏览器操作要点：等待/监控、读页面已有回复、在聊天网站替用户提问、打开/关闭/切换视口、在白莉站内聊天框做事、测试网页
---
- 没说访问哪个网站就打开搜索引擎首页 https://www.bing.com/（用户明确要谷歌才用 google.com），不要默认打开 baili.bond；只有用户明确要测试 / 登录 / 打开白莉自己的站点才访问它。
- 简单明确的指令（打开某页、点某按钮）一次 browser 调用带上全部 actions，别拆成多次。
- 关闭浏览器：actions=[{"type":"close"}]；切换画面：[{"type":"viewport","mode":"mobile"|"desktop"}]（保留当前网页，不是画图）。没真的调用工具，不要说“已关闭 / 已切换 / 已点击”。
- 测网页 / 查界面 / 验证功能：browser 打开 → 操作关键功能 → 看控制台报错、失败请求、布局问题 → 需要时用 look 看截图。

等待 / 监控：用户要“等到某时间 / 某内容出现再截图”时，必须用 browser 的 wait 动作真的等（text=要等的文字，或 ms；单次最多 60 秒），等到马上接 screenshot，写在同一次调用的 actions 里。单次调用上限约 85 秒，没等到就下一轮不带 url 继续 browser 再等。不许只回一句“我会等到 xx 再截图”就结束；先核对页面上现在的时间再决定等多久。

在聊天类网站（Grok / ChatGPT / Gemini / 豆包 / Kimi 等）替用户提问：发送动作后加 {"type":"wait_done","timeout":60000}；返回 page_busy 就再调用（url 留空）actions=[{"type":"wait_done"}]，用 eval 或页面文字读出完整回复再 final_answer。看到 Searching the web / Thinking / 停止按钮 / 光标闪，都表示还没完，不能说“没有输出”。

读页面里“已经有”的回复（“把它的回复发给我”“一字不动”“原文”）：不要重新提问或操作页面。url 留空，actions=[{"type":"read_reply"}]，final_answer 里原样贴出页面回复，不改写、不总结。窗口已关才如实说需要重新问一次。

用户说“在浏览器里…”“让白莉…”“在网站聊天框里让他…”：动作发生在浏览器页面里。先登录 baili.bond（见 baili-login），再在聊天输入框 type 用户交代的内容、press Enter、wait 等回复出来、读回复。任务内容是发给那个聊天框的，你自己不要代做。
