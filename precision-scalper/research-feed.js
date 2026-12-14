'use strict';
const {symbols}=require('./core');
function active(m,s,now){
 return typeof m?.ticker==='string'&&m.ticker.startsWith('KX'+s+'15M-')&&/^KX[A-Z0-9-]+$/.test(m.ticker)&&['active','open'].includes(m.status)&&Date.parse(m.open_time)<=now&&Date.parse(m.close_time)>now;
}
function createMarketFeed({get,readerStatus=()=>({}),now=Date.now,onMarket,onError,rolloverPrefetch=false, coordinatedDiscovery=false}){
 const known=new Map(),retry=new Map(),nextMarkets=new Map(),confirmed=new Map(),discoveryFailures=new Map();let busy=false,turn=0,lastSuccessfulMarketAt=null,lastDeferredAt=null,preferDiscovery=true,batchesSinceDiscovery=0;
 const counts={invalidatedConfirmations:0,discoveryBackoffSkips:0,batchRequests:0,discoveryRequests:0,batchMarkets:0,missingMarkets:0,cooldownSkips:0,busySkips:0,pacingSkips:0,discoveryTurns:0,prefetched:0,rolloverPromoted:0};
 function invalidate(s){if(confirmed.delete(s))counts.invalidatedConfirmations++;}
 function deferDiscovery(s,t){const n=(discoveryFailures.get(s)||0)+1;discoveryFailures.set(s,n);retry.set(s,t+(coordinatedDiscovery?Math.min(120000,15000*2**Math.min(n-1,3)):15000));}
 async function refresh(){
  if(busy){counts.busySkips++;return;}busy=true;
  try{
   const at=now();for(const [s,m] of known)if(Date.parse(m.close_time)<=at){known.delete(s);invalidate(s);}
   // Prefetched tickers are identities only; never publish their old quote as live.
   for(const [s,m] of nextMarkets){if(Date.parse(m.close_time)<=at){nextMarkets.delete(s);continue;}if(!known.has(s)&&Date.parse(m.open_time)<=at){known.set(s,m);nextMarkets.delete(s);counts.rolloverPromoted++;}}
   if(Date.parse(readerStatus().cooldownUntil)>at){if(coordinatedDiscovery)for(const s of confirmed.keys()){invalidate(s);onError(s,'SHARED COOLDOWN');}counts.cooldownSkips++;lastDeferredAt=new Date(at).toISOString();return;}
   // One request per cycle. Alternate discovery and batch refresh when both are useful.
   const reader=readerStatus();
   if(Date.parse(reader.nextRequestAt)>at||reader.inFlight>0){counts.pacingSkips++;lastDeferredAt=new Date(at).toISOString();return;}
   const missingDue=symbols.some(s=>!known.has(s)&&at>=(retry.get(s)||0));
   // At slow pacing, use two batch refresh turns for every missing-series discovery.
// Keep discovery bounded and fair, and never bypass shared pacing/cooldown.
const slow=(reader.adaptiveIntervalMs||0)>12000;
// Protect final 210 seconds for known markets, but allow discovery after at most three batches.
const finalWindow=[...known.values()].some(m=>{const left=Date.parse(m.close_time)-at;return left>0&&left<=210000;});
const discoverFirst=missingDue&&(!known.size||(finalWindow?batchesSinceDiscovery>=3:slow?batchesSinceDiscovery>=2:preferDiscovery));
   if(known.size&&!discoverFirst){
    preferDiscovery=true;batchesSinceDiscovery++;
    const requested=new Map(known);
    try{
     counts.batchRequests++;
     const requestStartedAt=now();
     const response=await get('/markets?tickers='+[...requested.values()].map(m=>m.ticker).join(','));
     if(!Array.isArray(response?.markets)||response.cursor)throw Error('Invalid batch response');
     const t=now();
     for(const [s,prior] of requested){
      const matches=response.markets.filter(m=>m.ticker===prior.ticker);
      if(matches.length!==1||!active(matches[0],s,t)){known.delete(s);invalidate(s);counts.missingMarkets++;onError(s,'BATCH MARKET UNAVAILABLE');continue;}
      known.set(s,matches[0]);confirmed.set(s,t);counts.batchMarkets++;lastSuccessfulMarketAt=new Date(t).toISOString();onMarket(s,matches[0],t,requestStartedAt);
     }
    }catch(e){for(const s of requested.keys()){invalidate(s);onError(s,e.message);}}
    return;
   }
   // At most one discovery per cycle, rotating fairly. Never retry all assets at once.
   if(Date.parse(readerStatus().cooldownUntil)>now()){counts.cooldownSkips++;lastDeferredAt=new Date(now()).toISOString();return;}
   for(let i=0;i<symbols.length;i++){
    const s=symbols[turn++%symbols.length];if(known.has(s))continue;if(now()<(retry.get(s)||0)){counts.discoveryBackoffSkips++;continue;}
    try{
     preferDiscovery=false;batchesSinceDiscovery=0;counts.discoveryTurns++;counts.discoveryRequests++;
     const requestStartedAt=now();
     const response=await get('/markets?'+(coordinatedDiscovery&&rolloverPrefetch?'limit=100&series_ticker=KX'+s+'15M&min_close_ts='+Math.floor(now()/1000)+'&max_close_ts='+(Math.floor(now()/1000)+3600):'status=open&limit=100&series_ticker=KX'+s+'15M'));
     if(!Array.isArray(response?.markets))throw Error('Invalid discovery response');
     const t=now(),m=response.markets.filter(m=>active(m,s,t)).sort((a,b)=>Date.parse(a.close_time)-Date.parse(b.close_time))[0];
     if(rolloverPrefetch){const next=response.markets.filter(x=>typeof x?.ticker==='string'&&x.ticker.startsWith('KX'+s+'15M-')&&/^KX[A-Z0-9-]+$/.test(x.ticker)&&['active','open','initialized'].includes(x.status)&&Date.parse(x.open_time)>t&&Date.parse(x.open_time)-t<=900000&&Date.parse(x.close_time)-Date.parse(x.open_time)===900000).sort((a,b)=>Date.parse(a.open_time)-Date.parse(b.open_time))[0];if(next){nextMarkets.set(s,next);counts.prefetched++;}}
     if(m){known.set(s,m);confirmed.set(s,t);lastSuccessfulMarketAt=new Date(t).toISOString();onMarket(s,m,t,requestStartedAt);retry.delete(s);discoveryFailures.delete(s);}else{deferDiscovery(s,t);onError(s,'NO OPEN MARKET');}
    }catch(e){invalidate(s);deferDiscovery(s,now());onError(s,e.message);}
    break;
   }
  }finally{busy=false;}
 }
 return {refresh,status:()=>({...counts,known:known.size,freshKnown:[...confirmed].filter(([s,t])=>known.has(s)&&Date.parse(known.get(s).close_time)>now()&&now()-t>=0&&now()-t<=12000).length,prefetchedKnown:nextMarkets.size,busy,lastSuccessfulMarketAt,lastDeferredAt})};
}
function createAssetSampler({readSpot,onTick,onError,now=Date.now}){
 const busy=new Set(),retry=new Map(),failures=new Map();
 async function sample(s){
  if(busy.has(s)||now()<(retry.get(s)||0))return;
  busy.add(s);
  try{const tick=await readSpot(s);failures.delete(s);retry.delete(s);await onTick(s,tick);}
  catch(e){const n=(failures.get(s)||0)+1;failures.set(s,n);retry.set(s,now()+Math.min(30000,1000*2**Math.min(n,5)));onError(s,e);}
  finally{busy.delete(s);}
 }
 return {sample,status:()=>Object.fromEntries(symbols.map(s=>[s,{busy:busy.has(s),failures:failures.get(s)||0,retryAt:retry.get(s)||null}]))};
}
module.exports={active,createMarketFeed,createAssetSampler};
