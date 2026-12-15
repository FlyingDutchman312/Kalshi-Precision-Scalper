'use strict';
// Optional request signing for the public market GETs, so Kalshi counts them against the account instead of
// the shared host address. Signs GET only. Use a key created with scopes ["read"]; this module cannot check that.
const crypto=require('node:crypto'),fs=require('node:fs');
const PREFIX='/trade-api/v2';

// Returns {signer, error}. Both null when nothing is configured. Error text never contains key material.
function createSigner(env=process.env,{now=Date.now,readFile=p=>fs.readFileSync(p,'utf8')}={}){
  const id=(env.KALSHI_API_KEY_ID||'').trim();
  const inline=env.KALSHI_API_PRIVATE_KEY||'',file=env.KALSHI_API_PRIVATE_KEY_FILE||'';
  if(!id&&!inline&&!file)return {signer:null,error:null};
  if(!id||(!inline&&!file))return {signer:null,error:'Kalshi key ID and private key must both be set'};
  let key;
  try{key=crypto.createPrivateKey(inline?inline.replace(/\\n/g,'\n'):readFile(file));}
  catch{return {signer:null,error:'Kalshi private key could not be loaded'};}
  const type=key.asymmetricKeyType;
  if(type!=='rsa'&&type!=='ed25519')return {signer:null,error:'Kalshi private key must be RSA or Ed25519'};
  return {error:null,signer:{headers(path){
    const timestamp=String(now());
    const message=Buffer.from(timestamp+'GET'+PREFIX+path.split('?')[0],'utf8');
    const signature=type==='ed25519'?crypto.sign(null,message,key):
      crypto.sign('sha256',message,{key,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:crypto.constants.RSA_PSS_SALTLEN_DIGEST});
    return {'KALSHI-ACCESS-KEY':id,'KALSHI-ACCESS-TIMESTAMP':timestamp,'KALSHI-ACCESS-SIGNATURE':signature.toString('base64')};
  }}};
}
module.exports={createSigner};
