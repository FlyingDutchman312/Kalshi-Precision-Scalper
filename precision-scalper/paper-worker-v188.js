'use strict';
const {entry,assets}=require('./paper-accounting-v188');
const {observation}=require('./research-v184c');
function createPaperWorker({enabled=false,rpc,db,durable,now=Date.now}){
 const pending=new Set(),seen=new Map(),lastAttempt=new Map();
 let busy=false;
 const stats={enabled,researchOnly:true,ordersEnabled:false,promotionEnabled:false,accepted:0,rejected:0,settled:0,errors:0,lastAcceptedAt:null,lastSettlementAt:null};
 async function sample(symbol,market,model){
  if(!enabled||!assets.includes(symbol))return false;
  const time=now(),experimental=['BNB','DOGE'].includes(symbol);
  if(experimental!==(model?.model==='proxy-average-bbo-experimental-v1'))return false;
  const row=observation(symbol,market,model,time),trade=entry(row);
  if(!trade)return false;
  for(const [k,v] of seen)if(v<time)seen.delete(k);
  for(const [k,v] of lastAttempt)if(v<time-60000)lastAttempt.delete(k);
  const k=trade.ticker;
  if(pending.has(k)||seen.has(k)||time-(lastAttempt.get(k)??-Infinity)<10000)return false;
  pending.add(k);lastAttempt.set(k,time);
  try{
   const result=await rpc('scalper_paper_enter_v188',{p_symbol:symbol,p_ticker:k,p_model:trade.model,p_source:trade.source,p_side:trade.side,p_probability:trade.probability,p_observed_at:trade.observedAt,p_close_at:trade.closeAt,p_price_cents:trade.priceCents,p_contracts:trade.contracts,p_fee_cents:trade.feeCents});
   if(result===true){seen.set(k,Date.parse(trade.closeAt)+60000);stats.accepted++;stats.lastAcceptedAt=new Date(now()).toISOString();return true;}
   if(result!==false)throw Error('Invalid entry receipt');
   stats.rejected++;return false;
  }catch{stats.errors++;return false;}finally{pending.delete(k);}
 }
 async function refresh(){
  if(!enabled||busy)return;
  busy=true;
  try{
   const cutoff=new Date(now()-120000).toISOString();
   const rows=await db('?select=symbol,ticker,close_at,scalper_paper_settlements_v188!left(ticker)&scalper_paper_settlements_v188=is.null&close_at=lt.'+encodeURIComponent(cutoff)+'&order=close_at.asc,ticker.asc&limit=12','GET',null,'scalper_paper_trades_v188');
   if(!Array.isArray(rows)||rows.length>12)throw Error('Invalid pending scope');
   // Reuse evidence first; at most one independent provider verification per cycle.
   let fetched=false;
   for(const row of rows){
    if(!assets.includes(row.symbol)||!new RegExp('^KX'+row.symbol+'15M-[A-Z0-9-]+$').test(row.ticker)||!Number.isFinite(Date.parse(row.close_at)))throw Error('Invalid pending identity');
    let evidence=await durable.lookup(row.ticker);
    if(!evidence&&!fetched){fetched=true;evidence=await durable.verify(row.ticker,Date.parse(row.close_at));}
    if(!evidence)continue;
    const result=await rpc('scalper_paper_settle_v188',{p_symbol:row.symbol,p_ticker:row.ticker});
    if(result===true){stats.settled++;stats.lastSettlementAt=new Date(now()).toISOString();}
    else if(result!==false)throw Error('Invalid settlement receipt');
   }
  }catch{stats.errors++;}finally{busy=false;}
 }
 return {sample,refresh,status:()=>({...stats,busy})};
}
module.exports={createPaperWorker};
