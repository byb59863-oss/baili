/* Aegnt 回测工具：读取最近一次下载的数据集，参数可由任务计划传入。 */
module.exports.run = async function (ctx, args) {
  const latest = [...ctx.AEGNT_DATASETS.values()].sort((a,b)=>b.createdAt-a.createdAt)[0];
  const interval = String(args.interval || (latest && latest.interval) || ctx.defaultInterval || '');
  const requestedHours = Math.max(0.25, Number(args.hours || 24));
  const usable = !!latest && latest.interval === interval && Number(latest.hours || 0) >= requestedHours;
  const d = usable ? latest : await ctx.downloadBinanceKlinesFallback({ hours: requestedHours, interval });
  if (!d || !Array.isArray(d.rows) || !d.rows.length) throw new Error('没有可用于回测的历史K线数据，请先让 Aegnt 下载数据');
  const actualInterval = String(args.interval || d.interval || ctx.defaultInterval || '');
  const lookbackBars = Math.max(5, Math.min(200, Number(args.lookbackBars || 20)));
  const volumeMultiplier = Math.max(0.1, Math.min(20, Number(args.volumeMultiplier || 2)));
  const stopPct = Math.abs(Number(args.stopPct || 1.5));
  const targetPct = Math.abs(Number(args.targetPct || 3));
  const maxHoldBars = Math.max(1, Math.min(200, Number(args.maxHoldBars || 6)));
  const results=[];
  for(const item of d.rows){
    const ks=item.klines; let pnl=0,trades=0,wins=0;
    for(let i=lookbackBars+1;i<ks.length-1;i++){
      const prior=ks.slice(i-lookbackBars,i), high=Math.max(...prior.map(x=>x.h)), avgVol=ctx.median(prior.map(x=>x.v));
      if(!avgVol||ks[i].c<=high||ks[i].v<avgVol*volumeMultiplier) continue;
      const entry=ks[i+1].o; let ret=0;
      for(let j=i+1;j<=Math.min(i+maxHoldBars,ks.length-1);j++){
        const r=(ks[j].c/entry-1)*100;
        if(r<=-stopPct){ret=-stopPct;break;}
        if(r>=targetPct){ret=targetPct;break;}
        ret=r;
      }
      pnl+=ret;trades++;if(ret>0)wins++;
    }
    if(trades) results.push({symbol:item.symbol,trades,winRate:+(wins/trades*100).toFixed(2),pnlPct:+pnl.toFixed(2)});
  }
  const trades=results.reduce((n,x)=>n+x.trades,0), wins=results.reduce((n,x)=>n+x.trades*x.winRate/100,0);
  const labels={'1m':'1分钟','3m':'3分钟','5m':'5分钟','15m':'15分钟','30m':'30分钟','1h':'1小时','2h':'2小时','4h':'4小时','6h':'6小时','8h':'8小时','12h':'12小时','1d':'1天'};
  return { symbols:results.length,trades,winRate:trades?+(wins/trades*100).toFixed(2):0,sumPnlPct:+results.reduce((n,x)=>n+x.pnlPct,0).toFixed(2),interval:actualInterval,intervalLabel:labels[actualInterval]||actualInterval,params:{lookbackBars,volumeMultiplier,stopPct,targetPct,maxHoldBars},note:`这是一个简化历史模拟：${lookbackBars}根${labels[actualInterval]||actualInterval}突破 + ${volumeMultiplier}x成交量，下一根开盘入场，-${stopPct}%止损、+${targetPct}%止盈或最多持有${maxHoldBars}根K线。未计手续费、滑点和资金费率，不代表未来表现，也不会下单。`,top:results.sort((a,b)=>b.pnlPct-a.pnlPct).slice(0,20)};
};
