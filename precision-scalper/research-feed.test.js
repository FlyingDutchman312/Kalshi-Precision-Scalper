'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createMarketFeed,createAssetSampler}=require('./research-feed');
const now=1800000000000;
const m=s=>({ticker:'KX'+s+'15M-TEST',status:'active',open_time:new Date(now-1000).toISOString(),close_time:new Date(now+600000).toISOString()});
test('six discovered markets use one batch in steady state',async()=>{
 const paths=[],seen=[];
 const f=createMarketFeed({now:()=>now,get:async p=>{paths.push(p);return {markets:p.includes('tickers=')?p.split('=')[1].split(',').map(t=>m(t.slice(2).split('15M')[0])):[m(p.split('series_ticker=KX')[1].replace('15M',''))]};},onMarket:s=>seen.push(s),onError:()=>assert.fail('unexpected error')});
 for(let i=0;i<11;i++)await f.refresh();assert.equal(paths.length,11);
 assert.equal(f.status().known,6);const n=paths.length;await f.refresh();assert.equal(paths.length-n,1);assert.equal(seen.slice(-6).length,6);
});
test('missing batch market is not refreshed from stale data',async()=>{
 let calls=0,accepted=0,errors=0;
 const f=createMarketFeed({now:()=>now,get:async()=>({markets:++calls===1?[m('BTC')]:[]}),onMarket:()=>accepted++,onError:()=>errors++});
 await f.refresh();await f.refresh();assert.equal(accepted,1);assert.ok(errors>0);assert.equal(f.status().known,0);
});
test('rate limit aborts batch cycle without additional discovery',async()=>{
 let calls=0;const f=createMarketFeed({now:()=>now,get:async()=>{if(++calls===1)return {markets:[m('BTC')]};throw Object.assign(Error('429'),{code:'KALSHI_RATE_LIMIT'});},onMarket:()=>{},onError:()=>{}});
 await f.refresh();await f.refresh();assert.equal(calls,2);
});
test('slow asset does not block another asset',async()=>{
 let release;const received=[];const f=createAssetSampler({readSpot:async s=>s==='BNB'?new Promise(r=>release=r):{price:100},onTick:s=>received.push(s),onError:()=>{}});
 const slow=f.sample('BNB');await f.sample('BTC');assert.deepEqual(received,['BTC']);release({price:1});await slow;assert.deepEqual(received,['BTC','BNB']);
});
test('failed asset cooldown is isolated and prevents repeat reads',async()=>{
 let t=now,calls=0;const f=createAssetSampler({now:()=>t,readSpot:async()=>{calls++;throw Error('unavailable');},onTick:()=>{},onError:()=>{}});
 await f.sample('BNB');await f.sample('BNB');await f.sample('DOGE');assert.equal(calls,2);t+=2000;await f.sample('BNB');assert.equal(calls,3);
});

test('active cooldown never submits market requests or refreshes stale observations',async()=>{
 let calls=0,t=now;const f=createMarketFeed({now:()=>t,readerStatus:()=>({cooldownUntil:new Date(now+60000).toISOString()}),get:async()=>{calls++;return {markets:[m('BTC')]};},onMarket:()=>{},onError:()=>{}});
 await f.refresh();assert.equal(calls,0);assert.equal(f.status().cooldownSkips,1);assert.equal(f.status().lastSuccessfulMarketAt,null);t+=60001;await f.refresh();assert.equal(calls,1);
});
test('incomplete market inventory gets a discovery-first cycle',async()=>{
 const paths=[];const f=createMarketFeed({now:()=>now,get:async p=>{paths.push(p);if(p.includes('tickers='))return {markets:[m('BTC')]};const s=p.split('series_ticker=KX')[1].replace('15M','');return {markets:s==='BTC'?[m(s)]:[]};},onMarket:()=>{},onError:()=>{}});
 for(let i=0;i<7;i++)await f.refresh();assert.equal(paths.length,7);
 assert.ok(paths.some(p=>p.includes('KXETH15M')));assert.equal(f.status().known,1);
});

test('final window prefers three batch turns but preserves missing-series discovery',async()=>{const paths=[];const market={...m('BTC'),close_time:new Date(now+180000).toISOString()};const f=createMarketFeed({now:()=>now,get:async p=>{paths.push(p);return {markets:p.includes('tickers=')||p.includes('series_ticker=KXBTC15M')?[market]:[]};},onMarket:()=>{},onError:()=>{}});for(let i=0;i<5;i++)await f.refresh();assert.ok(paths[0].includes('series_ticker=KXBTC15M'));assert.ok(paths.slice(1,4).every(p=>p.includes('tickers=')));assert.ok(paths[4].includes('series_ticker=KXETH15M'));});

test('coordinated discovery stores next ticker identity but requires a fresh batch after rollover',async()=>{let clock=now;const paths=[],published=[];const prior={...m('BTC'),close_time:new Date(now+1000).toISOString()};const next={...m('BTC'),ticker:'KXBTC15M-NEXT',status:'initialized',open_time:new Date(now+1000).toISOString(),close_time:new Date(now+901000).toISOString()};const feed=createMarketFeed({now:()=>clock,rolloverPrefetch:true,coordinatedDiscovery:true,get:async p=>{paths.push(p);return {markets:p.includes('tickers=')?[{...next,status:'active'}]:[prior,next]};},onMarket:(symbol,row,received,start)=>published.push({symbol,ticker:row.ticker,received,start}),onError:()=>{}});await feed.refresh();assert.equal(published.length,1);assert.equal(feed.status().prefetchedKnown,1);clock=now+1001;await feed.refresh();assert.equal(feed.status().rolloverPromoted,1);assert.equal(published.at(-1).ticker,next.ticker);assert.equal(published.at(-1).received,clock);assert.equal(published.at(-1).start,clock);assert.ok(paths[1].includes('tickers='+next.ticker));});
