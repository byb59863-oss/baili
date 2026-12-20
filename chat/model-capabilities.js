'use strict';
// Normalize vendor model-catalog fields and persist observed rate-limit headers.
// Runtime limits are scoped by a one-way API-key digest; raw credentials are never written.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function positive(v) {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase().replace(/,/g, '');
    const m = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(s);
    if (!m) return null;
    const n = Number(m[1]) * (m[2] === 'k' ? 1000 : m[2] === 'm' ? 1000000 : 1);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  }
  const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}
function first(obj, keys) {
  for (const k of keys) { const v = k.split('.').reduce((o, p) => o && o[p], obj); const n = positive(v); if (n != null) return n; }
  return null;
}
function normalizeModel(x) {
  x = x && typeof x === 'object' ? x : {};
  return {
    contextTokens: first(x, ['context_length','context_window','context_tokens','max_context_tokens','input_token_limit','inputTokenLimit','max_input_tokens','model_max_length','max_model_len','contextWindow','top_provider.context_length','top_provider.max_context_length','limits.context_length','limits.context_window','capabilities.context_length','metadata.context_length']),
    maxOutputTokens: first(x, ['max_output_tokens','max_completion_tokens','output_token_limit','outputTokenLimit','completion_tokens_limit','top_provider.max_completion_tokens','top_provider.max_output_tokens','generation_config.max_output_tokens','limits.max_output_tokens','limits.max_completion_tokens','capabilities.max_output_tokens','metadata.max_output_tokens']),
    rpm: first(x, ['rpm','requests_per_minute','rate_limit.rpm','rate_limits.rpm','rate_limits.requests_per_minute','limits.rpm','limits.requests_per_minute']),
    tpm: first(x, ['tpm','tokens_per_minute','rate_limit.tpm','rate_limits.tpm','rate_limits.tokens_per_minute','limits.tpm','limits.tokens_per_minute'])
  };
}
function dataDir() { try { return require('../core/datadir').DATA_DIR; } catch (_) { return path.join(__dirname, '..', '..', 'baili-data'); } }
function fileOf() { return process.env.MODEL_CAPABILITIES_FILE ? path.resolve(process.env.MODEL_CAPABILITIES_FILE) : path.join(dataDir(), 'model-capabilities.json'); }
let cache=null, cacheAt=0, cacheFile='';
function load(force) {
  const f=fileOf(); if (!force && cache && f===cacheFile && Date.now()-cacheAt<5000) return cache;
  let o={}; try { const v=JSON.parse(fs.readFileSync(f,'utf8')); if (v && typeof v==='object' && !Array.isArray(v)) o=v; } catch (_) {}
  cache=o; cacheAt=Date.now(); cacheFile=f; return o;
}
function saveAll(o) {
  const f=fileOf(); fs.mkdirSync(path.dirname(f),{recursive:true}); const tmp=f+'.tmp-'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify(o,null,2),{mode:0o600}); try { fs.chmodSync(tmp,0o600); } catch (_) {}
  fs.renameSync(tmp,f); cache=o; cacheAt=Date.now(); cacheFile=f;
}
function scopeOf(key) { return key ? crypto.createHash('sha256').update(String(key)).digest('hex').slice(0,24) : 'server'; }
function headerMap(headers) {
  const o={}; if (!headers) return o;
  if (typeof headers.forEach==='function') { try { headers.forEach((v,k)=>{o[String(k).toLowerCase()]=String(v);}); } catch (_) {} }
  Object.keys(headers).forEach(k=>{const v=headers[k]; if(v!=null && typeof v!=='function') o[String(k).toLowerCase()]=String(v);}); return o;
}
function headerNum(h,keys) { for(const k of keys){const n=positive(h[k]);if(n!=null)return n;} return null; }
function recordResponse(provider,model,response,apiKey) {
  if(!provider||!model||!response)return false;
  const h=headerMap(response.headers || (response.response&&response.response.headers));
  const rpm=headerNum(h,['x-ratelimit-limit-requests','ratelimit-limit-requests','anthropic-ratelimit-requests-limit','x-ratelimit-requests-limit']);
  const tpm=headerNum(h,['x-ratelimit-limit-tokens','ratelimit-limit-tokens','x-ratelimit-tokens-limit','anthropic-ratelimit-tokens-limit']);
  const itpm=headerNum(h,['anthropic-ratelimit-input-tokens-limit','x-ratelimit-limit-input-tokens']);
  const otpm=headerNum(h,['anthropic-ratelimit-output-tokens-limit','x-ratelimit-limit-output-tokens']);
  const projectTpm=headerNum(h,['x-ratelimit-limit-project-tokens']);
  if([rpm,tpm,itpm,otpm,projectTpm].every(x=>x==null))return false;
  const all=Object.assign({},load(true)), k=String(provider)+'/'+String(model), row=Object.assign({},all[k]||{}), scope=scopeOf(apiKey);
  const previous=Object.assign({},row[scope]||{});
  const incoming={ ...(rpm!=null?{rpm}:{}), ...(tpm!=null?{tpm}:{}), ...(itpm!=null?{itpm}:{}), ...(otpm!=null?{otpm}:{}), ...(projectTpm!=null?{projectTpm}:{}) };
  const changed=Object.keys(incoming).some(name=>Number(previous[name])!==Number(incoming[name]));
  const lastSeen=Date.parse(previous.observedAt||'')||0;
  // 不在每次聊天响应后同步写盘：额度没有变化时最多每 5 分钟落盘一次。
  if(!changed && Date.now()-lastSeen<5*60000)return false;
  row[scope]=Object.assign(previous,incoming,{ source:'response-header', observedAt:new Date().toISOString() });
  all[k]=row; saveAll(all); return true;
}
function recordConcurrency(provider,model,apiKey,result) {
  if(!provider||!model||!result)return false;
  const all=Object.assign({},load(true)), k=String(provider)+'/'+String(model), row=Object.assign({},all[k]||{}), scope=scopeOf(apiKey);
  const previous=Object.assign({},row[scope]||{}), now=new Date().toISOString();
  const safe=positive(result.safe), limit=positive(result.limit);
  previous.concurrencyAttemptedAt=now;
  previous.concurrencySource='active-probe';
  if(safe!=null){
    previous.concurrency=safe; previous.concurrencyLimit=limit; previous.concurrencyCapped=!!result.capped;
    previous.concurrencyIncomplete=!!result.incomplete; previous.concurrencyProbedAt=now;
    delete previous.concurrencyError;
  } else if(result.error) {
    previous.concurrencyError=String(result.error).slice(0,160);
  }
  row[scope]=previous; all[k]=row; saveAll(all); return true;
}
function get(provider,model,apiKey) { const row=load(false)[String(provider)+'/'+String(model)]||{}; return row[scopeOf(apiKey)]||null; }

