'use strict';
// Bounded, read-only scenario report. Series snapshots do not prove market-specific fees.
const {compare}=require('./edge-grid-v184');
const {validStored}=require('./durable-settlement');
const assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const CAP=1000,WINDOW=30*86400000;
const fields='ticker,symbol,checkpoint,observed_at,close_at,quote_at,spot_at,model,source,p_yes,yes_bid,yes_ask,no_bid,no_ask,repeated_quote';
const iso=t=>encodeURIComponent(new Date(t).toISOString());
function createReportReader({db,now=Date.now}){
 let busy=false,state={at:null,error:null,report:null,researchOnly:true,ordersEnabled:false,promotionEnabled:false};
 async function refresh(){
 if(busy)return false;busy=true;const t=now();
 try{
 const rows=[],inventory={},fees=new Map(),expected=new Map(),evidence=new Map();
 for(const symbol of assets){
 const series='KX'+symbol+'15M';
 let batch=await db('?select='+fields+'&symbol=eq.'+symbol+'&close_at=gte.'+iso(t-WINDOW)+'&close_at=lt.'+iso(t-120000)+'&order=close_at.desc,ticker.desc,checkpoint.desc&limit='+CAP,'GET',null,'precision_scalper_research_v184c');
 if(!Array.isArray(batch)||batch.length>CAP)throw Error('Invalid inventory');
 const seen=new Set();
 for(const r of batch){if(r.symbol!==symbol||!/^KX[A-Z0-9-]+$/.test(r.ticker)||!r.ticker.startsWith(series+'-')||!Number.isInteger(r.checkpoint)||!Number.isFinite(Date.parse(r.close_at)))throw Error('Invalid row');const k=r.ticker+':'+r.checkpoint;if(seen.has(k))throw Error('Duplicate inventory');seen.add(k);}
 const capped=batch.length===CAP;
 // Exclude oldest potentially partial close group.
 if(capped){const boundary=Date.parse(batch.at(-1).close_at);batch=batch.filter(r=>Date.parse(r.close_at)>boundary);}
 inventory[symbol]={rows:batch.length,capped,windowDays:30};
 for(const r of batch){const c=Date.parse(r.close_at);if(expected.has(r.ticker)&&expected.get(r.ticker)!==c)throw Error('Close conflict');expected.set(r.ticker,c);rows.push(r);}
 if(!batch.length)continue;
 const snapshots=await db('?select=series,checked_at,fee_type,fee_multiplier&series=eq.'+series+'&checked_at=gte.'+iso(t-WINDOW-7200000)+'&checked_at=lte.'+iso(t)+'&order=checked_at.asc&limit='+CAP,'GET',null,'precision_scalper_fee_v184');
 if(!Array.isArray(snapshots)||snapshots.length>=CAP)throw Error('Fee inventory incomplete');
 const valid=snapshots.every(x=>x.series===series&&Number.isFinite(Date.parse(x.checked_at))&&Number.isFinite(x.fee_multiplier)&&x.fee_multiplier>=0&&x.fee_multiplier<=100);
 if(!valid)throw Error('Invalid fee inventory');
 fees.set(symbol,snapshots.map(x=>({...x,at:Date.parse(x.checked_at)})).sort((a,b)=>a.at-b.at));
 }
 const keys=[...expected.keys()];
 for(let i=0;i<keys.length;i+=100){const chunk=keys.slice(i,i+100),requested=new Set(chunk);
 const batch=await db('?select=ticker,close_at,result,official_settlement_at,checked_at,source_url&ticker=in.('+chunk.join(',')+')&limit=100','GET',null,'precision_scalper_evidence_v16');
 if(!Array.isArray(batch)||batch.length>chunk.length)throw Error('Invalid settlement response');
 for(const e of batch){if(!requested.has(e.ticker)||evidence.has(e.ticker)||!validStored(e,e.ticker,expected.get(e.ticker),t))throw Error('Settlement conflict');evidence.set(e.ticker,e);}
 }
 function feeAt(symbol,ticker,at){const a=fees.get(symbol)||[];const before=a.filter(x=>x.at<=at).at(-1),after=a.find(x=>x.at>=at);if(!before||!after||at-before.at>7200000||after.at-at>7200000||before.fee_type!==after.fee_type||before.fee_multiplier!==after.fee_multiplier)return null;return before;}
 const report=compare(rows,evidence,feeAt,t);
 state={...state,at:new Date(t).toISOString(),error:null,report:{...report,inventory,matchedEvidence:evidence.size,feeBasis:'Matching bracketing series snapshots within two hours; scenario only, not verified historical market fees',sampleLimited:true}};
 return true;
 }catch{state={...state,error:'Research report unavailable or incomplete; previous snapshot retained'};return false;}finally{busy=false;}
 }
 return {refresh,status:()=>({...state,busy})};
}
module.exports={createReportReader};
