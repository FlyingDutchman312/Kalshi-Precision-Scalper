'use strict';
// Mirrors the existing database risk contract. No broker or network interfaces.
const {assets,feeCents}=require('./paper-accounting-v188');
const policies=Object.freeze(Object.fromEntries(Object.entries({
 conservative:{threshold:90,windowSeconds:120,allocationPct:10,dailyLossPct:5,drawdownPct:5,edgeCents:3,regime:'low'},
 moderate:{threshold:85,windowSeconds:180,allocationPct:10,dailyLossPct:10,drawdownPct:10,edgeCents:4,regime:'normal'},
 volatile:{threshold:80,windowSeconds:210,allocationPct:10,dailyLossPct:15,drawdownPct:20,edgeCents:5,regime:'high'}
}).map(([k,v])=>[k,Object.freeze(v)])));
const contract=Object.freeze({version:'v192',startingCents:10000,feeBps:700,slippageCents:1,maxContracts:500,dayTimezone:'America/New_York',isolation:'read committed',policies});
function budget(strategy,ledger){
 const p=policies[strategy];if(!p||!ledger)return null;
 const {cashCents,peakCents,equityCents,openCostCents,dailyRealizedLossCents,dayOpeningEquityCents}=ledger;
 if(![cashCents,peakCents,equityCents,openCostCents,dailyRealizedLossCents,dayOpeningEquityCents].every(x=>Number.isSafeInteger(x)&&Math.abs(x)<=1e12)||cashCents<0||peakCents<10000||equityCents<0||equityCents>peakCents||openCostCents<0||dailyRealizedLossCents<0||cashCents!==equityCents-openCostCents)return null;
 return Math.max(0,Math.min(Math.floor(equityCents*p.allocationPct/100),cashCents,Math.floor(Math.max(0,dayOpeningEquityCents)*p.dailyLossPct/100)-dailyRealizedLossCents-openCostCents,Math.floor(peakCents*p.drawdownPct/100)-(peakCents-equityCents)-openCostCents));
}
function quoteCandidate(strategy,row,regime){
 const p=policies[strategy];if(!p||regime!==p.regime||!assets.includes(row?.symbol)||typeof row.ticker!=='string'||!new RegExp('^KX'+row.symbol+'15M-[A-Z0-9-]+$').test(row.ticker)||!row.model||!row.source)return null;
 const t=Date.parse(row.observed_at),c=Date.parse(row.close_at),q=Date.parse(row.quote_at),s=Date.parse(row.spot_at);
 if(![t,c,q,s].every(Number.isFinite)||c<=t||c-t>p.windowSeconds*1000||q>t||s>t||t-q>12000||t-s>12000||!Number.isFinite(row.p_yes)||row.p_yes<0||row.p_yes>1)return null;
 const side=row.p_yes>=.5?'yes':'no',probability=side==='yes'?row.p_yes:1-row.p_yes;
 const book=[row.yes_bid,row.yes_ask,row.no_bid,row.no_ask];if(probability+1e-12<p.threshold/100||!book.every(x=>Number.isFinite(x)&&x>=0&&x<=1)||book[0]>book[1]||book[2]>book[3])return null;
 const ask=row[side+'_ask'],priceCents=Math.ceil(ask*100-1e-9)+contract.slippageCents;
 if(ask<=0||priceCents<1||priceCents>=100||probability*100-priceCents<p.edgeCents-1e-9)return null;
 return {symbol:row.symbol,ticker:row.ticker,model:row.model,source:row.source,threshold:p.threshold,slippageCents:1,side,probability,observedAt:row.observed_at,closeAt:row.close_at,priceCents,strategy,regime};
}
function candidate(strategy,row,regime,ledger){
 const q=quoteCandidate(strategy,row,regime),cap=budget(strategy,ledger);if(!q||cap===null||cap<=0)return null;
 let n=Math.min(contract.maxContracts,Math.floor(cap/q.priceCents));while(n>0&&n*q.priceCents+feeCents(n,q.priceCents)>cap)n--;
 if(!n)return null;const fee=feeCents(n,q.priceCents),cost=n*q.priceCents+fee;
 if(q.probability*100*n-cost<policies[strategy].edgeCents*n-1e-9)return null;
 return {...q,contracts:n,feeCents:fee,costCents:cost};
}
function matchesContract(x){if(!x||typeof x!=='object')return false;const canon=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;return JSON.stringify(canon(x))===JSON.stringify(canon(contract));}
module.exports={policies,contract,budget,quoteCandidate,candidate,matchesContract};
