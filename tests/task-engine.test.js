'use strict';
// 后台任务引擎：用内存 SQLite 代替 MySQL（建表语句做最小改写），模型用脚本代替
const test = require('node:test');
const assert = require('node:assert');
let DatabaseSync = null; try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { /* 老版本 Node 没有就跳过 */ }
const storeLib = require('../task/store');
const { createEngine, nextRun, parseMarker, deliveryStatus, stepPrompt } = require('../task/engine');
const CREATIVE_FLOW = require('../task/creative-flow');

function fakePool() {
  const db = new DatabaseSync(':memory:');
  return { async query(sql, args = []) {
    if (/^\s*CREATE/.test(sql)) { db.exec(sql.replace(/ENGINE=.*$/s, '').replace(/,\s*KEY \w+\s*\([^)]*\)/g, '').replace('BIGINT AUTO_INCREMENT PRIMARY KEY', 'INTEGER PRIMARY KEY AUTOINCREMENT')); return [[]]; }
    const st = db.prepare(sql);
    if (/^\s*SELECT/.test(sql)) return [st.all(...args).map((r) => ({ ...r }))];
    return [{ affectedRows: Number(st.run(...args).changes) }];
  },
  async getConnection() { const self = this; return { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, query: (sql, a) => self.query(sql, a) }; } };   // 删任务走事务连接
}
const PLAN = '[{"title":"收集资料"},{"title":"发布到网站","external":true}]';
function setup(model, pool = fakePool(), clock = { t: Date.now() }, isDeveloper = () => false, engineOptions = {}) {
  const store = storeLib.create({ getPool: () => pool });
  const prompts = [];
  const engine = createEngine(Object.assign({ store, now: () => clock.t, isDeveloper, runModel: async (task, o) => { prompts.push(o.prompt); return model(o, task, prompts); } }, engineOptions));
  const drain = async () => { for (let i = 0; i < 6; i++) { await engine.tick(); await engine.idle(); } };
  return { store, engine, prompts, pool, clock, drain };
}
const ok = async (o) => (o.noTools ? { text: PLAN, tokens: { in: 10, out: 2 } } : { text: '好了【步骤完成】', tokens: { in: 100, out: 20 } });
const T = (name, fn) => test(name, { skip: !DatabaseSync }, fn);


T('相同工具的并发调用按 callId 关联，模型过程和各自结果不会串线', async () => {
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"写入网页文件"}]' };
    o.onEvent('model_start', { callId: 'model-1', model: 'test-model', effort: 'low', maxTokens: 4096 });
    o.onEvent('note', { callId: 'model-1', text: '已收到模型请求' });
    o.onEvent('tool_call', { callId: 'write-a', tool: 'write_file', args: { path: 'a.html' } });
    o.onEvent('tool_call', { callId: 'write-b', tool: 'write_file', args: { path: 'b.html' } });
    // 故意倒序返回，验证不是按「最近同名工具」错误配对。
    o.onEvent('observation', { callId: 'write-b', tool: 'write_file', ok: true, preview: 'B 文件写入成功' });
    o.onEvent('observation', { callId: 'write-a', tool: 'write_file', ok: false, preview: 'A 文件写入失败' });
    o.onEvent('model_done', { callId: 'model-1', durationMs: 1234, usage: { total_tokens: 20 } });
    return { text: '已处理【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: '查询东京明天的天气并整理建议' }, '{}', 'h');
  await x.drain();
  const d = await x.engine.detail('a', id);
  assert.equal(d.status, 'done');
  const actions = d.steps[0].actions;
  const byId = new Map(actions.map((a) => [a.callId, a]));
  assert.equal(byId.get('write-a').ok, false);
  assert.match(byId.get('write-a').out, /A 文件写入失败/);
  assert.equal(byId.get('write-b').ok, true);
  assert.match(byId.get('write-b').out, /B 文件写入成功/);
  assert.equal(byId.get('model-1').kind, 'model');
  assert.equal(byId.get('model-1').durationMs, 1234);
  assert.equal(byId.get('model-1').log.lines.some((line) => /已收到模型请求/.test(line)), false, '内部 note 不再进入可见执行日志');
});

