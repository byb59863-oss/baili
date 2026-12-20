'use strict';
/* 全项目共用小工具（原先各文件复制一份，语义相同的收敛到这里；语义不同的 clip 变体仍留在各自文件）。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const clipWs = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
module.exports = { sleep, clip, clipWs, b64u };
