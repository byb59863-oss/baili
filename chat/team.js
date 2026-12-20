// 多员工协作：总管（聊天主循环里的模型）通过 delegate 工具一次派出多名专职员工并行干活。
//
//   总管  ── delegate({ tasks: [...] }) ──┬─ 浏览器员工（同一用户只有一个浏览器窗口，浏览器任务自动排队）
//                                        ├─ 文件员工
//                                        ├─ 代码员工
//                                        ├─ 研究员（联网搜索 / 读网页）
//                                        ├─ 媒体员工（生图 / 生视频）
//                                        └─ 审核员（只读，核对别的员工的产出）
//
// 每名员工：自己的角色提示 + 只有自己那几个工具 + 独立的短上下文（所以比总管的每一步便宜、快得多）。
// 员工之间可用 after 声明依赖：被依赖的先做完，结果自动交给后面的员工。
// 员工不能再派员工（没有 delegate 工具），防止无限套娃。
//
// 依赖注入：core 提供 chatOnce / executeTool 等（生产里就是 aegnt-agent 的导出），测试里换成假的即可。
'use strict';

const AGENT_POLICY = require('../aegnt/agent-policy');
const TRACE = require('../core/trace');

/** 员工用的状态副本：可变的嵌套对象（Set / 数组 / 普通对象）逐个复制，免得并发员工互相改写总管和彼此的状态（审计 TEAM-01）。信号、函数、类实例原样共享。 */
function cloneState(st) {
  const out = {};
  for (const [k, v] of Object.entries(st || {})) {
    if (v instanceof Set) out[k] = new Set(v);
    else if (v instanceof Map) out[k] = new Map(v);
    else if (Array.isArray(v)) out[k] = v.slice();
    else if (v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) out[k] = Object.assign({}, v);
    else out[k] = v;
  }
  return out;
}
/** 审核员第一行是 PASS / FAIL；读不出来就是「未给出结论」，不当成通过 */
function parseVerdict(text) {
  const m = /^\s*[\[【(]?\s*(PASS|FAIL)\b/i.exec(String(text || ''));
  return m ? m[1].toUpperCase() : 'UNKNOWN';
}

const ROLES = {
  browser: {
    label: '浏览器员工',
    tools: ['browser', 'account_lookup', 'account_save', 'web_search', 'analyze_url', 'download_to_library', 'send_download_link'],
    prompt: '你是【浏览器员工】，只负责用浏览器完成总管交给你的一件具体网页任务（打开、点击、输入、登录、截图、读取页面）。不写代码、不整理文件。做完用一两句话汇报：做了什么、页面现在的真实状态、拿到的关键信息。浏览器里没做成的事如实说没做成。',
  },
  file: {
    label: '文件员工',
    tools: ['file_library_list', 'file_library_read', 'file_library_send', 'download_to_library', 'send_download_link', 'send_images', 'edit_file', 'write_file', 'restore_file', 'list_files', 'read_file', 'grep_code', 'project_map'],
    prompt: '你是【文件员工】，只负责文件的查找、读取、整理、发送、写入。不开浏览器、不做联网研究。改动文件前先读，改完说清楚改了哪个文件的什么内容；没有对应工具能做的事（比如删除）如实说做不到。',
  },
  code: {
    label: '代码员工',
    tools: ['run_code', 'forge_tool', 'repair_tool', 'generate_html_page', 'edit_html_page', 'generate_view', 'edit_file', 'write_file', 'file_library_read', 'list_files', 'read_file', 'grep_code', 'project_map', 'check_syntax', 'list_klines', 'klines'],
    prompt: '你是【代码员工】，只负责写代码、运行代码、做网页/视图与代码审计。修改或分析前先用 grep_code/read_file 看清上下文；代码必须真正运行或语法校验过才算完成，报错就按报错修，不要凭空说"应该可以"。汇报时给出：做了什么、关键文件与行号、实际运行结果、产物文件名。',
  },
  research: {
    label: '研究员',
    tools: ['web_search', 'analyze_url'],
    prompt: '你是【研究员】，只负责联网查资料并核对事实。需要实时或不确定的事实必须搜索，禁止凭记忆编数字。硬性规则：汇报里的每个版本号、数值、日期，都必须是搜索结果或网页正文里【原文出现过】的；搜索摘要里没有明确写出来的，就用 analyze_url 打开官方页面确认，仍确认不了就写「未能确认」，绝不能自己推测或补全。汇报格式：结论、关键数据、来源网址（每个数据对应一个来源）。',
  },
  media: {
    label: '媒体员工',
    tools: ['generate_image', 'generate_video', 'media_special', 'send_images', 'set_avatar'],
    prompt: '你是【媒体员工】，只负责生成图片 / 视频。画面描述要完整具体（主体、场景、风格、构图、色彩、光线）。生成成功才算完成，失败如实汇报原因。',
  },
  review: {
    label: '审核员',
    tools: ['file_library_list', 'file_library_read', 'web_search', 'analyze_url', 'list_files', 'read_file', 'grep_code', 'project_map', 'check_syntax'],
    prompt: '你是【审核员】，只检查、不动手改。逐条核对别的员工的汇报：数字 / 结论有没有依据，声称做完的事有没有真实执行记录，产物是否满足用户原话的要求。输出格式：第一行只写 PASS 或 FAIL；之后列出问题（每条一行，写清楚哪里不对、该怎么补）。没问题就只写 PASS。',
  },
};

const DELEGATE_DEF = {
  type: 'function',
  function: {
    name: 'delegate',
    description: '把任务拆给专职员工【并行】完成，比你自己一步步做快得多。适用：任务里有 2 件以上互不依赖的事（例如「一边查资料、一边写代码、一边整理文件」）。'
      + '员工：browser 浏览器（一个用户只有一个窗口，浏览器任务会自动排队）｜file 文件｜code 写代码并运行｜research 联网研究｜media 生图/生视频｜review 审核员（只读，核对别的员工结果）。'
      + '每个 task 要写成员工能独立完成的完整指令（员工看不到聊天记录）。有先后依赖的用 after 写前置任务的序号（从 0 开始，只能引用排在前面的），前置结果会自动交给它。'
      + '单件小事、需要多轮和用户来回确认的事，不要用 delegate，自己直接做。',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '要派出的任务，最多 6 个',
          items: {
            type: 'object',
            properties: {
              worker: { type: 'string', enum: Object.keys(ROLES), description: '员工类型' },
              task: { type: 'string', description: '完整、独立的任务指令：做什么、要什么结果、必要的背景数据都写进来' },
              after: { type: 'array', items: { type: 'integer' }, description: '可选：必须先完成的任务序号' },
            },
            required: ['worker', 'task'],
          },
        },
      },
      required: ['tasks'],
    },
  },
};

