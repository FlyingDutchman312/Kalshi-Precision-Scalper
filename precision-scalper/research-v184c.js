'use strict';
// Independent research lane. No requests, orders, or synthetic observations.
const {symbols}=require('./core');
const checkpoints=Object.freeze(Array.from({length:70},(_,i)=>210-i*3));
function checkpoint(seconds){
 if(!Number.isFinite(seconds)||seconds<=0||seconds>210)return null;
 return Math.ceil(seconds/3)*3;
}
function rejectionReason(symbol,m,model,now){
 if(!symbols.includes(symbol)||!/^KX[A-Z0-9-]+$/.test(m?.ticker||'')||!m.ticker.startsWith('KX'+symbol+'15M-'))return 'MARKET_IDENTITY';
 if(['ERROR','INACTIVE','CLOSED','NO OPEN MARKET'].includes(m.status))return 'MARKET_STATUS';
 const close=Date.parse(m.close),quote=Date.parse(m.at),spot=model?.spotAt;
 if(!Number.isFinite(close))return 'INVALID_CLOSE';
 if(checkpoint((close-now)/1000)===null)return 'OUTSIDE_WINDOW';
 for(const [name,t] of [['QUOTE',quote],['SPOT',spot]]){if(!Number.isFinite(t))return name+'_INVALID';if(t>now)return name+'_FUTURE';if(now-t>12000)return name+'_STALE';}
 if(!Number.isFinite(model?.pYes)||model.pYes<0||model.pYes>1)return 'INVALID_PROBABILITY';
 if(!Number.isFinite(model.spot)||model.spot<=0||!Number.isFinite(model.target)||model.target<=0)return 'INVALID_PRICE_TARGET';
 if(!model.model||!model.source)return 'MISSING_LINEAGE';
 const y=m.sides?.find(x=>x.side==='yes'),n=m.sides?.find(x=>x.side==='no');
 if(![y?.bid,y?.ask,n?.bid,n?.ask].every(x=>Number.isFinite(x)&&x>=0&&x<=1))return 'MISSING_OR_INVALID_BOOK';
 if(y.bid>y.ask||n.bid>n.ask)return 'CROSSED_BOOK';
 return null;
}
function observation(symbol,m,model,now){
 if(rejectionReason(symbol,m,model,now))return null;
 const close=Date.parse(m.close),quote=Date.parse(m.at),spot=model.spotAt,seconds=(close-now)/1000,cp=checkpoint(seconds);
 const y=m.sides?.find(x=>x.side==='yes'),n=m.sides?.find(x=>x.side==='no');
 if(![y?.bid,y?.ask,n?.bid,n?.ask].every(x=>Number.isFinite(x)&&x>=0&&x<=1)||y.bid>y.ask||n.bid>n.ask)return null;
 return {ticker:m.ticker,symbol,checkpoint:cp,observed_at:new Date(now).toISOString(),close_at:new Date(close).toISOString(),quote_at:new Date(quote).toISOString(),spot_at:new Date(spot).toISOString(),seconds_left:seconds,model:model.model,source:model.source,p_yes:model.pYes,spot:model.spot,target:model.target,yes_bid:y.bid,yes_ask:y.ask,no_bid:n.bid,no_ask:n.ask,quote_age_ms:now-quote,spot_age_ms:now-spot};
}
function createCollector({write,now=Date.now}){
 const rejectedByAsset=Object.create(null),last=new Map(),pending=new Set(),seen=new Map(),counts={accepted:0,invalid:0,duplicate:0,repeatedQuote:0,repeatedSpot:0,writeFailed:0};
 async function sample(symbol,m,model){
 const t=now();for(const [k,expiry] of seen)if(expiry<t)seen.delete(k);
 const row=observation(symbol,m,model,t);if(!row){counts.invalid++;const a=rejectedByAsset[symbols.includes(symbol)?symbol:'UNKNOWN']??(rejectedByAsset[symbols.includes(symbol)?symbol:'UNKNOWN']={});const reason=rejectionReason(symbol,m,model,t)||'UNKNOWN';a[reason]=(a[reason]||0)+1;return false;}
 const k=row.ticker+':'+row.checkpoint;if(seen.has(k)||pending.has(k)){counts.duplicate++;return false;}
 const prev=last.get(symbol);row.repeated_quote=!!(prev?.ticker===row.ticker&&prev.quote_at===row.quote_at);row.repeated_spot=!!(prev?.ticker===row.ticker&&prev.spot_at===row.spot_at);
 pending.add(k);try{await write(row);seen.set(k,Date.parse(row.close_at)+60000);last.set(symbol,row);counts.accepted++;if(row.repeated_quote)counts.repeatedQuote++;if(row.repeated_spot)counts.repeatedSpot++;return true;}catch{counts.writeFailed++;return false;}finally{pending.delete(k);}
 }
 return {sample,status:()=>({...counts,rejectedByAsset:structuredClone(rejectedByAsset),researchOnly:true,ordersEnabled:false,promotionEnabled:false})};
}
module.exports={checkpoints,checkpoint,observation,rejectionReason,createCollector};
