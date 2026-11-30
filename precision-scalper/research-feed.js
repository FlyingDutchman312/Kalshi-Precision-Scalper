'use strict';
const {symbols}=require('./core');
function active(m,s,now){
 return typeof m?.ticker==='string'&&m.ticker.startsWith('KX'+s+'15M-')&&/^KX[A-Z0-9-]+$/.test(m.ticker)&&['active','open'].includes(m.status)&&Date.parse(m.open_time)<=now&&Date.parse(m.close_time)>now;
}
function createMarketFeed({get,now=Date.now,onMarket,onError}){
 const known=new Map(),retry=new Map();let busy=false,turn=0;
 const counts={batchRequests:0,discoveryRequests:0,batchMarkets:0,missingMarkets:0};
 async function refresh(){
  if(busy)return;busy=true;
  try{
   const at=now();for(const [s,m] of known)if(Date.parse(m.close_time)<=at)known.delete(s);
   if(known.size){
    const requested=new Map(known);
    try{
     counts.batchRequests++;
     const response=await get('/markets?tickers='+[...requested.values()].map(m=>m.ticker).join(','));
     if(!Array.isArray(response?.markets)||response.cursor)throw Error('Invalid batch response');
     const t=now();
     for(const [s,prior] of requested){
      const matches=response.markets.filter(m=>m.ticker===prior.ticker);
      if(matches.length!==1||!active(matches[0],s,t)){known.delete(s);counts.missingMarkets++;onError(s,'BATCH MARKET UNAVAILABLE');continue;}
      known.set(s,matches[0]);counts.batchMarkets++;onMarket(s,matches[0],t);
     }
    }catch(e){for(const s of requested.keys())onError(s,e.message);if(e.code==='KALSHI_RATE_LIMIT')return;}
   }
   // At most one discovery per cycle, rotating fairly. Never retry all assets at once.
   for(let i=0;i<symbols.length;i++){
    const s=symbols[turn++%symbols.length];if(known.has(s)||now()<(retry.get(s)||0))continue;
    try{
     counts.discoveryRequests++;
     const response=await get('/markets?status=open&limit=100&series_ticker=KX'+s+'15M');
     if(!Array.isArray(response?.markets))throw Error('Invalid discovery response');
     const t=now(),m=response.markets.filter(m=>active(m,s,t)).sort((a,b)=>Date.parse(a.close_time)-Date.parse(b.close_time))[0];
     if(m){known.set(s,m);onMarket(s,m,t);retry.delete(s);}else{retry.set(s,t+15000);onError(s,'NO OPEN MARKET');}
    }catch(e){retry.set(s,now()+15000);onError(s,e.message);}
    break;
   }
  }finally{busy=false;}
 }
 return {refresh,status:()=>({...counts,known:known.size,busy})};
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
