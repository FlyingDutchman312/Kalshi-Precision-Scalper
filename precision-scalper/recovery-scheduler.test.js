'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createRecoveryScheduler}=require('./recovery-scheduler');
test('shared cooldown skips all lanes and resumes rotation',async()=>{let t=1800000000000,until=t+60000;const calls=[];const s=createRecoveryScheduler({now:()=>t,reader:{status:()=>({cooldownUntil:new Date(until).toISOString()})},lanes:['settlement','probability','expanded','quote'].map(name=>({name,run:async()=>calls.push(name)}))});await s.run();assert.equal(calls.length,0);assert.equal(s.status().cooldownSkips,1);t=until+1;for(let i=0;i<5;i++)await s.run();assert.deepEqual(calls,['settlement','probability','expanded','quote','settlement']);});
test('busy lane does not overlap and failures do not stall rotation',async()=>{let release;const calls=[];const s=createRecoveryScheduler({reader:{status:()=>({})},lanes:[{name:'a',run:async()=>{calls.push('a');await new Promise(r=>release=r);throw Error('failure');}},{name:'b',run:async()=>calls.push('b')}]});const p=s.run();await s.run();assert.equal(s.status().busySkips,1);release();await p;assert.equal(s.status().lastError,'recovery_lane_failed');await s.run();assert.deepEqual(calls,['a','b']);assert.equal(s.status().lastError,null);});

test('overdue recovery enters paced queue without bypassing live freshness or queue bounds',async()=>{
 let t=1800000000000,calls=0,queued=1,live=t,cooldown=null;
 const s=createRecoveryScheduler({now:()=>t,minimumGapMs:60000,maxWaitMs:300000,boundedRecovery:true,protectLive:true,
 reader:{status:()=>({cooldownUntil:cooldown,queued,inFlight:queued,nextRequestAt:new Date(t+10000).toISOString(),lastSuccessAt:new Date(t).toISOString()})},
 marketStatus:()=>({busy:true,freshKnown:0,lastSuccessfulMarketAt:new Date(live).toISOString()}),
 lanes:[{name:'historical',run:async()=>calls++}]});
 await s.run();assert.equal(calls,0);
 t+=300000;await s.run();assert.equal(calls,0,'stale live evidence blocks');
 live=t;queued=3;await s.run();assert.equal(calls,0,'congestion blocks');
 queued=1;cooldown=new Date(t+1000).toISOString();await s.run();assert.equal(calls,0,'cooldown blocks');
 t+=1001;cooldown=null;await s.run();assert.equal(calls,0,'live must recover after cooldown');
 live=t;await s.run();assert.equal(calls,1);assert.equal(s.status().overdueAdmissions,1);
 await s.run();assert.equal(calls,1,'minimum gap remains enforced');
});
