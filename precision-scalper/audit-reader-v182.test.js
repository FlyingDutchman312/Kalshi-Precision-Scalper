'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createAuditReader}=require('./audit-reader-v182');
const now=Date.parse('2026-12-03T23:00:00Z'),iso=t=>new Date(t).toISOString();
function fixture(n=501){
 const rows=[],evidence=[];
 for(let i=0;i<n;i++){
 const ticker='KXBTC15M-'+String(i).padStart(5,'0'),close=now-300000-i*900000,o=close-60000;
 rows.push({ticker,symbol:'BTC',checkpoint:60,close_at:iso(close),observed_at:iso(o),quote_at:iso(o-1000),spot_at:iso(o-1000),model:'m',source:'s',p_yes:.9,yes_bid:.79,yes_ask:.8,no_bid:.19,no_ask:.2});
 evidence.push({ticker,close_at:iso(close),result:'yes',official_settlement_at:iso(close+1000),checked_at:iso(close+2000),source_url:'https://external-api.kalshi.com/trade-api/v2/markets/'+ticker});
 }
 return {rows,evidence};
}
function mock(f){let fault=null;const calls=[];async function db(q,method,body,table){assert.equal(method,'GET');assert.equal(body,null);calls.push({q,table});if(fault==='throw')throw Error('unavailable');if(table==='precision_scalper_evidence_v16'){const ids=q.match(/ticker=in\.\(([^)]+)\)/)[1].split(',');const a=f.evidence.filter(e=>ids.includes(e.ticker));if(fault==='source'&&a.length)return [{...a[0],source_url:'https://invalid.example'}];return a;}
 if(table!=='precision_scalper_research_v17'||!q.includes('symbol=eq.BTC'))return [];
 if(fault==='duplicate')return [f.rows[0],f.rows[0]];
 const after=q.match(/ticker\.gt\.([^,]+)/)?.[1];return f.rows.filter(r=>!after||r.ticker>after).slice(0,500);}
 return {db,calls,fault:v=>{fault=v;}};}
test('read-only cursor pagination and evidence chunks',async()=>{const m=mock(fixture()),a=createAuditReader({db:m.db,now:()=>now});await a.refresh();const s=a.status();assert.equal(s.error,null);assert.equal(s.lanes[0].matchedEvidence,501);assert.equal(s.lanes[0].coverage.BTC.unique,501);assert.equal(s.lanes[0].coverage.BTC.holdout,151);assert.equal(s.lanes[1].matchedEvidence,0);assert.equal(m.calls.filter(c=>c.table==='precision_scalper_evidence_v16').length,6);assert.ok(m.calls.some(c=>c.q.includes('ticker.gt.')));assert.equal(s.ordersEnabled,false);assert.equal(s.promotionEnabled,false);});
test('refresh failure retains prior snapshot',async()=>{const m=mock(fixture(3)),a=createAuditReader({db:m.db,now:()=>now});await a.refresh();const before=a.status().lanes;m.fault('throw');await a.refresh();assert.ok(a.status().error);assert.deepEqual(a.status().lanes,before);assert.equal(a.status().busy,false);});
test('untrusted settlement source rejected',async()=>{const m=mock(fixture(3));m.fault('source');const a=createAuditReader({db:m.db,now:()=>now});await a.refresh();assert.ok(a.status().error);assert.equal(a.status().at,null);});
test('duplicate inventory fails closed',async()=>{const m=mock(fixture(3));m.fault('duplicate');const a=createAuditReader({db:m.db,now:()=>now});await a.refresh();assert.ok(a.status().error);});
test('missing evidence does not become a loss',async()=>{const f=fixture(3);f.evidence=[];const a=createAuditReader({db:mock(f).db,now:()=>now});await a.refresh();assert.equal(a.status().error,null);assert.equal(a.status().lanes[0].coverage.BTC.unique,0);});
test('dashboard route and navigation present',()=>{const fs=require('node:fs'),p=require('node:path');const read=x=>fs.readFileSync(p.join(__dirname,x),'utf8');assert.match(read('server.js'),/\/api\/settlement-audit/);assert.match(read('public/index.html'),/href="\/settlement-audit"/);assert.match(read('public/settlement-audit.html'),/ALL ORDERS AND PROMOTION DISABLED/);assert.match(read('public/settlement-audit.html'),/textContent/);});
