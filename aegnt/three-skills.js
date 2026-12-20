'use strict';
/**
 * 3D 页面的通用技术约定（3d-skills/base.md）。
 *
 * 只放骨架、KIT 工具库的 API 和技术约束，不放任何具体物体的写法：
 * 物体长什么样、比例多少、用哪些零件，由模型自己判断，不靠代码里的品类表或关键词去喂。
 * 纯逻辑模块：只读本目录下的 base.md，不依赖浏览器和模型。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '3d-skills', 'base.md');
let cache = null;

/** 返回通用技术约定文本（去掉文件头）。 */
function loadSkills() {
  if (cache === null) {
    const txt = fs.readFileSync(FILE, 'utf8');
    const m = txt.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
    if (!m) throw new Error('3d-skills/base.md 缺少文件头');
    cache = m[1].replace(/\n+$/, '');
  }
  return { names: ['3d-base'], fallback: false, text: cache };
}

module.exports = { loadSkills, FILE };