const TEAM_FORCE_HINT = '\n【本轮是「同时做多件事」类任务】你的第一步必须是一次 delegate，把每一件独立的事分给对应员工同时去做（有先后依赖的用 after）；不要自己逐个调用工具。员工回来后只做汇总。';

// 用户这句话里列了多件事（「1,… 2,… 3,…」「①②③」「同时 / 一边…一边 / 分别」）：提醒总管先判断哪些互不依赖，互不依赖的一次 delegate 同时派出
const TEAM_MULTI_HINT = '\n【用户这一句列了多件事】先判断每件事之间有没有先后依赖：互不依赖的，你的第一步必须是一次 delegate，把它们同时派给对应员工（要开浏览器的几件事会自动分到不同的浏览器窗口同时做）；有先后依赖的（后一件要用前一件的结果）放进同一个员工，或用 after 声明；不要自己逐个调用工具。员工回来后只做汇总。';
function looksMultiTask(text) {
  const t = String(text || '');
  const items = t.split(/\n+/).filter((l) => /^\s*(\d{1,2}\s*[\.、,，)）:：]|[①②③④⑤⑥⑦⑧⑨]|第[一二三四五六七八九十]+[件步个])/.test(l)).length;
  if (items >= 2) return true;
  return /同时(做|进行|帮我|去|开|查|写|生成)|一边.{1,30}一边|分别(去|帮我|做|用|在)|并行|各自/.test(t);
}

