'use strict';

// One public GET queue for discovery and settlement. No account/order access.
function createKalshiReader({fetchImpl=fetch, now=Date.now,
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)), random=Math.random,
  intervalMs=1000, maxIntervalMs=8000, backoffBaseMs=10000, backoffMaxMs=120000, coordinatedPacing=false,
  signer=null, signerError=null, signedPacing={}}={}) {
  const base='https://external-api.kalshi.com/trade-api/v2';
  // Signed requests may run on a faster pace. If Kalshi rejects the key, drop back to the unsigned pace for good.
  const unsignedPacing={intervalMs,maxIntervalMs,backoffBaseMs,backoffMaxMs};
  let authError=signerError;
  if(signer)({intervalMs,maxIntervalMs,backoffBaseMs,backoffMaxMs}={...unsignedPacing,...signedPacing});
  const pending=new Map(), cache=new Map(), queue=[];
  const counters={requests:0,rateLimited:0,cacheHits:0,coalesced:0,deferred:0,expired:0,discovery:0,quotes:0,settlement:0,feeMetadata:0,depthBook:0,tradeFlow:0,fairSettlementSlots:0};
  let running=false, nextRequestAt=0, blockedUntil=0, strikes=0;
  let lastRateLimitAt=null, lastSuccessAt=null;
  let adaptiveIntervalMs=intervalMs, successes=0, pacingRecoveries=0;
  let cooldownReason=null,lastFeeRequestAt=-Infinity,lastFairSettlementAt=-Infinity;
  function limited() {
    const e=new Error('Kalshi HTTP 429; shared backoff active');
    e.code='KALSHI_RATE_LIMIT';e.retryAt=new Date(blockedUntil).toISOString();return e;
  }
  function dropSigner(reason) {
    signer=null;authError=reason;
    ({intervalMs,maxIntervalMs,backoffBaseMs,backoffMaxMs}=unsignedPacing);
    adaptiveIntervalMs=Math.max(intervalMs,adaptiveIntervalMs);
  }
  async function drain() {
    if(running)return;running=true;
    try {
      while(queue.length) {
        // Select the next job after pacing, so newly queued live work can take priority.
        const wait=Math.max(0,nextRequestAt-now());
        if(now()>=blockedUntil&&wait)await sleep(wait);
        // At most one metadata slot per ten minutes, using the same pacing and cooldown.
        const fair=coordinatedPacing&&now()-lastFairSettlementAt>=60000&&queue.find(j=>j.kind==='settlement'&&now()-j.created>=Math.min(20000,adaptiveIntervalMs)&&now()-j.created<=j.maxQueueMs);
        const reserved=fair||queue.find(j=>j.kind==='feeMetadata'&&now()-j.created>=60000&&now()-lastFeeRequestAt>=600000);
        queue.sort((a,b)=>(a===reserved?-1:b===reserved?1:a.priority-b.priority||a.created-b.created));
        const job=queue.shift();
        try {
          if(now()<blockedUntil){counters.deferred++;throw limited();}
          if(now()-job.created>job.maxQueueMs){counters.expired++;throw Error('Kalshi read expired in queue');}
          if(job.kind==='feeMetadata'){if(now()-lastFeeRequestAt<600000)throw Error('Fee slot not due');lastFeeRequestAt=now();}
          if(job===fair){lastFairSettlementAt=now();counters.fairSettlementSlots++;}
          nextRequestAt=now()+adaptiveIntervalMs;counters.requests++;counters[job.kind]++;
          const send=signed=>fetchImpl(base+job.path,{
            headers:{Accept:'application/json','User-Agent':'PrecisionScalperResearch/1.4.1',...signed},
            redirect:'error', signal:AbortSignal.timeout(8000)});
          let signed=null;
          if(signer)try{signed=signer.headers(job.path);}catch{dropSigner('Kalshi request signing failed');}
          let response=await send(signed);
          if(signed&&(response.status===401||response.status===403)) {
            dropSigner(`Kalshi rejected the API key (HTTP ${response.status})`);
            await sleep(intervalMs);nextRequestAt=now()+adaptiveIntervalMs;counters.requests++;counters[job.kind]++;
            response=await send(null);
          }
          if(response.status===429) {
            counters.rateLimited++;strikes++;successes=0;adaptiveIntervalMs=Math.min(Math.max(intervalMs,maxIntervalMs),Math.max(intervalMs,adaptiveIntervalMs*1.5));nextRequestAt=Math.max(nextRequestAt,now()+adaptiveIntervalMs);
            // Kalshi normally omits Retry-After. Respect it if a proxy supplies it.
            const retry=response.headers?.get('retry-after');
            const retryMs=retry==null?0:Number.isFinite(Number(retry))?
              Number(retry)*1000:Math.max(0,Date.parse(retry)-now())||0;
            const rawReset=response.headers?.get('x-ratelimit-reset');
            const reset=rawReset==null||rawReset===''?NaN:Number(rawReset)*1000;
            const exponential=Math.min(backoffMaxMs,backoffBaseMs*2**Math.min(strikes-1,10));
            const resetMs=Number.isFinite(reset)?(reset>=1e12?Math.max(0,reset-now()):Math.max(0,reset)):0;
            const localDelay=exponential+random()*1000;
            // A proxy or bad header must not park the reader for hours: header waits are capped at backoffMaxMs.
            const retryCapped=Math.min(retryMs,backoffMaxMs),resetCapped=Math.min(resetMs,backoffMaxMs);
            blockedUntil=now()+Math.max(localDelay,retryCapped,resetCapped);
            cooldownReason=retryCapped>=localDelay&&retryCapped>=resetCapped?'retry_after':resetCapped>=localDelay?'rate_limit_reset':'local_backoff';
            lastRateLimitAt=new Date(now()).toISOString();
            throw limited();
          }
          if (!response.ok) {
            const error = new Error(`Kalshi HTTP ${response.status}`);
            error.httpStatus = response.status;
            throw error;
          }
          const data=await response.json();
          if(++successes>=(coordinatedPacing?12:60)){strikes=coordinatedPacing?Math.max(0,strikes-1):0;adaptiveIntervalMs=Math.max(intervalMs,adaptiveIntervalMs-(coordinatedPacing?Math.max(250,Math.floor(adaptiveIntervalMs*0.1)):250));successes=0;pacingRecoveries++;}lastSuccessAt=new Date(now()).toISOString();
          const ttl=data?.market?.status==='finalized'?3600000:job.cacheMs;
          if(ttl>0)cache.set(job.path,{data,expires:now()+ttl});
          job.resolve(data);
        } catch(e) {job.reject(e);}
        finally {pending.delete(job.path);}
      }
    } finally {running=false;}
  }
  function get(path, {independent=false}={}) {
    const fee=typeof path==='string'&&/^\/series\/KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M$/.test(path);
    // Research-only order book read for one 15-minute crypto market; lowest priority, never cached.
    const book=typeof path==='string'&&/^\/markets\/KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+\/orderbook\?depth=\d{1,3}$/.test(path);
    // Research-only trade history for one 15-minute crypto market after it closed; lowest priority, never cached.
    const flow=typeof path==='string'&&/^\/markets\/trades\?ticker=KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+&min_ts=\d{10}&max_ts=\d{10}&limit=\d{1,4}(?:&cursor=[A-Za-z0-9%_.-]{1,400})?$/.test(path);
    if(typeof path!=='string'||(!fee&&!book&&!flow&&!/^\/markets(?:\?|\/)[A-Za-z0-9%_=&,.-]+$/.test(path) && !/^\/historical\/markets\/KX[A-Z0-9-]+$/.test(path)))
      return Promise.reject(Error('Only public market GET paths are allowed'));
    for(const [key,value] of cache)if(value.expires<=now())cache.delete(key);
    const hit=independent?null:cache.get(path);
    if(hit){counters.cacheHits++;return Promise.resolve(hit.data);}
    if(pending.has(path)){counters.coalesced++;return pending.get(path);}
    if(now()<blockedUntil){counters.deferred++;return Promise.reject(limited());}
    if(queue.length>=80)return Promise.reject(Error('Kalshi read queue full'));
    const detail=!path.startsWith('/markets?');
    const kind=fee?'feeMetadata':book?'depthBook':flow?'tradeFlow':detail?'settlement':path.includes('series_ticker=')?'discovery':'quotes';
    const promise=new Promise((resolve,reject)=>queue.push({path,resolve,reject,
      created:now(),kind,priority:book||flow?4:fee?3:detail?2:kind==='discovery'?1:0,maxQueueMs:book?10000:flow?60000:fee?180000:detail?60000:Math.max(12000,maxIntervalMs+8000),
      // Live quotes are never served from a cache. Settlement details may be shared.
      cacheMs:fee||book||flow?0:detail?60000:0}));
    pending.set(path,promise);void drain();return promise;
  }
  function status(){return {...counters,signed:!!signer,authError,queued:queue.length,inFlight:pending.size,
    intervalMs,maxIntervalMs,adaptiveIntervalMs,cooldownUntil:now()<blockedUntil?new Date(blockedUntil).toISOString():null,
    lastRateLimitAt,lastSuccessAt,consecutiveSuccesses:successes,backoffStrikes:strikes,pacingRecoveries,cooldownReason:now()<blockedUntil?cooldownReason:null,nextRequestAt:new Date(nextRequestAt).toISOString()};}
  return {get,status};
}
module.exports={createKalshiReader};
