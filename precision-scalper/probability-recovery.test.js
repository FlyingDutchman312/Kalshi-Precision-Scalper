'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {inventory,createProbabilityRecovery}=require('./probability-recovery');
const now=1800000000000,close=now-300000,iso=t=>new Date(t).toISOString();
const row=(symbol='BTC',extra={})=>({ticker:'KX'+symbol+'15M-TEST',close_at:iso(close),observed_at:iso(close-180000),settled_at:iso(close+1000),result:'yes',...extra});
test('inventory rejects conflicting outcomes and post-close observations',()=>{
 const x=inventory([row(),row('BTC',{result:'no'}),row('BTC',{ticker:'KXBTC15M-B',observed_at:iso(close)})],'BTC',now);
 assert.equal(x.eligible.size,0);assert.equal(x.conflicts,2);
});
test('inventory accepts unique valid settled market',()=>{
 const x=inventory([row(),row()],'BTC',now);assert.equal(x.eligible.size,1);assert.equal(x.conflicts,0);
});
function harness({cooldown=false,mismatch=false,limited=false}={}){
 const calls=[],verified=[];
 const db=async(path,method,body,table)=>{assert.equal(method,'GET');assert.equal(table,'precision_scalper_probability_v11');assert.match(path,/checkpoint=eq.180/);calls.push(path);return [row(path.match(/symbol=eq\.([A-Z]+)/)[1])];};
 const durable={restore:async()=>new Map(),verify:async(t)=>{verified.push(t);if(limited)throw Object.assign(Error('429'),{code:'KALSHI_RATE_LIMIT'});return {result:mismatch?'no':'yes'};}};
 return {verified,calls,svc:createProbabilityRecovery({db,durable,reader:{status:()=>({cooldownUntil:cooldown?iso(now+1000):null})},now:()=>now,maxMarkets:2})};
}
test('bounded recovery rotates assets without modifying local observations',async()=>{
 const h=harness();const first=await h.svc.refresh();await h.svc.refresh();
 assert.equal(first.recovered,2);assert.equal(h.calls.length,12);
 assert.deepEqual(h.verified,['KXBTC15M-TEST','KXETH15M-TEST','KXSOL15M-TEST','KXXRP15M-TEST']);
 assert.equal(first.ordersEnabled,false);
});
test('cooldown defers all new evidence reads',async()=>{
 const h=harness({cooldown:true});const s=await h.svc.refresh();assert.equal(s.rateLimited,true);assert.equal(h.verified.length,0);
});
test('rate limit stops bounded recovery pass',async()=>{
 const h=harness({limited:true});const s=await h.svc.refresh();assert.equal(s.rateLimited,true);assert.equal(h.verified.length,1);
});
test('official disagreement never counted as a match',async()=>{
 const h=harness({mismatch:true});const s=await h.svc.refresh();assert.equal(s.recovered,0);assert.equal(s.byAsset.BTC.conflicts,1);assert.equal(s.byAsset.BTC.matched,0);
});
