'use strict';
/* 任务的数据库读写（MySQL）。这里是任务唯一的存放处：不回退到文件，数据库没连上就明确报错。
 * 落库边界脱敏：prompt/title/goal/memo/result/actions/logs 等文本字段入库前统一过 core/redact
 * （卡号/安全码/有效期/密钥不明文落库）。session 等非文本字段不动。 */
const { redact } = require('../core/redact');
const TEXT_FIELDS = new Set(['title', 'prompt', 'goal', 'memo', 'result', 'actions', 'atts']);
function scrubRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = Object.assign({}, row);
  for (const k of Object.keys(out)) if (TEXT_FIELDS.has(k) && typeof out[k] === 'string') out[k] = redact(out[k]);
  return out;
}
function create({ getPool, prefix = 'baili_' }) {
  const T = { tasks: prefix + 'tasks', steps: prefix + 'task_steps', logs: prefix + 'task_logs', files: prefix + 'task_files' };
  const E = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  let ready = null;
  const pool = () => { const p = getPool(); if (!p) throw Object.assign(new Error('数据库没连上，任务功能暂时不可用'), { statusCode: 503 }); return p; };
  function ensure() {
    const p = pool();
    if (!ready) ready = (async () => {
      await p.query(`CREATE TABLE IF NOT EXISTS ${T.tasks} (id VARCHAR(24) PRIMARY KEY, user_sub VARCHAR(191) NOT NULL, title VARCHAR(200) NOT NULL, prompt TEXT NOT NULL,
        type VARCHAR(12) NOT NULL, goal TEXT NULL, schedule VARCHAR(12) NOT NULL DEFAULT '', status VARCHAR(12) NOT NULL, phase VARCHAR(12) NOT NULL DEFAULT '', memo TEXT NULL,
        ask_before INT NOT NULL DEFAULT 1, auto_resume INT NOT NULL DEFAULT 1, model VARCHAR(100) NOT NULL DEFAULT '', session TEXT NULL, host VARCHAR(191) NOT NULL DEFAULT '',
        sec BIGINT NOT NULL DEFAULT 0, tin BIGINT NOT NULL DEFAULT 0, tout BIGINT NOT NULL DEFAULT 0, resumes INT NOT NULL DEFAULT 0, quick_resumes INT NOT NULL DEFAULT 0,
        last_resume_at BIGINT NOT NULL DEFAULT 0, rounds INT NOT NULL DEFAULT 0, errors INT NOT NULL DEFAULT 0, next_run_at BIGINT NOT NULL DEFAULT 0,
        conv VARCHAR(64) NOT NULL DEFAULT '', notified_at BIGINT NOT NULL DEFAULT 0, internal TINYINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, KEY idx_task_user(user_sub, created_at), KEY idx_task_status(status)) ${E}`);
      await p.query(`CREATE TABLE IF NOT EXISTS ${T.steps} (task_id VARCHAR(24) NOT NULL, idx INT NOT NULL, title VARCHAR(300) NOT NULL, \`external\` INT NOT NULL DEFAULT 0,
        status VARCHAR(10) NOT NULL DEFAULT 'todo', attempts INT NOT NULL DEFAULT 0, approved INT NOT NULL DEFAULT 0, result MEDIUMTEXT NULL, actions MEDIUMTEXT NULL, atts MEDIUMTEXT NULL,
        updated_at BIGINT NOT NULL DEFAULT 0, PRIMARY KEY(task_id, idx)) ${E}`);
      try { await p.query(`ALTER TABLE ${T.steps} ADD COLUMN atts MEDIUMTEXT NULL`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // 老表补列：已经有这一列只会报「重复列」，其他错误照常抛
      // 对话派活：conv = 这个任务是从哪段对话派出来的（空 = 老任务，不往对话里送）；notified_at = 上次把结果送进对话的时间
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN conv VARCHAR(64) NOT NULL DEFAULT ''`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN notified_at BIGINT NOT NULL DEFAULT 0`); await p.query(`UPDATE ${T.tasks} SET notified_at=updated_at`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // 第一次加列：已有的任务都算「已通知」，不会一股脑涌进对话
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN internal TINYINT NOT NULL DEFAULT 0`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // 内部自测任务按来源隔离，不参与用户聊天汇报
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN images TEXT NULL`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // 派活附带的用户图片短链接（JSON 数组，/chat-images/...）：执行员每轮带图，amend/resume 不丢
      // 事故中已经进入用户聊天的两条自测任务：按稳定任务 ID 前缀一次性迁移，不能靠标题/memo 关键词推断内部属性。
      await p.query(`UPDATE ${T.tasks} SET internal=1 WHERE id LIKE 'd7486e%' OR id LIKE '9ca902%'`);
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN budget_lvl INT NOT NULL DEFAULT 0`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // （已弃用，保留列）旧预算刹车档位
      try { await p.query(`ALTER TABLE ${T.tasks} ADD COLUMN prog_tok BIGINT NOT NULL DEFAULT 0`); } catch (e) { if (!/duplicate column|exists/i.test(String((e && e.message) || ''))) throw e; }   // 无进展熔断基线：最近一次有实际进展时的累计 token
      await p.query(`CREATE TABLE IF NOT EXISTS ${T.logs} (id BIGINT AUTO_INCREMENT PRIMARY KEY, task_id VARCHAR(24) NOT NULL, at BIGINT NOT NULL, text VARCHAR(500) NOT NULL,
        KEY idx_tasklog(task_id, id)) ${E}`);
      await p.query(`CREATE TABLE IF NOT EXISTS ${T.files} (task_id VARCHAR(24) NOT NULL, name VARCHAR(150) NOT NULL, step_idx INT NOT NULL, content MEDIUMTEXT NOT NULL,
        updated_at BIGINT NOT NULL, PRIMARY KEY(task_id, name)) ${E}`);
    })().catch((e) => { ready = null; throw e; });
    return ready;
  }
  let busy = 0; const waiting = [];   // 任务和聊天共用连接池：任务多的时候最多同时占 3 个连接，免得把聊天挤到“排队已满”
  const q = async (sql, args) => {
    await ensure();
    if (busy >= 3) await new Promise((r) => waiting.push(r)); else busy++;
    try { const [r] = await pool().query(sql, args || []); return r; }
    finally { const next = waiting.shift(); if (next) next(); else busy--; }
  };
  const marks = (a) => a.map(() => '?').join(',');
  const setSql = (patch) => ({ cols: Object.keys(patch).map((k) => '`' + k + '`=?').join(','), vals: Object.values(patch) });   // 列名只来自代码里的固定对象

  return {
    ensure,
    available: () => !!getPool(),
    async insert(t) { t = scrubRow(t); const k = Object.keys(t); await q(`INSERT INTO ${T.tasks} (${k.join(',')}) VALUES (${marks(k)})`, Object.values(t)); },
    async get(id) { return (await q(`SELECT * FROM ${T.tasks} WHERE id=?`, [id]))[0] || null; },
    async listByUser(sub) { return q(`SELECT * FROM ${T.tasks} WHERE user_sub=? ORDER BY created_at DESC LIMIT 200`, [sub]); }, // 创建任务配额仍统计内部任务，避免内部任务绕过存储配额
    async listVisibleByUser(sub) { return q(`SELECT * FROM ${T.tasks} WHERE user_sub=? AND internal=0 ORDER BY created_at DESC LIMIT 200`, [sub]); },
    /** 页面实时跳动用：只取还在动的任务的用量，不读步骤 / 日志 */
    async usageByUser(sub) { return q(`SELECT id, status, phase, sec, tin, tout FROM ${T.tasks} WHERE user_sub=? AND internal=0 AND status IN ('running','confirm','queued')`, [sub]); },
    /** 从对话派出来、还在动的任务（对话里的进度小条 + 前台对话员的「后台任务」清单用） */
    async chatActive(sub) { return q(`SELECT * FROM ${T.tasks} WHERE user_sub=? AND internal=0 AND conv<>'' AND status IN ('queued','running','waiting','confirm') ORDER BY created_at DESC LIMIT 30`, [sub]); },
    /** 从对话派出来、有新结果还没送进对话的任务：做完 / 失败 / 停下来等用户确认 */
    async chatPending(sub) { return q(`SELECT * FROM ${T.tasks} WHERE user_sub=? AND internal=0 AND conv<>'' AND status IN ('done','failed','confirm') AND updated_at>notified_at ORDER BY updated_at ASC LIMIT 10`, [sub]); },
    // 对话上下文只放当前活跃任务和最近结果；paused 留在任务页，不把历史暂停任务塞回对话员的当前话题。
    // 任务页 list 不受影响，
    // 用户在任务页点「继续」恢复旧任务的路径照常。
    async chatRecent(sub, since, conv) { const key = String(conv || '').slice(0, 64); if (!key) return []; return q(`SELECT * FROM ${T.tasks} WHERE user_sub=? AND internal=0 AND conv=? AND (status IN ('queued','running','waiting','confirm') OR (status IN ('failed','done') AND updated_at>?)) ORDER BY created_at DESC LIMIT 12`, [sub, key, since]); },
    async markNotified(sub, ids) { if (!ids.length) return; await q(`UPDATE ${T.tasks} SET notified_at=? WHERE user_sub=? AND internal=0 AND conv<>'' AND id IN (${marks(ids)})`, [Date.now(), sub].concat(ids)); },
    async listByStatus(list) { return q(`SELECT * FROM ${T.tasks} WHERE status IN (${marks(list)}) ORDER BY updated_at ASC LIMIT 500`, list); },
    /** onlyIf：只有当前状态在这些里面才改（防止暂停之后被收尾中的执行覆盖）。返回有没有改到 */
    async update(id, patch, onlyIf) {
      const s = setSql(Object.assign({ updated_at: Date.now() }, scrubRow(patch)));
      const r = await q(`UPDATE ${T.tasks} SET ${s.cols} WHERE id=?` + (onlyIf ? ` AND status IN (${marks(onlyIf)})` : ''), s.vals.concat(id, onlyIf || []));
      return r.affectedRows > 0;
    },
    async addUsage(id, sec, tin, tout) { await q(`UPDATE ${T.tasks} SET sec=sec+?, tin=tin+?, tout=tout+? WHERE id=?`, [sec, tin, tout, id]); },
    /** 刷新会话：只改这个用户还没结束的任务（以前连已完成 / 失败的历史任务一起改写）；传 id 就只改那一个 */
    async setSession(sub, session, host, id) {
      if (id) await q(`UPDATE ${T.tasks} SET session=?, host=? WHERE user_sub=? AND id=?`, [session, host, sub, id]);   // 指定任务（包括要「重试」的失败任务）
      else await q(`UPDATE ${T.tasks} SET session=?, host=? WHERE user_sub=? AND status NOT IN ('done','failed')`, [session, host, sub]);
    },
    async steps(id) { return q(`SELECT * FROM ${T.steps} WHERE task_id=? ORDER BY idx`, [id]); },
    async stepSummary(ids) { return ids.length ? q(`SELECT task_id, idx, title, status, \`external\` FROM ${T.steps} WHERE task_id IN (${marks(ids)}) ORDER BY idx`, ids) : []; },
    async stepActions(ids) { return ids.length ? q(`SELECT task_id, idx, actions FROM ${T.steps} WHERE task_id IN (${marks(ids)}) ORDER BY task_id, idx`, ids) : []; },
    async addStep(id, idx, title, external) { await q(`INSERT INTO ${T.steps} (task_id, idx, title, \`external\`, updated_at) VALUES (?,?,?,?,?)`, [id, idx, redact(String(title || '')), external ? 1 : 0, Date.now()]); },
    async updateStep(id, idx, patch) { const s = setSql(Object.assign({ updated_at: Date.now() }, scrubRow(patch))); await q(`UPDATE ${T.steps} SET ${s.cols} WHERE task_id=? AND idx=?`, s.vals.concat(id, idx)); },
    async removeStepsAfter(id, idx) { await q(`DELETE FROM ${T.steps} WHERE task_id=? AND idx>?`, [id, idx]); },
    async clearSteps(id) { await q(`DELETE FROM ${T.steps} WHERE task_id=?`, [id]); },
    async log(id, text) { await q(`INSERT INTO ${T.logs} (task_id, at, text) VALUES (?,?,?)`, [id, Date.now(), redact(String(text)).slice(0, 480)]); },   // 列宽 500，截到 480 留余量；更长的细节看服务端 trace（core/trace.js）
    async logsAll(id) { return q(`SELECT at, text FROM ${T.logs} WHERE task_id=? ORDER BY id ASC LIMIT 5000`, [id]); },   // 下载执行日志用：完整、按时间正序
    async logs(id) { return q(`SELECT at, text FROM ${T.logs} WHERE task_id=? ORDER BY id DESC LIMIT 40`, [id]); },
    async saveFile(id, name, idx, content) {
      // 一条语句完成覆盖：以前先 DELETE 再 INSERT，两步之间别人读到的是空（审计 STORE-01）。主键是 (task_id, name)
      await q(`INSERT INTO ${T.files} (task_id, name, step_idx, content, updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE step_idx=VALUES(step_idx), content=VALUES(content), updated_at=VALUES(updated_at)`, [id, name, idx, content, Date.now()]);
    },
    async files(id) { return q(`SELECT name, step_idx, updated_at, LENGTH(content) AS size FROM ${T.files} WHERE task_id=? ORDER BY updated_at`, [id]); },
    async file(id, name) { return (await q(`SELECT name, content FROM ${T.files} WHERE task_id=? AND name=?`, [id, name]))[0] || null; },
    /** 一个事务里删完四张表：中途失败整体回滚，不会留下「任务没了、步骤还在」的残片 */
    async remove(id) {
      await ensure();
      const conn = await pool().getConnection();
      try {
        await conn.beginTransaction();
        for (const t of [T.steps, T.logs, T.files]) await conn.query(`DELETE FROM ${t} WHERE task_id=?`, [id]);
        await conn.query(`DELETE FROM ${T.tasks} WHERE id=?`, [id]);
        await conn.commit();
      } catch (e) { try { await conn.rollback(); } catch (_) { /* 连接已断，事务自然作废 */ } throw e; }
      finally { conn.release(); }
    },
  };
}
module.exports = { create };
