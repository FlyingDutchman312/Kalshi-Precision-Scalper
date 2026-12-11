'use strict';
// Read-only paper readiness. Never constructs orders or authorizes execution.
const {assets,feeCents}=require('./paper-accounting-v188');
const {policies,matchesContract}=require('./paper-risk-v192');
const {evaluate}=require('./paper-qualification-v189');
const {validStored}=require('./durable-settlement');
const MAX=10000,strategies=Object.keys(policies);
const identity=(r)=>r.symbol+':'+r.strategy;
const key=r=>identity(r)+':'+r.ticker;
const validIdentity=r=>r&&assets.includes(r.symbol)&&strategies.includes(r.strategy);
const prob=x=>typeof x==='string'&&/^(?:0|1)(?:\.\d+)?$/.test(x)?Number(x):x;
const date=x=>typeof x==='string'?Date.parse(x):NaN;
function audit({portfolios,trades,settlements,evidence,asOf,complete=false,runtimeVerified=false,policyVerified=false}){
 if(!Number.isFinite(asOf)||![portfolios,trades,settlements,evidence].every(x=>Array.isArray(x)&&x.length<=MAX))throw Error('Invalid audit input');
 const expected=new Set(assets.flatMap(symbol=>strategies.map(strategy=>symbol+':'+strategy)));
 const accounts=new Map(),seen=new Set(),bySettlement=new Map(),byEvidence=new Map();
 for(const p of portfolios){if(!validIdentity(p)||!expected.has(identity(p))||accounts.has(identity(p))||p.starting_cents!==10000)throw Error('Invalid portfolio inventory');accounts.set(identity(p),{rows:[],issues:[]});}
 if(accounts.size!==expected.size)throw Error('Incomplete portfolio inventory');
 for(const e of evidence){if(typeof e.ticker!=='string'||byEvidence.has(e.ticker))throw Error('Duplicate official evidence');byEvidence.set(e.ticker,e);}
 for(const s of settlements){if(!validIdentity(s)||bySettlement.has(key(s)))throw Error('Invalid or duplicate settlement');bySettlement.set(key(s),s);}
 for(const row of trades){
  if(!validIdentity(row)||!accounts.has(identity(row))||seen.has(key(row)))throw Error('Duplicate or invalid trade');
  seen.add(key(row));const a=accounts.get(identity(row)),p=policies[row.strategy],r={...row,probability:prob(row.probability)};
  const entered=date(r.entered_at),observed=date(r.observed_at),close=date(r.close_at),s=bySettlement.get(key(r)),e=byEvidence.get(r.ticker);
  if(![entered,observed,close].every(Number.isFinite)||observed>entered||entered-observed>12000||entered>=close||entered>asOf||close-observed>p.windowSeconds*1000||r.regime!==p.regime||!Number.isFinite(r.probability)||r.probability<p.threshold/100||r.probability>1||!Number.isSafeInteger(r.contracts)||r.contracts<1||r.contracts>500||!Number.isInteger(r.price_cents)||r.price_cents<1||r.price_cents>99||r.fee_cents!==feeCents(r.contracts,r.price_cents)||r.cost_cents!==r.contracts*r.price_cents+r.fee_cents||r.probability*100-r.cost_cents/r.contracts<p.edgeCents-1e-9||!r.model||!r.source) a.issues.push('ENTRY_POLICY_OR_ACCOUNTING');
  if(s&&(!validStored(e,r.ticker,close,asOf)||e.result!==s.result||date(e.checked_at)>date(s.settled_at)||date(s.settled_at)>asOf||s.payout_cents!==(s.result===r.side?r.contracts*100:0)))a.issues.push('OFFICIAL_SETTLEMENT_MISMATCH');
  if(!s&&e&&validStored(e,r.ticker,close,asOf))a.issues.push('UNPOSTED_OFFICIAL_SETTLEMENT');
  a.rows.push({...r,result:s?.result??null,payout_cents:s?.payout_cents??null,settled_at:s?.settled_at??null});
 }
 for(const k of bySettlement.keys())if(!seen.has(k))throw Error('Orphan settlement');
 const results=[];
 for(const [id,a] of accounts){const [symbol,strategy]=id.split(':');const p=policies[strategy];
  const q=evaluate(a.rows,{symbol,strategy,asOf,complete:complete&&a.issues.length===0});
  const blockers=[...new Set([...q.blockers,...a.issues,...(!policyVerified?['POSITION_SIZING_POLICY_CONTRACT_UNVERIFIED']:[]),'HISTORICAL_REGIME_AND_FILL_EVIDENCE_UNAVAILABLE',...(!runtimeVerified?['RUNTIME_SAFETY_UNVERIFIED']:[])])];
  results.push({...q,ledgerReconciled:complete&&!q.invalid&&!a.issues.length,activity:a.rows.length,entryPolicy:{threshold:p.threshold,windowSeconds:p.windowSeconds,edgeCents:p.edgeCents,regime:p.regime,allocationPct:p.allocationPct,dailyLossPct:p.dailyLossPct,drawdownPct:p.drawdownPct,dbInitialAllocationCents:1000},statisticalQualified:q.qualified,qualified:false,blockers,demoReady:false,rank:null,researchOnly:true,ordersEnabled:false,promotionEnabled:false});
 }
 return {asOf:new Date(asOf).toISOString(),accounts:results,qualifiedCount:0,demoReady:false,researchOnly:true,ordersEnabled:false,promotionEnabled:false};
}
function createReadiness({db,now=Date.now,readContract=null}){
 let busy=false,state={ready:false,asOf:null,accounts:[],demoReady:false,researchOnly:true,ordersEnabled:false,promotionEnabled:false};
 async function read(table,order,filter=''){
  const out=[];for(let offset=0;offset<=MAX;offset+=500){const r=await db('?select=*&order='+order+filter+'&limit=500&offset='+offset,'GET',null,table);if(!Array.isArray(r)||r.length>500||out.length+r.length>MAX)throw Error('Truncated audit');out.push(...r);if(r.length<500)return out;}throw Error('Incomplete audit');
 }
 async function refresh(){if(busy)return;busy=true;try{
  const asOf=now(),at=encodeURIComponent(new Date(asOf).toISOString());
  const portfolios=await read('scalper_paper_portfolios_v189','symbol.asc,strategy.asc');
  const trades=await read('scalper_paper_trades_v189','symbol.asc,strategy.asc,ticker.asc','&entered_at=lte.'+at);
  const settlements=await read('scalper_paper_settlements_v189','symbol.asc,strategy.asc,ticker.asc','&settled_at=lte.'+at);
  const keys=[...new Set(trades.map(r=>r.ticker))];const evidence=[];
  if(keys.some(k=>typeof k!=='string'||!/^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(k)))throw Error('Invalid ticker');
  for(let i=0;i<keys.length;i+=100){const group=keys.slice(i,i+100),r=await db('?select=*&ticker=in.('+group.map(encodeURIComponent).join(',')+')&limit=100','GET',null,'precision_scalper_evidence_v16');if(!Array.isArray(r)||r.length>group.length||r.some(e=>!group.includes(e.ticker)))throw Error('Invalid evidence read');evidence.push(...r);}
  // No cross-call snapshot guarantee; any inconsistent result is blocked, never authorized.
  let policyVerified=false;try{policyVerified=!!readContract&&matchesContract(await readContract());}catch{}
  state={...audit({portfolios,trades,settlements,evidence,asOf,complete:true,policyVerified}),policyVerified,ready:true,error:null};
 }catch{state={ready:false,asOf:null,accounts:[],error:'Readiness evidence unavailable or incomplete',demoReady:false,researchOnly:true,ordersEnabled:false,promotionEnabled:false};}finally{busy=false;}}
 return {refresh,status:()=>({...state,busy,stale:!state.asOf||now()-date(state.asOf)>600000})};
}
module.exports={audit,createReadiness};
