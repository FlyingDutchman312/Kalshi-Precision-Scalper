'use strict';
// v1.9.8 paper portfolios priced off the live WebSocket order book (research only; never routes orders).
// Same regimes, strategies, thresholds and risk caps as v189. What changed:
//  * Prices come from kalshi-ws quote(), not the REST market list. A book older than 1000 ms (or a feed whose p90
//    exchange-to-receipt lag is above 1000 ms) is refused, so no entry can be priced off a stale ask.
//  * The ask ladder is sent to scalper_paper_enter_v198, which buys only the depth that exists at prices that still
//    clear the strategy edge after fee. No synthetic +1 cent slippage; the real depth replaces it.
//  * Book age, feed lag and spot age are stored on every trade so the results can be audited.
const {assets}=require('./paper-accounting-v188');
const {policies}=require('./paper-risk-v192');
const {createVolatilitySampler}=require('./paper-worker-v189');

const FEE=p=>.07*p*(1-p);
const DEFAULTS=Object.freeze({maxSpotAgeMs:3000,maxLevels:20});

function createLiveWorker({enabled=false,rpc,db,durable,feed,now=Date.now,config={},log=console.log}){
 const cfg={...DEFAULTS,...config};
 const sampler=createVolatilitySampler(),pending=new Set(),seen=new Map(),attempt=new Map();
 const stats={enabled:!!(enabled&&feed),researchOnly:true,ordersEnabled:false,accepted:0,rejected:0,settled:0,errors:0,reasons:{},lastEntry:null};
 const note=r=>{stats.reasons[r]=Math.min(Number.MAX_SAFE_INTEGER,(stats.reasons[r]||0)+1);return false;};
 let busy=false;
 function ingest(symbol,tick){if(stats.enabled)sampler.ingest(symbol,tick,now());}
 // Keep the book subscribed for every current market, whether or not it is near a signal.
 function track(symbol,m){if(stats.enabled&&m?.ticker&&assets.includes(symbol))feed.track(m.ticker,m.close);}
 async function sample(symbol,m,model,{onEntry}={}){
  if(!stats.enabled||!assets.includes(symbol)||!m?.ticker||!model)return false;
  if(['BNB','DOGE'].includes(symbol)!==(model.model==='proxy-average-bbo-experimental-v1'))return false;
  const t=now(),regime=sampler.regime(symbol,model.source,t);
  const strategy=Object.keys(policies).find(k=>policies[k].regime===regime);
  if(!strategy)return note('REGIME_UNKNOWN_OR_EXTREME');
  const p=policies[strategy],close=Date.parse(m.close);
  if(!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(m.ticker)||!Number.isFinite(close)||close<=t)return note('MARKET_INVALID');
  if(close-t>p.windowSeconds*1000)return note('WINDOW');
  if(!Number.isFinite(model.pYes)||model.pYes<0||model.pYes>1)return note('MODEL_INVALID');
  const spotAge=t-model.spotAt;
  if(!(spotAge>=0&&spotAge<=cfg.maxSpotAgeMs))return note('SPOT_STALE');
  const side=model.pYes>=.5?'yes':'no',probability=side==='yes'?model.pYes:1-model.pYes;
  if(probability+1e-12<p.threshold/100)return note('CONFIDENCE_BELOW_FLOOR');
  feed.track(m.ticker,m.close);
  const r=feed.quote(m.ticker,side,t);
  if(!r.quote)return note(r.reason);
  const q=r.quote,best=q.bestAsk;
  // Cheap client-side pre-check; the database repeats the full walk under lock.
  if(probability-best-FEE(best)<p.edgeCents/100)return note('EDGE_GATE');
  for(const [k,v] of seen)if(v<t)seen.delete(k);
  for(const [k,v] of attempt)if(v<t-60000)attempt.delete(k);
  const k=strategy+':'+m.ticker;
  if(pending.has(k)||seen.has(k)||t-(attempt.get(k)??-Infinity)<10000)return note('DUPLICATE_OR_RETRY_THROTTLE');
  pending.add(k);attempt.set(k,t);
  const args={p_symbol:symbol,p_strategy:strategy,p_ticker:m.ticker,p_model:model.model,p_source:model.source,p_regime:regime,p_side:side,
   p_probability:probability,p_observed_at:new Date(t).toISOString(),p_close_at:new Date(close).toISOString(),
   p_levels:q.asks.slice(0,cfg.maxLevels),p_book_age_ms:Math.max(0,Math.round(q.ageMs)),
   p_lag_p90_ms:q.lagP90Ms==null?null:Math.round(q.lagP90Ms),p_spot_age_ms:Math.round(spotAge)};
  try{
   const ok=await rpc('scalper_paper_enter_v198',args);
   if(ok===true){
    seen.set(k,close+60000);stats.accepted++;stats.lastEntry={ticker:m.ticker,strategy,side,bestAsk:best,bookAgeMs:args.p_book_age_ms,decisionMs:now()-t,at:args.p_observed_at};
    note('PAPER_RPC_ACCEPTED');
    try{onEntry?.({symbol,strategy,regime,ticker:m.ticker,side,probability,closeAt:args.p_close_at,observedAt:t,quote:q,edgeCents:p.edgeCents});}catch{}
    return true;
   }
   if(ok!==false)throw Error('Invalid entry receipt');
   stats.rejected++;
   // One line per database refusal, so the cause can be read from the service logs after restarts.
   try{log('PAPER198_REJECTED '+JSON.stringify({ticker:m.ticker,strategy,side,probability:Math.round(probability*1e4)/1e4,bestAsk:best,bookAgeMs:args.p_book_age_ms,spotAgeMs:args.p_spot_age_ms,levels:q.asks.slice(0,3),rpcMs:now()-t}));}catch{}
   return note('PAPER_RPC_REJECTED');
  }catch{stats.errors++;return note('PAPER_RPC_ERROR');}finally{pending.delete(k);}
 }
 async function refresh(){
  if(!stats.enabled||busy)return;busy=true;
  try{
   const cutoff=new Date(now()-120000).toISOString();
   const rows=await db('?select=symbol,strategy,ticker,close_at,scalper_paper_settlements_v198!left(ticker)&scalper_paper_settlements_v198=is.null&close_at=lt.'+encodeURIComponent(cutoff)+'&order=close_at.asc,ticker.asc,strategy.asc&limit=24','GET',null,'scalper_paper_trades_v198');
   if(!Array.isArray(rows)||rows.length>24)throw Error('Invalid pending scope');
   const evidence=new Map();let fetched=0;
   for(const r of rows){
    if(!assets.includes(r.symbol)||!Object.hasOwn(policies,r.strategy)||!new RegExp('^KX'+r.symbol+'15M-[A-Z0-9-]+$').test(r.ticker))throw Error('Invalid pending identity');
    if(!evidence.has(r.ticker)){
     let ev=await durable.lookup(r.ticker);
     // No stored official result 5 min after close: fetch it (one market per pass, shared rate-limited reader).
     // Without this, a market no research collector settles would hold its portfolio's budget forever.
     if(!ev&&fetched<1&&typeof durable.verify==='function'&&now()-Date.parse(r.close_at)>=300000){
      fetched++;try{ev=await durable.verify(r.ticker,Date.parse(r.close_at));if(ev)stats.resultsFetched=(stats.resultsFetched||0)+1;}catch{ev=null;}
     }
     evidence.set(r.ticker,ev);
    }
    if(!evidence.get(r.ticker))continue;
    const ok=await rpc('scalper_paper_settle_v198',{p_symbol:r.symbol,p_strategy:r.strategy,p_ticker:r.ticker});
    if(ok===true)stats.settled++;else if(ok!==false)throw Error('Invalid settlement receipt');
   }
  }catch{stats.errors++;}finally{busy=false;}
 }
 return {ingest,track,sample,refresh,status:()=>({...stats,reasons:{...stats.reasons},config:cfg})};
}
module.exports={createLiveWorker,DEFAULTS};
