'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {evaluate}=require('./paper-qualification-v189');
const {feeCents}=require('./paper-accounting-v188');
const now=Date.parse('2026-12-10T20:00:00Z');
function row(i,{strategy='volatile',win=true,price=20,contracts=50,probability=.95,day=0,...overrides}={}){
 const entered=now-(20-day)*86400000+i*900000,close=entered+60000,fee=feeCents(contracts,price);
 return {symbol:'BTC',strategy,ticker:'KXBTC15M-Q'+i,side:'yes',probability,entered_at:new Date(entered).toISOString(),close_at:new Date(close).toISOString(),settled_at:new Date(close+1000).toISOString(),price_cents:price,contracts,fee_cents:fee,cost_cents:price*contracts+fee,result:win?'yes':'no',payout_cents:win?contracts*100:0,...overrides};
}
const run=(rows,strategy='volatile',complete=true)=>evaluate(rows,{symbol:'BTC',strategy,asOf:now,complete});
test('qualification accepts actual compound-sized trades and reports realized equity',()=>{const r=row(0);const q=run([r]);assert.equal(q.invalid,0);assert.equal(q.netCents,r.payout_cents-r.cost_cents);assert.equal(q.realizedEquityCents,10000+q.netCents);assert.equal(q.targetAllocationCents,Math.floor(q.realizedEquityCents/10));assert.equal(q.qualified,false);assert.ok(q.blockers.includes('INSUFFICIENT_SAMPLE'));});
test('compounding losses shrink allocation and percentage drawdown triggers strategy gate',()=>{const q=run([row(0,{strategy:'conservative',win:false,contracts:40})],'conservative');assert.ok(q.targetAllocationCents<1000);assert.ok(q.drawdownPct>5);assert.ok(q.blockers.includes('DRAWDOWN_GATE'));});
test('outstanding exposure reduces cash and contributes to drawdown gate',()=>{const r=row(0,{strategy:'moderate',result:null,payout_cents:null,settled_at:null});const q=run([r],'moderate');assert.equal(q.open,1);assert.equal(q.openCostCents,r.cost_cents);assert.equal(q.cashCents,10000-r.cost_cents);assert.ok(q.blockers.includes('DRAWDOWN_GATE'));assert.ok(q.blockers.includes('INCOMPLETE_OR_INVALID_EVIDENCE'));});
test('fee or payout corruption is rejected',()=>{for(const r of [row(0,{fee_cents:0}),row(0,{payout_cents:1}),row(0,{cost_cents:1})]){const q=run([r]);assert.equal(q.invalid,1);assert.equal(q.qualified,false);}});
test('duplicate or incomplete market evidence cannot qualify',()=>{const r=row(0);assert.equal(run([r,r]).invalid,1);assert.ok(run([r],'volatile',false).blockers.includes('INCOMPLETE_OR_INVALID_EVIDENCE'));});
test('sufficient synthetic favorable sample qualifies only for advisory review',()=>{const rows=Array.from({length:120},(_,i)=>row(i,{day:i%15,contracts:1}));const q=run(rows);assert.equal(q.n,120);assert.equal(q.qualified,true);assert.equal(q.recommendation,'QUALIFIED_FOR_REVIEW');assert.equal(q.ordersEnabled,false);assert.equal(q.promotionEnabled,false);});
test('poor calibration and negative expectancy fail despite large sample',()=>{const rows=Array.from({length:120},(_,i)=>row(i,{day:i%15,contracts:1,win:false}));const q=run(rows);assert.equal(q.qualified,false);assert.ok(q.blockers.includes('CALIBRATION_GATE'));assert.ok(q.blockers.includes('EXPECTANCY_GATE'));});
