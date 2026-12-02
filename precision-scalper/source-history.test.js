const test=require('node:test'),assert=require('node:assert/strict');
const {createSourceHistory}=require('./source-history');
const {estimate,estimateDetailed}=require('./probability');
const base=1800000000000;
const tick=(source,at,price=100)=>({source,at,price});
test('alternating providers retain separate histories and warm up',()=>{
 const h=createSourceHistory();let a,b;
 for(let i=0;i<15;i++){const t=base+i*6000;a=h.ingest('BNB',tick('A',t,100+i/100),t);b=h.ingest('BNB',tick('B',t+1000,200+i/100),t+1000);}
 const now=base+85000;
 assert.equal(a.length,15);assert.equal(b.length,15);
 assert.ok(a.every(x=>x.source==='A'));assert.ok(b.every(x=>x.source==='B'));
 assert.ok(estimate(a,100,now+180000,now));assert.ok(estimate(b,200,now+180000,now));
});
test('duplicate timestamps are not extra samples',()=>{const h=createSourceHistory();h.ingest('DOGE',tick('A',base),base);assert.equal(h.ingest('DOGE',tick('A',base),base+1000).length,1);});
test('stale and future rejected',()=>{const h=createSourceHistory();assert.deepEqual(h.ingest('BNB',tick('A',base-12001),base),[]);assert.deepEqual(h.ingest('BNB',tick('A',base+1),base),[]);});
test('old source history expires and assets remain separate',()=>{const h=createSourceHistory();h.ingest('BNB',tick('A',base),base);assert.equal(h.ingest('DOGE',tick('A',base),base).length,1);assert.equal(h.ingest('BNB',tick('A',base+200000),base+200000).length,1);});
test('sample count and span diagnostics',()=>{assert.equal(estimateDetailed([],100,base+180000,base).reason,'INSUFFICIENT_UNIQUE_SAMPLES');const rows=Array.from({length:12},(_,i)=>tick('A',base-i*1000));assert.equal(estimateDetailed(rows,100,base+180000,base).reason,'INSUFFICIENT_SAMPLE_SPAN');});
test('stale model and invalid close diagnostics',()=>{const rows=Array.from({length:12},(_,i)=>tick('A',base-13000-i*6000));assert.equal(estimateDetailed(rows,100,base+180000,base).reason,'STALE_MODEL_SPOT');assert.equal(estimateDetailed(rows,100,base,base).reason,'INVALID_TARGET_OR_CLOSE');});
test('final minute missing samples still rejected',()=>{const rows=Array.from({length:15},(_,i)=>tick('A',base-i*6000)).filter(x=>x.at!==base-24000&&x.at!==base-18000);assert.equal(estimateDetailed(rows,100,base+15000,base).reason,'FINAL_MINUTE_SAMPLE_GAP');});
