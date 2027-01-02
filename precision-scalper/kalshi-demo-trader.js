'use strict';
// Fixed demo hosts only. The one-time mock setup is separate from order placement.
const { CREATE, buildIoc, parseReceipt, sumFills, decimal } = require('./demo-protocol-v2');
const DEMO_READ = 'https://external-api-read.demo.kalshi.co/trade-api/v2';
const DEMO_BASE = 'https://external-api.demo.kalshi.co/trade-api/v2';
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const GET_PATHS = [/^\/portfolio\/orders\/[A-Za-z0-9-]{1,80}$/, /^\/portfolio\/orders\?ticker=KX[A-Z0-9-]+&limit=\d{1,3}$/,
  /^\/portfolio\/fills\?order_id=[A-Za-z0-9-]{1,80}&limit=\d{1,4}$/, /^\/markets\/KX[A-Z0-9-]+$/, /^\/portfolio\/balance(?:\?exchange_index=[02]&subaccount=0)?$/];

// Normalise an order object from either response shape.
function readOrder(o) {
  if (!o || typeof o !== 'object' || typeof o.order_id !== 'string') return null;
  const filled = num(o.fill_count_fp ?? o.fill_count);
  const cost = num(o.taker_fill_cost_dollars) + (Number.isFinite(num(o.maker_fill_cost_dollars)) ? num(o.maker_fill_cost_dollars) : 0);
  const costLegacy = (num(o.taker_fill_cost) + (num(o.maker_fill_cost) || 0)) / 100;
  const fees = num(o.taker_fees_dollars) + (Number.isFinite(num(o.maker_fees_dollars)) ? num(o.maker_fees_dollars) : 0);
  const feesLegacy = (num(o.taker_fees) + (num(o.maker_fees) || 0)) / 100;
  return { orderId: o.order_id, clientOrderId: o.client_order_id ?? null, ticker: o.ticker ?? null, status: o.status ?? null,
    filled: decimal(o.fill_count_fp ?? o.fill_count, 2) != null ? filled : null,
    outcomeSide: o.outcome_side ?? null, bookSide: o.book_side ?? null,
    initialCount: decimal(o.initial_count_fp, 2) == null ? null : Number(o.initial_count_fp),
    remaining: decimal(o.remaining_count_fp, 2) == null ? null : Number(o.remaining_count_fp),
    cost: Number.isFinite(cost) ? cost : Number.isFinite(costLegacy) ? costLegacy : null,
    fees: Number.isFinite(fees) ? fees : Number.isFinite(feesLegacy) ? feesLegacy : null };
}
// Reconciliation must never interpret truncated or malformed collections as proof of no fill.
function completePage(d, key) {
  if (!Array.isArray(d?.[key]) || (d.cursor != null && d.cursor !== '')) throw Error('Incomplete demo ' + key);
  return d[key];
}

function createDemoTrader({ signer, fetchImpl = fetch, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), minGapMs = 150 }) {
  if (!signer || typeof signer.request !== 'function') throw Error('Demo trader needs the demo signer');
  const st = { posts: 0, gets: 0, errors: 0, notSent: 0, lastError: null, lastAckMs: null };
  // Two lanes: orders never wait behind reads (Kalshi meters reads and writes separately). Each lane is serial and spaced.
  function lane() {
    let last = 0, chain = Promise.resolve();
    return fn => { const p = chain.then(async () => { const w = last + minGapMs - now(); if (w > 0) await sleep(w); last = now(); return fn(); }); chain = p.catch(() => {}); return p; };
  }
  const readLane = lane(), orderLane = lane();
  async function call(method, path, body) {
    const headers = { Accept: 'application/json', 'User-Agent': 'PrecisionScalperDemo/2.0-preview', ...signer.request(method, path) };
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetchImpl((method === 'GET' ? DEMO_READ : DEMO_BASE) + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(8000) });
    let data = null; try { data = await r.json(); } catch {}
    if (!r.ok) { const e = Error('Kalshi demo HTTP ' + r.status + (data?.error?.code ? ' ' + data.error.code : '')); e.httpStatus = r.status; e.body = data; throw e; }
    return data;
  }
  function get(path) {
    if (!GET_PATHS.some(re => re.test(path))) return Promise.reject(Error('Demo GET path not allowed'));
    st.gets++; return readLane(() => call('GET', path)).catch(e => { st.errors++; st.lastError = e.message; throw e; });
  }
  // Exactly one POST per call, never retried here. A thrown error after sending means the outcome is unknown.
  // `deadline` (epoch ms): if the order lane reaches it later than that, nothing is sent (error.notSent).
  function placeIoc({ ticker, side, count, limit, clientOrderId, deadline, beforeSend, verification = false }) {
    let body;
    try { body = buildIoc({ ticker, side, count, limit, clientOrderId, verification }); }
    catch (e) { return Promise.reject(Object.assign(e, { notSent: true, definitelyRejected: true })); }
    return orderLane(async () => {
      if (!Number.isSafeInteger(deadline) || now() >= deadline || (beforeSend && !(await beforeSend())) || now() >= deadline) { st.notSent++; const e = Error('Demo order not sent: decision too old'); e.notSent = true; e.definitelyRejected = true; throw e; }
      st.posts++; const sent = now();
      try { const data = await call('POST', CREATE, body); const ackMs = now() - sent; st.lastAckMs = ackMs; return { order: parseReceipt(data, body), ackMs, sentAt: sent }; }
      catch (e) { st.errors++; st.lastError = e.message; e.sentAt = sent; e.definitelyRejected = e.httpStatus >= 400 && e.httpStatus < 500 && ![408,409,425,429].includes(e.httpStatus); throw e; }
    });
  }
  return {
    placeIoc,
    order: id => get('/portfolio/orders/' + id).then(d => readOrder(d?.order ?? d)),
    ordersForTicker: t => get('/portfolio/orders?ticker=' + t + '&limit=100').then(d => completePage(d, 'orders').map(readOrder).filter(Boolean)),
    fills: (id, expected) => get('/portfolio/fills?order_id=' + id + '&limit=100').then(d => sumFills(completePage(d, 'fills'), id, expected)),
    market: t => get('/markets/' + t).then(d => d?.market ?? null),
    balance: shard => get('/portfolio/balance'+(shard===undefined?'':'?exchange_index='+shard+'&subaccount=0')),
    // No variable server, amount, account or shard. Mock Predictions primary only.
    async prepareMockShard(id){
      if(typeof id!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))throw Error('MOCK_SETUP_ID');
      const response=await fetchImpl(DEMO_BASE+'/portfolio/intra_exchange_instance_transfer',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{'Content-Type':'application/json',...signer.mockSetupHeaders()},
        body:JSON.stringify({source:'event_contract',destination:'event_contract',source_exchange_shard:0,
          destination_exchange_shard:2,source_subaccount:0,destination_subaccount:0,amount:10300,client_transfer_id:id})
      });
      const data=await response.json().catch(()=>null);
      if(!response.ok||typeof data?.transfer_id!=='string'||!data.transfer_id)
        throw Error('MOCK_SETUP_HTTP_'+response.status+'_'+(String(data?.error?.code||'').match(/^[a-z_]{1,50}$/)?.[0]||'UNKNOWN'));
    },
    status: () => ({ ...st, host: DEMO_BASE, readHost: DEMO_READ }),
  };
}
module.exports = { DEMO_BASE, DEMO_READ, createDemoTrader, readOrder, sumFills };
