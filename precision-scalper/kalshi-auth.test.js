'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createSigner}=require('./kalshi-auth');
const {createKalshiReader}=require('./kalshi-reader');
const pem=k=>k.privateKey.export({type:'pkcs8',format:'pem'});
const rsa=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),ed=crypto.generateKeyPairSync('ed25519');
const env=k=>({KALSHI_API_KEY_ID:'key-id',KALSHI_API_PRIVATE_KEY:pem(k)});

for(const [name,pair,verify] of [
  ['RSA-PSS',rsa,(m,s)=>crypto.verify('sha256',m,{key:rsa.publicKey,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32},s)],
  ['Ed25519',ed,(m,s)=>crypto.verify(null,m,ed.publicKey,s)]]) {
  test(name+' signs timestamp, GET and the full path without the query',()=>{
    const h=createSigner(env(pair),{now:()=>1800000000000}).signer.headers('/markets?tickers=A,B');
    assert.equal(h['KALSHI-ACCESS-KEY'],'key-id');assert.equal(h['KALSHI-ACCESS-TIMESTAMP'],'1800000000000');
    assert.ok(verify(Buffer.from('1800000000000GET/trade-api/v2/markets'),Buffer.from(h['KALSHI-ACCESS-SIGNATURE'],'base64')));
  });
}
test('escaped newlines and key files load; bad or partial settings stay unsigned without leaking',()=>{
  assert.ok(createSigner({KALSHI_API_KEY_ID:'k',KALSHI_API_PRIVATE_KEY:pem(ed).replace(/\n/g,'\\n')}).signer);
  assert.ok(createSigner({KALSHI_API_KEY_ID:'k',KALSHI_API_PRIVATE_KEY_FILE:'/x'},{readFile:()=>pem(rsa)}).signer);
  assert.deepEqual(createSigner({}),{signer:null,error:null});
  for(const bad of [{KALSHI_API_KEY_ID:'k'},{KALSHI_API_PRIVATE_KEY:pem(ed)},{KALSHI_API_KEY_ID:'k',KALSHI_API_PRIVATE_KEY:'secret-junk'}]){
    const r=createSigner(bad);assert.equal(r.signer,null);assert.ok(r.error);assert.doesNotMatch(r.error,/secret-junk|PRIVATE KEY-----/);
  }
});
function harness(statuses,options){
  let time=1800000000000;const calls=[];
  const reader=createKalshiReader({now:()=>time,sleep:async ms=>{time+=ms;},random:()=>0,intervalMs:8000,maxIntervalMs:30000,
    signedPacing:{intervalMs:2000,maxIntervalMs:8000},...options,
    fetchImpl:async(url,init)=>{calls.push({at:time,headers:init.headers});const status=statuses.shift()||200;
      return {status,ok:status===200,headers:new Headers(),json:async()=>({markets:[]})};}});
  return {reader,calls};
}
test('without a key the request headers and pace are unchanged',async()=>{
  const {reader,calls}=harness([]);
  await reader.get('/markets?status=open');await reader.get('/markets?status=closed');
  assert.deepEqual(Object.keys(calls[0].headers),['Accept','User-Agent']);
  assert.equal(calls[1].at-calls[0].at,8000);assert.equal(reader.status().signed,false);
});
test('a key signs each read and uses the faster pace',async()=>{
  const {reader,calls}=harness([],{signer:createSigner(env(ed)).signer});
  await reader.get('/markets?status=open');await reader.get('/markets?status=closed');
  assert.ok(calls.every(c=>c.headers['KALSHI-ACCESS-SIGNATURE']));
  assert.equal(calls[1].at-calls[0].at,2000);assert.equal(reader.status().signed,true);
});
for(const rejected of [401,403]) test(`HTTP ${rejected} drops the key, retries unsigned and restores the old pace`,async()=>{
  const {reader,calls}=harness([rejected],{signer:createSigner(env(ed)).signer});
  await reader.get('/markets?status=open');await reader.get('/markets?status=closed');
  assert.equal(calls.length,3);assert.equal(calls[1].headers['KALSHI-ACCESS-KEY'],undefined);
  assert.equal(calls[2].at-calls[1].at,8000);
  const s=reader.status();assert.equal(s.signed,false);assert.match(s.authError,new RegExp(rejected));assert.equal(s.intervalMs,8000);
});
