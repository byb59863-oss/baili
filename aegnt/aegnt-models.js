/* Aegnt 模型层：三档（Pro / 中等 / 轻量）+ 任务自动分档 + 额度用尽/限流/不可用时自动换模型。
 *
 * 用法（server.js 里已接好）：
 *   aegntModels.registerModels(MODELS, keyOfProvider, { pro, mid, lite })  // 把百炼模型注册进 MODELS
 *   aegntModels.firstAlive(deps, 'pro')                                    // 取某档当前可用的第一个模型
 *   aegntModels.chainFor(deps, key)                                        // 从某模型开始的完整候选链
 *
 * 所有百炼模型走 BAILIAN_API_KEY（OpenAI 兼容接口）。想改每档的模型/顺序，不用改代码，
 * 在 config.json 或环境变量里写：AEGNT_TIER_PRO / AEGNT_TIER_MID / AEGNT_TIER_LITE，
 * 值是模型 key 的逗号列表，例如 AEGNT_TIER_PRO=bl_k3,bl_dsv4pro
 */
'use strict';

// think: 'hybrid' = 用 enable_thinking 开关；'always' = 只能思考（不传参数）；null = 不支持思考
const BL = (id, label, tier, think) => ({ provider: 'bailian', id, label, tier, think: think || null, agent: true });
const BAILIAN_AGENT_MODELS = {
  // Pro：规划、审计代码、疑难 bug
  bl_k3: BL('kimi-k3', 'Kimi K3（百炼）', 'pro', 'hybrid'),
  bl_dsv4pro: BL('deepseek-v4-pro', 'DeepSeek V4 Pro（百炼）', 'pro', 'hybrid'),
  bl_qwen37: BL('qwen3.7-plus', 'Qwen3.7 Plus（百炼）', 'pro', 'hybrid'),
  bl_k27code: BL('kimi-k2.7-code', 'Kimi K2.7 Code（百炼）', 'pro', 'always'),
  bl_k2think: BL('kimi-k2-thinking', 'Kimi K2 Thinking（百炼）', 'pro', 'always'),
  // 中等：日常任务、写页面、一般分析
  bl_k26: BL('kimi-k2.6', 'Kimi K2.6（百炼）', 'mid', 'hybrid'),
  bl_dsv32: BL('deepseek-v3.2', 'DeepSeek V3.2（百炼）', 'mid', 'hybrid'),
  bl_qwenplus: BL('qwen-plus-2025-07-28', 'Qwen Plus（百炼）', 'mid', 'hybrid'),
  bl_k25: BL('kimi-k2.5', 'Kimi K2.5（百炼）', 'mid', 'hybrid'),
  // 轻量：闲聊、简单查询、审核/评分这类小活
  bl_dsv4flash: BL('deepseek-v4-flash', 'DeepSeek V4 Flash（百炼）', 'lite', 'hybrid'),
  bl_dsv31: BL('deepseek-v3.1', 'DeepSeek V3.1（百炼）', 'lite', 'hybrid'),
  bl_k2inst: BL('Moonshot-Kimi-K2-Instruct', 'Kimi K2 Instruct（百炼）', 'lite', null),
};

// 智谱资源包里有额度的模型：做文本 Agent 用（不带 vision 标记，才能进候选链、参与自动换模型）
const ZHIPU_AGENT_MODELS = {
  zp_46v: { provider: 'zhipu', id: 'glm-4.6v', label: 'GLM-4.6V（智谱）', tier: 'mid', think: null, agent: true, noThinkParam: true },
  // 长期免费文本模型：注册进静态表 + 轻量档，智谱 key 一到位自动选择/故障转移就能用上（免费层并发约 1 路，限流见 provider-limiter 的模型级默认上限）
  zp_47flash: { provider: 'zhipu', id: 'glm-4.7-flash', label: 'GLM-4.7-Flash（智谱免费）', tier: 'lite', think: 'hybrid', agent: true, free: true },
};

// 谷歌 Gemini（OpenAI 兼容接口，走 GEMINI_API_KEY）：免费层，放「轻量」档。模型名在 server.js 的 MODELS 里（可用 config.json 覆盖）
const GEMINI_AGENT_KEYS = ['gm_flashlite', 'gm_flash'];