T('server_ops 后台 job 完成结果进入动作记录，并重置无进展计数', async () => {
  let execution = 0;
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"清理服务器项目文件和垃圾备份"}]' };
    execution++;
    if (execution === 1) {
      const scanArgs = { action: 'run', args: { cmd: 'find /tmp -type f -mtime +7 -print' } };
      o.onEvent('tool_call', { callId: 'mcp-server-scan-1', tool: 'server_ops', args: scanArgs });
      o.onEvent('observation', { callId: 'mcp-server-scan-1', tool: 'server_ops', ok: true,
        preview: JSON.stringify({ ok: true, completed: true, success: true, exit_code: 0 }) });
      const runArgs = { action: 'run', args: { cmd: 'find /tmp -type f -mtime +7 -delete' } };
      o.onEvent('tool_call', { callId: 'mcp-server-run-1', tool: 'server_ops', args: runArgs });
      o.onEvent('observation', {
        callId: 'mcp-server-run-1', tool: 'server_ops', ok: true,
        preview: JSON.stringify({ ok: true, accepted: true, completed: false, success: null, exit_code: null, job: 'j-test-1', running: true, state: 'running' }),
      });
      const jobArgs = { action: 'job', args: { id: 'j-test-1' } };
      o.onEvent('tool_call', { callId: 'mcp-server-job-1', tool: 'server_ops', args: jobArgs });
      o.onEvent('observation', {
        callId: 'mcp-server-job-1', tool: 'server_ops', ok: true,
        preview: JSON.stringify({ ok: true, accepted: true, completed: false, success: null, exit_code: null, job: 'j-test-1', running: true, state: 'running' }),
      });
      // Same job ID and same arguments on the next poll; only this response proves success.
      o.onEvent('tool_call', { callId: 'mcp-server-job-2', tool: 'server_ops', args: jobArgs });
      o.onEvent('observation', {
        callId: 'mcp-server-job-2', tool: 'server_ops', ok: true,
        preview: JSON.stringify({ ok: true, accepted: true, completed: true, success: true, exit_code: 0, job: 'j-test-1', running: false, state: 'succeeded' }),
      });
      return { text: '命令已执行，继续做删除后复核【无法完成：还需要复查】' };
    }
    const verifyArgs = { action: 'run', args: { cmd: 'find /tmp -type f -mtime +7 -print' } };
    o.onEvent('tool_call', { callId: 'mcp-server-verify-1', tool: 'server_ops', args: verifyArgs });
    o.onEvent('observation', { callId: 'mcp-server-verify-1', tool: 'server_ops', ok: true,
      preview: JSON.stringify({ ok: true, completed: true, success: true, exit_code: 0 }) });
    return { text: '清理后复核完成【步骤完成】' };
  }, undefined, undefined, () => true);
  const id = await x.engine.create('a', { prompt: '清理服务器项目文件和垃圾备份' }, '{}', 'h');
  await x.drain();
  let d = await x.engine.detail('a', id);
  assert.equal(d.status, 'waiting', '后台命令成功完成后，不能被判定为连续无进展失败');
  assert.equal(d.steps[0].attempts, 0, '真实工具进展应重置单步重试计数');
  const actions = d.steps[0].actions;
  assert.equal(actions.length, 4);
  assert.equal(actions[0].ok, true, '删除前扫描成功');
  assert.equal(actions[1].pending, true, 'run 返回 job id 只是已受理，不是命令成功');
  assert.equal(actions[2].pending, true, '尚未完成的 job 轮询不算成功');
  assert.equal(actions[3].ok, true, '最终 job 轮询记录真实成功');
  assert.deepEqual(actions[3].resultMeta, {
    completed: true, success: true, exit_code: 0, job: 'j-test-1', running: false, state: 'succeeded',
  });
  assert.match(actions[3].log.result, /命令执行成功/);
  x.clock.t += 6000;
  await x.drain();
  d = await x.engine.detail('a', id);
  assert.equal(d.status, 'done', '后续复核成功后完成任务');
  assert.equal(execution, 2);
});

