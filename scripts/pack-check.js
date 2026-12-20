#!/usr/bin/env node
/*
 * 发布包检查。
 * 默认模式：拒绝所有实例密钥与私有配置。
 * 私有备份模式：--private-backup 允许根目录 .env 和 config.json（按用户要求随私有交付包保留），
 *               但仍拒绝额外密钥文件、私有数据目录和证书。
 *
 *   node scripts/pack-check.js
 *   node scripts/pack-check.js release.zip
 *   node scripts/pack-check.js --private-backup private-backup.zip
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const PRIVATE_BACKUP = process.argv.includes('--private-backup');
const positional = process.argv.slice(2).filter((x) => x !== '--private-backup');
if (positional.length > 1) {
  console.error('用法：node scripts/pack-check.js [--private-backup] [目录或 zip]');
  process.exit(2);
}
const target = positional[0];
const BAD_ALWAYS = [
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /(^|\/)userkeys\.key$/i,
  /\.pem$/i, /\.key$/i, /\.db$/i, /\.sqlite3?$/i, /\.zip$/i, /\.tar\.gz$/i, /\.apk$/i,
  /\.before-/i, /PRIVATE/i, /(^|\/)persona_[^/]*\.txt$/i,
  /(^|\/)\.baili\//,
  /(^|\/)data\/.*\.(json|db)$/i,
];
// 内容扫描（开源发布）：真实邮箱/手机号/密钥格式零容忍（示例与测试夹具除外）
const CONTENT_BAD = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/, /\bAIza[A-Za-z0-9_-]{20,}\b/, /\bghp_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b1[3-9]\d{9}\b/,
];
const CONTENT_ALLOW = /(13800001111|13999999999|13300000000|13800000000|example|\.test\.|tests?\/|pack-check)/;
const BAD_RELEASE = [/(^|\/)\.env$/, /(^|\/)config\.json$/i];

function walk(dir, base, out) {
  for (const n of fs.readdirSync(dir)) {
    if (n === 'node_modules' || n === '.git') continue;
    const p = path.join(dir, n), rel = path.posix.join(base, n);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { out.push(rel); continue; }
    if (st.isDirectory()) walk(p, rel, out); else out.push(rel);
  }
  return out;
}

let files;
try {
  if (target && /\.zip$/i.test(target)) {
    files = cp.execFileSync('unzip', ['-Z1', target], { encoding: 'utf8' }).split('\n').filter(Boolean);
  } else {
    const root = path.resolve(target || path.join(__dirname, '..'));
    files = walk(root, '', []);
  }
} catch (e) {
  console.error('❌ 无法读取待检查目录/ZIP：' + (e.message || e));
  process.exit(2);
}

const rules = PRIVATE_BACKUP ? BAD_ALWAYS : BAD_ALWAYS.concat(BAD_RELEASE);
// 目录模式下做内容扫描
if (!PRIVATE_BACKUP && !(target && /\.zip$/i.test(target))) {
  const root = path.resolve(target || path.join(__dirname, '..'));
  const badContent = [];
  for (const f of files) {
    if (!/\.(js|json|md|html|txt|example)$/i.test(f) || CONTENT_ALLOW.test(f)) continue;
    let text; try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch (_) { continue; }
    if (CONTENT_BAD.some((re) => re.test(text))) badContent.push(f);
  }
  if (badContent.length) { console.error('❌ 内容扫描未通过（疑似真实密钥/手机号）：\n  ' + badContent.join('\n  ')); process.exit(1); }
}
const hit = files.filter((f) => rules.some((re) => re.test(f)));
if (hit.length) {
  console.error('❌ 检查未通过，发现不应进入' + (PRIVATE_BACKUP ? '私有备份包' : '发布包') + '的文件：\n  ' + hit.join('\n  '));
  process.exit(1);
}
if (PRIVATE_BACKUP) {
  const included = files.filter((f) => /(^|\/)(\.env|config\.json)$/.test(f));
  console.log('⚠️ 私有备份模式：允许保留 ' + included.length + ' 个实例配置文件（不会输出文件内容）。请勿公开分享此 ZIP。');
} else {
  console.log('✅ 默认发布模式：未发现 .env / config.json / 私有密钥文件。');
}
console.log('共检查 ' + files.length + ' 个文件条目。');