const DEFAULT_TIERS = {
  pro: ['bl_k3', 'bl_dsv4pro', 'bl_qwen37', 'bl_k27code', 'bl_k2think'],
  mid: ['zp_46v', 'glm45air', 'bl_k26', 'bl_dsv32', 'bl_qwenplus', 'bl_k25'],   // 智谱两个有资源包额度，排最前；百炼额度用完会被标记失效并自动跳过
  lite: [ 'gm_flashlite', 'gm_flash', 'zp_47flash', 'bl_dsv4flash', 'bl_dsv31', 'bl_k2inst', 'ec_dsv4flash'],   // Gemini / 智谱 flash 免费，排最前；额度/限流用完自动往后换
};
// 百炼之外、你原来就配了 key 的模型，排在每档最后当兜底（没配 key 的自动跳过）
const DIRECT_TAIL = {
  pro: ['pro', 'k3', 'glm46', 'qwenMax'],
  mid: ['k26', 'glm46', 'qwenPlus', 'zp_47flash'],
  lite: ['flash', 'glm45air', 'qwenTurbo', 'zp_47flash'],
};
const DIRECT_TIER = { flash: 'lite', glm45air: 'mid', qwenTurbo: 'lite', zp_47flash: 'lite', k26: 'mid', glm46: 'mid', qwenPlus: 'mid', pro: 'pro', k3: 'pro', qwenMax: 'pro' };
// 某一档的模型全不可用时，往哪些档兜底
const TIER_ORDER = { pro: ['pro', 'mid', 'lite'], mid: ['mid', 'pro', 'lite'], lite: ['lite', 'mid', 'pro'] };
const TIER_NAME = { pro: 'Pro', mid: '中等', lite: '轻量' };
const TIER_RANK = { lite: 0, mid: 1, pro: 2 };

let tierCfg = { pro: DEFAULT_TIERS.pro.slice(), mid: DEFAULT_TIERS.mid.slice(), lite: DEFAULT_TIERS.lite.slice() };
let keyOfProviderFn = () => true;
let MODELS_REF = null;

