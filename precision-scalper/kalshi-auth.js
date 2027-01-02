'use strict';
// Optional request signing for the public market GETs, so Kalshi counts them against the account instead of
// the shared host address. Signs GET only. Use a key created with scopes ["read"]; this module cannot check that.
const crypto=require('node:crypto'),fs=require('node:fs');
const PREFIX='/trade-api/v2';

// Returns {signer, error}. Both null when nothing is configured. Error text never contains key material.
function makeSigner(env,{now=Date.now,readFile=p=>fs.readFileSync(p,'utf8')}={},demo=false){
  const id=(env.KALSHI_API_KEY_ID||'').trim();
  const inline=env.KALSHI_API_PRIVATE_KEY||'',file=env.KALSHI_API_PRIVATE_KEY_FILE||'';
  if(!id&&!inline&&!file)return {signer:null,error:null};
  if(!id||(!inline&&!file))return {signer:null,error:'Kalshi key ID and private key must both be set'};
  let key;
  try{key=crypto.createPrivateKey(inline?inline.replace(/\\n/g,'\n'):readFile(file));}
  catch{return {signer:null,error:'Kalshi private key could not be loaded'};}
  const type=key.asymmetricKeyType;
  if(type!=='rsa'&&type!=='ed25519')return {signer:null,error:'Kalshi private key must be RSA or Ed25519'};
  // Kalshi signs timestamp + METHOD + full request path without the query string.
  const sign=(method,fullPath)=>{
    const timestamp=String(now());
    const message=Buffer.from(timestamp+method+fullPath.split('?')[0],'utf8');
    const signature=type==='ed25519'?crypto.sign(null,message,key):
      crypto.sign('sha256',message,{key,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:crypto.constants.RSA_PSS_SALTLEN_DIGEST});
    return {'KALSHI-ACCESS-KEY':id,'KALSHI-ACCESS-TIMESTAMP':timestamp,'KALSHI-ACCESS-SIGNATURE':signature.toString('base64')};
  };
  const signer={
    headers(path){return sign('GET',PREFIX+path);},
    // WebSocket handshake: GET /trade-api/ws/v2 (market-data reads only).
    websocket(){return sign('GET','/trade-api/ws/v2');},
  };
  // Write signing exists only on the demo signer; the demo trader pins its own host. This module never sends anything.
  if(demo)signer.request=(method,path)=>{
    if(method!=='GET' && !(method==='POST' && path===require('./demo-protocol-v2').CREATE))throw Error('Unsupported demo request');
    return sign(method,PREFIX+path);
  };
  // Only on the isolated demo signer. The normal request signer still rejects this endpoint.
  if(demo)signer.mockSetupHeaders=()=>sign('POST',PREFIX+'/portfolio/intra_exchange_instance_transfer');
  return {error:null,signer};
}
function createSigner(env=process.env,opts={}){return makeSigner(env,opts,false);}
// Separate demo-exchange credentials. Production keys never load here, and demo keys never sign production reads.
function createDemoSigner(env=process.env,opts={}){
  return makeSigner({KALSHI_API_KEY_ID:env.KALSHI_DEMO_API_KEY_ID,KALSHI_API_PRIVATE_KEY:env.KALSHI_DEMO_API_PRIVATE_KEY,
    KALSHI_API_PRIVATE_KEY_FILE:env.KALSHI_DEMO_API_PRIVATE_KEY_FILE},opts,true);
}
module.exports={createSigner,createDemoSigner};
