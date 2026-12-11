'use strict';
// Isolated market-data connection. No order, account, or portfolio endpoint.
const crypto=require('node:crypto');
const {validTicker}=require('./execution-evidence-v194');
const URL='wss://external-api-ws.kalshi.com/trade-api/ws/v2';
const path='/trade-api/ws/v2';
function headers(keyId,pem,now=Date.now()){if(typeof keyId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(keyId)||!Number.isSafeInteger(now))throw Error('Invalid key metadata');const key=crypto.createPrivateKey(pem),msg=Buffer.from(String(now)+'GET'+path);let signature;if(key.asymmetricKeyType==='ed25519')signature=crypto.sign(null,msg,key);else if(key.asymmetricKeyType==='rsa'&&key.asymmetricKeyDetails.modulusLength>=2048)signature=crypto.sign('sha256',msg,{key,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32});else throw Error('Unsupported key');return {'KALSHI-ACCESS-KEY':keyId,'KALSHI-ACCESS-TIMESTAMP':String(now),'KALSHI-ACCESS-SIGNATURE':signature.toString('base64')};}
function fixed(x,places,signed=false){if(typeof x!=='string'||!(signed?/^-?\d{1,9}(?:\.\d{1,2})?$/:places===4?/^(?:0|1)(?:\.\d{1,4})?$/:/^\d{1,9}(?:\.\d{1,2})?$/).test(x))throw Error('Invalid fixed point');const n=Math.round(Number(x)*10**places);if(!Number.isSafeInteger(n))throw Error('Invalid amount');return n;}
function createBook(tickers){const allowed=new Set(tickers);if(!tickers.length||tickers.length>6||allowed.size!==tickers.length||!tickers.every(t=>typeof t==='string'&&validTicker(t.slice(2).split('15M-')[0],t)))throw Error('Invalid markets');let sid=null,seq=null,broken=false;const books=new Map();
 function fail(){books.clear();broken=true;return false;}
 function ingest(e,receivedAt){if(broken||!Number.isSafeInteger(receivedAt))return false;try{
  if(e.type==='subscribed'){if(sid!==null||e.msg?.channel!=='orderbook_delta'||!Number.isSafeInteger(e.msg.sid))return fail();sid=e.msg.sid;return true;}
  if(!['orderbook_snapshot','orderbook_delta'].includes(e.type)||sid===null||e.sid!==sid||!Number.isSafeInteger(e.seq)||e.seq<1||(seq!==null&&e.seq!==seq+1))return fail();
  const m=e.msg,t=m?.market_ticker;if(!allowed.has(t)||!Number.isSafeInteger(m.clock)||m.clock<0)return fail();
  seq=e.seq;const previous=books.get(t);
  const levels=arr=>{if(!Array.isArray(arr)||arr.length>10001)throw Error('Invalid levels');const x=new Map();for(const pair of arr){if(!Array.isArray(pair)||pair.length!==2)throw Error('Invalid level');const p=fixed(pair[0],4),n=fixed(pair[1],2);if(p<=0||p>=10000||n<=0||x.has(p))throw Error('Invalid level');x.set(p,n);}return x;};
  let b;if(e.type==='orderbook_snapshot'){b={yes:levels(m.yes_dollars_fp??[]),no:levels(m.no_dollars_fp??[]),snapshotSeq:seq,clock:m.clock};}
  else{if(!previous||m.clock<previous.clock||!['yes','no'].includes(m.side))return fail();b={...previous,yes:new Map(previous.yes),no:new Map(previous.no),clock:m.clock};const p=fixed(m.price_dollars,4),delta=fixed(m.delta_fp,2,true),map=b[m.side],n=(map.get(p)||0)+delta;if(p<=0||p>=10000||!Number.isSafeInteger(n)||n<0)return fail();if(n===0)map.delete(p);else map.set(p,n);}
  const y=Math.max(0,...b.yes.keys()),n=Math.max(0,...b.no.keys());if(y&&n&&y+n>=10000)return fail();
  b.lastSeq=seq;b.receivedAt=receivedAt;b.sendingTsMs=Number.isSafeInteger(e.sending_ts_ms)?e.sending_ts_ms:null;b.eventTsMs=Number.isSafeInteger(m.ts_ms)?m.ts_ms:null;books.set(t,b);return true;
 }catch{return fail();}}
 function read(t,now){const b=books.get(t);if(broken||!b||!b.yes.size||!b.no.size||now<b.receivedAt||now-b.receivedAt>12000)return null;const y=Math.max(...b.yes.keys()),n=Math.max(...b.no.keys());return {ticker:t,source:'kalshi_ws_orderbook',sid,snapshotSeq:b.snapshotSeq,sequence:b.lastSeq,exchangeClock:b.clock,receivedAt:b.receivedAt,sendingTsMs:b.sendingTsMs,eventTsMs:b.eventTsMs,yes:{bid:y,ask:10000-n,askSizeHundredths:b.no.get(n)},no:{bid:n,ask:10000-y,askSizeHundredths:b.yes.get(y)},executableLiquidityVerified:false};}
 return {ingest,read,broken:()=>broken};
}
function createClient({enabled=false,scopeConfirmed=false,keyId,pem,now=Date.now,open=(url,opts)=>new WebSocket(url,opts)}={}){
 if(enabled&&(!scopeConfirmed||!keyId||!pem))throw Error('Read-only credential confirmation required');
 let ws=null,book=null,target=[],retryAt=0,strikes=0,started=0,lastMessage=0,connected=false,session=null;const counts={connections:0,reconnects:0,gapsOrInvalid:0,errors:0,messages:0};
 function disconnect(failed){const old=ws;ws=null;book=null;connected=false;session=null;if(old)try{old.close();}catch{}if(failed){strikes++;counts.errors++;retryAt=now()+Math.min(300000,30000*2**Math.min(strikes-1,4));}else retryAt=Math.max(retryAt,now()+30000);}
 function tick(tickers){if(!enabled)return;const a=[...new Set(tickers)].sort();const valid=a.length===6&&new Set(a.map(t=>t.slice(2).split('15M-')[0])).size===6&&a.every(t=>validTicker(t.slice(2).split('15M-')[0],t));if(!valid){if(ws)disconnect(false);return;}if(ws&&a.join(',')!==target.join(',')){disconnect(false);return;}if(ws){if(now()-lastMessage>45000)disconnect(true);return;}if(now()<retryAt)return;
  try{target=a;book=createBook(a);session=crypto.randomUUID();started=lastMessage=now();const current=open(URL,{headers:headers(keyId,pem,now())});ws=current;counts.connections++;if(counts.connections>1)counts.reconnects++;
   current.addEventListener('open',()=>{if(ws!==current)return;connected=true;current.send(JSON.stringify({id:1,cmd:'subscribe',params:{channels:['orderbook_delta'],market_tickers:target}}));});
   current.addEventListener('message',e=>{if(ws!==current)return;try{if(typeof e.data!=='string'||Buffer.byteLength(e.data)>1048576)throw Error('Invalid message');const msg=JSON.parse(e.data);lastMessage=now();if(!book.ingest(msg,lastMessage)){counts.gapsOrInvalid++;disconnect(true);return;}counts.messages++;if(target.every(t=>book.read(t,lastMessage)))strikes=0;}catch{counts.gapsOrInvalid++;disconnect(true);}});
   current.addEventListener('error',()=>{if(ws===current)disconnect(true);});current.addEventListener('close',()=>{if(ws===current)disconnect(true);});
  }catch{disconnect(true);}}
 return {tick,stop:()=>disconnect(false),read:t=>{const r=book?.read(t,now());return r?{...r,session}:null;},status:()=>({enabled,connected,subscribedMarkets:target.length,freshBooks:book?target.filter(t=>book.read(t,now())).length:0,...counts,retryAt:retryAt||null,researchOnly:true,ordersEnabled:false,automatedEntriesEnabled:false,promotionEnabled:false,executableLiquidityVerified:false,scopeConfirmedByOperator:scopeConfirmed})};
}
module.exports={headers,createBook,createClient,URL};