const TEAM_HINT = '\n\n【员工团队】你有一个 delegate 工具，可以同时派出专职员工并行干活（浏览器 / 文件 / 代码 / 研究 / 媒体 / 审核）。'
  + '任务里有 2 件以上互不依赖的事，或者要做大量读写 / 调研时，优先一次 delegate 派出去，而不是自己一步步做；员工回来后你负责汇总，用你自己的话回答用户。'
  + '简单的一两步小事不用派。员工汇报里标了 ✗ 的，如实告诉用户没做成，不要说成功。';

// 同一账号最多同时开几个浏览器窗口（aegnt-live.js 的 AEGNT_WINDOWS_PER_OWNER，默认 2）。取不到就按 1 个（老行为：浏览器任务全部排队）。
let WIN_MAX = 1; try { WIN_MAX = Math.max(1, Number(require('../aegnt/aegnt-live').PER_OWNER_MAX) || 1); } catch (_) { WIN_MAX = 1; }

function createTeam(core, opts) {
  const o = Object.assign({
    maxSteps: Math.max(2, parseInt(process.env.TEAM_WORKER_STEPS, 10) || AGENT_POLICY.ABUNDANT_BUDGETS.teamWorkerSteps),       // 每名员工最多几步
    windows: WIN_MAX,   // 浏览器窗口数：浏览器员工按编号分到不同窗口，不同窗口的任务同时跑，同一窗口的任务排队
    maxParallel: Math.max(1, parseInt(process.env.TEAM_MAX_PARALLEL, 10) || AGENT_POLICY.ABUNDANT_BUDGETS.teamMaxParallel),    // 同时最多几名员工（再多也会被 SCNet 的并发上限排队）
    autoReview: process.env.TEAM_AUTO_REVIEW !== '0',
    workerMs: Math.max(30000, parseInt(process.env.TEAM_WORKER_MS, 10) || 20 * 60 * 1000),   // 每名员工的时限（默认 20 分钟），以前只有步数上限
    runAfterFail: process.env.TEAM_RUN_AFTER_FAIL === '1',   // 前置任务失败时，依赖它的任务默认不再执行；设 1 回到旧行为（照常执行）
    enabled: process.env.TEAM !== '0',
    log: (s) => console.log(s),
  }, opts || {});

  const browserLocks = new Map();   // 「用户#窗口编号」 -> Promise：同一个窗口里的浏览器任务串行，不同窗口互不影响
  const withBrowserLock = (owner, fn) => {
    const k = String(owner || 'anon');
    const prev = browserLocks.get(k) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    browserLocks.set(k, tail);
    tail.then(() => { if (browserLocks.get(k) === tail) browserLocks.delete(k); });
    return run;
  };

  // 并发池：同时最多 maxParallel 个员工在跑，其余排队
  let running = 0; const waiters = [];
  const acquire = async () => { if (running < o.maxParallel) { running++; return; } await new Promise((r) => waiters.push(r)); };
  const release = () => { const n = waiters.shift(); if (n) n(); else running = Math.max(0, running - 1); };

  // 一名员工的小循环：独立上下文，只给自己的工具
  async function runWorker(role, task, env) {
    const R = ROLES[role];
    const t0 = Date.now();
    const offered = new Set((env.tools || []).map((t) => t.function.name).filter((n) => R.tools.includes(n)));
    const tools = (env.tools || []).filter((t) => offered.has(t.function.name));
    const state = Object.assign(cloneState(env.state), { steps: [], artifacts: [], pendingShot: null, pendingShotKind: null, pendingShotMeta: null, worker: role });
    const msgs = [
      { role: 'system', content: R.prompt + (role === 'browser' && env.slot && o.windows > 1 ? '\n你专属的浏览器窗口是【窗口 ' + env.slot + '】（调用 browser 时系统会自动指定，别的员工在别的窗口里同时做别的网站，互不干扰）。只在这个窗口里操作你自己的网站。' : '') + '\n\n【当前真实时间】' + new Date().toISOString() + '\n你只有这些工具：' + (tools.map((t) => t.function.name).join('、') || '（无，只能靠已有信息分析）') + '。没有对应工具的事如实说做不到。\n做完直接用文字汇报，不要再调用工具。' },
      { role: 'user', content: task },
    ];
    const note = (text) => { try { env.emit('note', { text: '[' + R.label + '] ' + text }); } catch (_) { /* 进度转发失败不影响执行 */ } };
    let final = '', ok = false, steps = 0;
    const workerMaxTools = AGENT_POLICY.ABUNDANT_BUDGETS.teamWorkerParallelTools;
    const effortForWorker = AGENT_POLICY.workerEffort(role);
    try {
      for (; steps < o.maxSteps; steps++) {
        if (env.shouldStop && env.shouldStop()) { final = final || '已被用户停止'; break; }
        if (Date.now() - t0 > o.workerMs) { final = final || ('员工超过 ' + Math.round(o.workerMs / 60000) + ' 分钟时限，已停止'); ok = false; TRACE.record('agent', 'worker_timeout', 'timeout', Date.now() - t0, { reason: role }); break; }
        const last = steps === o.maxSteps - 1;
        const r = await core.chatOnce(env.deps, env.key, msgs, (last || !tools.length) ? undefined : tools, effortForWorker, env.maxTokens, undefined, undefined);
        const msg = (r && r.message) || {};
        const tcs = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).filter((c) => c.type === 'function');
        if (!tcs.length || last) { final = String(msg.content || '').trim() || final; ok = !!final; break; }
        msgs.push(msg);
        const outs = await Promise.all(tcs.slice(0, workerMaxTools).map(async (tc) => {
          const name = tc.function.name;
          const pr = core.parseToolArgs(tc.function.arguments);
          let obs, good = true;
          if (!offered.has(name)) { good = false; obs = '工具 ' + name + ' 不在你的工具表里，没有执行。'; }
          else if (!pr.ok) { good = false; obs = '工具参数不是合法 JSON，没有执行：' + (pr.err || ''); }
          else {
            const blocked = env.guard ? env.guard(name, pr.args) : '';
            if (blocked) { good = false; obs = blocked; }
            else {
              note('调用 ' + name);
              try {
                const callArgs = (name === 'browser' && env.slot && o.windows > 1) ? Object.assign({}, pr.args, { window: env.slot }) : pr.args;   // 浏览器员工固定用自己的窗口
                const exec = () => core.executeTool(env.deps, env.key, name, callArgs, task, env.emit, state);
                const raw = await (name === 'browser' ? withBrowserLock(String(env.owner || 'anon') + '#' + (env.slot || 1), exec) : exec());
                obs = typeof raw === 'string' ? raw : JSON.stringify(raw);
                if (/^\s*\{\s*"ok"\s*:\s*false\b/.test(obs)) good = false;
              } catch (e) { good = false; obs = '工具执行失败：' + String((e && e.message) || e).slice(0, 400); }
            }
          }
          state.steps.push({ tool: name, args: (pr.ok && pr.args) || {}, ok: good, preview: String(obs).slice(0, 4000) });
          return { id: tc.id, name, content: core.summarizeObservation(obs, undefined, { tool: name, args: (pr.ok && pr.args) || {} }) };
        }));
        tcs.forEach((tc, i) => {   // 多出来的调用也要回应，否则下一轮接口 400
          const out = outs[i];
          msgs.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out ? out.content : ('一次最多同时执行 ' + workerMaxTools + ' 个工具，这个没有执行。') });
        });
        if (state.pendingShot) {   // 浏览器截图：能看图就给它看（只留最新一张）
          for (let j = msgs.length - 1; j >= 0; j--) if (msgs[j] && msgs[j]._img) msgs.splice(j, 1);
          if (core.canSeeImages(env.deps.MODELS[env.key], env.key)) msgs.push({ role: 'user', _img: true, content: [{ type: 'text', text: '（浏览器当前画面截图，用来判断页面真实状态；不是用户新消息。）' }, { type: 'image_url', image_url: { url: state.pendingShot } }] });
          state.pendingShot = null;
        }
        core.fitContextBudget(msgs, o.contextChars || AGENT_POLICY.ABUNDANT_BUDGETS.teamContextChars);
      }
      if (!final) final = '员工用完了 ' + o.maxSteps + ' 步仍没有给出结论';
    } catch (e) {
      final = '员工出错：' + String((e && e.message) || e).slice(0, 300);
      ok = false;
    }
    const anyFail = state.steps.length > 0 && state.steps.every((s) => !s.ok);   // 一个工具都没成功：不算完成
    if (anyFail) ok = false;
    return { role, ok, final, steps: state.steps, artifacts: state.artifacts, ms: Date.now() - t0 };
  }

  // delegate 工具入口。env = { deps, key, owner, tools, state, emit, shouldStop, maxTokens, guard, userText }
  async function delegate(args, env) {
    const list = Array.isArray(args && args.tasks) ? args.tasks.slice(0, 6) : [];
    if (!list.length) return '没有给任务。tasks 里至少写一个 { worker, task }。';
    const bad = list.find((t) => !t || !ROLES[t.worker] || !String(t.task || '').trim());
    if (bad) return '任务格式不对：每项需要 worker（' + Object.keys(ROLES).join('/') + '）和 task（非空）。';
    const T0 = Date.now();
    o.log('[team] 派出 ' + list.length + ' 名员工：' + list.map((t, i) => i + ':' + t.worker).join(' '));
    env.emit('note', { text: '[团队] 同时派出 ' + list.length + ' 名员工：' + list.map((t) => ROLES[t.worker].label).join('、') });

    const slotOf = []; let nb = 0;   // 浏览器员工轮流分到窗口 1、2…（比窗口多的排队共用）
    list.forEach((t, i) => { slotOf[i] = t.worker === 'browser' ? (nb++ % o.windows) + 1 : 0; });
    if (nb > 1 && o.windows > 1) env.emit('note', { text: '[团队] ' + nb + ' 个浏览器任务分到 ' + Math.min(nb, o.windows) + ' 个独立窗口同时进行' });
    const results = [];
    list.forEach((t, i) => {
      const after = (Array.isArray(t.after) ? t.after : []).filter((j) => Number.isInteger(j) && j >= 0 && j < i);   // 只能依赖排在前面的，天然无环
      results[i] = (async () => {
        const pre = await Promise.all(after.map((j) => results[j]));
        const failedPre = pre.findIndex((r) => r && r.ok === false);
        if (failedPre >= 0 && !o.runAfterFail) {   // 前置任务失败：不拿失败文字当上下文硬做下去（审计 TEAM-01）
          TRACE.record('agent', 'worker_skipped', 'skipped', 0, { reason: '前置任务 #' + after[failedPre] + ' 失败' });
          return { role: t.worker, ok: false, skipped: true, final: '没有执行：前置任务 #' + after[failedPre] + '（' + ROLES[pre[failedPre].role].label + '）没有成功。' + String(pre[failedPre].final || '').slice(0, 300), steps: [], artifacts: [], ms: 0 };
        }
        const ctxText = pre.map((r, k) => '【前置任务 #' + after[k] + '（' + ROLES[r.role].label + '）的结果】\n' + String(r.final || '').slice(0, 3000)).join('\n\n');
        const prompt = String(t.task) + (ctxText ? '\n\n' + ctxText : '');
        await acquire();
        try { return await runWorker(t.worker, prompt, slotOf[i] ? Object.assign({}, env, { slot: slotOf[i] }) : env); }
        finally { release(); }
      })();
    });
    const done = await Promise.all(results);
    done.forEach((r) => { if (env.state && Array.isArray(env.state.steps)) (r.steps || []).forEach((s) => env.state.steps.push(Object.assign({}, s, { worker: r.role }))); });   // 员工的执行记录并回总管：声称核对、浏览器守卫都靠它
    done.forEach((r) => (r.artifacts || []).forEach((a) => {   // 员工产出的文件 / 网页并入总管的产物，聊天回复会自动附上
      if (env.state && Array.isArray(env.state.artifacts) && !env.state.artifacts.some((x) => x && a && x.filename && x.filename === a.filename)) env.state.artifacts.push(a);
    }));

    // 自动审核：有代码员工 / 研究员，或派了 2 名以上员工时，让审核员对照用户原话深度核对一遍（一次模型调用，不带工具）
    let review = '', reviewVerdict = '';
    const hasReviewer = list.some((t) => t.worker === 'review');
    const needReview = o.autoReview && !hasReviewer && done.some((r) => r.ok) && (list.some((t) => t.worker === 'code' || t.worker === 'research') || list.length >= 2);
    if (needReview) {
      try {
        const report = done.map((r, i) => '#' + i + ' ' + ROLES[r.role].label + (r.ok ? ' ✓' : ' ✗') + '：' + String(r.final).slice(0, 2500)
          + (r.steps.length ? '\n  执行记录：' + r.steps.slice(-10).map((s) => s.tool + (s.ok ? '✓' : '✗')).join(' ') : '')).join('\n');
        const rr = await core.chatOnce(env.deps, env.key, [
          { role: 'system', content: ROLES.review.prompt },
          { role: 'user', content: '用户原话：' + String(env.userText || '').slice(0, 2000) + '\n\n员工汇报：\n' + report },
        ], undefined, 'medium', AGENT_POLICY.ABUNDANT_BUDGETS.teamReviewMaxTokens, undefined, undefined);
        review = String((rr && rr.message && rr.message.content) || '').trim().slice(0, 1800);
        reviewVerdict = parseVerdict(review);
        TRACE.record('verify', 'team_review', reviewVerdict === 'PASS' ? 'ok' : (reviewVerdict === 'FAIL' ? 'soft_fail' : 'unverified'), Date.now() - T0, { reason: reviewVerdict });
      } catch (e) {
        o.log('[team] 审核员出错，已放行（结论未经审核）：' + String((e && e.message) || e).slice(0, 100));
        reviewVerdict = 'UNVERIFIED';
        TRACE.record('verify', 'team_review', 'unverified', Date.now() - T0, { reason: String((e && e.message) || e) });
      }
    }

    const lines = done.map((r, i) => '#' + i + ' ' + ROLES[r.role].label + (r.ok ? ' ✓' : ' ✗') + '（' + (r.ms / 1000).toFixed(1) + ' 秒，' + r.steps.length + ' 次工具调用）\n' + String(r.final).slice(0, 3000));
    const wall = Date.now() - T0, sum = done.reduce((a, r) => a + r.ms, 0);
    o.log('[team] 完成 ' + done.length + ' 名员工 ｜ 实际 ' + wall + 'ms，串行需 ' + sum + 'ms');
    const reviewTag = reviewVerdict === 'UNVERIFIED' ? '\n\n【审核员】没有跑成，以上结论未经审核，请如实告诉用户“没有核对过”。' : (reviewVerdict === 'UNKNOWN' ? '\n\n【审核员 结论不明确】\n' + review : (review ? '\n\n【审核员 ' + reviewVerdict + '】\n' + review : ''));
    return lines.join('\n\n') + reviewTag
      + '\n\n（共 ' + done.length + ' 名员工并行，实际用时 ' + (wall / 1000).toFixed(1) + ' 秒，串行约需 ' + (sum / 1000).toFixed(1) + ' 秒。请据此汇总回答用户；标 ✗ 或审核员判 FAIL 的部分如实告知。）';
  }

  return { enabled: o.enabled, DELEGATE_DEF, TEAM_HINT, TEAM_FORCE_HINT, TEAM_MULTI_HINT, looksMultiTask, ROLES, delegate, runWorker };
}

module.exports = { createTeam, ROLES, DELEGATE_DEF, TEAM_HINT, TEAM_FORCE_HINT, TEAM_MULTI_HINT, looksMultiTask };
