'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { buildIoc, parseReceipt, sumFills, confirmedFill, CREATE } = require('./demo-protocol-v2');
const { createDemoTrader, DEMO_BASE, DEMO_READ } = require('./kalshi-demo-trader');
const { createSigner, createDemoSigner } = require('./kalshi-auth');
const { createDemoMirror, clientId } = require('./demo-mirror-v199');
const { createLiveWorker } = require('./paper-live-v198');

const ticker = 'KXBTC15M-26DEC281600-00', id = clientId('moderate', ticker);
const t = Date.parse('2026-12-28T20:58:30Z'), close = new Date(t + 90000).toISOString();
const args = { ticker, side:'no', count:5, limit:.90, clientOrderId:id, deadline:t+1000 };
const request = buildIoc(args);
const receipt = { order_id:'test-1', client_order_id:id, fill_count:'2.00', remaining_count:'0.00' };
const order = { order_id:'test-1', client_order_id:id, ticker, outcome_side:'no', book_side:'ask',
  initial_count_fp:'5.00', remaining_count_fp:'0.00', fill_count_fp:'2.00', status:'canceled' };
const fill = { ticker, order_id:'test-1', fill_id:'f1', is_taker:true, count_fp:'2.00', outcome_side:'no',
  book_side:'ask', yes_price_dollars:'0.1400', no_price_dollars:'0.8600', fee_cost:'0.0200' };
const expected = { ticker, side:'no', count_requested:5, limit_price:'0.90' };
const signer = { request:(method,path)=>({'test-method':method, 'test-path':path}) };
const quote = () => ({quote:{ ticker, side:'no', bestAsk:.86, asks:[[.86,10]], ageMs:20, lagP90Ms:75 }});
const entry = { ticker, side:'no', symbol:'BTC', strategy:'moderate', observedAt:t, closeAt:close,
  probability:.95, edgeCents:4, quote:quote().quote };

test('all six assets map all 99 whole-cent limits in both directions without increasing cost', () => {
  for (const asset of ['BTC','ETH','BNB','SOL','XRP','DOGE']) for (const side of ['yes','no']) {
    for (let cents=1;cents<100;cents++) {
      const body=buildIoc({...args, ticker:'KX'+asset+'15M-TEST', side, limit:cents/100});
      assert.equal(body.side,side==='yes'?'bid':'ask');
      assert.equal(body.price, ((side==='yes'?cents:100-cents)/100).toFixed(4));
      assert.equal(body.time_in_force, 'immediate_or_cancel');
      assert.equal(body.self_trade_prevention_type,'taker_at_cross');
    }
  }
});
test('unsupported price, quantity, ticker and client ID formats cannot reach transport',()=>{
  for (const change of [{limit:.1234},{limit:.899999},{limit:NaN},{limit:1},{count:0},{count:26},{count:2.1},
    {ticker:'KXBTC15M-OTHER/../../orders'},{ticker:'KXTEST15M-1'},{clientOrderId:'wrong'},{side:'ask'}])
    assert.throws(()=>buildIoc({...args,...change}));
});
test('production key cannot opt in to writes and demo rejects legacy or unrelated writes',()=>{
  const pem=crypto.generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
  const prod=createSigner({KALSHI_API_KEY_ID:'test',KALSHI_API_PRIVATE_KEY:pem},{allowWrites:true}).signer;
  assert.equal(prod.request,undefined);
  const demo=createDemoSigner({KALSHI_DEMO_API_KEY_ID:'demo',KALSHI_DEMO_API_PRIVATE_KEY:pem}).signer;
  for (const [method,path] of [['POST','/portfolio/orders'],['DELETE',CREATE],['POST',CREATE+'?x=1'],['POST','/portfolio/balance']])
    assert.throws(()=>demo.request(method,path));
});
test('ambiguous receipts remain unconfirmed',()=>{
  for (const change of [{order_id:''},{client_order_id:'other'},{fill_count:'5.01'},{fill_count:null},
    {remaining_count:'1.00'},{remaining_count:' '},{remaining_count:undefined}])
    assert.equal(parseReceipt({...receipt,...change},request),null);
  assert.equal(parseReceipt(receipt,request).cost,null);
});
test('no invented fee, opposite direction, foreign order, doubled ID or price above limit',()=>{
  for (const change of [{fee_cost:null},{fee_cost:''},{fee_cost:'-1'},{fee_cost:undefined},{ticker:'KXETH15M-X'},
    {fill_id:''},{order_id:'other'},{book_side:'bid'},{outcome_side:'yes'},{count_fp:'0.0001'},{is_taker:false},
    {no_price_dollars:'0.91',yes_price_dollars:'0.09'},{no_price_dollars:'0.75'}])
    assert.equal(sumFills([{...fill,...change}],'test-1',expected),null);
  assert.equal(sumFills([fill,{...fill,count_fp:'1.00'}],'test-1',expected),null);
  assert.deepEqual(sumFills([fill,fill],'test-1',expected),{filled:2,cost:1.72,fees:.02,fills:1});
});
test('fractional fills preserve quantity and round once at journal precision',()=>{
  const f={...fill,count_fp:'0.25',fee_cost:'0.001725',yes_price_dollars:'0.147',no_price_dollars:'0.853'};
  assert.deepEqual(sumFills([f,{...f,fill_id:'f2'}],'test-1',expected),{filled:.5,cost:.4265,fees:.0035,fills:2});
});
test('terminal order and itemized fills must agree, including no fill',()=>{
  const o={orderId:'test-1',status:'canceled',filled:0};
  const f={filled:0,cost:0,fees:0};
  assert.equal(confirmedFill(expected,o,f).status,'NO_FILL');
  assert.equal(confirmedFill(expected,{...o,status:'resting'},f),null);
  assert.equal(confirmedFill(expected,{...o,filled:1},f),null);
  assert.equal(confirmedFill({...expected,filled_count:'1'},o,f),null);
  assert.equal(confirmedFill(expected,{...o,filled:5,status:'executed'},{filled:5,cost:4.30,fees:.05}).status,'FILLED');
});
test('deadline in the serial lane and last quote guard both prevent sends',async()=>{
  let clock=t,calls=0;
  const tr=createDemoTrader({signer,now:()=>clock,sleep:async ms=>{clock+=ms;},fetchImpl:async()=>{
    calls++;return {ok:true,json:async()=>receipt};
  }});
  await tr.placeIoc(args);
  await assert.rejects(tr.placeIoc({...args,deadline:t+100}),e=>e.notSent);
  await assert.rejects(tr.placeIoc({...args,beforeSend:()=>false}),e=>e.notSent);
  await assert.rejects(tr.placeIoc({...args,deadline:undefined}),e=>e.notSent);
  assert.equal(calls,1);
});
test('timeouts, duplicate client-ID conflicts and rate limits never cause a retry',async()=>{
  for(const status of [408,409,425,429,500,503]){
    let calls=0;
    const tr=createDemoTrader({signer,now:()=>t,fetchImpl:async()=>{calls++;return {ok:false,status,json:async()=>({})};}});
    await assert.rejects(tr.placeIoc(args),e=>!e.definitelyRejected);
    assert.equal(calls,1);
  }
});
test('incomplete or missing read pages cannot become empty fill reports',async()=>{
  for (const data of [{cursor:'next',fills:[fill]}, {}, null, {fills:null}]){
    const tr=createDemoTrader({signer,fetchImpl:async()=>({ok:true,json:async()=>data})});
    await assert.rejects(tr.fills('test-1',expected));
  }
});