T('后台任务不拆步骤：原话一次交给自有执行器', async () => {
  const calls = [];
  const x = setup(async (o) => {
    calls.push({ noTools: !!o.noTools, stepIdx: o.stepIdx, prompt: o.prompt });
    return { text: '已完成【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: '搜索东京今天的新闻并整理重点' }, '{}', 'h');
  await x.drain();
  const t = await x.engine.detail('a', id);
  assert.equal(t.status, 'done');
  assert.equal(t.steps.length, 1, '只有一个步骤，不再拆任务');
  assert.equal(calls.length, 1, '只调用一次执行模型，没有规划调用');
  assert.equal(calls[0].noTools, false, '没有拆步骤的规划调用');
  assert.ok(calls[0].prompt.startsWith('搜索东京今天的新闻并整理重点'), '发给执行器的是用户原话'); assert.match(calls[0].prompt, /【步骤完成】/, '原话后面带完成标记说明，不然做完也被判未完成反复重做');
});

T('外部生成任务先由智能体定稿，再把成品交给目标生成器', async () => {
  const request = '用豆包做一个高质量视频，提示词你自由发挥';
  const payload = '一只银灰色狐狸在雨后京都小巷追逐纸灯笼，镜头低机位平稳跟拍并缓慢环绕，暖色灯笼与冷蓝月光形成对比，电影感写实风格，8 秒，16:9。';
  const calls = [];
  const x = setup(async (o) => {
    calls.push({ noTools: !!o.noTools, prompt: o.prompt });
    if (o.noTools) return { text: '--- FINAL CREATIVE PAYLOAD BEGIN ---\n' + payload + '\n--- FINAL CREATIVE PAYLOAD END ---\n【步骤完成】' };
    return { text: '视频已按定稿提交生成【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: request }, '{}', 'h');
  await x.drain();
  const task = await x.engine.detail('a', id);
  assert.equal(task.status, 'done');
  assert.equal(task.steps.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].noTools, true, '创作阶段不具备浏览器或外部工具');
  assert.match(calls[0].prompt, /用户原始任务：\n用豆包做一个高质量视频，提示词你自由发挥/);
  assert.equal(calls[1].noTools, false);
  assert.match(calls[1].prompt, new RegExp(payload.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(calls[1].prompt, /目标生成器「豆包」/);
  assert.doesNotMatch(calls[1].prompt, /提示词你自由发挥|帮我写提示词|让豆包自由发挥|用户原始任务/);
});

T('明确让外部 AI 自己创作时不拆成智能体先定稿阶段', async () => {
  const request = '让豆包自己自由发挥做个视频';
  assert.equal(CREATIVE_FLOW.isAssistantAuthoredExternalCreativeTask(request), false);
  assert.equal(CREATIVE_FLOW.createSteps(request), null);
  const calls = [];
  const x = setup(async (o) => {
    calls.push({ noTools: !!o.noTools, prompt: o.prompt });
    return { text: '已让豆包自行创作【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: request }, '{}', 'h');
  await x.drain();
  const task = await x.engine.detail('a', id);
  assert.equal(task.status, 'done');
  assert.equal(task.steps.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].noTools, false);
  assert.match(calls[0].prompt, new RegExp(request));
});

T('创意交接适用于文案等非视频任务', () => {
  const request = '用 Gemini 写一篇品牌文案，创意你自由发挥';
  assert.equal(CREATIVE_FLOW.isAssistantAuthoredExternalCreativeTask(request), true);
  assert.deepEqual(CREATIVE_FLOW.createSteps(request).map((s) => s.external), [false, true]);
});

T('缺少可解析的定稿时阻止外部生成器执行', async () => {
  const calls = [];
  const x = setup(async (o) => {
    calls.push({ noTools: !!o.noTools, prompt: o.prompt });
    return { text: '我有一个创意【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: '用豆包做一个高质量视频，提示词你自由发挥' }, '{}', 'h');
  await x.drain();
  const task = await x.engine.detail('a', id);
  assert.equal(task.status, 'failed');
  assert.equal(calls.length, 1, '未生成有效定稿时不调用外部执行阶段');
  assert.equal(calls[0].noTools, true);
  assert.match(task.memo, /未能保存有效的创作定稿/);
});

T('历史 OpenHands 事件仍完整记录与导出；不保存内部思维与密钥', async () => {
  const x = setup(async (o) => {
    o.onEvent('openhands_event', { summary: '运行项目测试', event: { kind: 'ActionEvent', id: 'a-1', source: 'agent', tool_name: 'terminal', action: { kind: 'TerminalAction', command: 'npm test' } } });
    o.onEvent('openhands_event', { summary: '测试通过', event: { kind: 'ObservationEvent', id: 'o-1', source: 'environment', tool_name: 'terminal', observation: { kind: 'TerminalObservation', content: 'tests passed', exit_code: 0 } } });
    o.onEvent('openhands_event', { summary: '任务已完成', event: { kind: 'MessageEvent', id: 'm-1', source: 'agent', message: '任务已完成' } });
    return { text: '已修复并完成测试【步骤完成】', ok: true, verification: 'agent_observations' };
  });
  const id = await x.engine.create('a', { prompt: '修复代码中的错误' }, '{}', 'h');
  await x.drain();
  const d = await x.engine.detail('a', id);
  assert.equal(d.status, 'done');
  const actions = d.steps[0].actions;
  assert.equal(actions.filter((a) => a.kind === 'openhands').length, 3);
  assert.deepEqual(actions.map((a) => a.eventKind), ['ActionEvent', 'ObservationEvent', 'MessageEvent']);
  assert.equal(JSON.stringify(actions).includes('内部思考'), false);
  assert.equal(JSON.stringify(actions).includes('hiddenReasoning'), false);
  const exported = await x.engine.exportLog('a', id);
  assert.match(exported.body, /OpenHands · ActionEvent · terminal/);
  assert.match(exported.body, /OpenHands · ObservationEvent · terminal/);
  assert.match(exported.body, /OpenHands · MessageEvent/);
  assert.match(exported.body, /npm test/);
  assert.doesNotMatch(exported.body, /内部思考|hiddenReasoning|ws_edit|ws_bash/);
});

T('暂停任务会中止传给模型的 AbortSignal，恢复后从断点继续', async () => {
  let firstSignal = null, calls = 0;
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"执行任务"}]' };
    calls++;
    if (calls === 1) {
      firstSignal = o.signal;
      await new Promise((resolve) => {
        if (o.signal.aborted) return resolve();
        o.signal.addEventListener('abort', resolve, { once: true });
      });
      return { text: '中断后不应提交完成标记' };
    }
    return { text: '恢复后完成【步骤完成】' };
  });
  const id = await x.engine.create('a', { prompt: '执行任务' }, '{}', 'h');
  await x.engine.tick();
  for (let i = 0; i < 100 && !firstSignal; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(firstSignal, '步骤模型请求已启动');
  await x.engine.action('a', id, 'pause');
  await x.engine.idle();
  assert.equal(firstSignal.aborted, true);
  assert.equal((await x.engine.detail('a', id)).status, 'paused');
  await x.engine.action('a', id, 'resume');
  await x.drain();
  assert.equal((await x.engine.detail('a', id)).status, 'done');
  assert.equal(calls, 2);
});

T('别人的任务看不到也动不了', async () => {
  const { engine } = setup(ok);
  const id = await engine.create('a', { prompt: 'x' }, '{}', 'h');
  await assert.rejects(engine.detail('b', id), /不存在/);
  await assert.rejects(engine.action('b', id, 'delete'), /不存在/);
  assert.deepEqual(await engine.list('b'), []);
});

T('执行到一半停机：新进程从库里接着做，已发起的操作记录不丢', async () => {
  let release; const hang = new Promise((r) => { release = r; });
  const pool = fakePool();
  const first = setup(async (o) => {
    o.onEvent('tool_call', { tool: 'run_code', args: { code: 'write()', password: 'p@ss' } });
    await hang; return { text: '【步骤完成】' };
  }, pool);
  const id = await first.engine.create('a', { prompt: '整理表格', askBefore: false }, '{}', 'h');
  await first.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  await first.engine.shutdown(); release(); await first.engine.idle();
  assert.equal((await first.store.get(id)).status, 'running');   // 停机不改状态
  const second = setup(ok, pool);
  await second.drain();
  const t = await second.engine.detail('a', id);
  assert.equal(t.status, 'done'); assert.equal(t.resumes, 1);
  assert.ok(second.prompts[0].startsWith('整理表格'), '续跑仍然发用户原话'); assert.match(second.prompts[0], /【步骤完成】/);
  assert.doesNotMatch(second.prompts[0], /p@ss/);
  const acts = t.steps[0].actions;
  assert.ok(acts.some((a) => a.tool === 'run_code'), '停机前已发起的操作记录保留在步骤里');
});


T('关闭自动继续：重启后停在断点', async () => {
  const x = setup(ok);
  const id = await x.engine.create('a', { prompt: 'x', autoResume: false }, '{}', 'h');
  await x.drain();
  assert.equal((await x.store.get(id)).status, 'paused');
});

T('执行中点暂停：收尾的结果不会覆盖暂停状态；继续后做完', async () => {
  let release, calls = 0; const hang = new Promise((r) => { release = r; });
  const x = setup(async (o) => { if (o.noTools) return { text: '[{"title":"做事"}]' }; if (!calls++) await hang; return { text: '【步骤完成】' }; });
  const id = await x.engine.create('a', { prompt: '做事' }, '{}', 'h');
  await x.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  await x.engine.action('a', id, 'pause'); release(); await x.engine.idle();
  let t = await x.engine.detail('a', id);
  assert.equal(t.status, 'paused'); assert.equal(t.done, 0);
  await x.engine.action('a', id, 'resume'); await x.drain();
  assert.equal((await x.engine.detail('a', id)).status, 'done');
});

T('服务器清理：只有删除命令没有扫描和复查时不能标记完成', async () => {
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"清理服务器垃圾文件"}]' };
    o.onEvent('tool_call', { tool: 'server_ops', args: { action: 'run', args: { cmd: 'rm -f /tmp/old-cache.zip' } } });
    o.onEvent('observation', { tool: 'server_ops', ok: true, preview: JSON.stringify({ completed: true, success: true, exit_code: 0 }) });
    return { text: '已经清理干净【步骤完成】' };
  }, undefined, undefined, () => true);
  const id = await x.engine.create('dev', { prompt: '清理服务器垃圾文件' }, '{}', 'h');
  await x.drain();
  const t = await x.engine.detail('dev', id);
  assert.notEqual(t.status, 'done');
  assert.equal(t.done, 0);
});

T('服务器清理：成功扫描、删除和删除后复查都有退出码证据才允许完成', async () => {
  const done = { completed: true, success: true, exit_code: 0, state: 'succeeded' };
  const calls = [
    { action: 'run', args: { cmd: "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name '*.zip' -printf '%p %s\\n'" } },
    { action: 'run', args: { cmd: "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name 'backup-old-*.zip' -delete" } },
    { action: 'run', args: { cmd: "find /www/wwwroot/baili.bond -maxdepth 1 -type f -name '*.zip' -printf '%p %s\\n'" } },
  ];
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"清理多余备份压缩包"}]' };
    for (const args of calls) {
      o.onEvent('tool_call', { tool: 'server_ops', args });
      o.onEvent('observation', { tool: 'server_ops', ok: true, preview: JSON.stringify(done) });
    }
    return { text: '多余备份已清理并复查【步骤完成】' };
  }, undefined, undefined, () => true);
  const id = await x.engine.create('dev', { prompt: '清理多余备份 ZIP，不要动 SRC 目录' }, '{}', 'h');
  await x.drain();
  const t = await x.engine.detail('dev', id);
  assert.equal(t.status, 'done');
  assert.equal(t.done, 1);
});

T('没有完成标记不算完成：试 3 次后失败', async () => {
  const x = setup(async (o) => ({ text: o.noTools ? '[{"title":"做事"}]' : '我去做啦' }));
  const id = await x.engine.create('a', { prompt: '做事' }, '{}', 'h');
  for (let i = 0; i < 4; i++) { await x.drain(); x.clock.t += 60000; }
  const t = await x.engine.detail('a', id);
  assert.equal(t.status, 'failed'); assert.equal(t.done, 0);
});

T('目标任务：核对未达成就不标完成', async () => {
  const x = setup(async (o) => (o.noTools ? { text: '[{"title":"查物流"}]' } : /^核对/.test(o.prompt) ? { text: '【未达成：还没签收】' } : { text: '【步骤完成】' }));
  const id = await x.engine.create('a', { prompt: '等签收', type: 'goal', goal: '已签收' }, '{}', 'h');
  await x.drain();
  const t = await x.engine.detail('a', id);
  assert.equal(t.status, 'waiting'); assert.equal(t.total, 2);
});

T('定时时间按北京时间；标记取最后一个', async () => {
  const now = Date.UTC(2026, 10, 28, 1, 0);   // 北京 11-28（周六）09:00
  assert.equal(nextRun('daily', now), Date.UTC(2026, 10, 29, 0, 0));
  assert.equal(nextRun('weekly', now), Date.UTC(2026, 10, 30, 1, 0));
  assert.equal(nextRun('monthly', now), Date.UTC(2026, 11, 1, 1, 0));
  assert.equal(parseMarker('说明里提到【步骤完成】\n【无法完成：没权限】').kind, '无法完成');
});


T('开发者同时执行 10 个，普通账号 1 个；数据库同时查询不超过 3', async () => {
  const base = fakePool(); let now = 0, peak = 0;
  const pool = { async query(...a) { peak = Math.max(peak, ++now); await new Promise((r) => setImmediate(r)); try { return await base.query(...a); } finally { now--; } } };
  let release; const hang = new Promise((r) => { release = r; });
  const running = [];
  const store = storeLib.create({ getPool: () => pool });
  await store.ensure(); peak = 0;
  const engine = createEngine({ store, isDeveloper: (t) => t.user_sub === 'dev', runModel: async (task, o) => { if (o.noTools) return { text: '[{"title":"做事"}]' }; running.push(task.user_sub); await hang; return { text: '【步骤完成】' }; } });
  for (let i = 0; i < 12; i++) await engine.create('dev', { prompt: '任务' + i }, '{}', 'h');
  for (let i = 0; i < 3; i++) await engine.create('u', { prompt: '任务' + i }, '{}', 'h');
  await engine.tick(); await new Promise((r) => setTimeout(r, 300));
  assert.equal(running.filter((s) => s === 'dev').length, 10);
  assert.equal(running.filter((s) => s === 'u').length, 1);
  assert.ok(peak <= 3, 'peak=' + peak);
  await engine.shutdown(); release(); await engine.idle();
});

// ---------- 浏览器接管 / 实时用量 ----------
function setupLive(model, clock = { t: Date.now() }) {
  const pool = fakePool(), store = storeLib.create({ getPool: () => pool }), alive = new Set(), released = [], closed = [];
  const engine = createEngine({ store, now: () => clock.t, runModel: async (task, o) => model(o, task), liveAlive: (sid) => alive.has(sid), releaseLive: (sid) => released.push(sid), closeLive: async (sub) => { closed.push(sub); } });
  const drain = async () => { for (let i = 0; i < 6; i++) { await engine.tick(); await engine.idle(); } };
  const until = async (fn) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('等不到条件'); };
  return { store, engine, alive, released, closed, clock, drain, until };
}
const PLAN1 = '[{"title":"登录小红书查看收益"}]';

