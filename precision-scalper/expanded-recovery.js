'use strict';
const {symbols}=require('./core');
const {TABLE,checkpoints}=require('./research-v17');
const CAP=500;
const {nextAsset}=require('./recovery-fairness');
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
function createExpandedRecovery({db,durable,reader,now=Date.now,maxMarkets=4,table=TABLE,assets=symbols,points=checkpoints,progress=null,retryQueue=null,fairness=null}){
 let busy=false,turn=0;const attempted=new Map();let state={researchOnly:true,ordersEnabled:false,at:null};
 async function refresh(){
 if(busy)return;busy=true;const asOf=now(),byAsset={},queues=new Map();let checked=0,recovered=0,error=null,rateLimited=false;const failures=[];let queuedRecovered=0,reusedRecovered=0,reuseChecked=0;const apiAssets=[];let fairnessSequence=null;
 try{
 for(const s of assets){
 try{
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
 if(progress&&retryQueue){
  // Advance only after all missing market identities are durably recorded.
  await retryQueue.enqueue(table,s,missing,asOf);
  if(!invalid&&!conflicts)await progress.save(table,s,inventory.cursor);
  byAsset[s].cursorBlocked=!!(invalid||conflicts);
 }else if(progress&&!missing.length&&!invalid&&!conflicts)await progress.save(table,s,inventory.cursor);
 }catch(e){if(!retryQueue)throw e;failures.push(s+': inventory or queue persistence failed');}
 }
 if(retryQueue){
  const candidates=[];
  for(const s of assets){try{const due=await retryQueue.due(table,s,asOf,Math.max(1,maxMarkets,4));if(byAsset[s]){byAsset[s].dueRetriesLowerBound=due.length;byAsset[s].dueRetriesCapped=due.length===Math.max(1,maxMarkets,4);}candidates.push(...due);}catch(e){failures.push(s+': retry list unavailable');}}
  // Restore existing evidence before spending any Kalshi read budget.
  // Group by exact ticker and close, reject conflicting identifiers as a unit.
  const expected=new Map(),conflicting=new Set();
  for(const r of candidates){const close=Date.parse(r.close_at);if(expected.has(r.ticker)&&expected.get(r.ticker)!==close)conflicting.add(r.ticker);expected.set(r.ticker,close);}
  for(const t of conflicting)expected.delete(t);
  if(conflicting.size)failures.push('retry identity conflict');
  let restored=null;
  try{restored=await durable.restore(expected,asOf);reuseChecked=expected.size;}catch(e){failures.push('retry evidence restore failed or conflicting');}
  // Do not fall through to remote verification if the local evidence read failed.
  if(restored){
   const remote=new Map(assets.map(s=>[s,[]]));
   for(const r of candidates){
    if(conflicting.has(r.ticker))continue;
    if(restored.has(r.ticker)){
     try{await retryQueue.finish(r,now());queuedRecovered++;reusedRecovered++;}catch(e){failures.push(r.symbol+': cached retry completion failed');}
    }else remote.get(r.symbol).push(r);
   }
   for(const list of remote.values())list.sort((a,b)=>Date.parse(a.next_retry_at)-Date.parse(b.next_retry_at)||a.ticker.localeCompare(b.ticker));
   // Rotate across assets within each running lane, retaining durable due ordering
   // within an asset. One remote market per admission in production.
   let cursor=fairness?await fairness.load(table):null;
   for(let i=0;i<maxMarkets;i++){
    if(reader.status().cooldownUntil){rateLimited=true;break;}
    let r;
    if(fairness){const s=nextAsset(assets,cursor.last_asset,remote);if(!s)break;cursor=await fairness.reserve(table,cursor,s);fairnessSequence=cursor.sequence;r=remote.get(s).shift();}
    else{for(let j=0;j<assets.length;j++){const s=assets[turn++%assets.length];r=remote.get(s)?.shift();if(r)break;}}
    if(!r)break;
    try{await retryQueue.attempt(r,now());}catch(e){failures.push(r.symbol+': retry reservation failed');continue;}
    checked++;apiAssets.push(r.symbol);
    try{const e=await durable.verify(r.ticker,Date.parse(r.close_at));if(e){await retryQueue.finish(r,now());queuedRecovered++;}}
    catch(e){if(e.code==='KALSHI_RATE_LIMIT'){rateLimited=true;break;}failures.push(r.symbol+': retry evidence unavailable or conflicting');}
   }
  }
  error=failures.length?[...new Set(failures)].join('; '):null;
 }else{
 const active=new Set([...queues.values()].flat().map(x=>x.t));for(const t of attempted.keys())if(!active.has(t))attempted.delete(t);
 for(let i=0;i<maxMarkets;i++){
 if(reader.status().cooldownUntil){rateLimited=true;break;}
 let s,x;for(let j=0;j<assets.length;j++){s=assets[turn++%assets.length];x=queues.get(s)?.shift();if(x)break;}if(!x)break;
 attempted.set(x.t,now());checked++;
 try{const e=await durable.verify(x.t,x.close);if(e){recovered++;byAsset[s].matchedMarkets++;byAsset[s].matchedRows+=x.points.size;byAsset[s].missingMarkets--;}}
 catch(e){if(e.code==='KALSHI_RATE_LIMIT'){rateLimited=true;break;}error='Expanded evidence recovery incomplete';}
 }
 }
 }catch(e){error='Expanded inventory or evidence unavailable/conflicting';}
 finally{busy=false;state={researchOnly:true,ordersEnabled:false,at:new Date(now()).toISOString(),scope:'Bounded whole-market inventory page per asset; page-local coverage, not full market universe',durableRetries:!!retryQueue,byAsset,checked,recovered,queuedRecovered,reusedRecovered,reuseChecked,apiAssets,fairnessSequence,persistentFairness:!!fairness,error,rateLimited};}
 return state;
 }
 return {refresh,status:()=>({...state,busy})};
}
module.exports={summarize,createExpandedRecovery};
