'use strict';
const TABLE='precision_scalper_retry_v185';
const assets=['BTC','BNB','ETH','SOL','XRP','DOGE'];
const inventories=['precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c'];
const iso=t=>new Date(t).toISOString();
function retryDelay(attempts){return Math.min(3600000,60000*2**Math.min(6,Math.max(0,attempts-1)));}
function createRetryQueue({db}){
 function scope(inventory,symbol){
  if(!inventories.includes(inventory)||!assets.includes(symbol))throw Error('Invalid retry scope');
  return '?inventory=eq.'+inventory+'&symbol=eq.'+symbol;
 }
 function validate(r,inventory,symbol){
  if(!r||r.inventory!==inventory||r.symbol!==symbol||typeof r.ticker!=='string'||!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(r.ticker)||!Number.isFinite(Date.parse(r.close_at))||!Number.isFinite(Date.parse(r.next_retry_at))||!Number.isInteger(r.attempts)||r.attempts<0||r.attempts>1000000||(r.resolved_at!==null&&!Number.isFinite(Date.parse(r.resolved_at))))throw Error('Invalid retry record');
  return r;
 }
 async function lookup(inventory,symbol,ticker){
  const rows=await db(scope(inventory,symbol)+'&ticker=eq.'+encodeURIComponent(ticker)+'&limit=2','GET',null,TABLE);
  if(!Array.isArray(rows)||rows.length!==1)throw Error('Retry record missing or duplicate');
  const r=validate(rows[0],inventory,symbol);if(r.ticker!==ticker)throw Error('Retry ticker mismatch');return r;
 }
 async function enqueue(inventory,symbol,items,now){
  const q=scope(inventory,symbol);if(items.length>500)throw Error('Retry enqueue limit');
  const rows=items.map(x=>validate({inventory,symbol,ticker:x.t,close_at:iso(x.close),next_retry_at:iso(now),attempts:0,resolved_at:null},inventory,symbol));
  if(new Set(rows.map(r=>r.ticker)).size!==rows.length)throw Error('Duplicate retry candidate');
  for(let i=0;i<rows.length;i+=50){
   const chunk=rows.slice(i,i+50);
   await db('?on_conflict=inventory,symbol,ticker','POST',chunk,TABLE);
   const stored=await db(q+'&ticker=in.('+chunk.map(r=>encodeURIComponent(r.ticker)).join(',')+')&limit=50','GET',null,TABLE);
   if(!Array.isArray(stored)||stored.length!==chunk.length)throw Error('Retry enqueue unverified');
   const expected=new Map(chunk.map(r=>[r.ticker,Date.parse(r.close_at)]));
   for(const r of stored){validate(r,inventory,symbol);if(expected.get(r.ticker)!==Date.parse(r.close_at)||r.resolved_at!==null)throw Error('Retry enqueue conflict');expected.delete(r.ticker);}
   if(expected.size)throw Error('Retry enqueue incomplete');
  }
 }
 async function due(inventory,symbol,now,limit=4){
  if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Invalid retry limit');
  const rows=await db(scope(inventory,symbol)+'&resolved_at=is.null&next_retry_at=lte.'+encodeURIComponent(iso(now))+'&order=next_retry_at.asc,ticker.asc&limit='+limit,'GET',null,TABLE);
  if(!Array.isArray(rows)||rows.length>limit)throw Error('Invalid retry list');
  const seen=new Set();
  return rows.map(r=>{validate(r,inventory,symbol);if(r.resolved_at!==null||Date.parse(r.next_retry_at)>now||Date.parse(r.close_at)>now-120000||seen.has(r.ticker))throw Error('Invalid due retry');seen.add(r.ticker);return r;});
 }
 async function attempt(r,now){
  const {inventory,symbol,ticker}=r;validate(r,inventory,symbol);
  const attempts=Math.min(1000000,r.attempts+1),next_retry_at=iso(now+retryDelay(attempts));
  await db(scope(inventory,symbol)+'&ticker=eq.'+encodeURIComponent(ticker)+'&attempts=eq.'+r.attempts+'&resolved_at=is.null','PATCH',{attempts,next_retry_at},TABLE);
  const saved=await lookup(inventory,symbol,ticker);
  if(saved.attempts!==attempts||Date.parse(saved.next_retry_at)!==Date.parse(next_retry_at)||saved.resolved_at!==null||Date.parse(saved.close_at)!==Date.parse(r.close_at))throw Error('Retry reservation not verified');
 }
 async function finish(r,now){
  const {inventory,symbol,ticker}=r;validate(r,inventory,symbol);
  await db(scope(inventory,symbol)+'&ticker=eq.'+encodeURIComponent(ticker)+'&resolved_at=is.null','PATCH',{resolved_at:iso(now)},TABLE);
  const saved=await lookup(inventory,symbol,ticker);
  if(!saved.resolved_at||Date.parse(saved.resolved_at)>now||Date.parse(saved.close_at)!==Date.parse(r.close_at))throw Error('Retry completion not verified');
 }
 return {enqueue,due,attempt,finish};
}
module.exports={createRetryQueue,retryDelay,TABLE};
