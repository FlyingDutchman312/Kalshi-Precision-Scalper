'use strict';
const {assets}=require('./paper-accounting-v188');
const {quoteCandidate}=require('./paper-risk-v192');
const {policies,classify}=require('./paper-strategies-v189');
const {observation}=require('./research-v184c');
// Bounded per-asset sampling, no new provider requests. Use only actual fresh trades,
// never carry forward prices into missing buckets or mix provider sources.
function createVolatilitySampler(){
 const history=new Map();
 function ingest(symbol,tick,now){
  if(!assets.includes(symbol)||!Number.isFinite(now)||!Number.isFinite(tick?.price)||tick.price<=0||!Number.isFinite(tick.at)||tick.at>now||now-tick.at>12000||typeof tick.source!=='string'||!tick.source)return;
  let h=history.get(symbol);
  if(!h||h.source!==tick.source){h={source:tick.source,last:-Infinity,buckets:new Map()};history.set(symbol,h);}
  if(tick.at<=h.last)return;
  h.last=tick.at;
  const bucket=Math.floor(tick.at/10000)*10000;
  h.buckets.set(bucket,{at:bucket,price:tick.price});
  for(const k of h.buckets.keys())if(k<bucket-120000)h.buckets.delete(k);
 }
 function regime(symbol,source,now){
  const h=history.get(symbol);
  if(!h||h.source!==source||now-h.last>12000||h.last>now)return 'unknown';
  return classify([...h.buckets.values()],now);
 }
 return {ingest,regime};
}
function createMultiWorker({enabled=false,diagnosticsOnly=false,rpc,db,durable,now=Date.now,diagnostics=null,shadowCandidate=null}){
 const sampler=createVolatilitySampler(),pending=new Set(),seen=new Map(),attempt=new Map();
 const stats={enabled:enabled&&!diagnosticsOnly,diagnosticsOnly,researchOnly:true,ordersEnabled:false,promotionEnabled:false,accepted:0,rejected:0,settled:0,errors:0,regimes:{}};
 let busy=false;
 const gates=Object.fromEntries(assets.map(s=>[s,{}]));
 function note(symbol,reason){diagnostics?.record(symbol,reason);if(gates[symbol])gates[symbol][reason]=Math.min(Number.MAX_SAFE_INTEGER,(gates[symbol][reason]||0)+1);return false;}
 function ingest(symbol,tick){if(enabled||diagnosticsOnly)sampler.ingest(symbol,tick,now());}
 async function sample(symbol,market,model){
  if((!enabled&&!diagnosticsOnly)||!assets.includes(symbol)||(['BNB','DOGE'].includes(symbol)!==(model?.model==='proxy-average-bbo-experimental-v1')))return false;
  const t=now(),regime=sampler.regime(symbol,model.source,t);
  stats.regimes[symbol]=regime;
  const strategy=Object.keys(policies).find(k=>policies[k].regime===regime);
  if(!strategy)return note(symbol,'REGIME_UNKNOWN_OR_EXTREME');
  note(symbol,'REGIME_'+regime.toUpperCase());
  const row=observation(symbol,market,model,t);
  // Validate quote, confidence and time only; database computes final quantity and fee under lock.
  const p=policies[strategy];
  if(!row)return note(symbol,'OBSERVATION_INVALID');
  if(Date.parse(row.close_at)-Date.parse(row.observed_at)>p.windowSeconds*1000)return note(symbol,'WINDOW');
  if(Math.max(row.p_yes,1-row.p_yes)<p.threshold/100)note(symbol,'CONFIDENCE_BELOW_FLOOR');
  const trade=quoteCandidate(strategy,row,regime);
  if(!trade)return note(symbol,'ACCOUNTING_ENTRY_GATE');
  if(trade.probability*100-trade.priceCents<p.edgeCents)return note(symbol,'CLIENT_EDGE_GATE');
  if(diagnosticsOnly){shadowCandidate?.({...trade,quoteAt:row.quote_at,spotAt:row.spot_at});return note(symbol,'SHADOW_CANDIDATE_NO_ENTRY');}
  for(const [k,v] of seen)if(v<t)seen.delete(k);
  for(const [k,v] of attempt)if(v<t-60000)attempt.delete(k);
  const k=strategy+':'+trade.ticker;
  if(pending.has(k)||seen.has(k)||t-(attempt.get(k)??-Infinity)<10000)return note(symbol,'DUPLICATE_OR_RETRY_THROTTLE');
  pending.add(k);attempt.set(k,t);
  try{
   const ok=await rpc('scalper_paper_enter_v189',{p_symbol:symbol,p_strategy:strategy,p_ticker:trade.ticker,p_model:trade.model,p_source:trade.source,p_regime:regime,p_side:trade.side,p_probability:trade.probability,p_observed_at:trade.observedAt,p_close_at:trade.closeAt,p_price_cents:trade.priceCents,p_contracts:1,p_fee_cents:0});
   if(ok===true){seen.set(k,Date.parse(trade.closeAt)+60000);stats.accepted++;note(symbol,'PAPER_RPC_ACCEPTED');return true;}
   if(ok!==false)throw Error('Invalid entry receipt');
   stats.rejected++;return note(symbol,'PAPER_RPC_REJECTED');
  }catch{stats.errors++;return note(symbol,'PAPER_RPC_ERROR');}finally{pending.delete(k);}
 }
 async function refresh(){
  if(!enabled||diagnosticsOnly||busy)return;busy=true;
  try{
   const cutoff=new Date(now()-120000).toISOString();
   const rows=await db('?select=symbol,strategy,ticker,close_at,scalper_paper_settlements_v189!left(ticker)&scalper_paper_settlements_v189=is.null&close_at=lt.'+encodeURIComponent(cutoff)+'&order=close_at.asc,ticker.asc,strategy.asc&limit=24','GET',null,'scalper_paper_trades_v189');
   if(!Array.isArray(rows)||rows.length>24)throw Error('Invalid pending scope');
   const evidence=new Map();let fetched=0;
   for(const r of rows){
    if(!assets.includes(r.symbol)||!Object.hasOwn(policies,r.strategy)||!new RegExp('^KX'+r.symbol+'15M-[A-Z0-9-]+$').test(r.ticker)||!Number.isFinite(Date.parse(r.close_at)))throw Error('Invalid pending identity');
    if(!evidence.has(r.ticker)){
     let ev=await durable.lookup(r.ticker);
     // No stored official result 5 min after close: fetch it (one market per pass, shared rate-limited reader).
     // Without this, a market no research collector settles would hold its portfolio's budget forever.
     if(!ev&&fetched<1&&typeof durable.verify==='function'&&now()-Date.parse(r.close_at)>=300000){
      fetched++;try{ev=await durable.verify(r.ticker,Date.parse(r.close_at));if(ev)stats.resultsFetched=(stats.resultsFetched||0)+1;}catch{ev=null;}
     }
     evidence.set(r.ticker,ev);
    }
    // Reuse baseline and existing recovery evidence only; no extra provider reads.
    if(!evidence.get(r.ticker))continue;
    const ok=await rpc('scalper_paper_settle_v189',{p_symbol:r.symbol,p_strategy:r.strategy,p_ticker:r.ticker});
    if(ok===true)stats.settled++;else if(ok!==false)throw Error('Invalid settlement receipt');
   }
  }catch{stats.errors++;}finally{busy=false;}
 }
 return {ingest,sample,refresh,status:()=>({...stats,regimes:{...stats.regimes},gateDiagnostics:Object.fromEntries(Object.entries(gates).map(([s,g])=>[s,{...g}])),gateDiagnosticsBasis:'process-lifetime sample attempts, overlapping diagnostics; not unique markets',busy})};
}
module.exports={createVolatilitySampler,createMultiWorker};
