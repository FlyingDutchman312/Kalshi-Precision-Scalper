'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {audit,fee,wilson}=require('./settlement-audit-v182');
const base=Date.parse('2026-11-30T00:00:00Z'),iso=t=>new Date(t).toISOString();
function fixture(n=10){const rows=[],ev=new Map();for(let i=0;i<n;i++){const c=base+(i+1)*900000,t='KXBTC15M-'+i,o=c-60000;
rows.push({symbol:'BTC',ticker:t,close_at:iso(c),observed_at:iso(o),quote_at:iso(o-1000),spot_at:iso(o-1000),checkpoint:60,p_yes:.9,model:'m',source:'s',yes_ask:.8,yes_bid:.79,no_ask:.2,no_bid:.19});
ev.set(t,{close_at:iso(c),result:'yes',official_settlement_at:iso(c+1000),checked_at:iso(c+2000)});}return {rows,ev,now:base+(n+2)*900000};}
test('chronological 70/30 split',()=>{const f=fixture();const a=audit(f.rows,f.ev,'model',f.now);assert.deepEqual(a.coverage.BTC,{unique:10,development:7,holdout:3});});
test('duplicates not independent',()=>{const f=fixture();const a=audit([...f.rows,...f.rows],f.ev,'model',f.now);assert.equal(a.coverage.BTC.unique,10);assert.equal(a.cells.reduce((s,c)=>s+c.uniqueMarkets,0),10);});
test('fee and adverse price',()=>{assert.equal(fee(.81),.02);const f=fixture();assert.ok(Math.abs(audit(f.rows,f.ev,'model',f.now).cells[0].meanNet-.17)<1e-9);});
test('stale spot excluded only from model lane',()=>{const f=fixture(1);f.rows[0].spot_at=null;assert.equal(audit(f.rows,f.ev,'model',f.now).cells.length,0);assert.equal(audit(f.rows,f.ev,'quote',f.now).cells[0].key[5],'not-model');});
test('future evidence refused',()=>{const f=fixture(1);f.ev.values().next().value.checked_at=iso(f.now+1);assert.equal(audit(f.rows,f.ev,'model',f.now).cells.length,0);});
test('bad quote refused',()=>{const f=fixture(1);f.rows[0].yes_bid=.95;assert.equal(audit(f.rows,f.ev,'model',f.now).cells.length,0);});
test('minimum 100 and no promotion',()=>{const f=fixture(150),a=audit(f.rows,f.ev,'model',f.now);assert.equal(a.cells.find(c=>c.key[2]==='development').sampleSufficient,true);assert.equal(a.cells.find(c=>c.key[2]==='holdout').sampleSufficient,false);assert.ok(a.cells.every(c=>!c.qualified));assert.equal(a.ordersEnabled,false);assert.equal(a.promotionEnabled,false);});
test('confidence bounds',()=>{const [l,h]=wilson(10,10);assert.ok(l<1&&h<=1);assert.equal(wilson(0,0),null);});
test('invalid input refused',()=>{assert.throws(()=>audit([],new Map(),'unknown',base));});