function registerModels(MODELS, keyOfProvider, overrides) {
  MODELS_REF = MODELS;
  if (typeof keyOfProvider === 'function') keyOfProviderFn = keyOfProvider;
  Object.keys(BAILIAN_AGENT_MODELS).forEach((k) => { if (!MODELS[k]) MODELS[k] = BAILIAN_AGENT_MODELS[k]; });
  Object.keys(ZHIPU_AGENT_MODELS).forEach((k) => { if (!MODELS[k]) MODELS[k] = ZHIPU_AGENT_MODELS[k]; });
  Object.keys(DIRECT_TIER).forEach((k) => { if (MODELS[k] && !MODELS[k].tier) MODELS[k].tier = DIRECT_TIER[k]; });
  overrides = overrides || {};
  ['pro', 'mid', 'lite'].forEach((t) => {
    const raw = String(overrides[t] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const ok = raw.filter((k) => MODELS[k]);
    if (ok.length) tierCfg[t] = ok;
  });
}

function hasKey(deps, key) {
  const m = ((deps && deps.MODELS) || MODELS_REF || {})[key];
  if (!m) return false;
  if (m.provider === 'deepseek') return !!(deps && deps.DEEPSEEK_API_KEY);
  if (m.provider === 'bailian') return !!(deps && deps.BAILIAN_API_KEY);
  if (m.provider === 'zhipu') return !!(deps && deps.ZHIPU_API_KEY);
  if (m.provider === 'kimi') return !!(deps && deps.KIMI_API_KEY);
  if (m.provider === 'gemini') return !!(deps && deps.GEMINI_API_KEY);
  if (m.provider === 'ecloud') return !!(deps && deps.ECLOUD_API_KEY);
  if (m.provider === 'openai') return !!(deps && deps.OPENAI_API_KEY);
  if (m.provider === 'anthropic') return !!(deps && deps.ANTHROPIC_API_KEY);
  if (m.provider === 'wanx') return !!(deps && deps.BAILIAN_API_KEY);   // 万相与百炼同一个 DashScope key
  if (m.provider === 'baili') return !!((deps && deps.SCNET_API_KEY) || (deps && deps.COMPAT && deps.COMPAT.scnet && deps.COMPAT.scnet.key));
  if (deps && deps.COMPAT && deps.COMPAT[m.provider]) return !!deps.COMPAT[m.provider].key;   // 中转/聚合平台（openrouter / siliconflow / volcengine）
  const generic = deps && deps[String(m.provider).toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY'];
  if (generic) return true;   // 新厂商：deps 明确给了字段才算有 key；没给就是没 key，绝不冒充别家
  return false;
}

// ---------- 死亡表：额度用尽 / 限流 / 模型不可用的模型，一段时间内不再尝试 ----------
const dead = new Map();      // key -> { until, kind, msg }
const usage = new Map();     // key -> 本进程累计 tokens（重启清零，仅供参考）
const DEAD_MS = { quota: 6 * 3600 * 1000, rate: 45 * 1000, model: 24 * 3600 * 1000, transient: 20 * 1000, bad_request: 10 * 60 * 1000 };
// 失效表记的是「服务器自己的 key」的状态（只有开发者身份的请求会写入，见 server.js 对 markDead 的包装）。
// 普通用户可能用的是自己的 key：系统 key 额度用尽 / 被限流 / 临时故障，不该让他自己的 key 也被跳过（审计 MODEL-01）。
// 所以对「用户身份」的请求，额度 / 限流 / 临时类的记录不生效；「模型不可用」这类与 key 无关的记录照常生效。
let _userScope = null;   // () => true 表示当前请求是普通用户身份
function setUserScope(fn) { _userScope = typeof fn === 'function' ? fn : null; }
const KEY_SPECIFIC = new Set(['quota', 'rate', 'transient', 'bad_request']);
function aliasKeys(key) {
  const m = MODELS_REF && MODELS_REF[key];
  if (!m || !m.provider || !m.id) return [key];
  const out = [key];
  for (const k of Object.keys(MODELS_REF)) { const x = MODELS_REF[k]; if (k !== key && x && x.provider === m.provider && x.id === m.id) out.push(k); }
  return out;
}
function deadRecord(key) {   // 直接记录 + 别名记录里取冷却最久的一条；过期的顺手清掉
  let best = null;
  for (const k of aliasKeys(key)) {
    const d = dead.get(k); if (!d) continue;
    if (Date.now() >= d.until) { dead.delete(k); continue; }
    if (!best || d.until > best.until) best = d;
  }
  return best;
}
function isAlive(key) {
  const d = deadRecord(key); if (!d) return true;
  try { if (KEY_SPECIFIC.has(d.kind) && _userScope && _userScope()) return true; } catch (_) { /* 取不到身份就按全局记录处理 */ }
  return false;
}
function markDead(key, kind, msg) {
  if (kind === 'bad_request') kind = 'transient';   // 参数/请求被拒只躲 20 秒：一条有问题的消息不该把模型全局停用（与 server.js / aegnt-agent 调用方策略一致，这里兜底）
  const ms = DEAD_MS[kind] || 60 * 1000;
  const until = Date.now() + ms;
  const cur = deadRecord(key);
  if (cur && cur.until >= until) return;   // 已有更久的冷却（如 quota 6h）时，短冷却（transient/rate）不许把它覆盖缩短，否则模型提前复活再撞一次
  dead.set(key, { until, kind, msg: String(msg || '').slice(0, 160) });
  saveDead();
}
function deadInfo(key) { if (isAlive(key)) return null; return deadRecord(key); }
function revive(key) { if (key) aliasKeys(key).forEach((k) => dead.delete(k)); else dead.clear(); saveDead(); }
/* 死亡表落盘：以前只存内存，服务一重启就全忘——余额不足的模型每次重启后都要被先撞一次才重新标记，
 * 用户的第一条消息就替全站交了这笔试错费。只持久化长冷却类（quota/model），短冷却（rate/transient/bad_request）不落盘。 */
let deadFile = null;
function initDeadStore(file) {
  deadFile = file ? String(file) : null;
  if (!deadFile) return;
  try {
    const rows = JSON.parse(require('fs').readFileSync(deadFile, 'utf8'));
    const now = Date.now();
    for (const [k, d] of Object.entries(rows || {})) {
      if (!d || !['quota', 'model'].includes(d.kind)) continue;   // 旧版落盘的 bad_request 等短冷却不再恢复
      const until = Math.min(Number(d.until) || 0, now + DEAD_MS.model);   // until 异常/被手改成远期时封顶 24h，不永久标死
      if (until > now) dead.set(k, { until, kind: d.kind, msg: String(d.msg || '').slice(0, 160) });
    }
  } catch (_) { /* 文件不存在/损坏：从空表开始 */ }
}
let deadSaveTimer = null;
function saveDead() {
  if (!deadFile) return;
  clearTimeout(deadSaveTimer);
  deadSaveTimer = setTimeout(() => {
    try {
      const now = Date.now(), out = {};
      for (const [k, d] of dead) if (d.until > now && ['quota', 'model'].includes(d.kind)) out[k] = d;
      require('fs').writeFile(deadFile, JSON.stringify(out), () => {});
    } catch (_) { /* 落盘失败不影响主流程 */ }
  }, 300);
  if (deadSaveTimer.unref) deadSaveTimer.unref();
}
function addUsage(key, tokens) { usage.set(key, (usage.get(key) || 0) + (Number(tokens) || 0)); }

// 把各种接口报错归类
function classifyError(e) {
  if (e && e.filtered) return 'filtered';
  const st = (e && e.response && e.response.status) || (e && e.status) || 0;
  const d = e && e.response && e.response.data;
  let txt = '';
  try { txt = typeof d === 'string' ? d : JSON.stringify(d || {}); } catch (_) { /* [P0] 故意忽略：错误详情序列化失败用空对象兜底 */ }
  txt = (txt + ' ' + ((e && e.message) || '') + ' ' + ((e && e.code) || '')).toLowerCase();
  // 内容审核：只认结构化的错误码 / 类型，不再对整段响应文本裸匹配 sensitive（以前任何包含这个词的报错都会被误判成审核拦截，白白换模型）
  if (/data_inspection|inappropriate content|content_filter|内容审核/.test(txt) || /"(?:code|type)"\s*:\s*"sensitive"/.test(txt)) return 'filtered';
  // Gemini 的 400 其实常常是「地区不支持」或「key 无效」，不是请求写错了：这类要当成「模型不可用」，自动选择才会立刻换走
  if (/user location is not supported|api key not valid|api_key_invalid|api key expired/.test(txt)) return 'model';
  // Gemini 的 429（RESOURCE_EXHAUSTED）：每日额度用完 = quota（6 小时不再试）；每分钟限流 = rate（45 秒后再试）
  if (/resource_exhausted/.test(txt) || (st === 429 && /generativelanguage|gemini/.test(txt))) return /perday|per day|per_day|daily/.test(txt) ? 'quota' : 'rate';
  if (/freetieronly|free tier|免费额度|use free tier only/.test(txt)) return 'quota';
  if (/throttling|rate.?limit|limit_requests|too many requests|请求过于频繁|速率|tpm|rpm/.test(txt)) return 'rate';
  if (st === 402 || /allocationquota|quota.*(exhaust|exceed|used up|insufficient)|insufficient[_ ]?(quota|balance)|exceeded_current_quota|余额不足|额度.*(用尽|不足|耗尽|用完)|arrearage|good standing|欠费|billing|\b1113\b/.test(txt)) return 'quota';
  if (st === 429) return 'rate';
  if (/product is not activated|not been activated|not activated|未激活|产品.*未开通/.test(txt)) return 'model';   // 百炼里的 GLM / MiniMax 等没开通：当成模型不可用，24 小时内自动跳过
  if (st === 401 || /invalid api.?key|incorrect api.?key|api key.*(invalid|expired|revoked)|authentication (failed|error)|unauthorized|鉴权失败|key 无效/.test(txt)) return 'model';
  if (st === 404 || /model.*(not exist|not found|not supported|does not exist|is invalid|not open)|invalidmodel|modelnotopen|模型.*(不存在|未开通|无权|不支持)|no permission|access denied/.test(txt)) return 'model';
  if (st >= 500 || /timeout|timed out|etimedout|econnreset|econnrefused|socket hang up|network|enotfound|eai_again|aborted|canceled|certificate has expired|cert_has_expired|connection closed|response is incomplete|before the model finished|premature close|unexpected end|other side closed|stream (closed|ended|terminated)|terminated|bad gateway|upstream/.test(txt)) return 'transient';
  if (st === 400 || st === 422) return 'bad_request';
  return 'other';
}
const KIND_TEXT = { quota: '额度用完', rate: '被限流', model: '模型不可用', transient: '网络/服务异常', bad_request: '请求被拒绝' };

// ---------- 候选链 ----------
function tierOfKey(MODELS, key) { const m = (MODELS || MODELS_REF || {})[key]; return m ? (m.tier || DIRECT_TIER[key] || null) : null; }
function tierChain(deps, tier) {
  const MODELS = (deps && deps.MODELS) || MODELS_REF || {};
  const seq = [];
  const push = (k) => { if (MODELS[k] && !seq.includes(k)) seq.push(k); };
  (tierCfg[tier] || []).forEach(push);
  (DIRECT_TAIL[tier] || []).forEach(push);
  return seq;
}
// 从 startKey 开始的完整候选链：先它自己，再同档其余，再按 TIER_ORDER 往其他档兜底；只保留配了 key 的
function chainFor(deps, startKey) {
  const MODELS = (deps && deps.MODELS) || MODELS_REF || {};
  const m = MODELS[startKey];
  if (!m) return [];
  if (m.vision) return hasKey(deps, startKey) ? [startKey] : []; // 视觉模型不跨档
  const tier = tierOfKey(MODELS, startKey) || 'mid';
  const seq = [startKey];
  TIER_ORDER[tier].forEach((t) => tierChain(deps, t).forEach((k) => { if (!seq.includes(k)) seq.push(k); }));
  return seq.filter((k) => hasKey(deps, k));
}
function firstAlive(deps, tier) {
  const seq = [];
  (TIER_ORDER[tier] || TIER_ORDER.mid).forEach((t) => tierChain(deps, t).forEach((k) => { if (!seq.includes(k)) seq.push(k); }));
  const keyed = seq.filter((k) => hasKey(deps, k));
  return keyed.find(isAlive) || keyed[0] || null;
}

// ---------- 任务自动分档（只升不降，且最多升一档，避免擅自动用 Pro 额度）----------
function classifyTask(prompt, previousContext, attachments) {
  const p = String(prompt || '');
  const hasCode = (attachments || []).some((a) => /\.(js|mjs|ts|py|html|json|zip)$/i.test(String(a.name || '')) || (a.text && String(a.text).length > 3000));
  const HARD = /审计|找\s*bug|排查|排错|重构|架构|漏洞|优化.{0,6}(代码|性能)|代码.{0,6}(审查|审计)|review|audit|回测|策略.{0,6}(分析|评估)/i;
  const EASY = /^(你好|您好|hi|hello|在吗|谢谢|早|晚安|嗨)[\s!！。.？?]*$/i;
  if (EASY.test(p.trim())) return { tier: 'lite', reason: '简单对话' };
  if (HARD.test(p) || (hasCode && p.length > 20) || p.length > 900) return { tier: 'pro', reason: hasCode ? '带代码文件的分析' : '需要深度分析' };
  if (p.length < 25 && !previousContext && !hasCode) return { tier: 'lite', reason: '简短问题' };
  return { tier: 'mid', reason: '常规任务' };
}
function escalate(selected, suggested) {
  const s = TIER_RANK[selected] == null ? 1 : TIER_RANK[selected];
  const g = TIER_RANK[suggested] == null ? 1 : TIER_RANK[suggested];
  if (g <= s) return selected;
  return ['lite', 'mid', 'pro'][Math.min(2, s + 1)]; // 最多升一档
}

function status(deps) {
  const MODELS = (deps && deps.MODELS) || MODELS_REF || {};
  const out = { tiers: {}, dead: [] };
  ['pro', 'mid', 'lite'].forEach((t) => {
    out.tiers[t] = tierChain(deps, t).filter((k) => hasKey(deps, k)).map((k) => {
      const d = deadRecord(k), live = !!d;
      return {
        key: k, id: MODELS[k].id, label: MODELS[k].label, provider: MODELS[k].provider,
        think: MODELS[k].think || null, free: !!MODELS[k].free, alive: isAlive(k), usedTokens: usage.get(k) || 0,
        deadKind: live ? d.kind : '', retryInSec: live ? Math.ceil((d.until - Date.now()) / 1000) : 0,
      };
    });
  });
  dead.forEach((v, k) => { if (Date.now() < v.until) out.dead.push({ key: k, kind: v.kind, retryInSec: Math.ceil((v.until - Date.now()) / 1000), msg: v.msg }); });
  return out;
}

// ==================== 【P3-1】智能模型路由 ====================

/**
 * 基于错误类型的智能模型路由
 * 根据错误分类精准选择下一个模型，避免无效切换和额度浪费。
 *
 * @param {Object} deps - 依赖对象（包含 MODELS、API keys 等）
 * @param {string} currentKey - 当前失败的模型 key
 * @param {string} errorKind - classifyError 返回的错误分类
 *   - 'quota': 额度用完 → 优先换免费/低成本模型
 *   - 'rate': 限流 → 换不同厂商的同级模型
 *   - 'filtered': 内容审核 → 换审核策略更宽松的模型
 *   - 'bad_request': 请求被拒 → 换兼容性更好的模型
 *   - 'transient': 网络/服务异常 → 等待后重试同一模型（不切换）
 *   - 'model': 模型不可用 → 走原有候选链
 *   - 'other': 未知错误 → 走原有候选链
 * @returns {string|null} 下一个推荐模型的 key，null 表示"不换，等一下重试"
 */
function smartNextModel(deps, currentKey, errorKind) {
  const MODELS = (deps && deps.MODELS) || MODELS_REF || {};
  const currentTier = tierOfKey(MODELS, currentKey) || 'mid';

  switch (errorKind) {
    case 'quota':
      // 额度用完 → 优先换免费/低成本模型
      // 搜索顺序：lite档免费模型 → lite档付费 → mid档免费 → mid档付费
      for (const tier of ['lite', 'mid', 'pro']) {
        const chain = tierChain(deps, tier);
        for (const k of chain) {
          if (k !== currentKey && isAlive(k) && hasKey(deps, k)) {
            const m = MODELS[k];
            if (m.free || m.tier === 'lite') return k; // 优先免费
          }
        }
      }
      // 没有免费模型可用，返回同档任意可用
      for (const tier of ['lite', 'mid', 'pro']) {
        const chain = tierChain(deps, tier);
        for (const k of chain) {
          if (k !== currentKey && isAlive(k) && hasKey(deps, k)) return k;
        }
      }
      break;

    case 'rate':
      // 限流 → 换不同厂商的同级模型
      {
        const currentProvider = MODELS[currentKey] ? MODELS[currentKey].provider : null;
        const sameTier = tierChain(deps, currentTier);
        // 先找同档不同厂商
        for (const k of sameTier) {
          if (k !== currentKey && isAlive(k) && hasKey(deps, k)
              && MODELS[k] && MODELS[k].provider !== currentProvider) return k;
        }
        // 再找同档任意可用
        for (const k of sameTier) {
          if (k !== currentKey && isAlive(k) && hasKey(deps, k)) return k;
        }
      }
      break;

    case 'filtered':
      // 内容审核 → 换审核策略更宽松的模型
      // 经验排序：Gemini > DeepSeek > Qwen > Kimi > GLM
      {
        const FILTER_ORDER = ['gemini', 'deepseek', 'bailian', 'kimi', 'zhipu'];
        for (const provider of FILTER_ORDER) {
          for (const tier of ['mid', 'pro', 'lite']) {
            const chain = tierChain(deps, tier);
            for (const k of chain) {
              if (k !== currentKey && isAlive(k) && hasKey(deps, k)
                  && MODELS[k] && MODELS[k].provider === provider) return k;
            }
          }
        }
      }
      break;

    case 'bad_request':
      // 请求被拒 → 换兼容性更好的模型（优先 OpenAI 兼容接口）
      {
        const COMPAT_PROVIDERS = ['bailian', 'openai', 'ecloud'];
        for (const provider of COMPAT_PROVIDERS) {
          for (const tier of (TIER_ORDER[currentTier] || ['mid', 'pro', 'lite'])) {
            const chain = tierChain(deps, tier);
            for (const k of chain) {
              if (k !== currentKey && isAlive(k) && hasKey(deps, k)
                  && MODELS[k] && MODELS[k].provider === provider) return k;
            }
          }
        }
      }
      break;

    case 'transient':
      // 网络/服务异常 → 等待后重试同一模型（不切换）
      // 返回 null 表示"不换，等一下重试"
      return null;

    default:
      // 未知错误 / model 不可用 → 走原有候选链
      break;
  }

  // fallback: 原有候选链逻辑
  const chain = chainFor(deps, currentKey);
  return chain.find(k => k !== currentKey && isAlive(k) && hasKey(deps, k)) || null;
}

module.exports = {
  deadInfo,
  BAILIAN_AGENT_MODELS, ZHIPU_AGENT_MODELS, TIER_NAME, KIND_TEXT,
  registerModels, hasKey, isAlive, setUserScope, markDead, revive, addUsage, classifyError, initDeadStore,
  tierOfKey, tierChain, chainFor, firstAlive, classifyTask, escalate, status,
  // 【P3-1】新增导出
  smartNextModel,
};
