'use strict';
// Advisory research only. Independent experimental portfolios; never route orders.
const {entry}=require('./paper-accounting-v188');
const policies=Object.freeze(Object.fromEntries(Object.entries({
 conservative:{threshold:90,windowSeconds:120,drawdownCents:500,dailyLossCents:500,maxTradeCents:300,edgeCents:3,regime:'low'},
 moderate:{threshold:85,windowSeconds:180,drawdownCents:1000,dailyLossCents:1000,maxTradeCents:400,edgeCents:4,regime:'normal'},
 volatile:{threshold:80,windowSeconds:210,drawdownCents:2000,dailyLossCents:1500,maxTradeCents:500,edgeCents:5,regime:'high'}
}).map(([k,v])=>[k,Object.freeze(v)])));
// Provisional research cutoffs: realized RMS log return over equal 10-second intervals.
function classify(samples,at){
 if(!Number.isFinite(at)||!Array.isArray(samples)||samples.length!==13)return 'unknown';
 const prices=samples.map(x=>x.price);
 if(prices.some(x=>!Number.isFinite(x)||x<=0)||samples.some((x,i)=>!Number.isFinite(x.at)||x.at>at||(i>0&&x.at-samples[i-1].at!==10000))||at-samples[12].at>12000)return 'unknown';
 const rms=Math.sqrt(prices.slice(1).reduce((s,p,i)=>s+Math.log(p/prices[i])**2,0)/12)*10000;
 return rms<2?'low':rms<5?'normal':rms<12?'high':'extreme';
}
// Ledger input is advisory only until atomic database enforcement is installed.
// peakCents and equityCents are closed-trade equity; outstanding cost counts as full downside.
function candidate(strategy,row,regime,ledger){
 const p=policies[strategy];if(!p||regime!==p.regime||!ledger)return null;
 const {cashCents,peakCents,equityCents,openCostCents,dailyRealizedLossCents}=ledger;
 if(![cashCents,peakCents,equityCents,openCostCents,dailyRealizedLossCents].every(Number.isSafeInteger)||cashCents<0||peakCents<10000||equityCents>peakCents||openCostCents<0||dailyRealizedLossCents<0||cashCents!==equityCents-openCostCents)return null;
 const remaining=Math.min(p.maxTradeCents,p.dailyLossCents-dailyRealizedLossCents-openCostCents,p.drawdownCents-(peakCents-equityCents)-openCostCents);
 if(remaining<=0||Date.parse(row?.close_at)-Date.parse(row?.observed_at)>p.windowSeconds*1000)return null;
 const t=entry(row,{threshold:p.threshold,availableCents:cashCents,remainingRiskCents:remaining});
 if(!t||t.probability*100-t.costCents/t.contracts<p.edgeCents-1e-9)return null;
 return {...t,strategy,regime};
}
module.exports={policies,classify,candidate};
