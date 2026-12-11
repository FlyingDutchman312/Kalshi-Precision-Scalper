'use strict';
// Prospective research only. Never enables execution or model promotion.
const {assets,feeCents}=require('./paper-accounting-v188');
const {policies}=require('./paper-strategies-v189');
const rules=Object.freeze({minSettled:100,minDays:14,minDistinctMarkets:100,maxCalibrationError:.10,minLowerExpectancy:0});
function evaluate(rows,{symbol,strategy,asOf,complete=false}){
 if(!assets.includes(symbol)||!['baseline',...Object.keys(policies)].includes(strategy)||!Number.isFinite(asOf)||!Array.isArray(rows))throw Error('Invalid report scope');
 const capPct=({conservative:5,moderate:10,volatile:20})[strategy]??null;
 let invalid=0,open=0,overdue=0,net=0,peak=10000,drawdown=0,drawdownPct=0,openCost=0,wins=0,brier=0,fees=0,gain=0,loss=0;const seen=new Set(),days=new Set(),closed=[],bins=Array.from({length:10},()=>({n:0,p:0,w:0}));
 for(const r of rows){
  const entered=Date.parse(r.entered_at),close=Date.parse(r.close_at);
  if(r.symbol!==symbol||r.strategy!==strategy||typeof r.ticker!=='string'||!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(r.ticker)||seen.has(r.ticker)||!Number.isFinite(entered)||!Number.isFinite(close)||entered>=close||entered>asOf||!['yes','no'].includes(r.side)||!Number.isFinite(r.probability)||r.probability<.8||r.probability>1||!Number.isSafeInteger(r.cost_cents)||r.cost_cents<1||!Number.isSafeInteger(r.contracts)||r.contracts<1||r.contracts>500||!Number.isInteger(r.price_cents)||r.price_cents<1||r.price_cents>99||!Number.isSafeInteger(r.fee_cents)||r.fee_cents!==feeCents(r.contracts,r.price_cents)||r.cost_cents!==r.contracts*r.price_cents+r.fee_cents){invalid++;continue;}
  seen.add(r.ticker);
  if(r.result==null){open++;openCost+=r.cost_cents;if(close+1800000<asOf)overdue++;continue;}
  const settled=Date.parse(r.settled_at),won=Number(r.side===r.result);
  if(!['yes','no'].includes(r.result)||!Number.isFinite(settled)||settled<close||settled>asOf||r.payout_cents!==won*r.contracts*100){invalid++;continue;}
  closed.push({r,settled,won,entered});
 }
 closed.sort((a,b)=>a.settled-b.settled||a.r.ticker.localeCompare(b.r.ticker));
 const daily=new Map();
 for(const {r,won,entered} of closed){
  const day=new Date(entered).toISOString().slice(0,10),pnl=r.payout_cents-r.cost_cents;
  days.add(day);daily.set(day,(daily.get(day)||0)+pnl);
  net+=pnl;fees+=r.fee_cents;wins+=won;brier+=(r.probability-won)**2;peak=Math.max(peak,10000+net);drawdown=Math.max(drawdown,peak-10000-net);drawdownPct=Math.max(drawdownPct,100*(peak-10000-net)/peak);
  gain+=Math.max(pnl,0);loss+=Math.max(-pnl,0);
  const bin=bins[Math.min(9,Math.floor(r.probability*10))];bin.n++;bin.p+=r.probability;bin.w+=won;
 }
 const n=closed.length,calibration=n?bins.reduce((s,b)=>s+Math.abs(b.p-b.w),0)/n:null;
 const d=[...daily.values()],mean=d.length?net/d.length:null;
 const variance=d.length>1?d.reduce((s,x)=>s+(x-mean)**2,0)/(d.length-1):null;
 // Approximate daily-cluster lower bound; not proof of independence or future profitability.
 const lower=variance===null?null:mean-2.2*Math.sqrt(variance/d.length);
 const blockers=[];
 if(!complete||invalid||overdue)blockers.push('INCOMPLETE_OR_INVALID_EVIDENCE');
 if(n<rules.minSettled||days.size<rules.minDays)blockers.push('INSUFFICIENT_SAMPLE');
 if(net<=0||lower===null||lower<=0)blockers.push('EXPECTANCY_GATE');
 if(capPct!==null&&Math.max(drawdownPct,100*(peak-10000-net+openCost)/peak)>capPct+1e-9)blockers.push('DRAWDOWN_GATE');
 if(calibration===null||calibration>rules.maxCalibrationError)blockers.push('CALIBRATION_GATE');
 return {symbol,strategy,n,open,overdue,invalid,days:days.size,netCents:net,feesCents:fees,returnPct:net/100,drawdownCents:drawdown,drawdownPct,drawdownLimitPct:capPct,realizedEquityCents:10000+net,openCostCents:openCost,cashCents:10000+net-openCost,targetAllocationCents:Math.max(0,Math.floor((10000+net)/10)),winRate:n?wins/n:null,brier:n?brier/n:null,calibrationError:calibration,profitFactor:loss?gain/loss:null,lowerDailyExpectancyCents:lower,qualified:blockers.length===0,blockers,recommendation:blockers.length===0?'QUALIFIED_FOR_REVIEW':!complete||invalid||overdue?'EVIDENCE_REVIEW':n<rules.minSettled||days.size<rules.minDays?'INSUFFICIENT_DATA':'NOT_QUALIFIED',researchOnly:true,ordersEnabled:false,promotionEnabled:false};
}
module.exports={rules,evaluate};
