'use strict';
const pairs=['BNB/USD','DOGE/USD'];
function parseQuote(d,now){if(!pairs.includes(d?.symbol)||typeof d.timestamp!=='string'||!Number.isFinite(d.bid)||!Number.isFinite(d.ask)||d.bid<=0||d.ask<d.bid||!(d.bid_qty>0&&d.ask_qty>0))return null;const at=Date.parse(d.timestamp);if(!Number.isFinite(at)||at>now||now-at>12000)return null;return {symbol:d.symbol.split('/')[0],price:(d.bid+d.ask)/2,at,source:'Kraken BBO '+d.symbol,kind:'quote-midpoint'};}
function createQuoteFeed({connect=()=>new WebSocket('wss://ws.kraken.com/v2'),now=Date.now,schedule=setTimeout}={}){
 let ws=null,stopped=true,delay=1000,lastMessage=0,reconnects=0;const quotes=new Map(),acks=new Set();let error=null;
 function start(){if(!stopped)return;stopped=false;open();}
 function open(){if(stopped||ws)return;quotes.clear();acks.clear();let s;try{s=connect();ws=s;}catch(e){retry();return;}s.addEventListener('open',()=>{if(ws!==s)return;lastMessage=now();try{s.send(JSON.stringify({method:'subscribe',params:{channel:'ticker',symbol:pairs,event_trigger:'bbo',snapshot:false}}));}catch{error='Subscription send failed';ws=null;quotes.clear();acks.clear();retry();try{s.close();}catch{}}});s.addEventListener('message',ev=>{if(ws!==s)return;lastMessage=now();try{const m=JSON.parse(ev.data);if(m.method==='subscribe'){if(m.success===true&&pairs.includes(m.result?.symbol)&&m.result.channel==='ticker')acks.add(m.result.symbol);else error='Subscription rejected';return;}if(m.channel!=='ticker'||m.type!=='update'||!Array.isArray(m.data))return;for(const d of m.data){if(!acks.has(d.symbol))continue;const q=parseQuote(d,now());if(!q)continue;const prev=quotes.get(q.symbol);if(!prev||q.at>prev.at){quotes.set(q.symbol,q);delay=1000;error=null;}}}catch{error='Invalid feed message';}});s.addEventListener('close',()=>{if(ws!==s)return;ws=null;quotes.clear();acks.clear();retry();});s.addEventListener('error',()=>{if(ws!==s)return;error='Socket error';ws=null;quotes.clear();acks.clear();retry();try{s.close();}catch{}});}
 function retry(){if(stopped)return;reconnects++;const d=delay;delay=Math.min(60000,delay*2);schedule(open,d);}
 function read(symbol){const q=quotes.get(symbol);return ws?.readyState===1&&q&&now()-q.at<=12000&&now()>=q.at?{...q}:null;}
 function watchdog(){if(ws&&lastMessage&&now()-lastMessage>30000)ws.close();}
 function stop(){stopped=true;const s=ws;ws=null;quotes.clear();acks.clear();s?.close();}
 return {start,stop,read,watchdog,status:()=>({connected:ws?.readyState===1,acknowledged:[...acks],reconnects,error,latest:Object.fromEntries(pairs.map(p=>[p,read(p.split('/')[0])?.at??null]))})};
}
module.exports={parseQuote,createQuoteFeed};
