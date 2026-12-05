'use strict';
const {symbols}=require('./core');
const {TABLE,checkpoints}=require('./research-v17');
const CAP=500;
const {readInventory}=require('./historical-inventory');
function summarize(rows,symbol,now,points=checkpoints){
 const groups=new Map();let invalid=0;
 for(const r of rows){const c=Date.parse(r.close_at),o=Date.parse(r.observed_at);
 if(r.symbol!==symbol||!/^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(r.ticker)||!r.ticker.startsWith('KX'+symbol+'15M-')||!Number.isFinite(c)||!Number.isFinite(o)||o>=c||o>now||!points.includes(r.checkpoint)){invalid++;continue;}
 let g=groups.get(r.ticker);if(!g){g={close:c,points:new Set(),conflict:false};groups.set(r.ticker,g);}
 if(g.close!==c||g.points.has(r.checkpoint))g.conflict=true;g.points.add(r.checkpoint);
 }
 let conflicts=0;const closed=new Map();for(const [t,g] of groups){if(g.conflict){conflicts++;continue;}if(g.close<=now-120000)closed.set(t,g);}
 return {closed,invalid,conflicts};
}
function createExpandedRecovery({db,durable,reader,now=Date.now,maxMarkets=4,table=TABLE,assets=symbols,points=checkpoints,progress=null}){
 let busy=false,turn=0;const attempted=new Map();let state={researchOnly:true,ordersEnabled:false,at:null};
 async function refresh(){
 if(busy)return;busy=true;const asOf=now(),byAsset={},queues=new Map();let checked=0,recovered=0,error=null,rateLimited=false;
 try{
 for(const s of assets){
 const saved=progress?await progress.load(table,s):null;
 const inventory=await readInventory({db,table,symbol:s,asOf,cursor:saved?.cursor??null,maxPages:1});
 const rows=inventory.rows;
 const {closed,invalid,conflicts}=summarize(rows,s,asOf,points);
 const restored=await durable.restore(new Map([...closed].map(([t,g])=>[t,g.close])),asOf);
 const missing=[];let matched=0,captured=0,matchedRows=0;
 for(const [t,g] of closed){captured+=g.points.size;if(restored.has(t)){matched++;matchedRows+=g.points.size;}else missing.push({t,...g});}
 byAsset[s]={closedObservedMarkets:closed.size,capturedCheckpoints:captured,nominalCheckpoints:closed.size*points.length,matchedMarkets:matched,matchedRows,missingMarkets:missing.length,invalid,conflicts,capped:!inventory.complete,pages:inventory.pages};
 missing.sort((a,b)=>(attempted.get(a.t)||0)-(attempted.get(b.t)||0)||a.close-b.close);queues.set(s,missing);
 // Never advance beyond unresolved evidence; revisit the page after restart.
 if(progress&&!missing.length&&!invalid&&!conflicts)await progress.save(table,s,inventory.cursor);
 }
 const active=new Set([...queues.values()].flat().map(x=>x.t));for(const t of attempted.keys())if(!active.has(t))attempted.delete(t);
 for(let i=0;i<maxMarkets;i++){
 if(reader.status().cooldownUntil){rateLimited=true;break;}
 let s,x;for(let j=0;j<assets.length;j++){s=assets[turn++%assets.length];x=queues.get(s)?.shift();if(x)break;}if(!x)break;
 attempted.set(x.t,now());checked++;
 try{const e=await durable.verify(x.t,x.close);if(e){recovered++;byAsset[s].matchedMarkets++;byAsset[s].matchedRows+=x.points.size;byAsset[s].missingMarkets--;}}
 catch(e){if(e.code==='KALSHI_RATE_LIMIT'){rateLimited=true;break;}error='Expanded evidence recovery incomplete';}
 }
 }catch(e){error='Expanded inventory or evidence unavailable/conflicting';}
 finally{busy=false;state={researchOnly:true,ordersEnabled:false,at:new Date(now()).toISOString(),scope:'Bounded whole-market inventory page per asset; durable cursor advances only after verified evidence; page-local coverage, not full market universe',byAsset,checked,recovered,error,rateLimited};}
 return state;
 }
 return {refresh,status:()=>({...state,busy})};
}
module.exports={summarize,createExpandedRecovery};
