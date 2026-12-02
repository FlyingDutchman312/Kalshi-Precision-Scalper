const test=require('node:test'),assert=require('node:assert/strict');
const {createTradeFeed}=require('./trade-feed');
const {createQuoteFeed}=require('./quote-feed');
for(const [name,create] of [['trade',createTradeFeed],['quote',createQuoteFeed]]){
 test(name+' recursive socket error disconnects once and retries once',()=>{
  const handlers={};let closes=0;const timers=[];
  const socket={readyState:0,addEventListener(n,f){handlers[n]=f;},close(){closes++;if(closes>1)throw Error('recursive close');handlers.error();handlers.close();}};
  const feed=create({connect:()=>socket,schedule:(f,ms)=>{timers.push({f,ms});return timers.length;},cancel:()=>{}});
  feed.start();handlers.error();
  assert.equal(closes,1);assert.equal(timers.length,1);assert.equal(timers[0].ms,1000);
  assert.equal(feed.status().connected,false);assert.equal(feed.status().reconnects,1);
  assert.equal(feed.read('BNB'),null);assert.equal(feed.read('DOGE'),null);
  feed.stop();
 });
}
