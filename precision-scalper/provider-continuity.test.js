'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createSpotProvider}=require('./proxy');
const {createSourceHistory}=require('./source-history');
const base=Date.parse('2026-12-03T23:00:00Z');
function setup(){
 let now=base,stream=null,restAt=base,requests=0,restFail=false;
 const h=createSourceHistory(),p=createSpotProvider({continuity:true,now:()=>now,readStream:()=>stream,onSample:(s,t)=>h.ingest(s,t,now),isReady:(s,t)=>h.ready(s,t,now),request:async()=>{requests++;if(restFail)throw Error('unavailable');return {price:'600',time:new Date(restAt).toISOString()};}});
 return {h,p,at:t=>{now=t;restAt=t;},stream:t=>{stream=t;},restFail:v=>{restFail=v;},requests:()=>requests};
}
test('single venue history readiness requires genuine unique samples',()=>{const h=createSourceHistory();let t;for(let i=0;i<12;i++){t={price:600+i,at:base+i*6000,source:'a'};h.ingest('BNB',t,t.at);}assert.equal(h.ready('BNB',t,t.at),true);assert.equal(h.ready('BNB',{...t,source:'b'},t.at),false);assert.equal(h.ready('BNB',t,t.at+12001),false);});
test('duplicates never count as additional samples',()=>{const h=createSourceHistory(),t={price:600,at:base,source:'a'};for(let i=0;i<30;i++)h.ingest('BNB',t,base);assert.equal(h.ready('BNB',t,base),false);});
test('REST budget prevents fanout and repeated requests',async()=>{const f=setup();await f.p.readSpot('BNB');f.at(base+2000);await f.p.readSpot('BNB');assert.equal(f.requests(),1);f.at(base+4000);await f.p.readSpot('BNB');assert.equal(f.requests(),2);assert.equal(f.p.status().BNB.continuity.restBudgetSkips,1);});
test('stale cached tick fails closed and no fallback fanout',async()=>{const f=setup();await f.p.readSpot('BNB');f.at(base+13000);f.restFail(true);await assert.rejects(f.p.readSpot('BNB'),/No fresh/);assert.equal(f.requests(),2);});
test('warm REST source not displaced by cold streaming source',async()=>{const f=setup();for(let i=0;i<12;i++){f.at(base+i*6000);await f.p.readSpot('BNB');}f.at(base+72000);f.stream({price:601,at:base+72000,source:'Kraken BNB-USD'});const t=await f.p.readSpot('BNB');assert.equal(t.source,'Coinbase Exchange BNB-USD');assert.equal(f.p.status().BNB.continuity.switches,0);});
test('warm streaming source avoids extra REST reads',async()=>{const f=setup();for(let i=0;i<12;i++){const at=base+i*6000;f.at(at);f.h.ingest('DOGE',{price:.1,at,source:'Kraken DOGE-USD'},at);}f.stream({price:.1,at:base+66000,source:'Kraken DOGE-USD'});assert.equal((await f.p.readSpot('DOGE')).source,'Kraken DOGE-USD');assert.equal(f.requests(),0);});
test('wrong stream source cannot contaminate history',async()=>{const f=setup();f.stream({price:600,at:base,source:'wrong'});assert.equal((await f.p.readSpot('BNB')).source,'Coinbase Exchange BNB-USD');assert.equal(f.p.status().BNB.providers.kraken_stream.successes,0);});
