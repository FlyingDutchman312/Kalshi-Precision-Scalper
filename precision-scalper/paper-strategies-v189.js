'use strict';
// Advisory research only. Independent experimental portfolios; never route orders.
const {policies,candidate}=require('./paper-risk-v192');
// Provisional research cutoffs: realized RMS log return over equal 10-second intervals.
function classify(samples,at){
 if(!Number.isFinite(at)||!Array.isArray(samples)||samples.length!==13)return 'unknown';
 const prices=samples.map(x=>x.price);
 if(prices.some(x=>!Number.isFinite(x)||x<=0)||samples.some((x,i)=>!Number.isFinite(x.at)||x.at>at||(i>0&&x.at-samples[i-1].at!==10000))||at-samples[12].at>12000)return 'unknown';
 const rms=Math.sqrt(prices.slice(1).reduce((s,p,i)=>s+Math.log(p/prices[i])**2,0)/12)*10000;
 return rms<2?'low':rms<5?'normal':rms<12?'high':'extreme';
}
module.exports={policies,classify,candidate};