function learnedRpm(provider,model,maxAgeMs) {
  const all=load(false), cutoff=Date.now()-(Number(maxAgeMs)>0?Number(maxAgeMs):7*24*3600000);
  const rows=model?[all[String(provider)+'/'+String(model)]||{}]
    :Object.keys(all).filter(k=>k.startsWith(String(provider)+'/')).map(k=>all[k]||{});
  const values=[];
  for(const row of rows) for(const k of Object.keys(row)) { const v=row[k];
    if(v&&Number(v.rpm)>0&&Date.parse(v.observedAt||'')>=cutoff) values.push(Math.floor(Number(v.rpm))); }
  return values.length?Math.min(...values):0; // 多账号/多模型共享一个池时取最保守值，和 learnedConcurrency 一致
}
function learnedConcurrency(provider,model,maxAgeMs) {
  const row=load(false)[String(provider)+'/'+String(model)]||{};
  const cutoff=Date.now()-(Number(maxAgeMs)>0?Number(maxAgeMs):7*24*3600000);
  const values=Object.keys(row).map(k=>row[k]).filter(v=>v&&Number(v.concurrency)>0&&Date.parse(v.concurrencyProbedAt||'')>=cutoff).map(v=>Math.floor(Number(v.concurrency)));
  return values.length?Math.min(...values):0; // 多账号共享一个 limiter 时采用最近实测安全值的最小值，避免把低额度账户推过限额
}
module.exports={normalizeModel,recordResponse,recordConcurrency,get,learnedConcurrency,learnedRpm,scopeOf,fileOf,_load:load};
