'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {summarize,createExpandedRecovery}=require('./expanded-recovery');
const now=1800000000000,close=now-300000,iso=t=>new Date(t).toISOString();
const row=(s='BTC',cp=300,extra={})=>({symbol:s,ticker:'KX'+s+'15M-TEST',checkpoint:cp,close_at:iso(close),observed_at:iso(close-cp*1000),...extra});
test('counts unique checkpoints per closed market',()=>{const x=summarize([row(),row('BTC',285),row('BTC',15)],'BTC',now);assert.equal(x.closed.size,1);assert.equal(x.closed.values().next().value.points.size,3);});
test('duplicates and conflicting close times excluded',()=>{assert.equal(summarize([row(),row()],'BTC',now).conflicts,1);assert.equal(summarize([row(),row('BTC',285,{close_at:iso(close+1)})],'BTC',now).closed.size,0);});
test('wrong asset and post-close rows rejected',()=>{const x=summarize([row('ETH'),row('BTC',300,{observed_at:iso(close)}),row('BTC',999)],'BTC',now);assert.equal(x.invalid,3);assert.equal(x.closed.size,0);});
function harness({cooldown=false,limited=false,stored=false}={}){
 const calls=[],verified=[];const db=async(p,m,b,t)=>{assert.equal(m,'GET');assert.equal(t,'precision_scalper_research_v17');const s=p.match(/symbol=eq\.([A-Z]+)/)[1];calls.push(s);return [row(s),row(s,285)];};
 const durable={restore:async m=>stored?new Map([...m].map(([t,c])=>[t,{result:'yes',close:c}])):new Map(),verify:async(t,c)=>{verified.push(t);if(limited)throw Object.assign(Error('429'),{code:'KALSHI_RATE_LIMIT'});return {ticker:t,result:'yes',close_at:iso(c)};}};
 return {calls,verified,svc:createExpandedRecovery({db,durable,reader:{status:()=>({cooldownUntil:cooldown?iso(now+1000):null})},now:()=>now,maxMarkets:2})};
}
test('bounded recovery rotates and counts rows without writing observations',async()=>{const h=harness();const s=await h.svc.refresh();await h.svc.refresh();assert.equal(s.checked,2);assert.equal(s.recovered,2);assert.equal(s.byAsset.BTC.nominalCheckpoints,23);assert.equal(s.byAsset.BTC.matchedRows,2);assert.deepEqual(h.verified,['KXBTC15M-TEST','KXETH15M-TEST','KXSOL15M-TEST','KXXRP15M-TEST']);assert.equal(s.ordersEnabled,false);});
test('stored evidence requires no new reads',async()=>{const h=harness({stored:true});const s=await h.svc.refresh();assert.equal(s.checked,0);assert.equal(s.byAsset.BTC.matchedMarkets,1);});
test('cooldown and upstream 429 halt recovery',async()=>{for(const cfg of [{cooldown:true},{limited:true}]){const h=harness(cfg);const s=await h.svc.refresh();assert.equal(s.rateLimited,true);assert.equal(h.verified.length,cfg.cooldown?0:1);}});

test('V184 recovery accepts all 70 checkpoints without changing legacy schedules',async()=>{
 const points=require('./research-v184c').checkpoints,verified=[];
 const svc=createExpandedRecovery({db:async(q,method,body,table)=>{assert.equal(method,'GET');assert.equal(table,'precision_scalper_research_v184c');return points.map(cp=>row('BTC',cp));},durable:{restore:async()=>new Map(),verify:async(t,c)=>{verified.push(t);return {ticker:t,result:'yes',close_at:iso(c)};}},reader:{status:()=>({})},now:()=>now,assets:['BTC'],points,table:'precision_scalper_research_v184c',maxMarkets:1});
 const s=await svc.refresh();assert.equal(s.byAsset.BTC.nominalCheckpoints,70);assert.equal(s.byAsset.BTC.matchedRows,70);assert.equal(s.recovered,1);assert.equal(verified.length,1);assert.equal(s.ordersEnabled,false);
 assert.equal(summarize([row('BTC',3)],'BTC',now).invalid,1);
});
test('V184 rejects conflicting close timestamps and post-close rows',()=>{
 const points=require('./research-v184c').checkpoints;
 const s=summarize([row('BTC',210),row('BTC',207,{close_at:iso(close+1)}),row('BTC',3,{observed_at:iso(close)})],'BTC',now,points);assert.equal(s.closed.size,0);assert.equal(s.conflicts,1);assert.equal(s.invalid,1);
});
