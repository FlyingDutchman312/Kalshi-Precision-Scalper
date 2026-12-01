'use strict';
// Durable, independently read official evidence. No order or promotion interfaces.
const TABLE='precision_scalper_evidence_v16';
const allowed=['precision_scalper_observations','precision_scalper_probability_v11','precision_scalper_strategies_v13'];
const tickerOK=t=>typeof t==='string'&&/^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const sides=['yes','no'];
const iso=t=>new Date(t).toISOString();
const BASE='https://external-api.kalshi.com/trade-api/v2';
function validSource(url,t){return url===BASE+'/markets/'+t||url===BASE+'/historical/markets/'+t;}
function validate(m,t,close,now,source=BASE+'/markets/'+t){
 if(!tickerOK(t)||!validSource(source,t)||m?.ticker!==t||m.status!=='finalized'||!sides.includes(m.result)||!Number.isFinite(close)||Date.parse(m.close_time)!==close||!Number.isFinite(Date.parse(m.settlement_ts))||Date.parse(m.settlement_ts)<close||Date.parse(m.settlement_ts)>now)return null;
 return {ticker:t,close_at:iso(close),result:m.result,official_settlement_at:iso(Date.parse(m.settlement_ts)),checked_at:iso(now),source_url:source};
}
function validStored(e,t,close,now){
 return e&&tickerOK(t)&&e.ticker===t&&Date.parse(e.close_at)===close&&sides.includes(e.result)&&Date.parse(e.official_settlement_at)>=close&&Date.parse(e.checked_at)>=Date.parse(e.official_settlement_at)&&Date.parse(e.checked_at)<=now&&validSource(e.source_url,t);
}
function createDurable({db,get,now=Date.now,maxMarkets=8}){
 let busy=false,turn=0;const attempted=new Map(), verifying=new Map();
 let state={researchOnly:true,ordersEnabled:false,promotionEnabled:false,checked:0,settled:0,conflicts:0,error:null};
 async function lookup(t){
   const rows=await db('?ticker=eq.'+encodeURIComponent(t)+'&limit=2','GET',null,TABLE);
   if(!Array.isArray(rows)||rows.length>1)throw Error('Evidence lookup invalid');
   return rows[0]||null;
 }
 async function verify(t,close){
   const existing=verifying.get(t);if(existing){if(existing.close!==close)throw Error('Evidence conflict');return existing.promise;}
   const promise=verifyOnce(t,close);verifying.set(t,{close,promise});try{return await promise;}finally{verifying.delete(t);}
 }
 async function verifyOnce(t,close){
   let stored=await lookup(t);
   if(stored){if(!validStored(stored,t,close,now()))throw Error('Evidence conflict');return stored;}
   // Independent read, bypass finalized cache but still use shared queue/backoff.
   const path='/markets/'+encodeURIComponent(t);
   let used=path;
   const payload=await get(path,{independent:true}).catch(err=>{if(err.httpStatus!==404)throw err;used='/historical'+path;return get(used,{independent:true});});
   const e=validate(payload?.market,t,close,now(),BASE+used);if(!e)return null;
   await db('?on_conflict=ticker','POST',e,TABLE);
   stored=await lookup(t);
   if(!validStored(stored,t,close,now())||stored.result!==e.result)throw Error('Evidence conflict');
   return stored;
 }
 async function restore(expected,asOf=now()){
   const out=new Map(),keys=[...expected.keys()];
   if(keys.length>50000||keys.some(t=>!tickerOK(t)))throw Error('Evidence restore scope invalid');
   for(let i=0;i<keys.length;i+=100){
     const chunk=keys.slice(i,i+100),requested=new Set(chunk);
     const rows=await db('?ticker=in.('+chunk.map(encodeURIComponent).join(',')+')&limit=100','GET',null,TABLE);
     if(!Array.isArray(rows)||rows.length>chunk.length)throw Error('Evidence restore response invalid');
     for(const e of rows){
       if(!requested.has(e.ticker)||out.has(e.ticker)||!validStored(e,e.ticker,expected.get(e.ticker),asOf))throw Error('Evidence restore conflict');
       out.set(e.ticker,{result:e.result,close:expected.get(e.ticker)});
     }
   }
   return out;
 }
 async function refresh(){
   if(busy)return;busy=true;const asOf=now(), candidates=new Map(), errors=[];
   let checked=0,settled=0,conflicts=0,recent=0,historical=0,rateLimited=false;
   try{
     for(const table of allowed){
       for(const lane of ['recent','historical']){
         const range=lane==='recent'?'&close_at=gte.'+encodeURIComponent(iso(asOf-86400000)):'&close_at=lt.'+encodeURIComponent(iso(asOf-86400000));
         const rows=await db('?select=ticker,close_at&result=is.null&close_at=lt.'+encodeURIComponent(iso(asOf-120000))+range+'&order=close_at.'+(lane==='recent'?'desc':'asc')+',ticker.asc&limit=200','GET',null,table);
         if(!Array.isArray(rows))throw Error('Invalid pending rows');
         for(const r of rows){const c=Date.parse(r.close_at);if(!tickerOK(r.ticker)||!Number.isFinite(c)||c>asOf-120000)continue;
           if(!candidates.has(r.ticker))candidates.set(r.ticker,{closes:new Set(),tables:new Set()});
           const v=candidates.get(r.ticker);v.closes.add(c);v.tables.add(table);
         }
       }
     }
     const lanes={recent:[],historical:[]};
     for(const [t,v] of candidates){if(v.closes.size!==1){conflicts++;continue;}const c=[...v.closes][0];lanes[c>=asOf-86400000?'recent':'historical'].push({t,c});}
     recent=lanes.recent.length;historical=lanes.historical.length;
     for(const lane of Object.values(lanes))lane.sort((a,b)=>(attempted.get(a.t)||0)-(attempted.get(b.t)||0)||b.c-a.c);
     for(const t of attempted.keys())if(!candidates.has(t))attempted.delete(t);
     for(let i=0;i<maxMarkets;i++){
       const preferred=turn++%3===2?'historical':'recent',other=preferred==='recent'?'historical':'recent';
       const x=lanes[preferred].shift()||lanes[other].shift();if(!x)break;
       attempted.set(x.t,now());checked++;
       try{
         const e=await verify(x.t,x.c);if(!e)continue;
         // Check all existing rows before filling any, including already labeled rows.
         for(const table of allowed){
           const existing=await db('?select=close_at,result,observed_at,settled_at&ticker=eq.'+encodeURIComponent(x.t)+'&limit=100','GET',null,table);
           if(!Array.isArray(existing)||existing.length>=100||existing.some(r=>Date.parse(r.close_at)!==x.c||!(Date.parse(r.observed_at)<x.c)||(r.result!==null&&r.result!==e.result)||(r.result===null&&r.settled_at!=null)))throw Error('Local settlement conflict');
         }
         for(const table of allowed)await db('?ticker=eq.'+encodeURIComponent(x.t)+'&close_at=eq.'+encodeURIComponent(iso(x.c))+'&result=is.null&settled_at=is.null&observed_at=lt.'+encodeURIComponent(iso(x.c)),'PATCH',{result:e.result,settled_at:iso(now())},table);
         let total=0;
         for(const table of allowed){
           const written=await db('?select=close_at,result,observed_at,settled_at&ticker=eq.'+encodeURIComponent(x.t)+'&limit=100','GET',null,table);
           if(!Array.isArray(written)||written.length>=100||written.some(r=>Date.parse(r.close_at)!==x.c||!(Date.parse(r.observed_at)<x.c)||r.result!==e.result||!(Date.parse(r.settled_at)>=x.c&&Date.parse(r.settled_at)<=now())))throw Error('Settlement post-write verification failed');
           total+=written.length;
         }
         if(!total)throw Error('Settlement post-write verification empty');
         settled++;
       }catch(err){if(err.code==='KALSHI_RATE_LIMIT'){rateLimited=true;break;}errors.push(err.message);if(/conflict/i.test(err.message))conflicts++;}
     }
   }catch(err){errors.push(err.message);}
   finally{busy=false;state={researchOnly:true,ordersEnabled:false,promotionEnabled:false,checked,settled,conflicts,recent,historical,rateLimited,error:[...new Set(errors)].join('; ')||null,lastCompletedAt:iso(now())};}
   return state;
 }
 return {refresh,status:()=>({...state,busy}),verify,lookup,restore};
}
module.exports={createDurable,validate,validStored,TABLE};
