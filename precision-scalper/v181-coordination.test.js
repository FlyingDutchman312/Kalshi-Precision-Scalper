'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createMarketFeed}=require('./research-feed'),{symbols}=require('./core');
const base=1800000000000,iso=t=>new Date(t).toISOString();
function fixture(){
 let clock=base,failed=false,cooldown=null;const calls=[],accepted=[],errors=[];
 const market=(s,n)=>({ticker:'KX'+s+'15M-'+n,status:clock<base+n*900000?'initialized':'active',open_time:iso(base+n*900000),close_time:iso(base+(n+1)*900000)});
 const feed=createMarketFeed({coordinatedDiscovery:true,rolloverPrefetch:true,now:()=>clock,readerStatus:()=>({cooldownUntil:cooldown}),onMarket:(s,m)=>accepted.push(m.ticker),onError:(s,e)=>errors.push([s,e]),get:async p=>{calls.push(p);if(failed)throw Error('HTTP 429');if(p.includes('series_ticker=')){const s=symbols.find(s=>p.includes('series_ticker=KX'+s+'15M&'));const n=Math.floor((clock-base)/900000);return {markets:[market(s,n),market(s,n+1)]};}return {markets:p.split('tickers=')[1].split(',').map(t=>market(symbols.find(s=>t.startsWith('KX'+s+'15M-')),Number(t.split('-').at(-1))))};}});
 return {feed,calls,accepted,errors,advance:t=>clock=t,fail:v=>failed=v,cooldown:t=>cooldown=t};
}
async function discover(f){for(let i=0;i<20&&f.feed.status().known<6;i++)await f.feed.refresh();a.equal(f.feed.status().known,6);}
test('combined discovery captures upcoming identity and preserves current-only quotes',async()=>{const f=fixture();await discover(f);a.equal(f.feed.status().prefetchedKnown,6);a.ok(f.calls.filter(p=>p.includes('series_ticker')).every(p=>p.includes('min_close_ts=1800000000')&&!p.includes('status=open')));a.ok(f.accepted.every(t=>t.endsWith('-0')));f.advance(base+900000);const n=f.calls.length;await f.feed.refresh();a.equal(f.calls.length,n+1);a.match(f.calls.at(-1),/tickers=/);a.equal(f.feed.status().freshKnown,6);});
test('failed batch invalidates still-young confirmations immediately',async()=>{const f=fixture();await discover(f);a.equal(f.feed.status().freshKnown,6);f.fail(true);await f.feed.refresh();a.equal(f.feed.status().freshKnown,0);a.equal(f.feed.status().invalidatedConfirmations,6);a.equal(f.errors.length,6);});
test('cooldown invalidates confirmations without issuing requests',async()=>{const f=fixture();await discover(f);const n=f.calls.length;f.cooldown(iso(base+300000));await f.feed.refresh();a.equal(f.calls.length,n);a.equal(f.feed.status().freshKnown,0);a.equal(f.errors.length,6);});
test('failed discoveries back off independently and do not spin',async()=>{const f=fixture();f.fail(true);for(let i=0;i<6;i++)await f.feed.refresh();a.equal(f.calls.length,6);await f.feed.refresh();a.equal(f.calls.length,6);f.advance(base+15000);for(let i=0;i<6;i++)await f.feed.refresh();a.equal(f.calls.length,12);f.advance(base+30000);await f.feed.refresh();a.equal(f.calls.length,12);f.advance(base+45000);f.fail(false);await f.feed.refresh();a.equal(f.feed.status().known,1);});
test('freshness remains bounded to twelve seconds',async()=>{const f=fixture();await discover(f);f.advance(base+12000);a.equal(f.feed.status().freshKnown,6);f.advance(base+12001);a.equal(f.feed.status().freshKnown,0);});