T('浏览器请用户接管：任务停在待确认并带窗口信息，交还后接着做，完成后关窗口', async () => {
  let gate; const wait = new Promise((r) => { gate = r; });
  const h = setupLive(async (o) => {
    if (o.noTools) return { text: PLAN1 };
    h.alive.add('sid1'); o.onEvent('live', { sid: 'sid1', slot: 2, w: 390, h: 844, mode: 'mobile' });
    o.onEvent('live_handoff', { sid: 'sid1', slot: 2, message: '请扫码登录' });
    await wait;
    o.onEvent('live_resume', { sid: 'sid1', waitedMs: 20000 });
    return { text: '登录后看到收益【步骤完成】' };
  });
  const id = await h.engine.create('a', { prompt: '看收益', askBefore: false }, '{}', 'h');
  await h.engine.tick();
  await h.until(async () => (await h.engine.detail('a', id)).status === 'confirm');
  let t = await h.engine.detail('a', id);
  assert.equal(t.handoff, true); assert.equal(t.live.sid, 'sid1'); assert.match(t.memo, /请扫码登录/);
  await assert.rejects(h.engine.action('a', id, 'approve'), /交还/);   // 等接管时不能走「同意执行」再排一个重复的执行
  gate(); await h.engine.idle();
  t = await h.engine.detail('a', id);
  assert.equal(t.status, 'done'); assert.equal(t.handoff, false);
  assert.ok(h.closed.includes('a'));   // 任务做完，窗口一起关
});

