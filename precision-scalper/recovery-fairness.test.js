'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createFairness,nextAsset,TABLE}=require('./recovery-fairness');
const {createExpandedRecovery}=require('./expanded-recovery');
const {createRecoveryScheduler}=require('./recovery-scheduler');
const inventory='precision_scalper_research_v17',assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const t=1800000000000,iso=x=>new Date(x).toISOString();
function store(){const rows=new Map();let reject=false;const db=async(q,m,b,table)=>{assert.equal(table,TABLE);const inv=q.match(/inventory=eq\.([^&]+)/)?.[1];if(m==='GET')return rows.has(inv)?[{...rows.get(inv)}]:[];if(reject)return;if(m==='POST'){if(!rows.has(b.inventory))rows.set(b.inventory,{...b});return;}if(m==='PATCH'&&rows.get(inv)?.sequence===Number(q.match(/sequence=eq\.(\d+)/)[1]))rows.set(inv,{inventory:inv,...b});};return {db,rows,fail:()=>{reject=true;}};}
test('fairness cursor survives service recreation',async()=>{const s=store();let f=createFairness(s),c=await f.load(inventory);c=await f.reserve(inventory,c,'BTC');f=createFairness(s);c=await f.load(inventory);assert.equal(c.last_asset,'BTC');assert.equal(nextAsset(assets,c.last_asset,new Map(assets.map(a=>[a,[1]]))),'ETH');});
test('rotation wraps and skips assets without work',()=>{assert.equal(nextAsset(assets,'DOGE',new Map([['SOL',[1]]])),'SOL');assert.equal(nextAsset(assets,'SOL',new Map()),null);});
test('inventory cursors are isolated',async()=>{const f=createFairness(store());await f.reserve(inventory,await f.load(inventory),'BTC');assert.equal((await f.load('precision_scalper_quote_v175')).sequence,0);});
test('unconfirmed persistence blocks admission',async()=>{const s=store(),f=createFairness(s);s.fail();await assert.rejects(f.reserve(inventory,await f.load(inventory),'BTC'));});
test('invalid durable cursor rejected',async()=>{const s=store();s.rows.set(inventory,{inventory,last_asset:'GOLD',sequence:1});await assert.rejects(createFairness(s).load(inventory));});
test('invalid asset scope rejected',()=>assert.throws(()=>nextAsset(['BNB','DOGE'],'BTC',new Map())));
function harness({cached=[],cooldown=false,limited=false,conflict=false,restoreFails=false,storage=store()}={}){
 const finished=[],attempted=[],verified=[];const candidates=assets.map(a=>({inventory,symbol:a,ticker:'KX'+a+'15M-TEST',close_at:iso(t-900000),next_retry_at:iso(t-60000),attempts:0,resolved_at:null}));
 const retryQueue={enqueue:async()=>{},due:async(_i,s)=>{const r=candidates.find(x=>x.symbol===s);return conflict&&s==='BTC'?[r,{...r,close_at:iso(t-900001)}]:[r];},attempt:async r=>attempted.push(r.symbol),finish:async r=>finished.push(r.symbol)};
 const durable={restore:async expected=>{if(restoreFails&&expected.size)throw Error('conflict');return new Map([...expected].filter(([k])=>cached.some(a=>k.startsWith('KX'+a+'15M-'))).map(([k,c])=>[k,{close:c,result:'yes'}]));},verify:async(ticker)=>{verified.push(ticker);if(limited)throw Object.assign(Error('429'),{code:'KALSHI_RATE_LIMIT'});return {result:'yes'};}};
 const make=()=>createExpandedRecovery({db:async()=>[],durable,reader:{status:()=>({cooldownUntil:cooldown?iso(t+60000):null})},now:()=>t,maxMarkets:1,assets,table:inventory,retryQueue,fairness:createFairness(storage)});
 return {make,finished,attempted,verified,storage};
}
test('cached evidence completes multiple entries without consuming remote budget',async()=>{const h=harness({cached:['BTC','ETH','SOL']});const r=await h.make().refresh();assert.equal(r.reusedRecovered,3);assert.equal(r.checked,1);assert.deepEqual(h.attempted,['XRP']);assert.equal(h.verified.length,1);});
test('all cached work requires zero upstream reads',async()=>{const h=harness({cached:assets});const r=await h.make().refresh();assert.equal(r.reusedRecovered,6);assert.equal(r.checked,0);assert.equal(h.verified.length,0);});
test('restart rotates remote selection',async()=>{const h=harness();await h.make().refresh();await h.make().refresh();assert.deepEqual(h.attempted,['BTC','ETH']);});
test('conflicting ticker close never verified',async()=>{const h=harness({conflict:true});const r=await h.make().refresh();assert.match(r.error,/identity conflict/);assert.deepEqual(h.attempted,['ETH']);});
test('failed evidence restore stops remote fallback',async()=>{const h=harness({restoreFails:true});const r=await h.make().refresh();assert.equal(r.checked,0);assert.equal(h.finished.length,0);assert.match(r.error,/restore failed/);});
test('cooldown permits cached completion only',async()=>{const h=harness({cached:['BTC'],cooldown:true});const r=await h.make().refresh();assert.equal(r.reusedRecovered,1);assert.equal(r.rateLimited,true);assert.equal(h.verified.length,0);});
test('429 does not finish unresolved work',async()=>{const h=harness({limited:true});const r=await h.make().refresh();assert.equal(r.rateLimited,true);assert.equal(h.finished.length,0);assert.equal(h.verified.length,1);});
test('fairness write failure stops upstream verification',async()=>{const h=harness();h.storage.fail();const r=await h.make().refresh();assert.equal(r.checked,0);assert.equal(h.verified.length,0);assert.ok(r.error);});
test('live protection blocks stale discovery even with pending recovery',async()=>{let clock=t,calls=0;const s=createRecoveryScheduler({now:()=>clock,reader:{status:()=>({queued:0,inFlight:0,lastSuccessAt:iso(clock)})},marketStatus:()=>({freshKnown:0,lastSuccessfulMarketAt:iso(clock-180000)}),protectLive:true,boundedRecovery:true,maxWaitMs:60000,lanes:[{name:'expanded',run:async()=>calls++}]});clock+=120000;await s.run();assert.equal(calls,0);});
