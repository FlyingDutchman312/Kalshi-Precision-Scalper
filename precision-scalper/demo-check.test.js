'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createDemoMirror,clientId}=require('./demo-mirror-v199');
const {createDemoTrader,DEMO_BASE,DEMO_READ}=require('./kalshi-demo-trader');
const {selectOffer,armed}=require('./demo-check');
const t=Date.parse('2027-01-01T14:00:00Z'),iso=n=>new Date(n).toISOString();
const ticker='KXBTC15M-TEST',markets=()=>({BTC:{ticker,close:iso(t+120000)}});
const control={stopped:false,verify_until:iso(t+120000)};
function feed(source,price=.999,size=3,ageMs=20) {
  return {track(){},status(){return {};},quote:(tk,side)=>side==='no'?{quote:{ticker:tk,side,source,ageMs,bestAsk:price,asks:[[price,size]]}}:{reason:'BOOK_NO_ASKS'}};
}
test('no authorization, expired, stop and overlong permit all fail closed',()=>{
  for (const c of [undefined,{}, {...control,stopped:true},{...control,verify_until:iso(t)},{...control,verify_until:iso(t+900001)}])
    assert.equal(armed(c,t),false);
});
test('verification needs a whole contract and fresh books on both sides of the environment boundary',()=>{
  for(const d of [feed('demo',.999,.5),feed('demo',.5,5,501),feed('production'),feed('demo',1)])
    assert.equal(selectOffer(markets(),feed('production'),d,t),null);
  assert.equal(selectOffer(markets(),feed('production',.5,1,501),feed('demo'),t),null);
  assert.equal(selectOffer(markets(),feed('production'),feed('demo'),t+110000),null);
});
function setup({stopAfterReserve=false,receipt='RESERVED'}={}){
 let now=t,row,reserves=0;const calls=[];
 const cid=clientId('verification',ticker);
 const trader=createDemoTrader({now:()=>now,minGapMs:0,signer:{request:()=>({})},fetchImpl:async(url,init)=>{
   calls.push([url,init.method]);let data;
   if(init.method==='POST'){
     assert.equal(url,DEMO_BASE+'/portfolio/events/orders');
     const body=JSON.parse(init.body);
     assert.equal(body.price,'0.0010');assert.equal(body.count,'1.00');assert.equal(body.side,'ask');
     data={order_id:'o1',client_order_id:cid,fill_count:'1.00',remaining_count:'0.00'};
   }else{
     assert.ok(url.startsWith(DEMO_READ+'/'));
     if(url.endsWith('/balance?exchange_index=2&subaccount=0'))data={balance:10000};
     if(url.endsWith('/markets/'+ticker))data={market:{ticker,status:'active',exchange_index:2,close_time:markets().BTC.close}};
     if(url.endsWith('/orders/o1'))data={order:{order_id:'o1',client_order_id:cid,ticker,outcome_side:'no',book_side:'ask',
       status:'executed',fill_count_fp:'1.00',remaining_count_fp:'0.00',initial_count_fp:'1.00'}};
     if(url.includes('/fills?'))data={fills:[{order_id:'o1',fill_id:'f1',ticker,book_side:'ask',outcome_side:'no',is_taker:true,
       no_price_dollars:'0.9990',yes_price_dollars:'0.0010',fee_cost:'0.0100',count_fp:'1.00'}]};
   }
   return {ok:true,status:init.method==='POST'?201:200,json:async()=>data};
 }});
 const mirror=createDemoMirror({trader,markets,now:()=>now,enabled:true,prod:feed('production',.77),demoFeed:feed('demo'),log:()=>{},
   readControl:async()=>stopAfterReserve&&reserves?{...control,stopped:true}:control,
   rpc:async(n,a)=>{
     reserves++;assert.equal(n,'scalper_demo_reserve_v199');assert.equal(a.p_strategy,'verification');assert.equal(a.p_count,1);
     assert.equal(a.p_edge,null);assert.equal(a.p_probability,null);assert.equal(a.p_limit_price,.999);
     if(receipt==='RESERVED')row={strategy:'verification',client_order_id:cid,ticker,side:'no',count_requested:1,
       limit_price:.999,created_at:iso(now),close_at:a.p_close_at,status:'RESERVED'};
     return receipt;
   },db:async(q,m,b)=>{if(m==='GET')return row?[row]:[];Object.assign(row,b);}});
 return {mirror,calls,get row(){return row;},get reserves(){return reserves;},advance:()=>{now+=5000;}};
}
test('one check through the real adapter with simulated authenticated reads, excluded from strategy stats',async()=>{
 const h=setup();assert.equal(await h.mirror.onEntry({strategy:'verification'}),false);
 await Promise.all([h.mirror.verifyTick(),h.mirror.verifyTick()]);assert.equal(h.row.status,'SUBMITTED');
 h.advance();await h.mirror.verifyTick();await h.mirror.refresh();assert.equal(h.row.status,'FILLED');
 assert.equal(h.row.verified_fill_count,1);assert.equal(h.row.fee_dollars,.01);assert.equal(h.row.fill_cost_dollars,.999);
 assert.equal(h.mirror.status().fillRate,null);assert.equal(h.mirror.status().sent,0);
 assert.equal(h.reserves,1);assert.equal(h.calls.filter(x=>x[1]==='POST').length,1);
});
test('stop after reservation, prior verification or risk refusal suppresses all writes',async()=>{
 for (const opt of [{stopAfterReserve:true},{receipt:'DUPLICATE'},{receipt:'DAILY_LOSS_CAP'}]){
   const h=setup(opt);await h.mirror.verifyTick();h.advance();await h.mirror.verifyTick();
   assert.equal(h.reserves,1);assert.equal(h.calls.filter(x=>x[1]==='POST').length,0);
   if(opt.stopAfterReserve)assert.equal(h.row.status,'REJECTED');
 }
});
