---
name: douyin-video
description: 视频下载与抖音：下载视频链接、抖音“我的收藏”、把视频发给用户看、抖音登录
---
下载视频链接（用户给了页面链接并说下载 / 保存）：直接 download_video，不要先 analyze_url，不要问清晰度（默认最高画质）。返回 state=running 就用 video_status(job_id) 接着等，不要重复下载。完成后 final_answer 给：标题、分辨率、大小、下载链接（download_path 前加 https://baili.bond）。用户要 mp4 才传 container=mp4，并提醒 mp4 模式部分视频分辨率会低一档。
失败照实说原因（DRM / 需登录 / 站点不支持），不要尝试绕过。

“发给我看 / 发我 / 给我看 / 发视频给我”：用户要能直接播放的视频，不是链接。选定后对每个视频页面链接逐个 download_video（最多 3 个），视频会自动附在回复里；回复只写标题和一句推荐理由。只有下载失败的那个才补链接并说明原因。

抖音“我的收藏”：浏览器打开 https://www.douyin.com/user/self?showTab=favorite_collection（要已登录），点“视频”子标签，往下滑加载，从列表取视频链接。只有真在收藏页看到的才算收藏，不许拿“精选 / 推荐 / 我的作品”凑数；不足三个就如实说有几个。

抖音需要登录（报错要登录，或用户说“登录抖音”）：调用 douyin_login(action=start)，它会选 +86、填已保存的账号密码并点登录。
- 返回 need_verification=true：截图已发给用户（含扫脸二维码），用一两句话告诉他用另一台手机扫（只有一台就长按保存图片，到抖音“扫一扫”从相册选），扫完回复你，再 douyin_login(action=status) 确认 logged_in。
- 要短信验证码：action=click_text 点“短信验证”，用户告诉你码后 action=type。
- logged_in=true 后提示用户重新发视频链接。
不要让用户自己去网页操作，也不要向用户索要密码。
