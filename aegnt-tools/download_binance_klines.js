/* Aegnt 数据工具：周期与时间范围由任务参数决定，不写死 5m。 */
module.exports.run = async function (ctx, args) {
  const supported = ['1m','3m','5m','15m','30m','1h','2h','4h','6h','8h','12h','1d'];
  const labels = { '1m':'1分钟','3m':'3分钟','5m':'5分钟','15m':'15分钟','30m':'30分钟','1h':'1小时','2h':'2小时','4h':'4小时','6h':'6小时','8h':'8小时','12h':'12小时','1d':'1天' };
  const interval = String(args.interval || ctx.defaultInterval || '').toLowerCase();
  if (!supported.includes(interval)) throw new Error('不支持的K线周期：' + interval);
  const hours = Math.max(0.25, Math.min(24 * 365, Number(args.hours || 24)));
  const intervalMs = ({'1m':60000,'3m':180000,'5m':300000,'15m':900000,'30m':1800000,'1h':3600000,'2h':7200000,'4h':14400000,'6h':21600000,'8h':28800000,'12h':43200000,'1d':86400000})[interval];
  const wantedBars = Math.max(2, Math.ceil(hours * 3600000 / intervalMs));
  const pageLimit = 1500;
  const symbols = Array.isArray(args.symbols) && args.symbols.length ? args.symbols.map(String).map(x => x.toUpperCase()) : await ctx.getBinancePerpetualSymbols();
  async function fetchRange(symbol) {
    let endTime = Date.now();
    let remaining = wantedBars;
    const pages = [];
    while (remaining > 0 && pages.length < Math.ceil(wantedBars / pageLimit) + 1) {
      const limit = Math.min(pageLimit, remaining);
      const raw = await ctx.binanceGet('/fapi/v1/klines', { symbol, interval, limit, endTime });
      const rows = ctx.klineRows(raw);
      if (!rows.length) break;
      pages.unshift(rows);
      remaining -= rows.length;
      endTime = rows[0].t - 1;
      if (rows.length < limit) break;
    }
    return pages.flat().slice(-wantedBars);
  }
  const rows = await ctx.mapLimit(symbols, 4, async (symbol) => {
    const klines = await fetchRange(symbol);
    return { symbol, klines, summary: ctx.summarizeKlines(symbol, klines, interval) };
  });
  const ok = rows.filter(x => x && !x.error && x.klines && x.klines.length);
  const failed = rows.filter(x => x && x.error);
  const summaries = ok.map(x => x.summary).filter(Boolean);
  const id = ctx.cryptoRandomId();
  ctx.AEGNT_DATASETS.set(id, { id, createdAt: Date.now(), interval, hours, rows: ok });
  while (ctx.AEGNT_DATASETS.size > 10) ctx.AEGNT_DATASETS.delete(ctx.AEGNT_DATASETS.keys().next().value);
  const topUp = [...summaries].sort((a,b) => b.returnPeriod-a.returnPeriod || b.maxBar-a.maxBar).slice(0,12);
  const topDown = [...summaries].sort((a,b) => a.returnPeriod-b.returnPeriod || a.minBar-b.minBar).slice(0,12);
  const extreme = summaries.filter(x => Math.abs(x.returnPeriod) >= 3 || x.maxAbsBar >= 1);
  const features = [
    `样本：${summaries.length} 个成功交易对，${ok.reduce((n,x)=>n+x.klines.length,0)} 根${labels[interval]}K线。失败：${failed.length} 个。`,
    `区间涨跌幅中位数：${ctx.median(summaries.map(x=>x.returnPeriod)).toFixed(3)}%。`,
    `极端样本（|区间涨跌|≥3% 或单根${labels[interval]}绝对涨跌≥1%）：${extreme.length} 个。`,
    `极端样本最大单根波动中位数：${ctx.median(extreme.map(x=>x.maxAbsBar)).toFixed(3)}%。`,
    `极端样本最大成交量比中位数：${ctx.median(extreme.map(x=>x.volumeRatio)).toFixed(2)}x。`,
    `突破次数、成交量比和波动统计描述历史价格行为，不等于未来收益预测。`
  ].join('\n');
  return {
    title: `币安${labels[interval]}K线下载与异常波动分析`,
    generatedAt: new Date().toISOString(),
    download: { id, symbols:summaries.length, failed:failed.length, bars:ok.reduce((n,x)=>n+x.klines.length,0), interval, intervalLabel:labels[interval], hours },
    analysis: { topUp, topDown, features },
    failed: failed.slice(0,30).map(x=>({symbol:x.symbol,error:x.error}))
  };
};
