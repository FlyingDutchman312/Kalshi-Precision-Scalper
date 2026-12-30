'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createLiveWorker}=require('./paper-live-v198');
const t=Date.parse('2026-12-28T15:00:00Z'),iso=x=>new Date(x).toISOString();
const ticks=(b,source='fixture')=>Array.from({length:13},(_,i)=>({at:t-120000+i*10000,price:100*Math.exp(i*b/10000),source}));
const market=(s='BTC',closeIn=60000)=>({ticker:'KX'+s+'15M-TEST',close:iso(t+closeIn),at:iso(t-9000),sides:[{side:'yes',bid:.27,ask:.27},{side:'no',bid:.7,ask:.73}]});
const model=(over={})=>({model:'fixture',source:'fixture',pYes:.96,spot:101,target:100,spotAt:t-400,...over});
function fakeFeed(result){const tracked=[];return {tracked,track:(k,c)=>tracked.push([k,c]),quote:()=>typeof result==='function'?result():result};}
const liveQuote={quote:{asks:[[0.86,40],[0.88,500]],bestAsk:0.86,bestBid:0.84,ageMs:120,lagP90Ms:85,source:'production'}};
function make(opts={}){let clock=t;const calls=[];const w=createLiveWorker({enabled:true,now:()=>clock,rpc:async(n,a)=>{calls.push([n,a]);return true;},db:async()=>[],durable:{lookup:async()=>null},feed:fakeFeed(liveQuote),...opts});
 return {w,calls,feed(symbol,b){for(const x of ticks(b)){clock=x.at;w.ingest(symbol,x);}clock=t;}};}

test('prices from the live book, never the REST market snapshot, and sends the ask ladder and freshness',async()=>{
 const {w,calls,feed}=make();feed('ETH',3);
 assert.equal(await w.sample('ETH',market('ETH'),model()),true);
 const [name,a]=calls[0];assert.equal(name,'scalper_paper_enter_v198');
 assert.deepEqual(a.p_levels,[[0.86,40],[0.88,500]]);       // not the stale 0.27 / 0.73 REST quote
 assert.equal(a.p_book_age_ms,120);assert.equal(a.p_lag_p90_ms,85);assert.equal(a.p_spot_age_ms,400);
 assert.equal(a.p_strategy,'moderate');assert.equal(a.p_side,'yes');assert.equal(a.p_observed_at,iso(t));
});
test('a stale or unsynced book blocks the entry with its reason',async()=>{
 for(const reason of ['BOOK_STALE','BOOK_NOT_SYNCED','BOOK_FEED_LAGGING','BOOK_FEED_DISCONNECTED']){
  const {w,calls,feed}=make({feed:fakeFeed({reason})});feed('BTC',1);
  assert.equal(await w.sample('BTC',market(),model()),false);assert.equal(calls.length,0);assert.equal(w.status().reasons[reason],1);
 }
});
test('stale spot, low confidence, thin edge and the time window all fail closed',async()=>{
 const cases=[[model({spotAt:t-3500}),'SPOT_STALE'],[model({pYes:.5}),'CONFIDENCE_BELOW_FLOOR'],[model({pYes:.89}),'EDGE_GATE']];
 for(const [mdl,reason] of cases){const {w,calls,feed}=make();feed('ETH',3);assert.equal(await w.sample('ETH',market('ETH'),mdl),false);assert.equal(calls.length,0);assert.equal(w.status().reasons[reason],1,reason);}
 const {w,feed}=make();feed('BTC',1);assert.equal(await w.sample('BTC',market('BTC',150000),model()),false);assert.equal(w.status().reasons.WINDOW,1);
});
test('one entry per strategy and market; disabled or feedless workers do nothing',async()=>{
 const {w,calls,feed}=make();feed('SOL',8);
 assert.deepEqual(await Promise.all([w.sample('SOL',market('SOL'),model()),w.sample('SOL',market('SOL'),model())]),[true,false]);assert.equal(calls.length,1);
 for(const o of [{enabled:false},{feed:null}]){const x=make(o);x.feed('BTC',1);assert.equal(await x.w.sample('BTC',market(),model()),false);assert.equal(x.calls.length,0);}
});
test('accepted entries are handed to the demo mirror with the quote that priced them',async()=>{
 const {w,feed}=make();feed('BTC',1);let got=null;
 assert.equal(await w.sample('BTC',market(),model(),{onEntry:e=>{got=e;}}),true);
 assert.equal(got.ticker,'KXBTC15M-TEST');assert.equal(got.quote.bestAsk,0.86);assert.equal(got.strategy,'conservative');
});
test('database rejection is not an entry; settlement uses only stored evidence',async()=>{
 const r=make({rpc:async()=>false});r.feed('BTC',1);assert.equal(await r.w.sample('BTC',market(),model()),false);assert.equal(r.w.status().rejected,1);
 const calls=[];let lookups=0;
 const s=make({db:async()=>[{symbol:'BTC',strategy:'conservative',ticker:'KXBTC15M-OLD',close_at:iso(t-200000)}],durable:{lookup:async()=>{lookups++;return {};}},rpc:async(n,a)=>{calls.push(n);return true;}});
 await s.w.refresh();assert.equal(lookups,1);assert.deepEqual(calls,['scalper_paper_settle_v198']);assert.equal(s.w.status().settled,1);
});

test('a closed market with no stored result is fetched once per pass after 5 minutes, then settled', async () => {
  const rows = [{ symbol: 'BNB', strategy: 'moderate', ticker: 'KXBNB15M-STUCK', close_at: iso(t - 360000) }, { symbol: 'BNB', strategy: 'conservative', ticker: 'KXBNB15M-STUCK2', close_at: iso(t - 360000) },
    { symbol: 'ETH', strategy: 'moderate', ticker: 'KXETH15M-FRESH', close_at: iso(t - 200000) }];
  const verified = [], calls = [];
  const s = make({ db: async () => rows, durable: { lookup: async () => null, verify: async (k, c) => { verified.push([k, c]); return { result: 'no' }; } }, rpc: async (n, a) => { calls.push(a.p_ticker); return true; } });
  await s.w.refresh();
  assert.deepEqual(verified, [['KXBNB15M-STUCK', t - 360000]]);          // one fetch per pass; the 3-minute-old market waits
  assert.deepEqual(calls, ['KXBNB15M-STUCK']); assert.equal(s.w.status().resultsFetched, 1);
});
test('a database refusal is logged with the book it saw', async () => {
  const lines = []; const r = make({ rpc: async () => false, log: l => lines.push(l) }); r.feed('BTC', 1);
  assert.equal(await r.w.sample('BTC', market(), model()), false);
  assert.match(lines[0], /^PAPER198_REJECTED /); const j = JSON.parse(lines[0].slice(18));
  assert.equal(j.bookAgeMs, 120); assert.equal(j.bestAsk, 0.86); assert.equal(j.strategy, 'conservative');
});
