'use strict';
// Persist admission before remote verification. A restart cannot reset the asset rotation.
// Separate durable state from inventory cursors and retry outcomes.
const TABLE='precision_scalper_fairness_v186';
const inventories=['precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c'];
const symbols=['BTC','ETH','SOL','XRP','BNB','DOGE'];
function createFairness({db}){
 function scope(inventory){if(!inventories.includes(inventory))throw Error('Invalid fairness inventory');return '?inventory=eq.'+inventory;}
 async function load(inventory){
  const rows=await db(scope(inventory)+'&select=inventory,last_asset,sequence&limit=2','GET',null,TABLE);
  if(!Array.isArray(rows)||rows.length>1)throw Error('Invalid fairness state');
  if(!rows.length)return {inventory,last_asset:null,sequence:0};
  const r=rows[0];
  if(r.inventory!==inventory||!symbols.includes(r.last_asset)||!Number.isSafeInteger(r.sequence)||r.sequence<1)throw Error('Invalid fairness cursor');
  return r;
 }
 async function reserve(inventory,prior,asset){
  const q=scope(inventory);
  if(prior.inventory!==inventory||!symbols.includes(asset)||!Number.isSafeInteger(prior.sequence)||prior.sequence<0||prior.sequence>=Number.MAX_SAFE_INTEGER)throw Error('Invalid fairness admission');
  const next={inventory,last_asset:asset,sequence:prior.sequence+1};
  if(!prior.sequence)await db('?on_conflict=inventory','POST',next,TABLE);
  else await db(q+'&sequence=eq.'+prior.sequence,'PATCH',{last_asset:asset,sequence:next.sequence},TABLE);
  const stored=await load(inventory);
  if(stored.sequence!==next.sequence||stored.last_asset!==asset)throw Error('Fairness admission not confirmed');
  return stored;
 }
 return {load,reserve};
}
function nextAsset(assets,last,remote){
 if(!assets.length||new Set(assets).size!==assets.length||assets.some(a=>!symbols.includes(a)))throw Error('Invalid asset rotation');
 if(last!==null&&!assets.includes(last))throw Error('Fairness scope mismatch');
 const start=last===null?0:(assets.indexOf(last)+1)%assets.length;
 for(let i=0;i<assets.length;i++){const a=assets[(start+i)%assets.length];if(remote.get(a)?.length)return a;}
 return null;
}
module.exports={createFairness,nextAsset,TABLE};
