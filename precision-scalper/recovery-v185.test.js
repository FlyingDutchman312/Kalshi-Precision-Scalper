'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createProgress}=require('./recovery-progress');
const {readInventory}=require('./historical-inventory');
const {createExpandedRecovery}=require('./expanded-recovery');
const table='precision_scalper_research_v17',now=1800000000000,iso=t=>new Date(t).toISOString();
function fixture(){
 const rows=new Map();
 const db=async(q,m,b,t)=>{
  assert.equal(t,'precision_scalper_recovery_v185');
  if(m==='POST'){const k=b.inventory+'/'+b.symbol;if(!rows.has(k))rows.set(k,structuredClone(b));return;}
  const k=q.match(/inventory=eq\.([^&]+)/)[1]+'/'+q.match(/symbol=eq\.([^&]+)/)[1];
  if(m==='PATCH'){if(rows.has(k))Object.assign(rows.get(k),structuredClone(b));return;}
  assert.equal(m,'GET');return rows.has(k)?[structuredClone(rows.get(k))]:[];
 };
 return {db,rows};
}
test('cursor survives adapter restart; independent asset and lane state',async()=>{
 const {db}=fixture(),a=createProgress({db}),c={close:iso(now-300000),ticker:'KXBTC15M-TEST'};
 assert.equal(await a.load(table,'BTC'),null);
 await a.save(table,'BTC',c);
 const b=createProgress({db});assert.deepEqual(await b.load(table,'BTC'),{cursor:c});
 assert.equal(await b.load(table,'ETH'),null);
 assert.equal(await b.load('precision_scalper_research_v184c','BTC'),null);
 await b.save(table,'BTC',null);assert.deepEqual(await a.load(table,'BTC'),{cursor:null});
});
test('invalid scope and cross-asset cursor fail closed',async()=>{
 const {db}=fixture(),a=createProgress({db});
 await assert.rejects(a.load('other','BTC'),/scope/);
 await assert.rejects(a.save(table,'ETH',{close:iso(now),ticker:'KXBTC15M-TEST'}),/cursor/);
});
test('silent database write failure detected',async()=>{
 const a=createProgress({db:async(q,m)=>m==='GET'?[]:null});
 await assert.rejects(a.save(table,'BTC',null),/not verified/);
});
const inventory=Array.from({length:18},(_,i)=>Array.from({length:70},(_,j)=>({ticker:'KXBTC15M-'+String(i).padStart(3,'0'),symbol:'BTC',checkpoint:j+1,close_at:iso(now-300000-i*900000),observed_at:iso(now-301000-i*900000-j*1000)}))).flat();
function inventoryDb(q){
 const p=new URLSearchParams(q),or=p.get('or');
 let data=inventory;
 if(or){const cursor=or.match(/ticker.gte.([^\)]+)/)[1],close=or.match(/close_at.lt.([^,]+)/)[1];data=data.filter(r=>r.close_at<close||(r.close_at===close&&r.ticker>=cursor));}
 return data.slice(0,500);
}
test('pagination recovers 1260 rows with no split or duplicate markets',async()=>{
 const first=await readInventory({db:inventoryDb,table,symbol:'BTC',asOf:now,maxPages:1});
 assert.equal(first.rows.length,490);assert.equal(first.complete,false);
 const second=await readInventory({db:inventoryDb,table,symbol:'BTC',asOf:now,cursor:first.cursor,maxPages:4});
 assert.equal(second.complete,true);assert.equal(second.cursor,null);
 assert.deepEqual([...first.rows,...second.rows],inventory);
});
test('restart resumes persisted page only after all market evidence is verified',async()=>{
 const {db}=fixture(),progress=createProgress({db});
 const evidence=new Map();let verified=0;
 const make=()=>createExpandedRecovery({db:inventoryDb,durable:{restore:async m=>new Map([...m].filter(([t])=>evidence.has(t))),verify:async(t,c)=>{verified++;evidence.set(t,c);return {ticker:t};}},reader:{status:()=>({})},now:()=>now,assets:['BTC'],points:Array.from({length:70},(_,i)=>i+1),maxMarkets:1,progress:createProgress({db})});
 await make().refresh();assert.equal(await progress.load(table,'BTC'),null);
 for(const r of inventory.slice(0,490))evidence.set(r.ticker,Date.parse(r.close_at));
 await make().refresh();const saved=await progress.load(table,'BTC');assert.equal(saved.cursor.ticker,'KXBTC15M-007');
 const s=await make().refresh();assert.equal(s.byAsset.BTC.closedObservedMarkets,7);assert.equal(verified,2);
});
