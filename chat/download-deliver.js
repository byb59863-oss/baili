'use strict';
/* 下载视频 → 主聊天交付（2026-12-18 修「下载好了为什么不发给我」）。
* 根因：聊天钩子只等 60 秒，超时就让模型说「稍后问下好了吗」；后台下完只存文件库，
* 没有任何完成回调往聊天发卡片。60 秒内下完也只靠模型在回复里贴播放链接，不可靠。
* 这里把「下载结果 → 聊天消息（文字+可播放卡片）」做成纯函数，server.js 负责：
* 完成/失败时把消息追加进主聊天（mid 去重），前端轮询合并显示。 */
const cleanName = (t, fb) => String(t || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 60) || fb;

/** 下载结果 r（aegnt-video publicJob）→ 聊天回复 { text, atts}；running 返回 null（还没结果）。 */
function replyOf(r) {
if (!r || typeof r!== 'object') return null;
if (r.state === 'running') return null;
if (r.state === 'failed' || r.ok === false) {
const err = String(r.error || '下载失败').slice(0, 300);
return { text: '这个没下下来：' + err, atts: []};
}
if (r.state!== 'done') return null;
if (r.kind === 'images' && Array.isArray(r.play_paths) && r.play_paths.length) {
const atts = r.play_paths.slice(0, 20).map((u, i) => ({
kind: 'image',
name: cleanName(r.title, '图文') + '_' + String(i + 1).padStart(2, '0') + '.jpg',
url: (r.library_ids && r.library_ids[i])? '/api/wenjian/file?id=' + r.library_ids[i]: u,
}));
return { text: '图文下好了，共 ' + atts.length + ' 张，发你了（也存进了文件→照片缓存，7 天后自动删）。', atts};
}
const name = cleanName(r.title || String(r.file || '').replace(/\.[^.]+$/, ''), '视频');
const ext = (String(r.file || '').match(/\.[a-z0-9]+$/i) || ['.mp4'])[0];
const meta = [r.resolution, r.size].filter(Boolean).join(' · ');
// 优先文件库卡片（缓存 7 天、走 1080 档播放）；没存进库时用下载任务的播放地址兜底
const url = r.library_id? '/api/wenjian/file?id=' + r.library_id + '&orig=video'
: (r.job_id? '/api/video/play/' + r.job_id: '');
const atts = url? [{ kind: 'video', name: name + ext, url, size: Number(r.size_bytes) || 0}]: [];
return { text: '下好了：「' + name + '」' + (meta? '（' + meta + '）': '') + '，发你了，点开就能播（也存进了文件→视频缓存，7 天后自动删）。', atts};
}

/** 追加进主聊天的消息体；mid 按 job 去重，重复回调/问进度不会发两遍。 */
function mainMessage(r, now) {
const rep = replyOf(r);
if (!rep) return null;
return {
role: 'assistant',
content: '\n' + rep.text,
t: Number(now) || Date.now(),
mid: 'dl-' + String(r.job_id || ''),
atts: rep.atts,
model: '系统直达',
};
}

module.exports = { replyOf, mainMessage};
