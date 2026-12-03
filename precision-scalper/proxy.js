'use strict';
async function json(url){const r=await fetch(url,{headers:{Accept:'application/json','User-Agent':'PrecisionScalperResearch/1.7.4'},redirect:'error',signal:AbortSignal.timeout(4000)});if(!r.ok){const e=Error('Spot HTTP '+r.status);e.httpStatus=r.status;const v=r.headers.get('retry-after');if(v!==null)e.retryAfter=v;throw e;}return r.json();}
function validate(price,at,source,now=Date.now()){if(price==null||price===''||at==null||at==='')throw Error('Invalid trade price or timestamp');price=Number(price);at=Number(at);if(!Number.isFinite(at)||!Number.isFinite(price)||price<=0||at<=0)throw Error('Invalid trade price or timestamp');if(now-at>12000)throw Error('Stale trade: '+Math.round((now-at)/1000)+'s old');if(at>now)throw Error('Future trade timestamp');return {price,at,source};}
const assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const plans={BNB:['coinbase','kraken','binanceus'],DOGE:['coinbase','kraken']};
function createSpotProvider({request=json,now=Date.now,readStream=()=>null,adaptiveSelection=false,continuity=false,onSample=()=>{},isReady=()=>false}={}){
 const states=new Map(),preferred=new Map(),busy=new Map(),lastRest=new Map(),selected=new Map(),continuityStats=new Map();
 function stats(s){if(!continuityStats.has(s))continuityStats.set(s,{switches:0,restBudgetSkips:0,warmFallbacks:0,selectedSource:null});return continuityStats.get(s);}
 function choose(s,tick){const d=stats(s);if(d.selectedSource&&d.selectedSource!==tick.source)d.switches++;d.selectedSource=tick.source;selected.set(s,tick);return tick;}
 function observe(s,t){onSample(s,t);return t;}
 function entry(s,p){const k=s+':'+p;if(!states.has(k))states.set(k,{attempts:0,successes:0,failures:0,consecutiveFailures:0,retryAt:0,lastError:null,lastTradeAt:null,lastSuccessAt:null});return states.get(k);}
 async function trade(s,p){
  if(p==='coinbase'){const j=await request('https://api.exchange.coinbase.com/products/'+s+'-USD/ticker');return validate(j.price,Date.parse(j.time),s==='BNB'?'Coinbase Exchange BNB-USD':'Coinbase Exchange USD',now());}
  if(p==='binanceus'){const j=await request('https://api.binance.us/api/v3/trades?symbol='+s+'USD&limit=1');if(!Array.isArray(j)||j.length!==1)throw Error('Invalid trade response');return validate(j[0].price,j[0].time,'Binance.US '+s+'-USD',now());}
  const j=await request('https://api.kraken.com/0/public/Trades?pair='+s+'USD&count=10');if(!Array.isArray(j.error)||j.error.length)throw Error('Kraken response error');const keys=s==='DOGE'?['DOGEUSD','XDGUSD','XXDGZUSD']:['BNBUSD'];const rows=Object.entries(j.result||{}).filter(([k,v])=>keys.includes(k)&&Array.isArray(v));if(rows.length!==1||!rows[0][1].length)throw Error('Invalid USD pair or empty trades');const trades=rows[0][1].filter(t=>Array.isArray(t)&&t.length>=3&&Number.isFinite(Number(t[2])));if(!trades.length)throw Error('Invalid trade timestamp');const t=trades.reduce((a,b)=>Number(b[2])>Number(a[2])?b:a);return validate(t[0],Math.floor(Number(t[2])*1000),'Kraken '+s+'-USD',now());
 }
 async function readContinuous(s){
 const d=entry(s,'kraken_stream');d.attempts++;let stream=null;
 try{const t=readStream(s);if(!t||t.source!=='Kraken '+s+'-USD')throw Error();stream=observe(s,validate(t.price,t.at,t.source,now()));d.successes++;d.consecutiveFailures=0;d.lastError=null;d.lastTradeAt=stream.at;d.lastSuccessAt=now();}
 catch{d.failures++;d.consecutiveFailures++;d.lastError='NO FRESH STREAM TRADE';}
 const prior=selected.get(s),fresh=t=>t&&now()>=t.at&&now()-t.at<=12000;
 // A warm stream wins without additional requests unless another venue was selected and remains ready.
 if(stream&&isReady(s,stream)&&(!prior||prior.source===stream.source||!fresh(prior)||!isReady(s,prior)))return choose(s,stream);
 // One REST attempt per asset per four seconds, including failures. No fan-out on stale feeds.
 const ps=plans[s],pref=preferred.get(s);
 const score=p=>{const x=entry(s,p);return (x.successes+2)/(x.attempts+4)-Math.min(.5,x.consecutiveFailures*.05);};
 const order=[...ps].sort((a,b)=>score(b)-score(a)||Number(b===pref)-Number(a===pref));
 let rest=null;
 if(now()-(lastRest.get(s)??-Infinity)>=4000){
 const p=order.find(p=>now()>=entry(s,p).retryAt);
 if(p){lastRest.set(s,now());const x=entry(s,p);x.attempts++;
 try{rest=observe(s,await trade(s,p));x.successes++;x.consecutiveFailures=0;x.retryAt=0;x.lastError=null;x.lastTradeAt=rest.at;x.lastSuccessAt=now();preferred.set(s,p);}
 catch(e){x.failures++;x.consecutiveFailures++;x.lastError=/Stale trade/.test(e.message)?'STALE TRADE':/Future trade/.test(e.message)?'FUTURE TRADE':e.httpStatus?'HTTP '+e.httpStatus:'INVALID OR UNAVAILABLE';let delay=Math.min(60000,2000*2**Math.min(x.consecutiveFailures-1,5));if(e.retryAfter!=null){const n=Number(e.retryAfter);delay=Math.max(delay,Number.isFinite(n)?n*1000:Date.parse(e.retryAfter)-now()||0);}x.retryAt=now()+delay;}
 }
 }else stats(s).restBudgetSkips++;
 const options=[stream,rest,prior].filter(fresh).sort((a,b)=>Number(isReady(s,b))-Number(isReady(s,a))||Number(b.source===prior?.source)-Number(a.source===prior?.source)||b.at-a.at);
 if(!options.length)throw Error('No fresh USD spot source available');
 // Reusing a genuine timestamp never creates an artificial sample.
 if(options[0]!==stream&&stream)stats(s).warmFallbacks++;
 return choose(s,options[0]);
 }
 async function read(s){
 if(!assets.includes(s))throw Error('Unsupported spot asset');
 if(continuity&&plans[s])return readContinuous(s);
 if(plans[s]){const d=entry(s,'kraken_stream');d.attempts++;try{const t=readStream(s);if(!t||t.source!=='Kraken '+s+'-USD')throw Error('No validated stream trade');const tick=validate(t.price,t.at,t.source,now());d.successes++;d.consecutiveFailures=0;d.lastError=null;d.lastTradeAt=tick.at;d.lastSuccessAt=now();return tick;}catch{d.failures++;d.consecutiveFailures++;d.lastError='NO FRESH STREAM TRADE';}}
 const ps=plans[s]||['coinbase'],pref=preferred.get(s);let order=pref?[pref,...ps.filter(p=>p!==pref)]:ps;
 if(adaptiveSelection&&plans[s]){const score=p=>{const d=entry(s,p);return (d.successes+2)/(d.attempts+4)-Math.min(.5,d.consecutiveFailures*.05);};order=[...ps].sort((a,b)=>score(b)-score(a)||Number(b===pref)-Number(a===pref));}
 for(const p of order){const d=entry(s,p);if(now()<d.retryAt)continue;d.attempts++;
 try{const tick=await trade(s,p);d.successes++;d.consecutiveFailures=0;d.retryAt=0;d.lastError=null;d.lastTradeAt=tick.at;d.lastSuccessAt=now();preferred.set(s,p);return tick;}
 catch(e){d.failures++;d.consecutiveFailures++;d.lastError=/Stale trade/.test(e.message)?'STALE TRADE':/Future trade/.test(e.message)?'FUTURE TRADE':e.httpStatus?'HTTP '+e.httpStatus:'INVALID OR UNAVAILABLE';let delay=Math.min(60000,2000*2**Math.min(d.consecutiveFailures-1,5));if(e.retryAfter!=null){const n=Number(e.retryAfter);delay=Math.max(delay,Number.isFinite(n)?n*1000:Date.parse(e.retryAfter)-now()||0);}d.retryAt=now()+delay;}
 }
 throw Error('No fresh USD spot source available');
 }
 function readSpot(s){if(busy.has(s))return busy.get(s);const p=read(s).finally(()=>busy.delete(s));busy.set(s,p);return p;}
 function status(){return Object.fromEntries(assets.map(s=>[s,{preferred:preferred.get(s)||null,...(continuity&&plans[s]?{continuity:{...stats(s)}}:{}),providers:Object.fromEntries((plans[s]?['kraken_stream',...plans[s]]:['coinbase']).map(p=>[p,{...entry(s,p)}]))}]));}
 return {readSpot,status};
}
const provider=createSpotProvider();
module.exports={readSpot:provider.readSpot,providerStatus:provider.status,validate,createSpotProvider};
