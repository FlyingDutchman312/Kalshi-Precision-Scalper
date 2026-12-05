'use strict';
const TABLE='precision_scalper_recovery_v185';
const assets=['BTC','BNB','ETH','SOL','XRP','DOGE'];
const inventories=['precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c'];
function createProgress({db}){
 function query(table,symbol){
  if(!inventories.includes(table)||!assets.includes(symbol))throw Error('Invalid recovery scope');
  return '?inventory=eq.'+table+'&symbol=eq.'+symbol;
 }
 function validate(cursor,symbol){
  if(cursor!==null&&(!cursor||!Number.isFinite(Date.parse(cursor.close))||typeof cursor.ticker!=='string'||!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(cursor.ticker)))throw Error('Invalid recovery cursor');
 }
 async function load(table,symbol){
  const rows=await db(query(table,symbol)+'&select=inventory,symbol,cursor&limit=2','GET',null,TABLE);
  if(!Array.isArray(rows)||rows.length>1)throw Error('Invalid recovery state');
  if(!rows.length)return null;
  const r=rows[0];
  if(r.inventory!==table||r.symbol!==symbol)throw Error('Recovery scope mismatch');
  validate(r.cursor,symbol);return {cursor:r.cursor};
 }
 async function save(table,symbol,cursor){
  const q=query(table,symbol);validate(cursor,symbol);
  await db('?on_conflict=inventory,symbol','POST',{inventory:table,symbol,cursor},TABLE);
  await db(q,'PATCH',{cursor},TABLE);
  const stored=await load(table,symbol);
  if(!stored||(cursor===null?stored.cursor!==null:!stored.cursor||stored.cursor.ticker!==cursor.ticker||Date.parse(stored.cursor.close)!==Date.parse(cursor.close)))throw Error('Recovery cursor write not verified');
 }
 return {load,save};
}
module.exports={createProgress,TABLE};
