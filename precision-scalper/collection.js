'use strict';
const checkpoints=[180,120,60,30];
function createCollection({symbols,now=Date.now}){
 const states=Object.fromEntries(symbols.map(s=>[s,{counts:{},last:{},market:null,source:null,windows:{}}]));
 const bump=(s,k)=>{const c=states[s].counts;c[k]=(c[k]||0)+1;};
 function mark(s,k,detail){bump(s,k);states[s].last[k]={at:new Date(now()).toISOString(),...(detail?{detail}: {})};}
 function market(s,m){const a=states[s]; if(!m?.ticker)return;const t=now(),close=Date.parse(m.close);if(!Number.isFinite(close)||!Number.isFinite(t))return;
 if(a.market?.ticker!==m.ticker){finish(s,t);a.market={ticker:m.ticker,close,firstSeen:t};a.windows={};}
 finish(s,t);}
 function finish(s,t){const a=states[s];if(!a.market)return;for(const cp of checkpoints){const start=a.market.close-cp*1000,end=start+12000;if(a.market.firstSeen>start||t<end||a.windows[cp]?.final)continue;const w=a.windows[cp]||{};a.windows[cp]={...w,final:true};mark(s,w.accepted?'window_accepted':'window_missed',String(cp));}}
 function accepted(s,ticker,cp){const a=states[s];if(a.market?.ticker===ticker){const w=a.windows[cp]||{};a.windows[cp]={...w,accepted:true};}}
 function spot(s,tick){const a=states[s];if(a.source&&a.source!==tick.source)mark(s,'source_switch');a.source=tick.source;mark(s,'spot_ok');a.lastSpotAt=new Date(tick.at).toISOString();}
 function status(){return {researchOnly:true,ordersEnabled:false,scope:'process lifetime; accepted includes duplicate-safe persistence acknowledgement, not a verified new row; missed counts only fully observed checkpoint windows',assets:states};}
 return {mark,market,accepted,spot,status};
}
function classify(error){const m=String(error?.message||'');return error?.code==='KALSHI_RATE_LIMIT'?'rate_limited':/expired in queue/.test(m)?'queue_expired':/Stale trade/.test(m)?'stale_trade':/timeout|aborted/i.test(m)?'timeout':/HTTP/.test(m)?'http_error':'other_error';}
module.exports={createCollection,classify};