T('接管等了 5 分钟没人处理：停在断点，点同意后重新排队接着做', async () => {
  let n = 0;
  const h = setupLive(async (o) => {
    if (o.noTools) return { text: PLAN1 };
    if (++n === 1) { o.onEvent('live_handoff', { sid: 's2', message: '请输入验证码' }); o.onEvent('live_resume', { sid: 's2', waitedMs: 300000 }); return { text: '没做完' }; }
    return { text: '做完了【步骤完成】' };
  });
  const id = await h.engine.create('a', { prompt: '登录', askBefore: false }, '{}', 'h');
  await h.drain();
  let t = await h.engine.detail('a', id);
  assert.equal(t.status, 'confirm'); assert.match(t.memo, /5 分钟/);
  await h.engine.action('a', id, 'approve'); await h.drain();
  t = await h.engine.detail('a', id);
  assert.equal(t.status, 'done');
});

T('暂停正在等接管的任务：放掉等待；运行中用时实时累计，pulse 给出还没落库的秒数', async () => {
  let gate; const wait = new Promise((r) => { gate = r; });
  const clock = { t: 1000000 };
  const h = setupLive(async (o) => {
    if (o.noTools) return { text: PLAN1 };
    h.alive.add('s3'); o.onEvent('live_handoff', { sid: 's3', message: '扫码' });
    await wait; return { text: '【步骤完成】' };
  }, clock);
  const id = await h.engine.create('a', { prompt: '扫码登录', askBefore: false }, '{}', 'h');
  await h.engine.tick();
  await h.until(async () => (await h.engine.detail('a', id)).status === 'confirm');
  clock.t += 7000;   // 过了 7 秒，还没到下一次落库（beat 每 5 秒一次，这里没有真实定时器走过）
  const p = (await h.engine.pulse('a')).find((x) => x.id === id);
  assert.equal(p.ticking, true); assert.ok(p.sec >= 7);
  await h.engine.action('a', id, 'pause');
  assert.deepEqual(h.released, ['s3']);
  gate(); await h.engine.idle();
  assert.equal((await h.engine.detail('a', id)).status, 'paused');
});


