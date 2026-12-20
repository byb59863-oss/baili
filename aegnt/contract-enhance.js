'use strict';
/**
 * P1-契约增强：在 parallel-build 的 dims/units/axes/shared 基础上，
 * 补全「材质色板 + 挂接点 + 包围盒上限」三类契约字段，让并发部件
 * 在开工前就能对齐颜色、装配关系和空间边界，避免互相卡住。
 *
 * 纯逻辑模块：不依赖浏览器和模型。
 */

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/**
 * 规划员写了中文 / 带空格的键（\"表盘中心\"）时不再整条丢掉（实测 6 处被丢，挂接点变 0，各部件失去对齐依据）：
 * 取其中的英文字母数字当键，取不到就按序号起名（prefix_1），原名保留在 label 里给部件模型看。
 * 返回 { key, label }；key 已被占用时加序号。
 */
function safeKey(k, used, prefix) {
  const raw = String(k);
  if (KEY_RE.test(raw) && !used.has(raw)) return { key: raw, label: '' };
  let base = raw.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!base) base = prefix + '_' + (used.size + 1);
  else if (/^\d/.test(base)) base = prefix + '_' + base;
  base = base.slice(0, 28);
  let key = base, n = 2;
  while (used.has(key)) key = base + '_' + (n++);
  return { key, label: KEY_RE.test(raw) ? '' : raw.slice(0, 20) };
}

/**
 * 从规划 JSON 里提取并校验增强契约字段。
 * @param {object} plan - parsePlan 返回的对象（已含 dims/units/axes/shared/parts）
 * @returns {{ contract: object, issues: string[] }}
 */
function extractContract(plan) {
  const issues = [];
  const p = plan && typeof plan === 'object' ? plan : {};
  const contract = {
    dims: p.dims && typeof p.dims === 'object' && !Array.isArray(p.dims) ? p.dims : {},
    units: String(p.units || '场景单位'),
    axes: String(p.axes || 'X 为长度方向，Y 向上，Z 为宽度方向，地面 y=0'),
    shared: String(p.shared || ''),
    palette: {},
    mounts: {},
    bounds: {},
    labels: {},   // 改过名的键：新键 → 规划员原来写的名字（只给部件模型看，不进页面）
  };

  // 材质色板：palette[colorId] = '#rrggbb'
  if (p.palette && typeof p.palette === 'object' && !Array.isArray(p.palette)) {
    for (const [k, v] of Object.entries(p.palette)) {
      if (Object.keys(contract.palette).length >= 32) break;
      if (typeof v !== 'string' || !HEX.test(v)) {
        issues.push(`palette.${k} 必须是 #rrggbb / #rgb 格式，当前 ${v}`);
        continue;
      }
      const sk = safeKey(k, new Set(Object.keys(contract.palette)), 'color');
      if (sk.key !== k) issues.push(`palette 键 "${k}" 不是合法标识符，已改名 ${sk.key}`);
      contract.palette[sk.key] = v;
      if (sk.label) contract.labels['C.' + sk.key] = sk.label;
    }
  }

  // 挂接点：mounts[mountId] = { part: string, position: [x,y,z], normal?: [x,y,z] }
  if (p.mounts && typeof p.mounts === 'object' && !Array.isArray(p.mounts)) {
    for (const [k, v] of Object.entries(p.mounts)) {
      if (Object.keys(contract.mounts).length >= 32) break;
      if (!v || typeof v !== 'object') {
        issues.push(`mounts.${k} 必须是对象 {part, position}`);
        continue;
      }
      const pos = Array.isArray(v.position) && v.position.length === 3 && v.position.every((n) => typeof n === 'number' && isFinite(n));
      if (!pos) {
        issues.push(`mounts.${k}.position 必须是 [x,y,z] 三个有限数`);
        continue;
      }
      const part = String(v.part || '').trim();
      if (!part) {
        issues.push(`mounts.${k}.part 不能为空`);
        continue;
      }
      const mount = { part, position: v.position.map((n) => +n.toFixed(5)) };
      if (Array.isArray(v.normal) && v.normal.length === 3 && v.normal.every((n) => typeof n === 'number' && isFinite(n))) {
        mount.normal = v.normal.map((n) => +n.toFixed(5));
      }
      const sk = safeKey(k, new Set(Object.keys(contract.mounts)), 'mount');
      if (sk.key !== k) issues.push(`mounts 键 "${k}" 不是合法标识符，已改名 ${sk.key}`);
      contract.mounts[sk.key] = mount;
      if (sk.label) contract.labels['M.' + sk.key] = sk.label;
    }
  }

  // 包围盒上限：bounds[partId] = { size: [x,y,z], center?: [x,y,z] }
  if (p.bounds && typeof p.bounds === 'object' && !Array.isArray(p.bounds)) {
    for (const [k, v] of Object.entries(p.bounds)) {
      if (Object.keys(contract.bounds).length >= 32) break;
      if (!v || typeof v !== 'object') {
        issues.push(`bounds.${k} 必须是对象 {size}`);
        continue;
      }
      const size = Array.isArray(v.size) && v.size.length === 3 && v.size.every((n) => typeof n === 'number' && isFinite(n) && n > 0);
      if (!size) {
        issues.push(`bounds.${k}.size 必须是 [x,y,z] 三个正数`);
        continue;
      }
      const bound = { size: v.size.map((n) => +n.toFixed(5)) };
      if (Array.isArray(v.center) && v.center.length === 3 && v.center.every((n) => typeof n === 'number' && isFinite(n))) {
        bound.center = v.center.map((n) => +n.toFixed(5));
      }
      contract.bounds[k] = bound;
    }
  }

  return { contract, issues };
}

/**
 * 把增强契约序列化成给部件模型看的提示片段。
 * 与 parallel-build.describePlan 配合使用：describePlan 输出基础契约，
 * 本函数追加 palette/mounts/bounds 三段。
 */
function describeContract(contract) {
  if (!contract || typeof contract !== 'object') return '';
  const lines = [];
  if (contract.palette && Object.keys(contract.palette).length) {
    lines.push('材质色板 C（所有部件共用，代码里用 C.名字 取色，不要自己另定颜色）：');
    lines.push(Object.entries(contract.palette).map(([k, v]) => k + (contract.labels && contract.labels['C.' + k] ? '（' + contract.labels['C.' + k] + '）' : '') + '=' + v).join('，'));
  }
  if (contract.mounts && Object.keys(contract.mounts).length) {
    lines.push('挂接点 M（部件之间的装配位置：M.名字.position 取坐标 [x,y,z]，有 normal 时 M.名字.normal 取朝向；不要自己算）：');
    lines.push(Object.entries(contract.mounts).map(([k, v]) => {
      let s = k + (contract.labels && contract.labels['M.' + k] ? '（' + contract.labels['M.' + k] + '）' : '') + '→' + v.part + '@[' + v.position.join(',') + ']';
      if (v.normal) s += ' n=[' + v.normal.join(',') + ']';
      return s;
    }).join('；'));
  }
  if (contract.bounds && Object.keys(contract.bounds).length) {
    lines.push('包围盒上限 B（每个部件的几何体不得超过此范围，超出会被确定性检查拦截）：');
    lines.push(Object.entries(contract.bounds).map(([k, v]) => {
      let s = k + ' size=[' + v.size.join(',') + ']';
      if (v.center) s += ' center=[' + v.center.join(',') + ']';
      return s;
    }).join('；'));
  }
  return lines.join('\n');
}

module.exports = { extractContract, describeContract };
