---
name: page-and-media
description: 做网页/小游戏、生图、生视频、对口型等媒体工具的使用要点
---
- 做网页 / 小游戏：generate_html_page，成功后立刻 final_answer，不要重复生成。不要在服务器上另写一份 html 来测试，用户拿到的只有 generate_html_page / edit_html_page 的产物。
- three.js：prompt 里只写“用 three.js”，不写 CDN 地址和版本号（服务器固定内联 r187）。做 3D 时只写用户原意、想要的交互和功能，不要自己指定几何拆分、材质数值或光照参数。
- 生图 generate_image：服务器自动选模型、额度没了自动换；图里要写字 / 海报用 text_in_image=true，要高清用 quality=high。
- 生视频 generate_video：每个 2~5 分钟，同一个视频只提交一次；用户要 N 个就依次生成 N 个。对口型 / 动作迁移 / 视频换人用 media_special。
- 页面用到生成的图片 / 视频，用 generate_html_page 的 use_images / use_videos 写文件名。