T('模型回【需要确认】：停在 confirm 等用户答复，答复 amend 后续跑；等待可以精确到秒', async () => {
  let n = 0;
  const { engine, drain, clock } = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"发送邮件"}]' };
    n++; return n === 1 ? { text: '不确定【需要确认：要发吗】' } : n === 2 ? { text: '还差 40 秒【稍后继续：40秒】' } : { text: '发了【步骤完成】' };
  });
  const id = await engine.create('a', { prompt: '发邮件' }, '{}', 'h');
  await drain();
  assert.equal((await engine.detail('a', id)).status, 'confirm', '缺用户决定先停靠，不原地重试');
  await engine.amend('a', id, { note: '要发' }, '{}', 'h');
  await drain(); clock.t += 6000; await drain();
  let t = await engine.detail('a', id);
  assert.equal(t.status, 'waiting'); assert.ok(t.nextRunAt - clock.t > 30000 && t.nextRunAt - clock.t <= 40000);
  clock.t += 41000; await drain();
  assert.equal((await engine.detail('a', id)).status, 'done');
});

T('模型提问：停在 confirm 等答复只跑一次，不原地重试烧 token；任务始终只有一步', async () => {
  const { engine, drain, clock } = setup(async (o) => ({ text: '没有原文【需要确认：作文呢】' }));
  const id = await engine.create('a', { prompt: '发作文' }, '{}', 'h');
  for (let i = 0; i < 4; i++) { await drain(); clock.t += 6000; }
  const t = await engine.detail('a', id);
  assert.equal(t.total, 1); assert.deepEqual(t.steps.map((x) => x.title), ['发作文']);
  assert.equal(t.status, 'confirm');
});

T('执行中可以调整后面的计划；详情带每步的动作日志、尝试次数和交付结果', async () => {
  let exec = 0;
  const { engine, drain } = setup(async (o) => {
    if (exec++ === 0) { o.onEvent('tool_call', { tool: 'browser', args: { url: 'x.com' } }); o.onEvent('observation', { tool: 'browser', ok: true, preview: '打开了' }); return { text: '查完了\n【调整计划：[\"新步骤X\"]】\n【步骤完成】' }; }
    return { text: '做完了【步骤完成】' };
  });
  const id = await engine.create('a', { prompt: '调研' }, '{}', 'h');
  await drain();
  const t = await engine.detail('a', id);
  assert.deepEqual(t.steps.map((x) => x.title), ['调研', '新步骤X']);
  assert.equal(t.steps[0].actions[0].tool, 'browser'); assert.equal(t.steps[0].actions[0].ok, true); assert.equal(t.steps[0].attempts, 1);
  assert.equal(t.status, 'done'); assert.equal(t.deliver.finished, true); assert.match(t.deliver.text, /做完了/);
});

T('步骤完成时把视频 / 图片附件存进任务，详情里交付卡能拿到', async () => {
  const atts = [{ kind: 'video', name: 'a.mp4', url: '/api/wenjian/file?id=abc', size: 2400000 }];
  const { engine, drain } = setup(async (o) => (o.noTools ? { text: '[{\"title\":\"发视频\"}]' } : { text: '已发出【步骤完成】', atts }));
  const id = await engine.create('a', { prompt: '发视频' }, '{}', 'h');
  await drain();
  const t = await engine.detail('a', id);
  assert.equal(t.status, 'done'); assert.deepEqual(t.steps[0].atts, atts); assert.deepEqual(t.deliver.atts, atts);
});

