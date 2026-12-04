'use strict';
// Offline scenario research: no orders, writes, promotion, or implicit fee assumptions.
const {takerScenario}=require('./fee-research-v184');
const {checkpoint,checkpoints}=require('./research-v184c');
const {wilson}=require('./settlement-audit-v182');
const assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const thresholds=Object.freeze(Array.from({length:20},(_,i)=>(80+i)/100));
const edges=Object.freeze([.01,.02,.03,.04,.05]);
function compare(rows,evidence,feeAt,asOf,precision='non_direct'){
 if(!Array.isArray(rows)||rows.length>100000||!(evidence instanceof Map)||typeof feeAt!=='function'||!Number.isFinite(asOf)||!['direct','non_direct'].includes(precision))throw Error('Invalid research inputs');
 const cells=[],coverage={};
 // Preserve pooled baseline and explicitly distinguish observed quote reuse; unknown lineage is separate.
 const quoteCohorts=['all','non_repeated','repeated','unknown'];
 // Register the full search family, including empty cells; do not infer independence.
 const identities=new Set(rows.filter(r=>assets.includes(r.symbol)&&typeof r.model==='string'&&typeof r.source==='string').map(r=>JSON.stringify([r.symbol,r.model,r.source])));
 const familySize=Math.max(1,identities.size*thresholds.length*edges.length*(checkpoints.length+1)*3*quoteCohorts.length);
 const alphaPerComparison=.05/familySize;
 for(const symbol of assets){
 const byMarket=new Map(),keys=new Set();let invalid=0,missingFee=0,duplicate=0;
 for(const r of rows){
 if(r.symbol!==symbol)continue;
 const o=Date.parse(r.observed_at),c=Date.parse(r.close_at),q=Date.parse(r.quote_at),s=Date.parse(r.spot_at),e=evidence.get(r.ticker);
 if(typeof r.ticker!=='string'||!r.ticker.startsWith('KX'+symbol+'15M-')||!r.model||!r.source||!Number.isFinite(r.p_yes)||r.p_yes<0||r.p_yes>1||!(q<=o&&o-q<=12000&&s<=o&&o-s<=12000&&o<c&&c<=asOf)||checkpoint((c-o)/1000)!==r.checkpoint||!checkpoints.includes(r.checkpoint)||!e||Date.parse(e.close_at)!==c||!['yes','no'].includes(e.result)||!(c<=Date.parse(e.official_settlement_at)&&Date.parse(e.official_settlement_at)<=Date.parse(e.checked_at)&&Date.parse(e.checked_at)<=asOf)||![r.yes_bid,r.yes_ask,r.no_bid,r.no_ask].every(x=>Number.isFinite(x)&&x>=0&&x<=1)||r.yes_bid>r.yes_ask||r.no_bid>r.no_ask){invalid++;continue;}
 const key=r.ticker+':'+r.checkpoint;if(keys.has(key)){duplicate++;continue;}keys.add(key);
 if(!byMarket.has(r.ticker))byMarket.set(r.ticker,{close:c,rows:[]});
 const m=byMarket.get(r.ticker);if(m.close!==c)throw Error('Conflicting market close');
 const fee=feeAt(symbol,r.ticker,o);if(!fee||fee.series!=='KX'+symbol+'15M'){missingFee++;continue;}
 const side=r.p_yes>=.5?'yes':'no',p=Math.max(r.p_yes,1-r.p_yes),ask=r[side+'_ask'],win=Number(e.result===side);
 const fills=[0,.01,.02].map(x=>takerScenario(Math.round((ask+x)*10000)/10000,1,fee,precision));
 if(fills.some(x=>!x)){invalid++;continue;}
 m.rows.push({o,model:r.model,source:r.source,cp:r.checkpoint,p,edge:p-fills[2].total,win,net:fills.map(x=>win-x.total),repeatedQuote:r.repeated_quote===true,quoteCohort:r.repeated_quote===true?'repeated':r.repeated_quote===false?'non_repeated':'unknown'});
 }
 const markets=Array.from(byMarket,([ticker,market])=>({ticker,market})).sort((a,b)=>a.market.close-b.market.close||a.ticker.localeCompare(b.ticker));
 const cut=markets[Math.floor(markets.length*.7)]?.market.close??Infinity;
 if(markets.length&&!Number.isFinite(cut))throw Error('Invalid chronological boundary');
 const accum=new Map();
 for(const {market:m} of markets){
 const split=m.close<cut?'development':'holdout';
 const selected=new Set();
 for(const x of m.rows.sort((a,b)=>a.o-b.o||b.cp-a.cp)){
 for(const threshold of thresholds){if(x.p+1e-10<threshold)break;
 for(const edge of edges){if(x.edge+1e-10<edge)break;
 for(const cp of [0,x.cp])for(const quoteCohort of ['all',x.quoteCohort]){
 const k=JSON.stringify([split,x.model,x.source,quoteCohort,threshold,edge,cp]);if(selected.has(k))continue;selected.add(k);
 if(!accum.has(k))accum.set(k,{split,model:x.model,source:x.source,quoteCohort,threshold,edge,cp,n:0,w:0,net:[0,0,0],days:new Set(),repeated:0});
 const a=accum.get(k);a.n++;a.w+=x.win;a.days.add(new Date(m.close).toISOString().slice(0,10));a.repeated+=Number(x.repeatedQuote);x.net.forEach((v,i)=>a.net[i]+=v);
 }
 }}
 }
 }
 coverage[symbol]={uniqueMarkets:markets.length,development:markets.filter(x=>x.market.close<cut).length,holdout:markets.filter(x=>x.market.close>=cut).length,missingFee,invalid,duplicate};
 for(const a of accum.values())cells.push({symbol,model:a.model,source:a.source,quoteCohort:a.quoteCohort,split:a.split,threshold:a.threshold,minimumStressedEdge:a.edge,checkpoint:a.cp||null,uniqueMarkets:a.n,wins:a.w,winInterval:wilson(a.w,a.n),observationDays:a.days.size,meanNet:a.net.map(x=>x/a.n),repeatedQuoteEntries:a.repeated,sampleSufficient:a.n>=100&&a.days.size>=14,multiplicity:{method:'bonferroni_budget',familySize,alphaPerComparison,adjustedInferenceAvailable:false},qualified:false});
 }
 return {researchOnly:true,ordersEnabled:false,promotionEnabled:false,scenarioOnly:true,multiplicity:{familySize,alphaPerComparison,adjustedInferenceAvailable:false,forwardValidationRequired:true},precision,slippage:[0,.01,.02],coverage,cells};
}
module.exports={compare,thresholds,edges};
