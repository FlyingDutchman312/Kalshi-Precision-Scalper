'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createTradeFeed}=require('./trade-feed');
const {createSourceHistory}=require('./source-history');
const {createFeeReader}=require('./fee-research-v184');
const base=Date.parse('2026-12-04T18:00:00Z');
function fixture(onResearchTrade){
 let now=base;const handlers={};
 const ws={readyState:1,addEventListener:(k,v)=>handlers[k]=v,send(){},close(){this.readyState=3;handlers.close();}};
 const f=createTradeFeed({connect:()=>ws,now:()=>now,schedule:()=>1,cancel:()=>{},onResearchTrade});
 f.start();handlers.open();
 const emit=m=>handlers.message({data:JSON.stringify(m)});
 const ack=s=>emit({method:'subscribe',success:true,result:{channel:'trade',symbol:s+'/USD'}});
 const trade=(s,t=now,p=100)=>({symbol:s+'/USD',price:p,qty:1,timestamp:new Date(t).toISOString()});
 return {f,ack,trade,send:data=>emit({channel:'trade',type:'update',data}),advance:ms=>{now+=ms},now:()=>now};
}
test('research callback receives every valid trade including intermediate samples',()=>{
 const rows=[];const x=fixture((s,t)=>rows.push([s,t]));x.ack('BNB');x.ack('DOGE');
 x.send([x.trade('BNB',base-2000,99),x.trade('BNB',base-1000,100),x.trade('BNB',base,101),x.trade('DOGE',base,.2)]);
 assert.equal(rows.length,4);assert.equal(x.f.read('BNB').price,101);assert.equal(x.f.status().research.BNB.forwarded,3);assert.equal(x.f.status().research.DOGE.forwarded,1);x.f.stop();
});
test('unacknowledged, stale and future trades never reach research history',()=>{
 const rows=[];const x=fixture((s,t)=>rows.push(t));x.send([x.trade('BNB')]);x.ack('BNB');
 x.send([x.trade('BNB',base-12001),x.trade('BNB',base+1),x.trade('BNB')]);assert.equal(rows.length,1);
 x.advance(12001);assert.equal(x.f.status().research.BNB.fresh,false);x.f.stop();
});
test('callback failure does not break baseline trade collection',()=>{
 const x=fixture(()=>{throw Error('research failure')});x.ack('BNB');x.send([x.trade('BNB')]);
 assert.equal(x.f.read('BNB').price,100);assert.equal(x.f.status().research.BNB.callbackErrors,1);x.f.stop();
});
test('research history preserves source isolation and deduplicates timestamps',()=>{
 const h=createSourceHistory();const t={at:base,price:100,source:'Kraken BNB-USD'};
 assert.equal(h.ingest('BNB',t,base).length,1);assert.equal(h.ingest('BNB',t,base).length,1);
 assert.equal(h.ingest('BNB',{...t,source:'other'},base).length,1);assert.equal(h.ready('BNB',t,base),false);
});
test('fee snapshot persistence uses verified identity and ISO timestamp',async()=>{
 const writes=[];const r=createFeeReader({now:()=>base,get:async()=>({series:{ticker:'KXBTC15M',fee_type:'quadratic',fee_multiplier:1}}),write:async row=>writes.push(row)});
 assert.equal(await r.refresh(),true);assert.deepEqual(writes,[{series:'KXBTC15M',fee_type:'quadratic',fee_multiplier:1,checked_at:new Date(base).toISOString()}]);assert.equal(r.status().assets.BTC.persisted,true);
});
test('fee persistence failure never masquerades as a durable snapshot',async()=>{
 const r=createFeeReader({now:()=>base,get:async()=>({series:{ticker:'KXBTC15M',fee_type:'quadratic',fee_multiplier:1}}),write:async()=>{throw Error('offline')}});
 assert.equal(await r.refresh(),false);const s=r.status().assets.BTC;assert.equal(s.persisted,false);assert.ok(s.persistenceError);assert.equal(s.qualificationAllowed,false);
});
