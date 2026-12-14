'use strict';
// Regression: Kalshi pre-creates more than a day of 15-minute markets and returns the
// market list farthest-first. An unbounded "close after now" query with limit=100 then
// never includes the market that is open right now, so discovery reports NO OPEN MARKET.
const test=require('node:test'),a=require('node:assert/strict');
const {createMarketFeed}=require('./research-feed'),{symbols}=require('./core');
const base=1800000000000,iso=t=>new Date(t).toISOString(),SLOT=900000,FUTURE=130;

// Fake Kalshi list endpoint: filters by close time, orders farthest-first, then applies limit.
function fakeKalshi(clock){
 return async p=>{
  const q=new URLSearchParams(p.split('?')[1]);
  const mk=(s,n)=>({ticker:'KX'+s+'15M-'+n,status:clock()<base+n*SLOT?'initialized':'active',open_time:iso(base+n*SLOT),close_time:iso(base+(n+1)*SLOT)});
  if(q.get('tickers'))return {markets:q.get('tickers').split(',').map(t=>mk(symbols.find(x=>t.startsWith('KX'+x+'15M-')),Number(t.split('-').at(-1))))};
  const s=symbols.find(x=>q.get('series_ticker')==='KX'+x+'15M');
  const min=Number(q.get('min_close_ts')||0)*1000,max=q.get('max_close_ts')?Number(q.get('max_close_ts'))*1000:Infinity;
  const all=[];for(let n=0;n<FUTURE;n++)all.push(mk(s,n));
  return {markets:all.filter(m=>Date.parse(m.close_time)>=min&&Date.parse(m.close_time)<=max).sort((x,y)=>Date.parse(y.close_time)-Date.parse(x.close_time)).slice(0,Number(q.get('limit')||100))};
 };
}
function feedFor(rewrite){
 let clock=base+60000;const accepted=[],errors=[],calls=[];const kalshi=fakeKalshi(()=>clock);
 const feed=createMarketFeed({coordinatedDiscovery:true,rolloverPrefetch:true,now:()=>clock,readerStatus:()=>({cooldownUntil:null}),
  onMarket:(s,m)=>accepted.push(m.ticker),onError:(s,e)=>errors.push([s,e]),get:async p=>{const path=rewrite?rewrite(p):p;calls.push(path);return kalshi(path);}});
 return {feed,accepted,errors,calls};
}
async function run(f){for(let i=0;i<20&&f.feed.status().known<6;i++)await f.feed.refresh();return f.feed.status().known;}

test('bounded discovery finds the open market even when 130 future markets exist',async()=>{
 const f=feedFor();a.equal(await run(f),6);a.ok(f.accepted.every(t=>t.endsWith('-0')));
 const q=f.calls.find(p=>p.includes('series_ticker='));a.match(q,/max_close_ts=\d+/);
 const min=Number(q.match(/min_close_ts=(\d+)/)[1]),max=Number(q.match(/max_close_ts=(\d+)/)[1]);a.equal(max-min,3600);
});
test('the old unbounded query would have missed the open market (guards the guard)',async()=>{
 const f=feedFor(p=>p.replace(/&max_close_ts=\d+/,''));a.equal(await run(f),0);
 a.ok(f.errors.some(([,e])=>/NO OPEN MARKET/.test(String(e))));
});
