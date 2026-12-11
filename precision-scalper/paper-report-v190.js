'use strict';
// Bounded read-only report; no broker calls, no write RPCs, no promotion.
// Full ledger required for qualification. Truncation is an explicit failure, never a partial ranking.
const {assets}=require('./paper-accounting-v188');
const {evaluate}=require('./paper-qualification-v189');
const strategies=['baseline','conservative','moderate','volatile'];
const PAGE=500,MAX=10000,REFRESH=300000;
function createPortfolioReport({db,now=Date.now}){
 let report={ready:false,asOf:null,error:null,accounts:[],researchOnly:true,ordersEnabled:false,promotionEnabled:false},busy=false;
 async function read(table,fields,order,cutoff){
  const out=[];
  for(let offset=0;offset<=MAX;offset+=PAGE){
   const rows=await db('?select='+fields+'&entered_at=lte.'+encodeURIComponent(cutoff)+'&order='+order+'&limit='+PAGE+'&offset='+offset,'GET',null,table);
   if(!Array.isArray(rows)||rows.length>PAGE||out.length+rows.length>MAX)throw Error('Ledger report exceeds bounded capacity');
   out.push(...rows);if(rows.length<PAGE)return out;
  }
  throw Error('Ledger report pagination incomplete');
 }
 async function refresh(){
  if(busy)return;busy=true;
  try{
   const at=now(),cutoff=new Date(at).toISOString();
   const all=[];
   for(const [version,multi] of [['v188',false],['v189',true]]){
    const fields='symbol,'+(multi?'strategy,':'')+'ticker,side,probability,entered_at,close_at,price_cents,contracts,fee_cents,cost_cents,scalper_paper_settlements_'+version+'(result,payout_cents,settled_at)';
    const rows=await read('scalper_paper_trades_'+version,fields,'entered_at.asc,symbol.asc,'+(multi?'strategy.asc,':'')+'ticker.asc',cutoff);
    const seen=new Set();
    for(const r of rows){
     const strategy=multi?r.strategy:'baseline',key=r.symbol+':'+strategy+':'+r.ticker;
     if(!assets.includes(r.symbol)||!strategies.includes(strategy)||multi===(strategy==='baseline')||seen.has(key))throw Error('Invalid ledger identity');
     seen.add(key);
     const raw=r['scalper_paper_settlements_'+version];
     if(!Object.hasOwn(r,'scalper_paper_settlements_'+version)||Array.isArray(raw)&&raw.length>1)throw Error('Invalid settlement relationship');
     const s=Array.isArray(raw)?raw[0]:raw;
     if(s&&(!Number.isFinite(Date.parse(s.settled_at))||!['yes','no'].includes(s.result)))throw Error('Invalid settlement');
     const settled=s&&Date.parse(s.settled_at)<=at?s:null;
     // PostgreSQL numeric values may arrive as decimal strings; reject empty or nonnumeric input.
     const probability=typeof r.probability==='string'&&/^(?:0|1)(?:\.\d+)?$/.test(r.probability)?Number(r.probability):r.probability;
     all.push({...r,probability,strategy,result:settled?.result??null,payout_cents:settled?.payout_cents??null,settled_at:settled?.settled_at??null});
    }
   }
   const accounts=[];
   for(const symbol of assets)for(const strategy of strategies){
    const rows=all.filter(r=>r.symbol===symbol&&r.strategy===strategy);
    const q=evaluate(rows,{symbol,strategy,asOf:at,complete:true});
    if(q.invalid)throw Error('Invalid ledger accounting evidence');
    const history=rows.slice(-25).reverse().map(({ticker,side,probability,entered_at,close_at,price_cents,contracts,fee_cents,cost_cents,result,payout_cents,settled_at})=>({ticker,side,probability,entered_at,close_at,price_cents,contracts,fee_cents,cost_cents,result,payout_cents,settled_at}));
    accounts.push({...q,history,rank:null});
   }
   const ranked=accounts.filter(a=>a.qualified).sort((a,b)=>b.lowerDailyExpectancyCents-a.lowerDailyExpectancyCents||b.netCents-a.netCents||a.symbol.localeCompare(b.symbol)||a.strategy.localeCompare(b.strategy));
   ranked.forEach((a,i)=>a.rank=i+1);
   report={ready:true,asOf:cutoff,error:null,accounts,qualifiedCount:ranked.length,researchOnly:true,ordersEnabled:false,promotionEnabled:false};
  }catch{report={...report,ready:false,error:'Portfolio ledger report unavailable or incomplete'};}
  finally{busy=false;}
 }
 return {refresh,status:()=>({...report,busy,stale:!report.asOf||now()-Date.parse(report.asOf)>REFRESH*2})};
}
module.exports={createPortfolioReport,REFRESH};
