'use strict';
// Indicative REST liquidity evidence only. Never executes, reserves or persists a trade.
const {assets,feeCents}=require('./paper-accounting-v188');
const {policies}=require('./paper-risk-v192');
const settings=Object.freeze({maxReceiptAgeMs:12000,maxRequestMs:5000,minDelayMs:1000,maxDelayMs:12000,depthHaircutPct:50,slippageCents:[1,2],maxContracts:500});
const flags=Object.freeze({researchOnly:true,ordersEnabled:false,automatedEntriesEnabled:false,promotionEnabled:false,executableLiquidityVerified:false});
const amount=x=>typeof x==='string'&&/^\d{1,9}(?:\.\d{1,2})?$/.test(x)?Number(x):null;
const dollars=x=>typeof x==='string'&&/^(?:0|1)(?:\.\d{1,4})?$/.test(x)&&Number(x)<=1?Math.round(Number(x)*10000):null;
function snapshot(symbol,m,receivedAt,requestStartedAt){
 if(!assets.includes(symbol)||m?.market_type!=='binary'||!['open','active'].includes(m.status)||typeof m.ticker!=='string'||!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(m.ticker)||![receivedAt,requestStartedAt].every(Number.isSafeInteger)||requestStartedAt>receivedAt||receivedAt-requestStartedAt>settings.maxRequestMs||!(Date.parse(m.open_time)<=requestStartedAt&&Date.parse(m.close_time)>receivedAt))return null;
 const yb=dollars(m.yes_bid_dollars),ya=dollars(m.yes_ask_dollars),nb=dollars(m.no_bid_dollars),na=dollars(m.no_ask_dollars);
 if([yb,ya,nb,na].some(x=>x===null)||yb>ya||nb>na||yb+na!==10000||ya+nb!==10000)return null;
 const ySize=amount(m.yes_ask_size_fp),nSize=amount(m.yes_bid_size_fp);
 // YES bid is the complementary NO ask in a binary book; require matching quoted prices.
 // Do not treat market volume, open interest or dollar liquidity as available contracts.
 return {symbol,ticker:m.ticker,closeAt:Date.parse(m.close_time),receivedAt,requestStartedAt,source:'kalshi_rest_market_list',quoteEventAt:null,yes:{bid:yb,ask:ya,size:ySize,sizeSource:'yes_ask_size_fp'},no:{bid:nb,ask:na,size:nSize,sizeSource:'yes_bid_size_fp_complement'}};
}
function modelFill(candidate,first,next,budgetCents){
 const reject=reason=>({reason,...flags});
 const p=policies[candidate?.strategy],side=candidate?.side,t=Date.parse(candidate?.observedAt);
 if(!p||!['yes','no'].includes(side)||!Number.isFinite(t)||!Number.isFinite(candidate.probability)||candidate.probability<p.threshold/100||candidate.probability>1||!Number.isSafeInteger(budgetCents)||budgetCents<=0||budgetCents>1000)return reject('INVALID_CANDIDATE');
 if(!first||!next||first.symbol!==candidate.symbol||next.symbol!==candidate.symbol||first.ticker!==candidate.ticker||next.ticker!==candidate.ticker||first.closeAt!==next.closeAt||Date.parse(candidate.closeAt)!==first.closeAt)return reject('MISSING_OR_MISMATCHED_SNAPSHOT');
 if(t<first.receivedAt||t-first.receivedAt>settings.maxReceiptAgeMs||first.closeAt-t>p.windowSeconds*1000||next.requestStartedAt<=t||next.receivedAt-t<settings.minDelayMs||next.receivedAt-t>settings.maxDelayMs||next.receivedAt>=first.closeAt)return reject('STALE_OR_UNCONFIRMED_SNAPSHOT');
 const a=first[side],b=next[side];
 if(Date.parse(candidate.quoteAt)!==first.receivedAt||!Number.isFinite(Date.parse(candidate.spotAt))||Date.parse(candidate.spotAt)>t||t-Date.parse(candidate.spotAt)>settings.maxReceiptAgeMs||!a||candidate.priceCents!==Math.ceil(a.ask/100)+1)return reject('SIGNAL_SNAPSHOT_MISMATCH');
 if(!b||![a.size,b.size].every(x=>Number.isFinite(x)&&x>=0))return reject('MISSING_DISPLAYED_SIZE');
 if(![a.ask,b.ask].every(Number.isSafeInteger))return reject('INVALID_ASK');
 if(a.ask<=0||b.ask<=0||a.ask>=10000||b.ask>=10000)return reject('INVALID_ASK');
 const depth=Math.min(settings.maxContracts,Math.floor(Math.min(a.size,b.size)*settings.depthHaircutPct/100));
 if(depth<1)return reject('INSUFFICIENT_DISPLAYED_SIZE');
 const base=Math.ceil(Math.max(a.ask,b.ask)/100),worst=base+2;
 if(worst>=100)return reject('PRICE_LIMIT');
 // Compare the same whole-contract quantity across both adverse-price scenarios.
 let n=Math.min(depth,Math.floor(budgetCents/worst));
 while(n>0&&n*worst+feeCents(n,worst)>budgetCents)n--;
 if(!n)return reject('BUDGET_OR_LIQUIDITY');
 const scenarios=settings.slippageCents.map(slippageCents=>{const priceCents=base+slippageCents,fee=feeCents(n,priceCents),cost=n*priceCents+fee;return {slippageCents,priceCents,contracts:n,feeCents:fee,costCents:cost,expectedNetCents:candidate.probability*100*n-cost,edgeCents:(candidate.probability*100*n-cost)/n,winNetCents:100*n-cost,lossNetCents:-cost};});
 if(scenarios.some(x=>x.edgeCents<p.edgeCents-1e-9))return reject('FEE_ADJUSTED_EDGE');
 return {reason:'INDICATIVE_FILL_SCENARIO',...flags,side,depthContracts:depth,delayMs:next.receivedAt-t,scenarios,provenance:'two REST receipts; exchange quote age, queue position and execution unknown',budgetBasis:'initial portfolio reference, not current ledger'};
}
function createExecutionQuality({enabled=false,now=Date.now,onFinalized=null}={}){
 const latest=new Map(),pending=new Map(),seen=new Map();
 const byAsset=Object.fromEntries(assets.map(s=>[s,{counts:{},last:null}]));
 function note(s,reason,result=null){const a=byAsset[s];if(!a)return;a.counts[reason]=(a.counts[reason]||0)+1;if(result)a.last={at:new Date(now()).toISOString(),...result};}
 function finish(v,next,terminal,t){if(!onFinalized)return;try{onFinalized({c:v.c,first:v.first,next,terminal,finalizedAt:t});}catch{note(v.c.symbol,'EVIDENCE_STAGE_FAILED');}}
 function expire(t){for(const [k,v] of pending)if(t-v.at>settings.maxDelayMs){note(v.c.symbol,'CONFIRMATION_TIMEOUT');finish(v,null,'CONFIRMATION_TIMEOUT',t);pending.delete(k);}for(const [k,v] of seen)if(v<=t)seen.delete(k);}
 function ingest(symbol,raw,receivedAt,requestStartedAt){if(!enabled||!assets.includes(symbol))return;expire(receivedAt);const q=snapshot(symbol,raw,receivedAt,requestStartedAt);if(!q){latest.delete(symbol);note(symbol,'INVALID_REST_SNAPSHOT');return;}latest.set(symbol,q);note(symbol,'REST_SNAPSHOT');if(q.yes.size===null||q.no.size===null)note(symbol,'SIZE_FIELD_MISSING');for(const [k,v] of pending){if(v.c.symbol!==symbol)continue;if(q.requestStartedAt<=v.at||q.receivedAt-v.at<settings.minDelayMs)continue;const result=modelFill(v.c,v.first,q,v.budgetCents);note(symbol,result.reason,result);finish(v,q,null,receivedAt);pending.delete(k);}}
 function invalidate(symbol){if(!enabled||!assets.includes(symbol))return;latest.delete(symbol);for(const [k,v] of pending)if(v.c.symbol===symbol){note(symbol,'UPSTREAM_SNAPSHOT_INVALIDATED');finish(v,null,'UPSTREAM_SNAPSHOT_INVALIDATED',now());pending.delete(k);}}
 function candidate(c){if(!enabled||!assets.includes(c?.symbol)||!policies[c.strategy])return;const t=now();expire(t);const first=latest.get(c.symbol),at=Date.parse(c.observedAt);if(!first||first.ticker!==c.ticker||Date.parse(c.quoteAt)!==first.receivedAt||!Number.isFinite(at)||at!==t&&Math.abs(t-at)>1000||at<first.receivedAt||at-first.receivedAt>settings.maxReceiptAgeMs){note(c.symbol,'NO_FRESH_SIZE_SNAPSHOT');const k=c.symbol+':'+c.strategy+':'+c.ticker;if(!seen.has(k)&&Number.isFinite(Date.parse(c.closeAt))&&Date.parse(c.closeAt)>t){seen.set(k,Date.parse(c.closeAt));if(seen.size>36)seen.delete(seen.keys().next().value);finish({c,first:null},null,'NO_FRESH_SIZE_SNAPSHOT',t);}return;}const k=c.symbol+':'+c.strategy;if(seen.has(k+':'+c.ticker)||pending.has(k))return;seen.set(k+':'+c.ticker,first.closeAt);if(seen.size>36){seen.delete(seen.keys().next().value);}const budgetCents=Math.min(1000,policies[c.strategy].dailyLossPct*100,policies[c.strategy].drawdownPct*100);pending.set(k,{c,first,at,budgetCents});note(c.symbol,'AWAITING_LATER_REST_SNAPSHOT');}
 return {ingest,candidate,invalidate,status:()=>{if(enabled)expire(now());return {enabled,...flags,settings,pending:pending.size,byAsset:structuredClone(byAsset),storage:'process lifetime only; no trade or ledger writes'};}};
}
module.exports={settings,snapshot,modelFill,createExecutionQuality};