T('删除正在执行的任务：执行停下，任务和步骤 / 日志都删干净，不留残片', async () => {
  let release; const hang = new Promise((r) => { release = r; });
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"慢活"}]' };
    o.onEvent('tool_call', { tool: 'run_code', args: {} });
    await hang; return { text: '【步骤完成】', tokens: { in: 1, out: 1 } };
  });
  const id = await x.engine.create('a', { prompt: '慢活', askBefore: false }, '{}', 'h');
  await x.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  assert.equal((await x.store.get(id)).status, 'running');
  const del = x.engine.action('a', id, 'delete');   // 模型还卡着：删除最多等 2.5 秒，之后先删库
  setTimeout(release, 50);                           // 模型很快返回：收尾后再删
  await del; await x.engine.idle();
  assert.equal(await x.store.get(id), null);
  assert.deepEqual(await x.engine.list('a'), []);
  assert.equal((await x.store.steps(id)).length, 0);
  assert.equal((await x.store.logs(id)).length, 0);
  assert.equal((await x.engine.feed('a')).active.length, 0);
});

T('对话顶部的合计速度：只算在跑的任务，任务一结束就归零', async () => {
  let release; const hang = new Promise((r) => { release = r; });
  const clock = { t: 1000000 };
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"算速度"}]' };
    clock.t += 2000; o.onEvent('tokens', { in: 500, out: 2000 });   // 2 秒出了 2000 个输出 token
    await hang; return { text: '【步骤完成】', tokens: { in: 500, out: 2000 } };
  }, fakePool(), clock);
  const id = await x.engine.create('a', { prompt: 'x', conv: 'c1', askBefore: false }, '{}', 'h');
  await x.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  const f = await x.engine.feed('a');
  assert.equal(f.tps, 1000);
  assert.equal((await x.engine.feed('b')).tps, 0);   // 别人的速度不混进来
  release(); await x.engine.idle();
  assert.equal((await x.engine.feed('a')).tps, 0);
  assert.ok(id);
});

T('中途纠正：改原任务并从当前步骤动作断点续做，不另开新任务', async () => {
  let release; const hang = new Promise((r) => { release = r; });
  let round = 0;
  const x = setup(async (o, task) => {
    if (round++ === 0) { o.onEvent('tool_call', { tool: 'browser', args: {} }); await hang; return { text: '【步骤完成】', tokens: { in: 1, out: 1 } }; }
    return { text: '群里聊了【步骤完成】', tokens: { in: 1, out: 1 } };
  });
  const id = await x.engine.create('a', { prompt: '去小红书学生党处对象找人聊天', title: '找人聊天', conv: 'c1', askBefore: false }, '{}', 'h');
  await x.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  assert.equal((await x.store.get(id)).status, 'running');
  const am = x.engine.amend('a', id, { prompt: '去小红书「学生党处对象」的群里找人聊天（不是帖子）', title: '群里找人聊' }, '{}', 'h');
  setTimeout(release, 50);   // 旧的这一步很快收手
  await am; await x.drain();
  const t = await x.engine.detail('a', id);
  assert.equal((await x.engine.list('a')).length, 1, '没有新开任务');
  assert.equal(t.title, '群里找人聊');
  assert.match(t.prompt, /的群里/);
  assert.deepEqual(t.steps.map((s) => s.title), ['去小红书学生党处对象找人聊天'], '保留原来的唯一步骤，不重新规划');
  assert.equal(t.steps[0].actions.length, 1, '之前的 browser 动作记录没有丢');
  assert.match(t.steps[0].actions[0].tool, /browser/);
  assert.equal(x.prompts.filter((p) => /把下面的任务拆成/.test(p)).length, 0, '从不调用拆步骤模型');
  assert.equal(t.status, 'done');
  assert.ok(t.logs.some((l) => /中途修改/.test(l.text)));
});


T('中途补充要求保留同一个浏览器会话；只在任务真正结束时关窗', async () => {
  let releaseFirst, releaseSecond, secondStarted;
  const firstHang = new Promise((r) => { releaseFirst = r; });
  const secondHang = new Promise((r) => { releaseSecond = r; });
  const started = new Promise((r) => { secondStarted = r; });
  let browserCalls = 0, closes = 0;
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"打开并操作网站"}]' };
    browserCalls++;
    if (browserCalls === 1) {
      o.onEvent('live', { sid: 'session-1', slot: 2, w: 1200, h: 800, mode: 'desktop' });
      o.onEvent('tool_call', { tool: 'browser', args: { url: 'https://muse.ai/' } });
      await firstHang;
      return { text: '当前页面已打开【步骤完成】' };
    }
    secondStarted();
    o.onEvent('tool_call', { tool: 'browser', args: { url: 'https://muse.ai/chat' } });
    await secondHang;
    return { text: '继续完成【步骤完成】' };
  }, undefined, undefined, () => false, {
    liveAlive: (sid) => sid === 'session-1',
    closeLive: async () => { closes++; },
  });
  const id = await x.engine.create('a', { prompt: '使用 Muse 生成图片', askBefore: false }, '{}', 'h');
  await x.engine.tick(); await new Promise((r) => setTimeout(r, 30));
  const amend = x.engine.amend('a', id, { note: '画成赛博朋克城市' }, '{}', 'h');
  setTimeout(releaseFirst, 30);
  await amend;
  await x.engine.tick(); // 测试环境未启动后台定时器，手动触发续跑
  await started;
  assert.equal(closes, 0, '补充要求不能关闭仍有效的浏览器会话');
  releaseSecond(); await x.engine.idle();
  assert.equal((await x.store.get(id)).status, 'done');
  assert.equal(closes, 1, '任务真正结束后才关闭浏览器会话');
});

