'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {preflight}=require('./demo-shard');
const {createDemoTrader,DEMO_BASE}=require('./kalshi-demo-trader');
const {createSigner,createDemoSigner}=require('./kalshi-auth');
const ticker='KXETH15M-TEST', now=Date.parse('2027-01-01T14:00:00Z');
const close=new Date(now+60000).toISOString(),markets={ETH:{ticker,close}};
const control={stopped:false,verify_until:close,mock_setup_id:crypto.randomUUID()};
function make({source=105,dest=0,market={},uncertain=false,stop=false,pending=false}={}){
 let claim,sends=0;
 const ctx={now:()=>now,until:Date.parse(close),sleep:async()=>{},log:()=>{},
   db:async(p,method,b)=>method==='POST'?(claim??=b):[claim],
   readControl:async()=>({...control,stopped:stop}),
   trader:{
     market:async()=>({ticker,exchange_index:2,status:'active',close_time:close,...market}),
     balance:async shard=>({balance:shard===0?source:dest}),
     prepareMockShard:async id=>{
       sends++;assert.equal(id,control.mock_setup_id);
       if(uncertain)throw Error('timeout');
       if(!pending)dest=103;
     }
   }};
 return {check:(c=control)=>preflight(ctx,c,markets),get sends(){return sends;}};
}
test('two workers compete for the single setup, then re-read the funded shard',async()=>{
 const m=make();
 const checks=await Promise.allSettled([m.check(),m.check()]);
 assert.equal(checks.filter(x=>x.status==='fulfilled').length,1);
 assert.deepEqual([...(await m.check())],[ticker]);assert.equal(m.sends,1);
});
test('uncertain or delayed allocation cannot cause a second setup or count as funded',async()=>{
 for(const o of [{uncertain:true},{pending:true}]){
  const m=make(o);await assert.rejects(m.check());await assert.rejects(m.check());assert.equal(m.sends,1);
 }
});
test('refuse mismatched market, route, primary funds, stale control and missing nonce',async()=>{
 for(const o of [{source:102},{stop:true},{market:{ticker:'KXBTC15M-X'}},{market:{exchange_index:0}},
   {market:{status:'closed'}},{market:{close_time:'wrong'}},{dest:null}]){
   const m=make(o);await assert.rejects(m.check());assert.equal(m.sends,0);
 }
 const m=make();await assert.rejects(m.check({...control,mock_setup_id:null}));assert.equal(m.sends,0);
});
test('mock allocation only signs the pinned demo endpoint and exact same-account amount',async()=>{
 const pem=crypto.generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
 const prod=createSigner({KALSHI_API_KEY_ID:'a',KALSHI_API_PRIVATE_KEY:pem}).signer;
 assert.equal(prod.mockSetupHeaders,undefined);
 const signer=createDemoSigner({KALSHI_DEMO_API_KEY_ID:'d',KALSHI_DEMO_API_PRIVATE_KEY:pem}).signer;
 const path='/portfolio/intra_exchange_instance_transfer';
 assert.throws(()=>signer.request('POST',path));
 let calls=0;
 const m=createDemoTrader({signer,fetchImpl:async(url,options)=>{
  calls++;assert.equal(url,DEMO_BASE+path);assert.equal(options.redirect,'error');
  assert.equal(options.headers['KALSHI-ACCESS-KEY'],'d');assert.equal(options.method,'POST');
  assert.deepEqual(JSON.parse(options.body),{amount:10300,client_transfer_id:control.mock_setup_id,
    source_exchange_shard:0,destination_exchange_shard:2,source:'event_contract',destination:'event_contract',
    source_subaccount:0,destination_subaccount:0});
  return {ok:true,json:async()=>({transfer_id:'mock-id'})};
 }});
 await assert.rejects(m.prepareMockShard('bad'));await assert.rejects(m.balance(1));
 await m.prepareMockShard(control.mock_setup_id);assert.equal(calls,1);
});
