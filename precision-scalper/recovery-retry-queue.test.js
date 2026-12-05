'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createRetryQueue,retryDelay,TABLE}=require('./recovery-retry-queue');
const {createExpandedRecovery}=require('./expanded-recovery');
const lane='precision_scalper_research_v17',now=1800000000000,iso=t=>new Date(t).toISOString();
function fixture(){
 const rows=new Map();let rejectInsert=false;
 const db=async(q,m,b,t)=>{
  assert.equal(t,TABLE);
  if(m==='POST'){if(!rejectInsert)for(const r of b){const k=r.inventory+'/'+r.symbol+'/'+r.ticker;if(!rows.has(k))rows.set(k,structuredClone(r));}return;}
  const p=new URLSearchParams(q),match=(r,k)=>{const v=p.get(k);if(v===null)return true;if(v.startsWith('eq.'))return String(r[k])===v.slice(3);if(v==='is.null')return r[k]===null;if(v.startsWith('lte.'))return Date.parse(r[k])<=Date.parse(v.slice(4));if(v.startsWith('in.('))return v.slice(4,-1).split(',').includes(r[k]);throw Error('Unexpected filter '+v);};
  const found=[...rows.values()].filter(r=>['inventory','symbol','ticker','resolved_at','attempts','next_retry_at'].every(k=>match(r,k)));
  if(m==='PATCH'){for(const r of found)Object.assign(r,structuredClone(b));return;}
  assert.equal(m,'GET');if(p.has('order'))found.sort((a,b)=>Date.parse(a.next_retry_at)-Date.parse(b.next_retry_at)||a.ticker.localeCompare(b.ticker));
  return structuredClone(found.slice(0,Number(p.get('limit'))));
 };
 return {db,rows,fail:()=>{rejectInsert=true;}};
}
const item=(s,i=0)=>({t:'KX'+s+'15M-'+i,close:now-300000-i*900000});
test('durable reservation and capped exponential retry survive restart',async()=>{
 const f=fixture(),q=createRetryQueue({db:f.db});await q.enqueue(lane,'BTC',[item('BTC')],now);
 const [r]=await q.due(lane,'BTC',now);await q.attempt(r,now);
 const restarted=createRetryQueue({db:f.db});assert.equal((await restarted.due(lane,'BTC',now+59999)).length,0);
 await restarted.enqueue(lane,'BTC',[item('BTC')],now+1000);
 const [again]=await restarted.due(lane,'BTC',now+60000);assert.equal(again.attempts,1);
 await restarted.attempt(again,now+60000);assert.equal((await restarted.due(lane,'BTC',now+179999)).length,0);
 await restarted.finish(again,now+60000);assert.equal((await restarted.due(lane,'BTC',now+9999999)).length,0);
 assert.deepEqual([1,2,3,4,5,6,7,100].map(retryDelay),[60000,120000,240000,480000,960000,1920000,3600000,3600000]);
});
test('enqueue fails closed when storage silently drops a write',async()=>{
 const f=fixture();f.fail();await assert.rejects(createRetryQueue({db:f.db}).enqueue(lane,'BTC',[item('BTC')],now),/unverified/);
});
test('failed market does not block older discovery; other assets retry before failed item',async()=>{
 const f=fixture(),cursors=new Map(),attempted=[],clock={t:now};const q=createRetryQueue({db:f.db});
 const progress={load:async(t,s)=>cursors.has(s)?{cursor:cursors.get(s)}:null,save:async(t,s,c)=>{cursors.set(s,c);}};
 const rowsFor=s=>Array.from({length:18},(_,i)=>Array.from({length:70},(_,j)=>({ticker:'KX'+s+'15M-'+String(i).padStart(3,'0'),symbol:s,checkpoint:j+1,close_at:iso(now-300000-i*900000),observed_at:iso(now-301000-i*900000-j*1000)}))).flat();
 const inventoryDb=async query=>{const p=new URLSearchParams(query),s=p.get('symbol').slice(3),or=p.get('or');let rows=rowsFor(s);if(or){const ticker=or.match(/ticker.gte.([^\)]+)/)[1],close=or.match(/close_at.lt.([^,]+)/)[1];rows=rows.filter(r=>r.close_at<close||(r.close_at===close&&r.ticker>=ticker));}return rows.slice(0,500);};
 const make=()=>createExpandedRecovery({db:inventoryDb,durable:{restore:async()=>new Map(),verify:async(t)=>{attempted.push(t);return null;}},reader:{status:()=>({})},now:()=>clock.t,assets:['BTC','ETH'],points:Array.from({length:70},(_,i)=>i+1),maxMarkets:1,progress,retryQueue:createRetryQueue({db:f.db})});
 const a=await make().refresh();assert.equal(a.error,null);assert.equal(cursors.get('BTC').ticker,'KXBTC15M-007');assert.equal(attempted.length,1);
 clock.t+=1000;const b=await make().refresh();assert.equal(b.error,null);assert.equal(cursors.get('BTC').ticker,'KXBTC15M-014');assert.notEqual(attempted[0],attempted[1]);assert.equal(f.rows.size,28);
});
test('cooldown prevents provider reads after durable discovery',async()=>{
 const f=fixture();let calls=0,saved=0;
 const svc=createExpandedRecovery({db:async()=>[{ticker:'KXBTC15M-A',symbol:'BTC',checkpoint:1,close_at:iso(now-300000),observed_at:iso(now-301000)}],durable:{restore:async()=>new Map(),verify:async()=>{calls++;}},reader:{status:()=>({cooldownUntil:iso(now+60000)})},now:()=>now,assets:['BTC'],points:[1],progress:{load:async()=>null,save:async()=>{saved++;}},retryQueue:createRetryQueue({db:f.db}),maxMarkets:1});
 const s=await svc.refresh();assert.equal(s.error,null);assert.equal(s.rateLimited,true);assert.equal(calls,0);assert.equal(saved,1);assert.equal(f.rows.size,1);
});
