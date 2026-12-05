'use strict';
// Each page ends before its last market's close/ticker group. Re-read that
// boundary group on the next page so no partial market is emitted.
const CAP=500;
async function readInventory({db,table,symbol,asOf,cursor=null,maxPages=4}){
 if(!['BTC','BNB','ETH','SOL','XRP','DOGE'].includes(symbol)||!Number.isFinite(asOf)||!Number.isInteger(maxPages)||maxPages<1||maxPages>10)throw Error('Invalid inventory bounds');
 let next=cursor,rows=[],complete=false,pages=0;
 const valid=c=>c&&Number.isFinite(Date.parse(c.close))&&new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(c.ticker);
 if(next&&!valid(next))throw Error('Invalid cursor');
 for(let i=0;i<maxPages;i++){
  let q='?select=ticker,symbol,checkpoint,close_at,observed_at&symbol=eq.'+symbol+'&close_at=lt.'+encodeURIComponent(new Date(asOf-120000).toISOString())+'&order=close_at.desc,ticker.asc,checkpoint.asc&limit='+CAP;
  if(next)q+='&or='+encodeURIComponent('(close_at.lt.'+next.close+',and(close_at.eq.'+next.close+',ticker.gte.'+next.ticker+'))');
  const page=await db(q,'GET',null,table);pages++;
  if(!Array.isArray(page)||page.length>CAP)throw Error('Invalid inventory page');
  for(const r of page){if(r.symbol!==symbol||!valid({close:r.close_at,ticker:r.ticker})||Date.parse(r.close_at)>=asOf-120000)throw Error('Invalid inventory row');}
  if(page.length<CAP){rows.push(...page);complete=true;next=null;break;}
  const last=page[page.length-1],boundary={close:last.close_at,ticker:last.ticker};
  const kept=page.filter(r=>!(r.ticker===last.ticker&&Date.parse(r.close_at)===Date.parse(last.close_at)));
  if(!kept.length||(next&&next.ticker===boundary.ticker&&Date.parse(next.close)===Date.parse(boundary.close)))throw Error('Inventory cursor stalled');
  rows.push(...kept);next=boundary;
 }
 return {rows,cursor:next,complete,pages};
}
module.exports={readInventory};
