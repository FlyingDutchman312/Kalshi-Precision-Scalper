'use strict';
// Independent research lane. No requests, orders, or synthetic observations.
const {symbols}=require('./core');
const checkpoints=Object.freeze(Array.from({length:70},(_,i)=>210-i*3));
function checkpoint(seconds){
 if(!Number.isFinite(seconds)||seconds<3||seconds>210)return null;
 return Math.ceil(seconds/3)*3;
}
function observation(symbol,m,model,now){
 if(!symbols.includes(symbol)||!/^KX[A-Z0-9-]+$/.test(m?.ticker||'')||!m.ticker.startsWith('KX'+symbol+'15M-')||['ERROR','INACTIVE','CLOSED','NO OPEN MARKET'].includes(m.status))return null;
 const close=Date.parse(m.close),quote=Date.parse(m.at),spot=model?.spotAt,seconds=(close-now)/1000,cp=checkpoint(seconds);
 if(cp===null||![quote,spot].every(t=>Number.isFinite(t)&&t<=now&&now-t<=12000)||!Number.isFinite(model?.pYes)||model.pYes<0||model.pYes>1||!Number.isFinite(model.spot)||model.spot<=0||!Number.isFinite(model.target)||model.target<=0||!model.model||!model.source)return null;
 const y=m.sides?.find(x=>x.side==='yes'),n=m.sides?.find(x=>x.side==='no');
 if(![y?.bid,y?.ask,n?.bid,n?.ask].every(x=>Number.isFinite(x)&&x>=0&&x<=1)||y.bid>y.ask||n.bid>n.ask)return null;
 return {ticker:m.ticker,symbol,checkpoint:cp,observed_at:new Date(now).toISOString(),close_at:new Date(close).toISOString(),quote_at:new Date(quote).toISOString(),spot_at:new Date(spot).toISOString(),seconds_left:seconds,model:model.model,source:model.source,p_yes:model.pYes,spot:model.spot,target:model.target,yes_bid:y.bid,yes_ask:y.ask,no_bid:n.bid,no_ask:n.ask,quote_age_ms:now-quote,spot_age_ms:now-spot};
}
function createCollector({write,now=Date.now}){
 const last=new Map(),pending=new Set(),seen=new Map(),counts={accepted:0,invalid:0,duplicate:0,repeatedQuote:0,repeatedSpot:0,writeFailed:0};
 async function sample(symbol,m,model){
 const t=now();for(const [k,expiry] of seen)if(expiry<t)seen.delete(k);
 const row=observation(symbol,m,model,t);if(!row){counts.invalid++;return false;}
 const k=row.ticker+':'+row.checkpoint;if(seen.has(k)||pending.has(k)){counts.duplicate++;return false;}
 const prev=last.get(symbol);row.repeated_quote=!!(prev?.ticker===row.ticker&&prev.quote_at===row.quote_at);row.repeated_spot=!!(prev?.ticker===row.ticker&&prev.spot_at===row.spot_at);
 pending.add(k);try{await write(row);seen.set(k,Date.parse(row.close_at)+60000);last.set(symbol,row);counts.accepted++;if(row.repeated_quote)counts.repeatedQuote++;if(row.repeated_spot)counts.repeatedSpot++;return true;}catch{counts.writeFailed++;return false;}finally{pending.delete(k);}
 }
 return {sample,status:()=>({...counts,researchOnly:true,ordersEnabled:false,promotionEnabled:false})};
}
module.exports={checkpoints,checkpoint,observation,createCollector};
