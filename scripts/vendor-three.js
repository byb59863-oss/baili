#!/usr/bin/env node
'use strict';
/**
 * 安装 three.js r187 本体到 vendor/three/three.r187.min.js，让 3D 页面内联本体、真正离线。
 * r187 没有官方单文件可下载（r160 起删了 build/three.min.js），本体要先用 scripts/build-three-r187.js 打成 IIFE 包。
 *   node scripts/vendor-three.js                 检查本地本体是否就绪、合格
 *   node scripts/vendor-three.js --from <文件>   校验并安装打好的包（three.r187.bundle.min.js）
 */
const V = require('../aegnt/three-vendor');

(async () => {
  const args = process.argv.slice(2);
  const fi = args.indexOf('--from');
  let r;
  if (fi >= 0) {
    if (!args[fi + 1]) { console.error('--from 后面要跟文件路径'); process.exit(2); }
    r = V.installFromFile(args[fi + 1]);
  } else {
    r = await V.ensureThree({ force: args.includes('--force') });
  }
  if (r.ok) {
    console.log(r.skipped ? '已存在，无需下载：' + r.path : '已安装 three r187（' + (r.bytes || 0) + ' 字节）→ ' + r.path + (r.source ? '\n来源：' + r.source : ''));
    return;
  }
  console.error('安装失败：' + (r.reason || (r.errors || []).join('\n')));
  console.error('需要先在有外网的机器上打包：npm i three@0.187.0 esbuild && node scripts/build-three-r187.js，再用 --from three.r187.bundle.min.js 安装（或直接把文件拷到 vendor/three/three.r187.min.js）。');
  process.exit(1);
})();
