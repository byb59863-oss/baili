'use strict';
/**
 * P1-片段修复：3D 任务禁止整页重写，只替换有问题的部件。
 *
 * 与 parallel-build.assemble 配合：每个部件在拼装时都带头尾两行标记注释（头：part: id (名字)，尾：/part: id）。
 * 本模块按标记定位并替换，不依赖括号配对（旧版用「第一个换行加右花括号」匹配，
 * 遇到部件函数自身的收尾括号就会截在半截，把页面改坏）。
 *
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const PB = require('./parallel-build');

const ID_RE = /^[a-z0-9_]+$/;

/** 返回部件块在 html 里的 [start, end) 区间；找不到返回 null。 */
function locate(html, partId) {
  const h = String(html || '');
  const id = String(partId || '');
  if (!ID_RE.test(id)) return null;
  const head = new RegExp('/\\* part: ' + id + '(?: \\(([^\\n]*?)\\))? \\*/');
  const m = head.exec(h);
  if (!m) return null;
  const endMark = PB.PART_END(id);
  const endAt = h.indexOf(endMark, m.index);
  if (endAt < 0) return null;
  return { start: m.index, end: endAt + endMark.length, name: m[1] || id };
}

/**
 * 从已拼装的 HTML 里提取指定部件的整块（含头尾标记）。
 * @returns {{ found: boolean, block: string, name?: string }}
 */
function extractPartBlock(html, partId) {
  const loc = locate(html, partId);
  if (!loc) return { found: false, block: '' };
  return { found: true, block: String(html).slice(loc.start, loc.end), name: loc.name };
}

/**
 * 提取部件当前的函数表达式源码（给修复提示词看：更新已有脚本，而不是从零重写）。
 * @returns {{ found: boolean, code: string }}
 */
function extractPartCode(html, partId) {
  const b = extractPartBlock(html, partId);
  if (!b.found) return { found: false, code: '' };
  const n0 = '__pb_' + partId + ' = (\n';   // 新格式：try { __pb_x = (\n代码\n); } catch
  const na = b.block.indexOf(n0), nz = b.block.indexOf('\n); } catch (e)', na);
  if (na >= 0 && nz > na) return { found: true, code: b.block.slice(na + n0.length, nz) };
  const a = b.block.indexOf('const __pb_' + partId + ' = (');   // 旧格式
  const z = b.block.indexOf(');\n  const __pg_' + partId);
  if (a < 0 || z < 0 || z <= a) return { found: false, code: '' };
  return { found: true, code: b.block.slice(a + ('const __pb_' + partId + ' = (').length, z) };
}

/**
 * 用新代码替换指定部件：其余部件、外壳、探针一个字符都不动。
 * @param {string} html - 原 HTML
 * @param {string} partId - 要替换的部件 id
 * @param {string} newCode - 新的函数表达式（以 function(THREE, scene, K, D, C, M) 开头，不含标记）
 * @returns {{ ok: boolean, html: string, error?: string }}
 */
function patchPart(html, partId, newCode) {
  const h = String(html || '');
  const loc = locate(h, partId);
  if (!loc) return { ok: false, html: h, error: '未找到部件 ' + partId + ' 的代码块' };
  const chk = PB.compileCheck(String(newCode || ''));
  if (!chk.ok) return { ok: false, html: h, error: '新代码语法错误：' + chk.error };
  const block = PB.wrapPart({ id: partId, name: loc.name }, String(newCode).trim());
  return { ok: true, html: h.slice(0, loc.start) + block + h.slice(loc.end) };
}

/** 列出 HTML 里所有已拼装的部件 id（按出现顺序）。 */
function listPartIds(html) {
  const ids = [];
  const re = /\/\* part: ([a-z0-9_]+)(?: \([^\n]*?\))? \*\//g;
  const h = String(html || '');
  let m;
  while ((m = re.exec(h))) ids.push(m[1]);
  return [...new Set(ids)];
}

module.exports = { patchPart, extractPartBlock, extractPartCode, listPartIds, locate };
