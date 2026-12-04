'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {compare,thresholds,edges}=require('./edge-grid-v184');
const base=Date.parse('2026-12-04T18:00:00Z'),iso=x=>new Date(x).toISOString();
const fee={series:'KXBTC15M',fee_type:'quadratic',fee_multiplier:1};
function fixture(n=10){
 const rows=[],evidence=new Map();
 for(let i=0;i<n;i++){const c=base+i*900000,ticker='KXBTC15M-'+i;const e={close_at:iso(c),result:i===9?'no':'yes',official_settlement_at:iso(c+1000),checked_at:iso(c+2000)};evidence.set(ticker,e);
 for(const cp of [210,207,3]){const o=c-cp*1000;rows.push({symbol:'BTC',ticker,checkpoint:cp,observed_at:iso(o),close_at:iso(c),quote_at:iso(o-1000),spot_at:iso(o-500),p_yes:.89,yes_bid:.75,yes_ask:.76,no_bid:.23,no_ask:.24,model:'test',source:'test',repeated_quote:cp===207});}}
 return {rows,evidence,asOf:base+n*900000};
}
const run=(f,resolve=()=>fee)=>compare(f.rows,f.evidence,resolve,f.asOf);
test('threshold and edge grid with 70 checkpoint support',()=>{assert.equal(thresholds.length,20);assert.equal(thresholds[0],.8);assert.equal(thresholds.at(-1),.99);assert.deepEqual(edges,[.01,.02,.03,.04,.05]);const r=run(fixture());assert.ok(r.cells.some(c=>c.checkpoint===210));assert.ok(r.cells.some(c=>c.checkpoint===3));assert.ok(r.cells.every(c=>c.threshold<=.89&&c.qualified===false));});
test('chronological split and one entry per market',()=>{const r=run(fixture());assert.deepEqual([r.coverage.BTC.development,r.coverage.BTC.holdout],[7,3]);const x=r.cells.find(c=>c.split==='holdout'&&c.threshold===.8&&c.minimumStressedEdge===.01&&c.checkpoint===null);assert.equal(x.uniqueMarkets,3);assert.equal(x.wins,2);assert.equal(x.sampleSufficient,false);assert.ok(x.meanNet[0]>x.meanNet[1]&&x.meanNet[1]>x.meanNet[2]);});
test('missing fee evidence never produces cells',()=>{const r=run(fixture(),()=>null);assert.equal(r.cells.length,0);assert.equal(r.coverage.BTC.missingFee,30);});
test('wrong series metadata rejected',()=>{const r=run(fixture(),()=>({...fee,series:'KXETH15M'}));assert.equal(r.cells.length,0);});
test('duplicate checkpoints do not inflate sample size',()=>{const f=fixture();f.rows.push({...f.rows[0]});const r=run(f);assert.equal(r.coverage.BTC.duplicate,1);assert.ok(r.cells.every(c=>c.uniqueMarkets<=7));});
test('stale or future prices and missing settlement rejected',()=>{const f=fixture();f.rows[0].quote_at=iso(Date.parse(f.rows[0].observed_at)-12001);f.rows[1].spot_at=iso(Date.parse(f.rows[1].observed_at)+1);f.evidence.delete(f.rows[2].ticker);const r=run(f);assert.equal(r.coverage.BTC.invalid,3);assert.equal(r.coverage.BTC.uniqueMarkets,9);});
test('research safety flags cannot promote strategies',()=>{const r=run(fixture());assert.equal(r.ordersEnabled,false);assert.equal(r.promotionEnabled,false);assert.equal(r.scenarioOnly,true);assert.equal(r.researchOnly,true);});

test('separate provider and model cohorts do not pool entries',()=>{const f=fixture();f.rows.forEach(r=>{if(r.checkpoint===207)r.source='other';if(r.checkpoint===3)r.model='challenger';});const r=run(f);const cells=r.cells.filter(c=>c.quoteCohort==='all'&&c.split==='holdout'&&c.checkpoint===null&&c.threshold===.8&&c.minimumStressedEdge===.01);assert.equal(cells.length,3);assert.ok(cells.every(c=>c.uniqueMarkets===3&&c.qualified===false));assert.equal(new Set(cells.map(c=>JSON.stringify([c.model,c.source]))).size,3);});
test('comparison budget includes unobserved thresholds and timing cells',()=>{const r=run(fixture());assert.equal(r.multiplicity.familySize,20*5*71*3*4);assert.equal(r.multiplicity.alphaPerComparison,.05/(20*5*71*3*4));assert.equal(r.multiplicity.adjustedInferenceAvailable,false);assert.equal(r.multiplicity.forwardValidationRequired,true);assert.ok(r.cells.every(c=>c.multiplicity.adjustedInferenceAvailable===false&&c.qualified===false));});
test('multiple identities enlarge family budget even without valid fees',()=>{const f=fixture();f.rows[0].source='other';const r=run(f,()=>null);assert.equal(r.multiplicity.familySize,2*20*5*71*3*4);assert.equal(r.cells.length,0);});

test('quote cohorts isolate reused and non-repeated entries without changing pooled baseline',()=>{const r=run(fixture());const cells=r.cells.filter(c=>c.split==='holdout'&&c.checkpoint===null&&c.threshold===.8&&c.minimumStressedEdge===.01);for(const name of ['all','non_repeated','repeated']){const x=cells.find(c=>c.quoteCohort===name);assert.equal(x.uniqueMarkets,3);assert.equal(x.repeatedQuoteEntries,name==='repeated'?3:0);}assert.equal(cells.some(c=>c.quoteCohort==='unknown'),false);});
test('unknown quote lineage is not classified as fresh',()=>{const f=fixture();for(const row of f.rows)delete row.repeated_quote;const r=run(f);assert.ok(r.cells.some(c=>c.quoteCohort==='unknown'));assert.ok(r.cells.every(c=>['all','unknown'].includes(c.quoteCohort)&&!c.qualified));});
