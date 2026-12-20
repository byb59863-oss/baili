'use strict';
// 只实现网页直链测试用到的那几条文件库 SQL 的内存假数据库
module.exports = function fakePool() {
  const rows = [];
  const pool = {
    rows,
    async query(sql, a = []) {
      if (/^(CREATE|ALTER)/.test(sql)) return [[]];
      if (sql.includes('wj_deleted')) return [[]];
      if (sql.startsWith('INSERT INTO')) {
        const k = 'id,owner_key,kind,name,mime,size,sha,source,created_at,tier,tier_at'.split(',');
        rows.push(Object.assign({ gd_id: '' }, Object.fromEntries(k.map((x, i) => [x, a[i]])))); return [{}];
      }
      if (sql.startsWith('DELETE')) { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].owner_key === a[0] && a.slice(1).includes(rows[i].id)) rows.splice(i, 1); return [{}]; }
      if (sql.includes('COUNT(*)')) { const f = rows.filter((r) => r.owner_key === a[0] && (!a[1] || r.tier === a[1])); return [[{ n: f.length, b: f.reduce((s, r) => s + r.size, 0) }]]; }
      if (sql.includes('wj_gdrive')) return [[]];
      if (sql.includes("tier='stash' AND tier_at<?")) return [rows.filter((r) => r.tier === 'stash' && r.tier_at < a[0])];
      if (sql.includes('owner_key=? AND sha=?')) return [rows.filter((r) => r.owner_key === a[0] && r.sha === a[1])];
      if (sql.includes('WHERE id=? AND owner_key=?')) return [rows.filter((r) => r.id === a[0] && r.owner_key === a[1])];
      if (sql.includes('WHERE id=?')) return [rows.filter((r) => r.id === a[0])];
      if (sql.startsWith('SELECT gd_id')) return [[]];
      if (sql.includes('WHERE owner_key=?')) return [rows.filter((r) => r.owner_key === a[0]).slice(0, 500)];
      throw new Error('假数据库不认识：' + sql);
    },
  };
  return pool;
};
