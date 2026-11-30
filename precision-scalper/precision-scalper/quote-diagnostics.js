'use strict';
const assets=['BNB','DOGE'];
function createQuoteDiagnostics({db,now=Date.now}={}){
 const sessions=Object.fromEntries(assets.map(s=>[s,{stage:'STARTING',acknowledged:0,error:null,at:null}]));
 let inventory={at:null,error:null,byAsset:{}},busy=false;
 function stage(s,label,error=null){const d=sessions[s];if(!d)return;d.stage=label;d.error=error;d.at=new Date(now()).toISOString();}
 function acknowledge(s){if(sessions[s])sessions[s].acknowledged++;}
 function status(feed,history,recovery){const t=now(),f=feed.status();return {researchOnly:true,ordersEnabled:false,feed:f,inventory,recovery,byAsset:Object.fromEntries(assets.map(s=>{const rows=(history[s]||[]).filter(x=>Number.isFinite(x.at)&&x.at<=t&&x.at>=t-190000).sort((a,b)=>a.at-b.at);const times=[...new Set(rows.map(x=>x.at))];const at=f.latest?.[s+'/USD'];return [s,{...sessions[s],samples:times.length,spanSeconds:times.length>1?Math.floor((times.at(-1)-times[0])/1000):0,quoteAgeSeconds:Number.isFinite(at)&&at<=t?Math.floor((t-at)/1000):null}];}))};}
 async function refresh(){if(busy)return;busy=true;try{const byAsset={};for(const s of assets){const rows=await db('?select=ticker,checkpoint,observed_at&symbol=eq.'+s+'&order=observed_at.desc,ticker.asc,checkpoint.asc&limit=500','GET',null,'precision_scalper_quote_v175');if(!Array.isArray(rows)||rows.length>500)throw Error('Invalid inventory');byAsset[s]={rows:rows.length,capped:rows.length===500,latest:rows[0]?.observed_at||null};}inventory={at:new Date(now()).toISOString(),error:null,byAsset};}catch{inventory={...inventory,error:'Quote inventory read failed; prior snapshot retained'};}finally{busy=false;}}
 return {stage,acknowledge,status,refresh};
}
module.exports={createQuoteDiagnostics};
