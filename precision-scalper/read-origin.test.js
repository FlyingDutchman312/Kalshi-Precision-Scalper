'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createKalshiReader}=require('./kalshi-reader');
const {createDurable,validStored}=require('./durable-settlement');
const T='KXBTC15M-TEST', C=1800000000000, iso=x=>new Date(x).toISOString();
const market={ticker:T,status:'finalized',result:'no',close_time:iso(C),settlement_ts:iso(C+1000)};
const base='https://external-api-read.kalshi.com/trade-api/v2';
for(const fallback of [false,true])test('GET origin, evidence insert, restore and exact host checks, historical='+fallback,async()=>{
  const calls=[],signed=[];let row;
  const reader=createKalshiReader({intervalMs:0,signer:{headers:p=>{signed.push(p);return {};}},
    fetchImpl:async(url,init)=>{
      calls.push(url);assert.equal(init.redirect,'error');assert.equal(init.method??'GET','GET');
      const missing=fallback&&calls.length===1;
      return {ok:!missing,status:missing?404:200,json:async()=>({market})};
    }});
  const durable=createDurable({get:reader.get,now:()=>C+5000,db:async(q,method,body)=>{
    if(method==='POST'){row=body;return;}return row?[row]:[];
  }});
  await durable.verify(T,C);
  assert.equal(row.source_url,base+(fallback?'/historical':'')+'/markets/'+T);
  assert.equal(row.source_url,calls.at(-1));assert.deepEqual(calls,signed.map(p=>base+p));
  for(const origin of [base,base.replace('-read','')]){
    row.source_url=origin+(fallback?'/historical':'')+'/markets/'+T;
    assert.equal((await durable.restore(new Map([[T,C]]))).get(T).result,'no');
  }
  for(const url of [base+'/markets/'+T+'?a=b',base+'/markets/OTHER',base.replace('.com','.com.test')+'/markets/'+T,base.replace('https:','http:')+'/markets/'+T])
    assert.equal(validStored({...row,source_url:url},T,C,C+5000),false);
});
