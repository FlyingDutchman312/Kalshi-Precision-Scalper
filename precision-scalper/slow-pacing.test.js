const test=require('node:test'),assert=require('node:assert/strict');
const {createMarketFeed}=require('./research-feed');
test('slow pacing reserves two batch turns then discovers fairly',async()=>{
 let now=1800000000000;const paths=[];const market=s=>({ticker:'KX'+s+'15M-TEST',status:'active',open_time:new Date(now-1000).toISOString(),close_time:new Date(now+900000).toISOString()});
 const feed=createMarketFeed({now:()=>now,readerStatus:()=>({adaptiveIntervalMs:30000}),onMarket(){},onError(){},get:async path=>{paths.push(path);if(path.includes('series_ticker=')){const s=path.match(/series_ticker=KX(.*)15M/)[1];return {markets:[market(s)]};}return {markets:path.split('tickers=')[1].split(',').map(t=>market(t.match(/^KX(.*)15M-/)[1]))};}});
 for(let i=0;i<7;i++){await feed.refresh();now+=30000;}
 assert.deepEqual(paths.map(p=>p.includes('series_ticker=')?'discovery':'batch'),['discovery','batch','batch','discovery','batch','batch','discovery']);
 assert.equal(feed.status().known,3);
});
test('cooldown and pacing still suppress requests',async()=>{
 let calls=0;const now=1800000000000;let status={cooldownUntil:new Date(now+1000).toISOString(),adaptiveIntervalMs:30000};
 const feed=createMarketFeed({now:()=>now,readerStatus:()=>status,onMarket(){},onError(){},get:async()=>{calls++;return {markets:[]};}});
 await feed.refresh();status={nextRequestAt:new Date(now+1000).toISOString()};await feed.refresh();assert.equal(calls,0);assert.equal(feed.status().cooldownSkips,1);assert.equal(feed.status().pacingSkips,1);
});
