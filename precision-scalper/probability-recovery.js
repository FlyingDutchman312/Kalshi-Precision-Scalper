'use strict';
// Bounded research-only recovery for already settled probability checkpoints.
// Never patch a local observation; durable verifier alone persists official evidence.
const {symbols}=require('./core');
const TABLE='precision_scalper_probability_v11';
const CAP=500;
const iso=t=>new Date(t).toISOString();
function inventory(rows,symbol,now){
 const groups=new Map();
 for(const r of rows){
  if(typeof r.ticker!=='string'||!r.ticker.startsWith('KX'+symbol+'15M-')||!/^KX[A-Z0-9-]+$/.test(r.ticker))continue;
  const c=Date.parse(r.close_at),o=Date.parse(r.observed_at),s=Date.parse(r.settled_at);
  if(!groups.has(r.ticker))groups.set(r.ticker,{closes:new Set(),results:new Set(),invalid:false});
  const g=groups.get(r.ticker);g.closes.add(c);g.results.add(r.result);
  if(!(Number.isFinite(c)&&o<c&&c<=s&&s<=now&&c<=now-120000&&['yes','no'].includes(r.result)))g.invalid=true;
 }
 const eligible=new Map();let conflicts=0;
 for(const [t,g] of groups){if(g.invalid||g.closes.size!==1||g.results.size!==1){conflicts++;continue;}eligible.set(t,{close:[...g.closes][0],result:[...g.results][0]});}
 return {eligible,conflicts};
}
function createProbabilityRecovery({db,durable,reader,now=Date.now,maxMarkets=4}){
 let busy=false,turn=0;const attempted=new Map();
 let state={researchOnly:true,ordersEnabled:false,scope:'bounded settled probability checkpoint inventory',at:null};
 async function refresh(){
  if(busy)return;busy=true;
  const asOf=now(),byAsset={},queues=new Map();let checked=0,recovered=0,rateLimited=false,error=null;
  try{
   for(const symbol of symbols){
    const rows=await db('?select=ticker,close_at,observed_at,result,settled_at&symbol=eq.'+symbol+'&checkpoint=eq.180&result=not.is.null&close_at=lt.'+encodeURIComponent(iso(asOf-120000))+'&order=close_at.desc,ticker.asc&limit='+CAP,'GET',null,TABLE);
    if(!Array.isArray(rows)||rows.length>CAP)throw Error('Probability recovery inventory invalid');
    const {eligible,conflicts}=inventory(rows,symbol,asOf);
    const restored=await durable.restore(new Map([...eligible].map(([t,v])=>[t,v.close])),asOf);
    let matched=0,mismatch=conflicts;const missing=[];
    for(const [t,v] of eligible){const e=restored.get(t);if(!e)missing.push({t,...v});else if(e.result===v.result)matched++;else mismatch++;}
    byAsset[symbol]={eligible:eligible.size,matched,missing:missing.length,conflicts:mismatch,bounded:rows.length===CAP};
    missing.sort((a,b)=>(attempted.get(a.t)||0)-(attempted.get(b.t)||0)||b.close-a.close);
    queues.set(symbol,missing);
   }
   const active=new Set([...queues.values()].flat().map(x=>x.t));for(const t of attempted.keys())if(!active.has(t))attempted.delete(t);
   for(let i=0;i<maxMarkets;i++){
    if(reader.status().cooldownUntil){rateLimited=true;break;}
    let x,symbol;
    for(let j=0;j<symbols.length;j++){symbol=symbols[turn++%symbols.length];x=queues.get(symbol)?.shift();if(x)break;}
    if(!x)break;
    attempted.set(x.t,now());checked++;
    try{
     const e=await durable.verify(x.t,x.close);
     if(!e)continue;
     if(e.result!==x.result){byAsset[symbol].conflicts++;byAsset[symbol].missing--;continue;}
     recovered++;byAsset[symbol].matched++;byAsset[symbol].missing--;
    }catch(err){if(err.code==='KALSHI_RATE_LIMIT'){rateLimited=true;break;}error='Probability evidence recovery incomplete';}
   }
  }catch(err){error='Probability evidence inventory unavailable or conflicting';}
  finally{busy=false;state={researchOnly:true,ordersEnabled:false,scope:'latest up to 500 settled 180-second checkpoint rows per asset',at:iso(now()),byAsset,checked,recovered,rateLimited,error};}
  return state;
 }
 return {refresh,status:()=>({...state,busy})};
}
module.exports={inventory,createProbabilityRecovery};
