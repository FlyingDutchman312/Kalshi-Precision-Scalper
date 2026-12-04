'use strict';
const pairs=['BNB/USD','DOGE/USD'];
function parseTrade(d,now){
 if(!pairs.includes(d?.symbol)||typeof d.timestamp!=='string'||!Number.isFinite(d.price)||d.price<=0||!Number.isFinite(d.qty)||d.qty<=0)return null;
 const at=Date.parse(d.timestamp);if(!Number.isFinite(at)||at>now||now-at>12000)return null;
 return {price:d.price,at,source:'Kraken '+d.symbol.replace('/','-'),symbol:d.symbol.split('/')[0]};
}
function createTradeFeed({connect=()=>new WebSocket('wss://ws.kraken.com/v2'),now=Date.now,schedule=setTimeout,cancel=clearTimeout,allowSnapshot=false,onResearchTrade=null}={}){
 let ws=null,stopped=true,timer=null,delay=1000,lastMessage=null,reconnects=0,error=null;
 const trades=new Map(),acks=new Set(),counts={accepted:0,rejected:0};
 const research=Object.fromEntries(pairs.map(p=>[p.split('/')[0],{received:0,forwarded:0,callbackErrors:0,lastTradeAt:null}]));
 function retry(){if(stopped||timer!==null)return;reconnects++;const d=delay;delay=Math.min(60000,delay*2);timer=schedule(()=>{timer=null;open();},d);}
 function open(){if(stopped||ws)return;trades.clear();acks.clear();let s;try{s=connect();ws=s;lastMessage=now();}catch{error='Connection failed';retry();return;}
 s.addEventListener('open',()=>{if(ws!==s)return;lastMessage=now();try{s.send(JSON.stringify({method:'subscribe',params:{channel:'trade',symbol:pairs,snapshot:allowSnapshot}}));}catch{error='Subscription send failed';s.close();}});
 s.addEventListener('message',ev=>{if(ws!==s)return;lastMessage=now();try{const m=JSON.parse(ev.data);
 if(m.method==='subscribe'){if(m.success===true&&m.result?.channel==='trade'&&pairs.includes(m.result.symbol))acks.add(m.result.symbol);else error='Subscription rejected';return;}
 if(m.channel!=='trade'||(m.type!=='update'&&!(allowSnapshot&&m.type==='snapshot'))||!Array.isArray(m.data))return;
 for(const d of m.data){const t=acks.has(d?.symbol)?parseTrade(d,now()):null;if(!t){counts.rejected++;continue;}const r=research[t.symbol];r.received++;r.lastTradeAt=Math.max(r.lastTradeAt??0,t.at);if(onResearchTrade){try{onResearchTrade(t.symbol,{price:t.price,at:t.at,source:t.source});r.forwarded++;}catch{r.callbackErrors++;}}const prev=trades.get(t.symbol);if(!prev||t.at>prev.at){trades.set(t.symbol,t);counts.accepted++;delay=1000;error=null;}}
 }catch{error='Invalid trade message';}});
 s.addEventListener('close',()=>{if(ws!==s)return;ws=null;trades.clear();acks.clear();retry();});
 s.addEventListener('error',()=>{if(ws!==s)return;error='Socket error';ws=null;trades.clear();acks.clear();retry();try{s.close();}catch{}});
 }
 function start(){if(!stopped)return;stopped=false;open();}
 function stop(){stopped=true;if(timer!==null){cancel(timer);timer=null;}const s=ws;ws=null;trades.clear();acks.clear();s?.close();}
 function read(symbol){const t=trades.get(symbol);return ws?.readyState===1&&t&&now()>=t.at&&now()-t.at<=12000?{price:t.price,at:t.at,source:t.source}:null;}
 function watchdog(){if(ws&&lastMessage!==null&&now()-lastMessage>30000)ws.close();}
 return {start,stop,read,watchdog,status:()=>({connected:ws?.readyState===1,acknowledged:[...acks],reconnects,error,...counts,research:Object.fromEntries(Object.entries(research).map(([s,r])=>[s,{...r,fresh:read(s)!==null,acknowledged:acks.has(s+'/USD')} ])),latest:Object.fromEntries(pairs.map(p=>[p,read(p.split('/')[0])?.at??null]))})};
}
module.exports={parseTrade,createTradeFeed};