// Simulate a durable row surviving application restart. The HTTP boundary is completely stubbed.
function harness({loseAck=false, mismatch={}, incomplete=false, absent=false, quoteFn=quote}={}) {
  let clock=t, row;
  const calls=[];
  const fetchImpl=async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    const path=opts.headers['test-path'];
    assert.equal(url,(opts.method==='GET'?DEMO_READ:DEMO_BASE)+path);
    calls.push([opts.method,path]);
    let body;
    if(opts.method==='POST'){
      assert.equal(path,CREATE);assert.deepEqual(JSON.parse(opts.body),request);
      if(loseAck)throw Error('response lost');
      body=receipt;
    } else if(path.startsWith('/portfolio/orders?'))body={orders:absent?[]:[{...order,...mismatch}]};
    else if(path==='/portfolio/orders/test-1')body={order:{...order,...mismatch}};
    else if(path.startsWith('/portfolio/fills?'))body={fills:incomplete?[]:[fill]};
    else if(path==='/markets/'+ticker)body={market:{ticker,status:'finalized',result:'no',close_time:close}};
    else throw Error('Invalid request path');
    return {ok:true,status:opts.method==='GET'?200:201,json:async()=>body};
  };
  const db=async (q,method,body)=>{
    if(method==='GET')return !row||row.status==='SETTLED'?[]:[{...row}];
    assert.equal(method,'PATCH');assert.ok(q.includes('&status=eq.'+row.status));
    Object.assign(row,body);
  };
  const rpc=async (name,a)=>{
    assert.equal(name,'scalper_demo_reserve_v199');
    if(row)return 'DUPLICATE';
    row={...expected, strategy:a.p_strategy, client_order_id:a.p_client_order_id,limit_price:a.p_limit_price,
      close_at:a.p_close_at,created_at:new Date(clock).toISOString(),status:'RESERVED'};
    return 'RESERVED';
  };
  function restart(){
    const trader=createDemoTrader({signer,fetchImpl,now:()=>clock,minGapMs:0});
    return createDemoMirror({enabled:true,now:()=>clock,trader,db,rpc,log:()=>{},demoFeed:{track(){},quote:quoteFn}});
  }
  return {restart,calls,get row(){return row;},advance:ms=>{clock+=ms;}};
}
for(const loseAck of [false,true]) test('paper signal through restart, partial fill, fee and settlement, lost receipt = '+loseAck,async()=>{
  const h=harness({loseAck});
  let m=h.restart(), promise,clock=t;
  const w=createLiveWorker({enabled:true,now:()=>clock,feed:{track(){},quote},rpc:async name=>name==='scalper_paper_enter_v198'});
  for(let i=0;i<13;i++){
    clock=t-120000+i*10000;
    w.ingest('BTC',{at:clock,source:'fixture',price:100*Math.exp(i*.0003)});
  }
  assert.ok(await w.sample('BTC',{ticker,close},{model:'fixture',source:'fixture',spotAt:t-20,pYes:.05},
    {onEntry:e=>{promise=m.onEntry(e);}}));
  await promise;
  assert.equal(h.row.status,loseAck?'UNKNOWN_RECONCILE':'SUBMITTED');
  assert.equal(h.row.fee_dollars,undefined);
  m=h.restart();
  assert.equal(await m.onEntry(entry),false);
  h.advance(6000);await m.refresh();
  assert.equal(h.row.status,'PARTIAL');assert.equal(h.row.filled_count,2);
  assert.equal(h.row.fill_cost_dollars,1.72);assert.equal(h.row.fee_dollars,.02);
  h.advance(240000);await m.refresh();await m.refresh();
  assert.equal(h.row.status,'SETTLED');assert.equal(h.row.pnl_dollars,.26);
  assert.equal(h.calls.filter(([m])=>m==='POST').length,1);
});
test('unresolved orders stay reserved after timeout, including delayed fill details',async()=>{
  for(const options of [{loseAck:true,absent:true},{incomplete:true}]){
    const h=harness(options);await h.restart().onEntry(entry);
    h.advance(500000);await h.restart().refresh();await h.restart().refresh();
    assert.equal(h.row.status,'UNKNOWN_RECONCILE');assert.equal(h.row.pnl_dollars,undefined);
    assert.equal(h.calls.filter(([m])=>m==='POST').length,1);
  }
});
test('order identity mismatches and open orders block settlement',async()=>{
  for(const mismatch of [{outcome_side:'yes'},{ticker:'KXETH15M-X'},{client_order_id:'other'},
     {order_id:'elsewhere'},{initial_count_fp:'4.00'},{remaining_count_fp:'1.00'}]){
    const h=harness({mismatch});await h.restart().onEntry(entry);h.advance(6000);
    const m=h.restart();await m.refresh();assert.equal(m.status().errors,1);
    assert.equal(h.row.status,'SUBMITTED');assert.equal(h.calls.length,2);
  }
});
test('no submission after market close, stale production quote, missing demo offers or expensive demo quote',async()=>{
  for(const [change,quoteFn] of [[{closeAt:new Date(t).toISOString()},quote],[{observedAt:t-990},quote],
      [{},()=>({reason:'BOOK_NO_ASKS'})],[{},()=>({quote:{bestAsk:.999,asks:[[.999,1]],ageMs:20}})]]){
    const h=harness({quoteFn});assert.equal(await h.restart().onEntry({...entry,...change}),false);
    assert.equal(h.calls.length,0);assert.equal(h.row,undefined);
  }
});
test('settlement requires a final matching market, a known fee and complete accounting',async()=>{
  const row={ ...expected, status:'PARTIAL',strategy:'moderate',filled_count:2,fill_cost_dollars:1.72,fee_dollars:.02,
    close_at:close, created_at:new Date(t).toISOString(),demo_order_id:'test-1',client_order_id:id};
  const market={ticker,close_time:close,status:'finalized',result:'no'};
  for(const [changes,badMarket] of [[{fee_dollars:null},{}],[{fill_cost_dollars:null},{}],[{filled_count:6},{}],
    [{},{ticker:'KXBTC15M-OTHER'}],[{},{close_time:new Date(t).toISOString()}],[{},{status:'determined'}]]){
    const writes=[];
    const mirror=createDemoMirror({enabled:true,now:()=>t+500000,trader:{market:async()=>({...market,...badMarket})},demoFeed:{},
      db:async(q,method,body)=>method==='GET'?[{...row,...changes}]:writes.push(body)});
    await mirror.refresh();assert.equal(writes.length,0);
  }
});
test('a full batch of manual reviews does not block later orders',async()=>{
  const queries=[];
  const mirror=createDemoMirror({enabled:true,now:()=>t,trader:{},demoFeed:{},db:async q=>{
    queries.push(q);return q.includes('offset=0')?Array(40).fill({error:'Several exchange orders share this client id'}):[];
  }});
  await mirror.refresh();await mirror.refresh();await mirror.refresh();
  assert.deepEqual(queries.map(x=>x.split('offset=')[1]),['0','40','0']);
});
test('recheck after reservation rejects a moved demo book before any network write',async()=>{
  let checks=0;
  const h=harness({quoteFn:()=>++checks<3?quote():{reason:'BOOK_NO_ASKS'}});
  assert.equal(await h.restart().onEntry(entry),false);assert.equal(h.calls.length,0);
  assert.equal(h.row.status,'REJECTED');
});
