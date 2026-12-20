#!/usr/bin/env node
'use strict';
/**
 * P5：构建 three.js 0.187.0 IIFE 全局包。
 * 
 * 使用方式（在有外网的机器上）。构建工具和产物都放在项目目录「外面」，不进 src：
 *   mkdir -p ../three-build && cd ../three-build && npm i three@0.187.0 esbuild   # 装在 src 外面的构建目录（默认 src 同级的 three-build，可用环境变量 THREE_BUILD_DIR 改）
 *   cd <src> && node scripts/build-three-r187.js
 *
 * 产出：<构建目录>/three.r187.bundle.min.js
 * 安装：node scripts/vendor-three.js --from <构建目录>/three.r187.bundle.min.js（装到 <项目根>/vendor/three/，也就是 src 的外面，只改这一个文件）
 * 构建目录用完可以整个删掉；src 里不会出现 node_modules/three、node_modules/esbuild 和打包产物。
 * 
 * 说明：
 * - 导出 three 本体 + OrbitControls + RoundedBoxGeometry + BufferGeometryUtils(含 mergeGeometries) + GLTFExporter
 *   [v40.8.16] + GLTFLoader + RGBELoader（素材模型与 HDR 环境图；KTX2 / Draco 未加入，压缩贴图另行处理）
 * - 以 THREE.OrbitControls / THREE.RoundedBoxGeometry / THREE.mergeGeometries / THREE.GLTFExporter 形式访问
 * - format=iife, global-name=THREE，保持页面里 window.THREE 的用法不变
 * - 渲染器保持 WebGLRenderer，不切 WebGPU/TSL
 * - 版本号锁死 0.187.0
 */

const fs = require('fs');
const path = require('path');
const { swallow } = require('../core/swallow');
const BUILD_DIR = path.resolve(process.env.THREE_BUILD_DIR || path.join(__dirname, '..', '..', 'three-build'));
const esbuild = require(require.resolve('esbuild', { paths: [BUILD_DIR] }));   // 从构建目录找 esbuild（不要求装在 src 里）

// 入口文件内容：导出 three 本体并附加常用 examples 模块
const entryContent = `
// IIFE 的全局名 THREE 取的是本入口模块的「导出」，所以必须把 three 本体用 export * 导出，
// 附加模块用具名导出（不能再写 export default：那样页面里得到的是 THREE.default）。
export * from 'three';
export { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
export { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
export { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
export { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
// [v40.8.16] 素材加载器（真实模型 / HDR 环境图）。vendor-three.js 的 REQUIRED_EXPORTS 不含它们：
// 旧包仍能通过校验，新包里有则 KIT 启用素材加载，没有则退回程序化几何。
export { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
export { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
`;

const entryFile = path.join(BUILD_DIR, '.tmp-three-entry.mjs');   // 入口文件放构建目录里，esbuild 才会从那里的 node_modules 解析 three
const outFile = path.join(BUILD_DIR, 'three.r187.bundle.min.js');

async function build() {
  fs.writeFileSync(entryFile, entryContent);
  try {
    await esbuild.build({
      entryPoints: [entryFile],
      bundle: true,
      format: 'iife',
      globalName: 'THREE',
      minify: true,
      outfile: outFile,
      target: ['es2020'],
      define: {
        // 确保 REVISION 不被 tree-shake
      },
    });
    const stat = fs.statSync(outFile);
    console.log('Build OK: ' + outFile + ' (' + (stat.size / 1024).toFixed(0) + ' KB)');
    console.log('Next step: node scripts/vendor-three.js --from ' + outFile);
  } finally {
    try { fs.unlinkSync(entryFile); } catch (e) { swallow('build-three-r187.cleanup', e); }
  }
}

build().catch((e) => { console.error(e); process.exit(1); });
