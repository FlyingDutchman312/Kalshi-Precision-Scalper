'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseTrade,createTradeFeed}=require('./trade-feed');
const {createSpotProvider}=require('./proxy');
const now=1800000000000;
const trade=(symbol='BNB/USD',at=now)=>({symbol,price:100,qty:1,timestamp:new Date(at).toISOString()});
test('only genuine fresh USD trade fields are accepted',()=>{
 assert.equal(parseTrade(trade(),now).source,'Kraken BNB-USD');
 for(const d of [trade('BNB/USDT'),trade('DOGE/USD',now+1),trade('BNB/USD',now-12001),{...trade(),qty:0},{...trade(),price:NaN},{...trade(),price:undefined,bid:99,ask:101}])assert.equal(parseTrade(d,now),null);
});
test('stream requires acknowledgment and update; disconnect and stale data fail closed',()=>{
 let t=now;const handlers={};let retry;
 const ws={readyState:1,addEventListener:(k,v)=>handlers[k]=v,send:v=>assert.equal(JSON.parse(v).params.channel,'trade'),close(){this.readyState=3;handlers.close();}};
 const f=createTradeFeed({connect:()=>ws,now:()=>t,schedule:fn=>{retry=fn;return 1;},cancel:()=>{retry=null;}});
 f.start();handlers.open();
 const emit=m=>handlers.message({data:JSON.stringify(m)});
 const update={channel:'trade',type:'update',data:[trade()]};
 emit(update);assert.equal(f.read('BNB'),null);
 emit({method:'subscribe',success:true,result:{channel:'trade',symbol:'BNB/USD'}});
 emit({...update,type:'snapshot'});assert.equal(f.read('BNB'),null);
 emit(update);assert.equal(f.read('BNB').price,100);assert.equal(f.read('DOGE'),null);
 t+=12001;assert.equal(f.read('BNB'),null);
 ws.close();assert.equal(f.read('BNB'),null);assert.ok(retry);f.stop();assert.equal(retry,null);
});
test('fresh stream avoids REST; stale stream falls back; wrong source rejected',async()=>{
 let calls=0,t=now;let tick={price:100,at:now,source:'Kraken BNB-USD'};
 const p=createSpotProvider({now:()=>t,readStream:()=>tick,request:async()=>{calls++;return {price:'101',time:new Date(t).toISOString()};}});
 assert.equal((await p.readSpot('BNB')).price,100);assert.equal(calls,0);
 t+=12001;assert.equal((await p.readSpot('BNB')).price,101);assert.equal(calls,1);
 tick={price:200,at:t,source:'Kraken BBO BNB/USD'};assert.equal((await p.readSpot('BNB')).price,101);assert.equal(calls,2);
});