T('中途纠正：只有用户原话时，接在原说明后面当最新要求；重复纠正不会越叠越长', async () => {
  const x = setup(async (o) => (o.noTools ? { text: '[{"title":"做"}]' } : { text: '【步骤完成】' }));
  const id = await x.engine.create('a', { prompt: '原来的说明', askBefore: false }, '{}', 'h');
  await x.engine.amend('a', id, { note: '是群里' }, '{}', 'h');
  await x.engine.amend('a', id, { note: '是学生党群里' }, '{}', 'h');
  const p = (await x.store.get(id)).prompt;
  assert.match(p, /^原来的说明/);
  assert.match(p, /是学生党群里/);
  assert.ok(!/是群里/.test(p), '前一次的纠正被后一次替换');
  assert.equal((p.match(/用户中途修正/g) || []).length, 1);
});

T('中途纠正：已经结束的任务不能改（409）；别人的任务改不了；暂停的任务改完还是暂停', async () => {
  const x = setup(ok);
  const id = await x.engine.create('a', { prompt: '做点事', askBefore: false }, '{}', 'h');
  await x.drain();
  assert.equal((await x.store.get(id)).status, 'done');
  await assert.rejects(x.engine.amend('a', id, { note: '改一下' }, '{}', 'h'), (e) => e.statusCode === 409);
  const id2 = await x.engine.create('a', { prompt: '另一件', askBefore: false }, '{}', 'h');
  await assert.rejects(x.engine.amend('b', id2, { note: 'x' }, '{}', 'h'), /不存在/);
  await x.engine.action('a', id2, 'pause');
  await x.engine.amend('a', id2, { note: '换个做法' }, '{}', 'h');
  assert.equal((await x.store.get(id2)).status, 'paused');
  assert.match((await x.store.get(id2)).prompt, /换个做法/);
});

T('服务商限流：不计入失败次数，过一会儿自动接着做', async () => {
  let n = 0;
  const { engine, store, drain, clock } = setup(async (o) => {
    if (o.noTools) return { text: PLAN };
    n++; if (n <= 4) throw new Error('超算互联网 SCNet：Request Rate Reaches Maximum Limit (request_id: x)');
    return { text: '好了【步骤完成】' };
  });
  const id = await engine.create('a', { prompt: '整理表格', askBefore: false }, '{}', 'h');
  for (let i = 0; i < 6; i++) {
    await engine.tick(); await engine.idle();
    const t = await store.get(id);
    if (t.status === 'waiting') { assert.equal(Number(t.errors), 0, '限流不算失败'); assert.match(t.memo, /限流/); clock.t += 60000; }
  }
  assert.ok(n >= 5, '限流 4 次之后继续做下去了');
});

T('交付判定认 download_to_library（下载+存库+发附件一体），成功即已交付', async () => {
  const d = deliveryStatus([{ tool: 'download_to_library', ok: true }], [], '发v2的apk给我', '发v2的apk给我', []);
  assert.equal(d.required, true);
  assert.equal(d.succeeded, true);
  assert.equal(d.failed, false);
});

T('compact 步骤提示带完成标记说明（不然做完也被判未完成反复重做）', async () => {
  const p = stepPrompt({ prompt: '发v2的apk给我', goal: '' }, [{ idx: 0, title: '发v2的apk给我', status: 'todo', result: '' }], { idx: 0, title: '发v2的apk给我', result: '' }, [], true, false, true);
  assert.match(p, /【步骤完成】/);
});

T('敏感信息不落库：prompt/title/actions/result 打码，执行仍用内存原文，feed 带 progress', async () => {
  let feedDuring = null;
  const x = setup(async (o) => {
    if (o.noTools) return { text: '[{"title":"填写结账表单"}]' };
    o.onEvent('tool_call', { callId: 'b1', tool: 'browser', args: { actions: [{ type: 'form_fill', fields: [{ label: '卡号', value: '4111111111111111' }] }] } });
    feedDuring = await x.engine.feed('a');
    o.onEvent('observation', { callId: 'b1', tool: 'browser', ok: true, preview: 'form_fill 卡号 4111111111111111 已填' });
    return { text: '已填好，卡号 4111111111111111【步骤完成】' };
  });
  const id = await x.engine.create('a', { conv: 'c1', prompt: '去结账，卡号 4111111111111111 安全码 123 有效期 12/28' }, '{}', 'h');
  await x.drain();
  const stored = await x.store.get(id);
  assert.ok(!stored.prompt.includes('4111111111111111') && !stored.title.includes('6222'), '落库 prompt/title 打码');
  assert.ok(x.prompts.some((p) => p.includes('4111111111111111')), '执行 prompt 用内存原文（不然没法填卡）');
  const d = await x.engine.detail('a', id);
  assert.ok(!JSON.stringify(d).includes('4111111111111111'), 'detail 不回明文');
  const exp = await x.engine.exportLog('a', id);
  assert.ok(!exp.body.includes('4111111111111111'), 'exportLog 不回明文');
  assert.ok(feedDuring && feedDuring.active[0] && /填写表单/.test(feedDuring.active[0].progress || ''), 'feed slim 带 progress 人话状态：' + JSON.stringify(feedDuring && feedDuring.active[0]));
});
