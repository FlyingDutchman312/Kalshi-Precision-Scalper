'use strict';
const base=require('./research-v184c');
const TABLE='precision_scalper_experimental_v187';
const MODEL='proxy-average-bbo-experimental-v1';
const assets=['BNB','DOGE'];
function createExperimentalCollector({write,now=Date.now,enabled=false}){
 const stats=Object.fromEntries(assets.map(s=>[s,{attempted:0,acknowledged:0,duplicate:0,writeFailed:0,rejected:{},lastAcceptedAt:null}]));
 const seen=new Map(),pending=new Set(),last=new Map();
 async function sample(symbol,m,model){
  if(!enabled||!assets.includes(symbol))return false;
  const a=stats[symbol];a.attempted++;const t=now();
  const reason=model?.model!==MODEL?'MODEL_LINEAGE':base.rejectionReason(symbol,m,model,t);
  if(reason){a.rejected[reason]=(a.rejected[reason]||0)+1;return false;}
  const row=base.observation(symbol,m,model,t);
  for(const [k,expiry] of seen)if(expiry<t)seen.delete(k);
  const k=JSON.stringify([row.ticker,row.checkpoint,row.model,row.source]);
  if(seen.has(k)||pending.has(k)){a.duplicate++;return false;}
  const previous=last.get(symbol);
  row.repeated_quote=!!(previous?.ticker===row.ticker&&previous.quote_at===row.quote_at);
  row.repeated_spot=!!(previous?.ticker===row.ticker&&previous.source===row.source&&previous.spot_at===row.spot_at);
  pending.add(k);
  try{await write(row);seen.set(k,Date.parse(row.close_at)+60000);last.set(symbol,row);a.acknowledged++;a.lastAcceptedAt=row.observed_at;return true;}
  catch{a.writeFailed++;return false;}finally{pending.delete(k);}
 }
 return {sample,status:()=>({enabled,table:TABLE,model:MODEL,checkpoints:base.checkpoints,assets:structuredClone(stats),researchOnly:true,ordersEnabled:false,promotionEnabled:false})};
}
module.exports={TABLE,MODEL,createExperimentalCollector};
