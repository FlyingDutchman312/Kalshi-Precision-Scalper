'use strict';
// An explicitly armed, single-contract connectivity check. No strategy signal, no implied edge.
// Only freshly observed offers from the six tracked 15-minute markets may be used.
function armed(c, now) {
  const delta = Date.parse(c?.verify_until) - now;
  return c?.stopped === false && delta > 0 && delta <= 900000;
}
function selectOffer(markets, prod, demo, now) {
  let best = null;
  for (const [symbol, m] of Object.entries(markets)) {
    if (!/^(BTC|ETH|SOL|XRP|BNB|DOGE)$/.test(symbol) ||
        !new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(m?.ticker) ||
        !(Date.parse(m.close)>now+15000 && Date.parse(m.close)<=now+900000)) continue;
    for (const side of ['yes','no']) {
      const d = demo.quote(m.ticker,side,now).quote;
      if (!fresh(d,m.ticker,side,'demo') || d.bestAsk < .001 || d.bestAsk > .999 ||
          d.asks[0][1]<1 || (best && d.bestAsk>=best.limit)) continue;
      const p = prod.quote(m.ticker,side,now).quote;
      if (!fresh(p,m.ticker,side,'production')) continue;
      best = {strategy:'verification',symbol,ticker:m.ticker,side,quote:p,limit:d.bestAsk,
        closeAt:m.close,observedAt:now,probability:null,edgeCents:null};
    }
  }
  return best;
}
function fresh(q,ticker,side,source) {
  return q?.ticker===ticker && q.side===side && q.source===source &&
    Number.isFinite(q.ageMs) && q.ageMs>=0 && q.ageMs<=500 && Number.isFinite(q.bestAsk) &&
    q.bestAsk>0 && q.bestAsk<1 && q.asks?.[0]?.[0]===q.bestAsk && q.asks[0][1]>0;
}
function createCheck({db,readControl,markets,prod,demo,trader,submit,now,log}) {
  let eligible=new Set(),next=0,expires=0,finished=false,busy=false,report=0;
  async function tick(){
    if(finished||busy||now()<next)return;
    busy=true;
    try {
      if(now()>=expires){
        next=now()+20000;
        const c=await readControl();
        if(!armed(c,now()))return;
        // Authenticated demo read before the one-use reservation. Never log account details.
        eligible=await require('./demo-shard').preflight({db,readControl,trader,now,until:Date.parse(c.verify_until),log},c,markets());
        expires=Date.parse(c.verify_until);
        // Use existing rate-limited book probes for the short verification window.
        demo.prioritizeUntil?.(expires);
        prod.prioritizeUntil?.(expires);
        log('DEMO_VERIFY AUTHENTICATED_READ_OK');
      }
      if(now()>=expires)return;
      next=now()+500;
      const live=Object.fromEntries(Object.entries(markets()).filter(([,m])=>eligible.has(m?.ticker)));
      if(!Object.keys(live).length){expires=0;return;}
      const e=selectOffer(live,prod,demo,now());
      if(!e){
        if(now()>=report){log('DEMO_VERIFY WAITING_FOR_FRESH_MATCHED_BOOKS');report=now()+30000;}
        return;
      }
      // Only an explicit pre-reservation book rejection can be reconsidered. The database
      // also enforces one verification reservation across restarts and concurrent workers.
      finished=true;
      let reason='SUBMITTED';
      await submit(e,r=>{reason=r;return false;},expires);
      if(['VERIFY_QUOTE_MOVED','INVALID_DEMO_QUOTE','INVALID_OR_EXPIRED_DECISION'].includes(reason))finished=false;
      log('DEMO_VERIFY '+reason);
    } catch(err) {
      next=now()+30000;
      log('DEMO_VERIFY '+(String(err?.message).match(/^Kalshi demo HTTP \d{3}|^PREFLIGHT_[A-Z_]+|^MOCK_SETUP_[A-Z_0-9]+/)?.[0]||'CHECK_FAILED'));
    } finally {busy=false;}
  }
  return {tick};
}
module.exports={createCheck,selectOffer,armed};
