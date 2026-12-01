'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createRecoveryScheduler}=require('./recovery-scheduler');
const {checkpoints,observation}=require('./research-v17');
test('recovery remains bounded and rotates lanes under pacing',async()=>{
 let t=1700000000000, calls=[];
 const scheduler=createRecoveryScheduler({minimumGapMs:60000,maxWaitMs:300000,now:()=>t,reader:{status:()=>({inFlight:0,nextRequestAt:new Date(t+30000).toISOString()})},marketStatus:()=>({known:6,busy:false,lastSuccessfulMarketAt:new Date(t).toISOString()}),lanes:[{name:'a',run:async()=>calls.push('a')},{name:'b',run:async()=>calls.push('b')}]});
 await scheduler.run();t+=10000;await scheduler.run();assert.deepEqual(calls,['a']);t+=50000;await scheduler.run();assert.deepEqual(calls,['a','b']);
});
test('cooldown prevents recovery',async()=>{
 let calls=0;const t=1700000000000;
 const s=createRecoveryScheduler({now:()=>t,reader:{status:()=>({cooldownUntil:new Date(t+60000).toISOString()})},lanes:[{name:'a',run:async()=>calls++}]});
 await s.run();assert.equal(calls,0);
});
test('all 23 checkpoints remain defined; stale quote fails closed',()=>{
 assert.equal(checkpoints.length,23);
 const t=1700000000000;
 const m={ticker:'KXBTC15M-TEST',close:new Date(t+60000).toISOString(),at:new Date(t-12001).toISOString(),sides:[{side:'yes',bid:.4,ask:.5},{side:'no',bid:.5,ask:.6}]};
 const model={spotAt:t,pYes:.5,spot:100,target:100,model:'test',source:'test'};
 assert.equal(observation('BTC',m,model,t),null);
 m.at=new Date(t).toISOString();assert.equal(observation('BTC',m,model,t).checkpoint,60);
});
