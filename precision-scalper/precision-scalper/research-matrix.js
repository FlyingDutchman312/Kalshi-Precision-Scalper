'use strict';
const {checkpoints,TABLE}=require('./research-v17');
const {symbols}=require('./core');
const {summarize}=require('./expanded-recovery');
const priceEdges=[0,.5,.6,.7,.8,.85,.9,.95,1],probEdges=[0,.5,.6,.7,.8,.85,.9,.95,.98,1];
const bin=(v,edges)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1?Math.min(edges.length-2,edges.findIndex((x,i)=>i>0&&(v<x||v===1&&x===1))-1):-1;
function build(rows,evidence,now){
 const groups=new Map();
 for(const s of symbols){
 const subset=rows.filter(r=>r.symbol===s),{closed}=summarize(subset,s,now);
 for(const r of subset){
 const g=closed.get(r.ticker),e=evidence.get(r.ticker);
 if(!g||!e||e.close!==g.close||!['yes','no'].includes(e.result)||typeof r.model!=='string'||!r.model||typeof r.source!=='string'||!r.source||bin(r.p_yes,probEdges)<0)continue;
 for(const side of ['yes','no']){
 const ask=r[side+'_ask'],bid=r[side+'_bid'],p=side==='yes'?r.p_yes:1-r.p_yes,pi=bin(ask,priceEdges),qi=bin(p,probEdges);
 if(pi<0||qi<0||bin(bid,priceEdges)<0||bid>ask||ask<=0||ask>=1)continue;
 const key=JSON.stringify([s,r.checkpoint,r.model,r.source,side,pi,qi]);
 let a=groups.get(key);if(!a){a={symbol:s,checkpoint:r.checkpoint,model:r.model,source:r.source,side,priceBin:pi,probBin:qi,n:0,wins:0,sumP:0,brier:0,net:0,edge:0,priced:0};groups.set(key,a);}
 const win=Number(side===e.result);a.n++;a.wins+=win;a.sumP+=p;a.brier+=(p-win)**2;
 // One hypothetical contract, one cent adverse price adjustment, standard illustrative fee.
 const fill=ask+.01;if(fill<1){const fee=Math.ceil(7*fill*(1-fill)-1e-9)/100;a.net+=win-fill-fee;a.edge+=p-fill-fee;a.priced++;}
 }
 }
 }
 return [...groups.values()].map(a=>({...a,winRate:a.wins/a.n,meanP:a.sumP/a.n,calibrationError:a.wins/a.n-a.sumP/a.n,brier:a.brier/a.n,netPerContract:a.priced?a.net/a.priced:null,meanEdge:a.priced?a.edge/a.priced:null,screen:a.n<100?'Small sample':'Descriptive only'}));
}
function createMatrix({db,durable,now=Date.now}){
 let busy=false,state={at:null,error:null,cells:[],coverage:{},priceEdges,probEdges};
 async function refresh(){if(busy)return;busy=true;const t=now();try{
 const lanes=[],expected=new Map(),coverage={};for(const table of [TABLE,'precision_scalper_quote_v175']){const rows=[];for(const s of (table===TABLE?symbols:['BNB','DOGE'])){const a=await db('?select=ticker,symbol,checkpoint,close_at,observed_at,model,source,p_yes,yes_bid,yes_ask,no_bid,no_ask&symbol=eq.'+s+'&close_at=lt.'+encodeURIComponent(new Date(t-120000).toISOString())+'&order=close_at.desc,ticker.asc,checkpoint.asc&limit=500','GET',null,table);if(!Array.isArray(a)||a.length>500)throw Error('Invalid matrix inventory');rows.push(...a);const v=summarize(a,s,t);for(const [ticker,g] of v.closed){if(expected.has(ticker)&&expected.get(ticker)!==g.close)throw Error('Cross-lane close conflict');expected.set(ticker,g.close);}coverage[table+':'+s]={rows:a.length,capped:a.length===500,invalid:v.invalid,conflicts:v.conflicts};}lanes.push(rows);}
 const evidence=await durable.restore(expected,t);state={at:new Date(t).toISOString(),error:null,cells:lanes.flatMap(rows=>build(rows,evidence,t)),coverage,priceEdges,probEdges};
 }catch(e){state={...state,error:'Matrix refresh unavailable; previous snapshot retained'};}finally{busy=false;}}
 return {refresh,status:()=>({...state,busy})};
}
module.exports={bin,build,createMatrix,priceEdges,probEdges};
