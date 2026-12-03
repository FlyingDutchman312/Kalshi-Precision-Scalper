'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createMarketFeed}=require('./research-feed'),{symbols}=require('./core');
const base=1800000000000,iso=t=>new Date(t).toISOString();
function fixture(){
 let clock=base,failed=false,cooldown=null;const calls=[],accepted=[],errors=[];
 const market=(s,n)=>({ticker:'KX'+s+'15M-'+n,status:clock<base+n*900000?'initialized':'active',open_time:iso(base+n*900000),close_time:iso(base+(n+1)*900000)});
 const feed=createMarketFeed({coordinatedDiscovery:true,rolloverPrefetch:true,now:()=>clock,readerStatus:()=>({cooldownUntil:cooldown}),onMarket:(s,m)=>accepted.push(m.ticker),onError:(s,e)=>errors.push([s,e]),get:async p=>{calls.push(p);if(failed)throw Error('HTTP 429');if(p.includes('series_ticker=')){const s=symbols.find(s=>p.includes('series_ticker=KX'+s+'15M&'));const n=Math.floor((clock-base)/900000);return {markets:[market(s,n),market(s,n+1)]};}return {markets:p.split('tickers=')[1].split(',').map(t=>market(symbols.find(s=>t.startsWith('KX'+s+'15M-')),Number(t.split('-').at(-1))))};}});
 return {feed,calls,accepted,errors,advance:t=>clock=t,fail:v=>failed=v,cooldown:t=>cooldown=t};
}
async function discover(f){for(let i=0;i<20&&f.feed.status().known<6;i++)await f.feed.refresh();a.equal(f.feed.status().known,6);}
test('combined discovery captures upcoming identity and preserves current-only quotes',async()=>{const f=fixture();await discover(f);a.equal(f.feed.status().prefetchedKnown,6);a.ok(f.calls.filter(p=>p.includes('series_ticker')).every(p=>p.includes('min_close_ts=1800000000')&&!p.includes('status=open')));a.ok(f.accepted.every(t=>t.endsWith('-0')));f.advance(base+900000);const n=f.calls.length;await f.feed.refresh();a.equal(f.calls.length,n+1);a.match(f.calls.at(-1),/tickers=/);a.equal(f.feed.status().freshKnown,6);});
test('failed batch invalidates still-young confirmations immediately',async()=>{const f=fixture();await discover(f);a.equal(f.feed.status().freshKnown,6);f.fail(true);await f.feed.refresh();a.equal(f.feed.status().freshKnown,0);a.equal(f.feed.status().invalidatedConfirmations,6);a.equal(f.errors.length,6);});
test('cooldown invalidates confirmations without issuing requests',async()=>{const f=fixture();await discover(f);const n=f.calls.length;f.cooldown(iso(base+300000));await f.feed.refresh();a.equal(f.calls.length,n);a.equal(f.feed.status().freshKnown,0);a.equal(f.errors.length,6);});
test('failed discoveries back off independently and do not spin',async()=>{const f=fixture();f.fail(true);for(let i=0;i<6;i++)await f.feed.refresh();a.equal(f.calls.length,6);await f.feed.refresh();a.equal(f.calls.length,6);f.advance(base+15000);for(let i=0;i<6;i++)await f.feed.refresh();a.equal(f.calls.length,12);f.advance(base+30000);await f.feed.refresh();a.equal(f.calls.length,12);f.advance(base+45000);f.fail(false);await f.feed.refresh();a.equal(f.feed.status().known,1);});
test('freshness remains bounded to twelve seconds',async()=>{const f=fixture();await discover(f);f.advance(base+12000);a.equal(f.feed.status().freshKnown,6);f.advance(base+12001);a.equal(f.feed.status().freshKnown,0);});

const {createKalshiReader}=require('./kalshi-reader');
const {createRecoveryScheduler}=require('./recovery-scheduler');
test('coordinated pacing honors retry after and recovers gradually after 12 successes',async()=>{
 let clock=base,calls=0;
 const reader=createKalshiReader({coordinatedPacing:true,now:()=>clock,sleep:async ms=>{clock+=ms;},random:()=>0,intervalMs:8000,maxIntervalMs:30000,backoffBaseMs:30000,backoffMaxMs:300000,fetchImpl:async()=>{calls++;return calls===1?{status:429,ok:false,headers:{get:k=>k==='retry-after'?'90':null}}:{status:200,ok:true,json:async()=>({markets:[]})};}});
 await a.rejects(reader.get('/markets?limit=1'),e=>e.code==='KALSHI_RATE_LIMIT');
 a.equal(reader.status().cooldownReason,'retry_after');
 a.equal(Date.parse(reader.status().cooldownUntil),base+90000);
 await a.rejects(reader.get('/markets?limit=1'),e=>e.code==='KALSHI_RATE_LIMIT');a.equal(calls,1);
 clock=base+90000;
 for(let i=0;i<12;i++)await reader.get('/markets?limit=1');
 a.equal(reader.status().pacingRecoveries,1);a.equal(reader.status().adaptiveIntervalMs,10800);a.equal(reader.status().backoffStrikes,0);
});
test('bounded recovery requires actual elapsed wait and recent live and reader success',async()=>{
 let clock=base,live=base,read=base;const runs=[];
 const scheduler=createRecoveryScheduler({boundedRecovery:true,protectLive:true,now:()=>clock,maxWaitMs:300000,minimumGapMs:60000,reader:{status:()=>({lastSuccessAt:iso(read),inFlight:0})},marketStatus:()=>({freshKnown:3,known:3,busy:false,lastSuccessfulMarketAt:iso(live)}),lanes:['a','b'].map(name=>({name,run:async()=>runs.push(name)}))});
 clock+=299999;live=read=clock;await scheduler.run();a.equal(runs.length,0);
 clock++;live=read=clock;await scheduler.run();a.deepEqual(runs,['a']);a.equal(scheduler.status().boundedRuns,1);
 clock+=60000;live=read=clock;await scheduler.run();a.equal(runs.length,1);
 clock+=240000;live=read=clock;await scheduler.run();a.deepEqual(runs,['a','b']);
 clock+=300000;await scheduler.run();a.equal(runs.length,2);
});
test('bounded recovery reserves first post cooldown opportunity and respects pacing and busy feed',async()=>{
 let clock=base,live=base,read=base,cooldown=iso(base+300000),next=null,busy=false,ran=0;
 const scheduler=createRecoveryScheduler({boundedRecovery:true,now:()=>clock,maxWaitMs:300000,reader:{status:()=>({cooldownUntil:cooldown,lastSuccessAt:iso(read),nextRequestAt:next,inFlight:0})},marketStatus:()=>({freshKnown:3,busy,lastSuccessfulMarketAt:iso(live)}),lanes:[{name:'a',run:async()=>{ran++;}}]});
 await scheduler.run();clock+=300001;cooldown=null;read=clock;await scheduler.run();a.equal(ran,0);a.equal(scheduler.status().postCooldownSkips,1);
 live=clock;next=iso(clock+8000);await scheduler.run();a.equal(ran,0);
 clock+=8000;busy=true;await scheduler.run();a.equal(ran,0);busy=false;await scheduler.run();a.equal(ran,1);
});
