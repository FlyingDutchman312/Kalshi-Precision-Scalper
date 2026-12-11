'use strict';
// Pure simulation accounting only. No network, order, or broker interfaces.
const assets=Object.freeze(['BTC','ETH','SOL','XRP','BNB','DOGE']);
const policy=Object.freeze({startingCents:10000,maxTradeCents:500,dailyLossCents:1500,threshold:80,slippageCents:1,feeBps:700});
function feeCents(n,p,bps=700){
 if(!Number.isSafeInteger(n)||n<1||n>500||!Number.isInteger(p)||p<1||p>99||!Number.isInteger(bps)||bps<0||bps>10000)throw Error('Invalid fee inputs');
 return Math.ceil(bps*n*p*(100-p)/1000000);
}
function entry(row,{threshold=80,slippageCents=1,availableCents=10000,remainingRiskCents=1500}={}){
 if(!Number.isInteger(threshold)||threshold<80||threshold>99||!Number.isInteger(slippageCents)||slippageCents<0||slippageCents>3||![availableCents,remainingRiskCents].every(Number.isSafeInteger))throw Error('Invalid paper policy');
 if(!assets.includes(row?.symbol)||typeof row.ticker!=='string'||!new RegExp('^KX'+row.symbol+'15M-[A-Z0-9-]+$').test(row.ticker)||!row.model||!row.source)return null;
 const t=Date.parse(row.observed_at),c=Date.parse(row.close_at),q=Date.parse(row.quote_at),s=Date.parse(row.spot_at);
 if(![t,c,q,s].every(Number.isFinite)||c<=t||c-t>210000||q>t||s>t||t-q>12000||t-s>12000)return null;
 if(!Number.isFinite(row.p_yes)||row.p_yes<0||row.p_yes>1)return null;
 const side=row.p_yes>=.5?'yes':'no',prob=side==='yes'?row.p_yes:1-row.p_yes;
 if(prob+1e-12<threshold/100)return null;
 const book=[row.yes_bid,row.yes_ask,row.no_bid,row.no_ask];
 if(!book.every(x=>Number.isFinite(x)&&x>=0&&x<=1)||book[0]>book[1]||book[2]>book[3])return null;
 const ask=row[side+'_ask'];
 const price=Math.ceil(ask*100-1e-9)+slippageCents;
 if(ask<=0||price<1||price>=100)return null;
 const budget=Math.min(policy.maxTradeCents,availableCents,remainingRiskCents);
 let n=Math.floor(budget/price);while(n>0&&n*price+feeCents(n,price)>budget)n--;
 if(n<1)return null;
 const fee=feeCents(n,price),cost=n*price+fee;
 if(prob*n*100<=cost)return null;
 return {symbol:row.symbol,ticker:row.ticker,model:row.model,source:row.source,threshold,slippageCents,side,probability:prob,observedAt:row.observed_at,closeAt:row.close_at,priceCents:price,contracts:n,feeCents:fee,costCents:cost};
}
function settle(trade,evidence,asOf){
 const {validStored}=require('./durable-settlement');
 if(!Number.isFinite(asOf)||!validStored(evidence,trade.ticker,Date.parse(trade.closeAt),asOf))throw Error('Invalid official evidence');
 return {...trade,result:evidence.result,payoutCents:evidence.result===trade.side?trade.contracts*100:0,pnlCents:(evidence.result===trade.side?trade.contracts*100:0)-trade.costCents,settledAt:evidence.official_settlement_at};
}
module.exports={assets,policy,feeCents,entry,settle};
