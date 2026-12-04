'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createReportReader}=require('./report-reader-v184');
const now=Date.parse('2026-12-04T18:00:00Z'),close=now-900000,o=close-210000,ticker='KXBTC15M-TEST',iso=x=>new Date(x).toISOString();
const observation={ticker,symbol:'BTC',checkpoint:210,observed_at:iso(o),close_at:iso(close),quote_at:iso(o-1000),spot_at:iso(o-500),model:'test',source:'test',p_yes:.89,yes_bid:.75,yes_ask:.76,no_bid:.23,no_ask:.24,repeated_quote:false};
const evidence={ticker,close_at:iso(close),result:'yes',official_settlement_at:iso(close+1000),checked_at:iso(close+2000),source_url:'https://external-api.kalshi.com/trade-api/v2/markets/'+ticker};
const fee={series:'KXBTC15M',fee_type:'quadratic',fee_multiplier:1};
function fixture({rows=[observation],settlements=[evidence],fees=[{...fee,checked_at:iso(o-60000)},{...fee,checked_at:iso(o+60000)}]}={}){
 const calls=[];const db=async(q,method,body,table)=>{calls.push({q,method,table});assert.equal(method,'GET');assert.equal(body,null);if(table==='precision_scalper_research_v184c')return q.includes('symbol=eq.BTC&')?rows:[];if(table==='precision_scalper_fee_v184')return fees;if(table==='precision_scalper_evidence_v16')return settlements;throw Error('Unexpected table');};
 return {calls,reader:createReportReader({db,now:()=>now})};
}
test('report matches settlement and bracketing fees, read-only',async()=>{const {reader,calls}=fixture();assert.equal(await reader.refresh(),true);const s=reader.status();assert.equal(s.report.matchedEvidence,1);assert.ok(s.report.cells.length>0);assert.ok(s.report.cells.every(c=>c.qualified===false));assert.equal(s.ordersEnabled,false);assert.equal(s.promotionEnabled,false);assert.equal(calls.length,8);});
test('missing fee bracket yields no profitability cells',async()=>{const {reader}=fixture({fees:[{...fee,checked_at:iso(o-60000)}]});assert.equal(await reader.refresh(),true);assert.equal(reader.status().report.cells.length,0);assert.equal(reader.status().report.coverage.BTC.missingFee,1);});
test('conflicting fee snapshots exclude scenario',async()=>{const {reader}=fixture({fees:[{...fee,checked_at:iso(o-60000)},{...fee,fee_multiplier:2,checked_at:iso(o+60000)}]});assert.equal(await reader.refresh(),true);assert.equal(reader.status().report.cells.length,0);});
test('untrusted settlement source fails closed',async()=>{const {reader}=fixture({settlements:[{...evidence,source_url:'https://example.com/market'}]});assert.equal(await reader.refresh(),false);assert.equal(reader.status().report,null);assert.ok(reader.status().error);});
test('duplicate observation inventory fails closed',async()=>{const {reader}=fixture({rows:[observation,observation]});assert.equal(await reader.refresh(),false);assert.equal(reader.status().report,null);});
test('empty inventory makes no fee or settlement requests',async()=>{const {reader,calls}=fixture({rows:[]});assert.equal(await reader.refresh(),true);assert.equal(calls.length,6);assert.equal(reader.status().report.cells.length,0);});
