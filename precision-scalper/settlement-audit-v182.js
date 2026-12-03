'use strict';
// Pure offline analysis. No execution, order selection, database writes or network.
const ASSETS=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const finite=x=>typeof x==='number'&&Number.isFinite(x);
const prob=x=>finite(x)&&x>=0&&x<=1;
const time=x=>typeof x==='string'?Date.parse(x):NaN;
const fee=p=>Math.ceil(7*p*(1-p)-1e-9)/100;
function wilson(w,n){if(!n)return null;const z=1.96,p=w/n,d=1+z*z/n,c=(p+z*z/(2*n))/d,h=z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n))/d;return [Math.max(0,c-h),Math.min(1,c+h)];}
function audit(rows,evidence,lane,asOf){
 if(!['model','quote'].includes(lane)||!finite(asOf)||!Array.isArray(rows)||rows.length>100000||!(evidence instanceof Map))throw Error('Invalid bounded input');
 const valid=[],seen=new Map(),bad=new Set();
 for(const r of rows){
 const c=time(r.close_at),o=time(r.observed_at),q=time(r.quote_at),s=time(r.spot_at),e=evidence.get(r.ticker);
 if(!ASSETS.includes(r.symbol)||typeof r.ticker!=='string'||!r.ticker.startsWith('KX'+r.symbol+'15M-')||!(q<=o&&o-q<=12000&&o<c&&c<=asOf)||!e||time(e.close_at)!==c||!['yes','no'].includes(e.result)||!(c<=time(e.official_settlement_at)&&time(e.official_settlement_at)<=time(e.checked_at)&&time(e.checked_at)<=asOf))continue;
 if(lane==='model'&&(!(s<=o&&o-s<=12000)||!prob(r.p_yes)||!r.model||!r.source))continue;
 if(![r.yes_ask,r.no_ask,r.yes_bid,r.no_bid].every(prob)||r.yes_bid>r.yes_ask||r.no_bid>r.no_ask)continue;
 if(![15,30,45,60,75,90,105,120,135,150,165,180,195,210,225,240,255,270,285,300,420,600,720].includes(r.checkpoint))continue;
 if(seen.has(r.ticker)&&seen.get(r.ticker)!==c)bad.add(r.ticker);seen.set(r.ticker,c);
 const side=lane==='model'?(r.p_yes>=.5?'yes':'no'):(r.yes_ask>=r.no_ask?'yes':'no');
 const ask=r[side+'_ask'],fill=ask+.01;if(!(ask>0&&fill<1))continue;
 const p=lane==='model'?(side==='yes'?r.p_yes:1-r.p_yes):null;
 valid.push({r,c,o,side,ask,p,win:Number(side===e.result),net:Number(side===e.result)-fill-fee(fill)});
 }
 const cells=new Map(),coverage={};
 for(const asset of ASSETS){
 const a=valid.filter(x=>x.r.symbol===asset&&!bad.has(x.r.ticker)).sort((x,y)=>x.c-y.c||x.r.ticker.localeCompare(y.r.ticker)||x.o-y.o);
 const markets=[...new Set(a.map(x=>x.r.ticker))],boundary=Math.floor(markets.length*.7);
 // Do not split simultaneous closes across development and holdout.
 const cut=boundary<markets.length?seen.get(markets[boundary]):Infinity;
 coverage[asset]={unique:markets.length,development:markets.filter(t=>seen.get(t)<cut).length,holdout:markets.filter(t=>seen.get(t)>=cut).length};
 for(const x of a){
 const split=x.c<cut?'development':'holdout';
 const timing=x.r.checkpoint<=60?'15-60':x.r.checkpoint<=180?'75-180':x.r.checkpoint<=300?'195-300':'420-720';
 const band=v=>v<.8?'<80':v<.9?'80-89':v<.95?'90-94':'95-100';
 const key=JSON.stringify([lane,asset,split,timing,band(x.ask),x.p===null?'not-model':band(x.p),lane==='model'?x.r.model:'quote-only',lane==='model'?x.r.source:'quote-only']);
 if(!cells.has(key))cells.set(key,new Map());const m=cells.get(key);if(!m.has(x.r.ticker))m.set(x.r.ticker,x);
 }
 }
 return {researchOnly:true,ordersEnabled:false,promotionEnabled:false,coverage,cells:[...cells].map(([key,m])=>{const a=[...m.values()],n=a.length,w=a.reduce((s,x)=>s+x.win,0);return {key:JSON.parse(key),uniqueMarkets:n,wins:w,winInterval:wilson(w,n),meanNet:a.reduce((s,x)=>s+x.net,0)/n,sampleSufficient:n>=100,qualified:false};})};
}
module.exports={audit,fee,wilson};
