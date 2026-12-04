'use strict';
// Research only. Never emits orders or changes existing strategies.
const {fee,wilson}=require('./settlement-audit-v182');
const {checkpoint}=require('./research-v17');
const thresholds=Object.freeze(Array.from({length:20},(_,i)=>(80+i)/100));
const assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
function economics(p,ask,slippage){
 if(![p,ask,slippage].every(Number.isFinite)||p<0||p>1||ask<=0||slippage<0||ask+slippage>=1)return null;
 const fill=ask+slippage,f=fee(fill);
 return {fill,fee:f,expectedNet:p-fill-f};
}
function compare(rows,evidence,asOf){
 if(!Array.isArray(rows)||rows.length>100000||!(evidence instanceof Map)||!Number.isFinite(asOf))throw Error('Invalid bounded input');
 const cells=[],coverage={};
 for(const symbol of assets){
 const valid=rows.filter(r=>{const o=Date.parse(r.observed_at),c=Date.parse(r.close_at),q=Date.parse(r.quote_at),s=Date.parse(r.spot_at),e=evidence.get(r.ticker);
 return r.symbol===symbol&&typeof r.ticker==='string'&&r.ticker.startsWith('KX'+symbol+'15M-')&&r.model&&r.source&&Number.isFinite(r.p_yes)&&r.p_yes>=0&&r.p_yes<=1&&q<=o&&o-q<=12000&&s<=o&&o-s<=12000&&o<c&&c<=asOf&&checkpoint((c-o)/1000)===r.checkpoint&&r.checkpoint<=180&&e&&Date.parse(e.close_at)===c&&['yes','no'].includes(e.result)&&c<=Date.parse(e.official_settlement_at)&&Date.parse(e.official_settlement_at)<=Date.parse(e.checked_at)&&Date.parse(e.checked_at)<=asOf&&[r.yes_bid,r.no_bid,r.yes_ask,r.no_ask].every(x=>Number.isFinite(x)&&x>=0&&x<=1)&&r.yes_bid<=r.yes_ask&&r.no_bid<=r.no_ask;
 }).sort((a,b)=>Date.parse(a.close_at)-Date.parse(b.close_at)||Date.parse(a.observed_at)-Date.parse(b.observed_at)||a.ticker.localeCompare(b.ticker));
 const markets=[...new Map(valid.map(r=>[r.ticker,Date.parse(r.close_at)])).entries()].sort((a,b)=>a[1]-b[1]||a[0].localeCompare(b[0]));
 const cut=markets[Math.floor(markets.length*.7)]?.[1]??Infinity;
 coverage[symbol]={uniqueMarkets:markets.length,development:markets.filter(x=>x[1]<cut).length,holdout:markets.filter(x=>x[1]>=cut).length};
 for(const split of ['development','holdout'])for(const threshold of thresholds)for(const cp of [0,180,165,150,135,120,105,90,75,60,45,30,15]){
 const selected=new Map();
 for(const r of valid){if((Date.parse(r.close_at)<cut?'development':'holdout')!==split||cp&&r.checkpoint!==cp||selected.has(r.ticker))continue;
 const side=r.p_yes>=.5?'yes':'no',p=Math.max(r.p_yes,1-r.p_yes),ask=r[side+'_ask'];if(p<threshold)continue;
 const a=economics(p,ask,.01),b=economics(p,ask,.02);if(!a||!b||b.expectedNet<.03)continue;
 const win=Number(evidence.get(r.ticker).result===side);selected.set(r.ticker,{win,n1:win-a.fill-a.fee,n2:win-b.fill-b.fee});
 }
 const values=[...selected.values()],n=values.length,w=values.reduce((s,x)=>s+x.win,0);
 cells.push({symbol,split,threshold,checkpoint:cp||null,uniqueMarkets:n,wins:w,winInterval:wilson(w,n),meanNet1:n?values.reduce((s,x)=>s+x.n1,0)/n:null,meanNet2:n?values.reduce((s,x)=>s+x.n2,0)/n:null,sampleSufficient:n>=100,qualified:false});
 }
 }
 return {researchOnly:true,ordersEnabled:false,promotionEnabled:false,coverage,cells};
}
module.exports={economics,compare,thresholds};
