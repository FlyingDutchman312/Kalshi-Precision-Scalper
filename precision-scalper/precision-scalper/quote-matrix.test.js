'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseQuote,createQuoteFeed}=require('./quote-feed');
const {build,bin,priceEdges}=require('./research-matrix');
const now=1800000000000,close=now-300000;
const q={symbol:'BNB/USD',timestamp:new Date(now-1000).toISOString(),bid:100,ask:102,bid_qty:1,ask_qty:2};
test('quote midpoint requires exact USD identity and genuine fresh timestamp',()=>{assert.equal(parseQuote(q,now).price,101);for(const d of [{symbol:'BNB/USDT'},{timestamp:null},{timestamp:new Date(now-12001).toISOString()},{timestamp:new Date(now+1).toISOString()},{bid:103},{ask_qty:0}])assert.equal(parseQuote({...q,...d},now),null);});
test('only acknowledged live updates accepted; disconnect clears quotes',()=>{let t=now;const listeners={};const s={readyState:1,addEventListener:(k,f)=>listeners[k]=f,send:()=>{},close:()=>{s.readyState=3;listeners.close();}};const f=createQuoteFeed({connect:()=>s,now:()=>t,schedule:()=>{}});f.start();listeners.open();const emit=m=>listeners.message({data:JSON.stringify(m)});const update={channel:'ticker',type:'update',data:[q]};emit(update);assert.equal(f.read('BNB'),null);emit({method:'subscribe',success:true,result:{channel:'ticker',symbol:'BNB/USD'}});emit({...update,type:'snapshot'});assert.equal(f.read('BNB'),null);emit(update);assert.equal(f.read('BNB').price,101);t+=12000;assert.equal(f.read('BNB'),null);s.close();assert.equal(f.read('BNB'),null);});
const row={symbol:'BTC',ticker:'KXBTC15M-TEST',checkpoint:300,close_at:new Date(close).toISOString(),observed_at:new Date(close-300000).toISOString(),model:'v1',source:'test',p_yes:.8,yes_bid:.69,yes_ask:.7,no_bid:.29,no_ask:.31};
test('matrix bins include exact boundary and reject invalid inputs',()=>{assert.equal(bin(.5,priceEdges),1);assert.equal(bin(1,priceEdges),priceEdges.length-2);assert.equal(bin(NaN,priceEdges),-1);});
test('matrix separates sides and requires matching official evidence',()=>{assert.equal(build([row],new Map(),now).length,0);const e=new Map([[row.ticker,{close,result:'yes'}]]);const cells=build([row],e,now);assert.equal(cells.length,2);const y=cells.find(c=>c.side==='yes');assert.equal(y.n,1);assert.equal(y.winRate,1);assert.ok(Math.abs(y.netPerContract-.27)<1e-9);assert.equal(y.screen,'Small sample');assert.equal(build([row,row],e,now).length,0);});

test('same market and checkpoint in separate lanes remain separate',async()=>{
 const {createMatrix}=require('./research-matrix');
 const t={...row,symbol:'BNB',ticker:'KXBNB15M-TEST'};
 const q={...t,model:'proxy-average-bbo-experimental-v1',source:'Kraken BBO BNB/USD'};
 const calls=[];
 const m=createMatrix({now:()=>now,db:async(p,method,body,table)=>{assert.equal(method,'GET');calls.push(table);return p.includes('symbol=eq.BNB')?[table==='precision_scalper_quote_v175'?q:t]:[];},durable:{restore:async expected=>{assert.equal(expected.size,1);return new Map([[t.ticker,{close,result:'yes'}]]);}}});
 await m.refresh();assert.equal(m.status().error,null);assert.equal(m.status().cells.length,4);assert.equal(new Set(m.status().cells.map(c=>c.model)).size,2);assert.equal(calls.length,8);
});
