'use strict';
const {audit}=require('./settlement-audit-v182');
const {validStored}=require('./durable-settlement');
const {checkpoint}=require('./research-v17');
const ASSETS=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const LANES=[['model','precision_scalper_research_v17',ASSETS],['quote','precision_scalper_quote_v175',['BNB','DOGE']]];
const PAGE=500,CAP=10000;
const fields='ticker,symbol,checkpoint,observed_at,close_at,quote_at,spot_at,model,source,p_yes,yes_bid,yes_ask,no_bid,no_ask';
function createAuditReader({db,now=Date.now}){
 let busy=false,state={at:null,error:null,lanes:[],researchOnly:true,ordersEnabled:false,promotionEnabled:false};
 async function refresh(){
 if(busy)return;busy=true;const t=now(),lanes=[];
 try{
 for(const [lane,table,assets] of LANES){
 const rows=[],coverage={};
 for(const symbol of assets){
 let cursor=null,n=0;const seen=new Set();
 while(true){
 const filter=cursor?'&or=(ticker.gt.'+cursor.ticker+',and(ticker.eq.'+cursor.ticker+',checkpoint.gt.'+cursor.checkpoint+'))':'';
 const batch=await db('?select='+fields+'&symbol=eq.'+symbol+'&close_at=lt.'+encodeURIComponent(new Date(t-120000).toISOString())+'&observed_at=lte.'+encodeURIComponent(new Date(t).toISOString())+'&order=ticker.asc,checkpoint.asc&limit='+PAGE+filter,'GET',null,table);
 if(!Array.isArray(batch)||batch.length>PAGE)throw Error('Invalid inventory');
 for(const r of batch){
 if(r.symbol!==symbol||typeof r.ticker!=='string'||!/^KX[A-Z0-9-]+$/.test(r.ticker)||!r.ticker.startsWith('KX'+symbol+'15M-')||!Number.isInteger(r.checkpoint))throw Error('Invalid identity');
 const k=r.ticker+':'+r.checkpoint;if(seen.has(k))throw Error('Duplicate inventory key');seen.add(k);
 if(cursor&&(r.ticker<cursor.ticker||r.ticker===cursor.ticker&&r.checkpoint<=cursor.checkpoint))throw Error('Cursor did not advance');
 cursor=r;n++;if(n>CAP)throw Error('Inventory cap exceeded');
 if(checkpoint((Date.parse(r.close_at)-Date.parse(r.observed_at))/1000)===r.checkpoint)rows.push(r);
 }
 if(batch.length<PAGE)break;
 }
 coverage[symbol]={read:n};
 }
 const expected=new Map();for(const r of rows){const c=Date.parse(r.close_at);if(expected.has(r.ticker)&&expected.get(r.ticker)!==c)throw Error('Close conflict');expected.set(r.ticker,c);}
 const keys=[...expected.keys()],evidence=new Map();
 for(let i=0;i<keys.length;i+=100){const chunk=keys.slice(i,i+100),requested=new Set(chunk);
 const batch=await db('?select=ticker,close_at,result,official_settlement_at,checked_at,source_url&ticker=in.('+chunk.join(',')+')&limit=100','GET',null,'precision_scalper_evidence_v16');
 if(!Array.isArray(batch)||batch.length>chunk.length)throw Error('Invalid evidence response');
 for(const e of batch){if(!requested.has(e.ticker)||evidence.has(e.ticker)||!validStored(e,e.ticker,expected.get(e.ticker),t))throw Error('Evidence conflict');evidence.set(e.ticker,e);}
 }
 lanes.push({lane,inventory:coverage,matchedEvidence:evidence.size,...audit(rows,evidence,lane,t)});
 }
 state={...state,at:new Date(t).toISOString(),error:null,lanes};
 }catch{state={...state,error:'Audit unavailable or inventory incomplete; prior snapshot retained'};}
 finally{busy=false;}
 }
 return {refresh,status:()=>({...state,busy})};
}
module.exports={createAuditReader};
