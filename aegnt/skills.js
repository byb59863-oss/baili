'use strict';
// 技能目录：专用流程放在 aegnt/skills/*.md，不再塞进每个请求的系统提示词。
// 启动时系统提示词里只放“名字 + 一句描述”，模型判断用得上才调用 load_skill 读全文。
// 文件格式：开头 --- name / description --- 之后是正文。新增技能只需往 skills/ 放一个 .md。
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'skills');
let cache = null;

function parse(file) {
  const raw = fs.readFileSync(path.join(DIR, file), 'utf8').replace(/\r\n/g, '\n');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  m[1].split('\n').forEach((ln) => {
    const i = ln.indexOf(':');
    if (i > 0) meta[ln.slice(0, i).trim()] = ln.slice(i + 1).trim();
  });
  const name = meta.name || file.replace(/\.md$/, '');
  return { name, description: meta.description || '', body: m[2].trim() };
}

function all() {
  if (cache) return cache;
  cache = new Map();
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.md')); } catch (_) { /* 没有技能目录就当没有技能 */ }
  for (const f of files) {
    try { const s = parse(f); if (s) cache.set(s.name, s); } catch (e) { console.warn('[skills] 读取失败 ' + f + '：' + String(e.message || e).slice(0, 80)); }
  }
  return cache;
}

function reload() { cache = null; return all().size; }

// 放进系统提示词的目录：每个技能一行
function catalogText() {
  const list = [...all().values()];
  if (!list.length) return '';
  return list.map((s) => '- ' + s.name + '：' + s.description).join('\n');
}

function load(name) {
  const s = all().get(String(name || '').trim());
  if (!s) return { ok: false, error: '没有这个技能。可用：' + [...all().keys()].join('、') };
  return { ok: true, name: s.name, instructions: s.body };
}

function getFunctionDef() {
  return {
    type: 'function',
    function: {
      name: 'load_skill',
      description: '读取某个技能的完整操作说明。任务和系统提示词“技能目录”里某一项相关时先调用，再按说明做；无关就不要调用。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '技能名，见技能目录' } }, required: ['name'] },
    },
  };
}

module.exports = { all, reload, catalogText, load, getFunctionDef };
