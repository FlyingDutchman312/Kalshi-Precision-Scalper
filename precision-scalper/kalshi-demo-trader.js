'use strict';
// v1.9.9 Kalshi DEMO exchange client (fake money). The host is fixed to Kalshi's demo API and cannot be changed by
// configuration; production keys are never loaded here (see kalshi-auth createDemoSigner). Only these calls exist:
//   POST /portfolio/orders            one immediate-or-cancel limit BUY; never retried
//   GET  /portfolio/orders/{id}, /portfolio/orders?ticker=, /portfolio/fills?order_id=, /markets/{ticker}, /portfolio/balance
// Request fields follow docs.kalshi.com create-order: ticker, client_order_id, side, action, count, type,
// yes_price_dollars / no_price_dollars, time_in_force. Responses are read in both the fixed-point (_fp, _dollars)
// and older integer shapes.
const DEMO_BASE = 'https://external-api.demo.kalshi.co/trade-api/v2';
const TICKER_OK = t => typeof t === 'string' && /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const GET_PATHS = [/^\/portfolio\/orders\/[A-Za-z0-9-]{1,80}$/, /^\/portfolio\/orders\?ticker=KX[A-Z0-9-]+&limit=\d{1,3}$/,
  /^\/portfolio\/fills\?order_id=[A-Za-z0-9-]{1,80}&limit=\d{1,4}$/, /^\/markets\/KX[A-Z0-9-]+$/, /^\/portfolio\/balance$/];

// Normalise an order object from either response shape.
function readOrder(o) {
  if (!o || typeof o !== 'object' || typeof o.order_id !== 'string') return null;
  const filled = num(o.fill_count_fp ?? o.fill_count);
  const cost = num(o.taker_fill_cost_dollars) + (Number.isFinite(num(o.maker_fill_cost_dollars)) ? num(o.maker_fill_cost_dollars) : 0);
  const costLegacy = (num(o.taker_fill_cost) + (num(o.maker_fill_cost) || 0)) / 100;
  const fees = num(o.taker_fees_dollars) + (Number.isFinite(num(o.maker_fees_dollars)) ? num(o.maker_fees_dollars) : 0);
  const feesLegacy = (num(o.taker_fees) + (num(o.maker_fees) || 0)) / 100;
  return { orderId: o.order_id, clientOrderId: o.client_order_id ?? null, ticker: o.ticker ?? null, status: o.status ?? null,
    filled: Number.isFinite(filled) ? filled : null,
    cost: Number.isFinite(cost) ? cost : Number.isFinite(costLegacy) ? costLegacy : null,
    fees: Number.isFinite(fees) ? fees : Number.isFinite(feesLegacy) ? feesLegacy : null };
}
function sumFills(fills, orderId) {
  let n = 0, cost = 0, fees = 0; const ids = new Set();
  for (const f of fills || []) {
    if (f.order_id !== orderId || ids.has(f.fill_id)) continue; ids.add(f.fill_id);
    const c = num(f.count_fp ?? f.count), side = f.outcome_side ?? f.side;
    const p = num(side === 'no' ? (f.no_price_dollars ?? num(f.no_price) / 100) : (f.yes_price_dollars ?? num(f.yes_price) / 100));
    const fee = num(f.fee_cost);
    if (!Number.isFinite(c) || !Number.isFinite(p)) return null;
    n += c; cost += c * p; fees += Number.isFinite(fee) ? fee : 0;
  }
  return { filled: n, cost: Math.round(cost * 10000) / 10000, fees: Math.round(fees * 10000) / 10000, fills: ids.size };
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
    const headers = { Accept: 'application/json', 'User-Agent': 'PrecisionScalperDemo/1.9.9', ...signer.request(method, path) };
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetchImpl(DEMO_BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(8000) });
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
  function placeIoc({ ticker, side, count, limit, clientOrderId, deadline = Infinity }) {
    if (!TICKER_OK(ticker) || !['yes', 'no'].includes(side) || !Number.isInteger(count) || count < 1 || count > 25
      || !(limit > 0 && limit < 1) || !/^scalper199-[a-f0-9]{24}$/.test(clientOrderId)) return Promise.reject(Error('Invalid demo order'));
    const body = { ticker, client_order_id: clientOrderId, side, action: 'buy', count, type: 'limit', time_in_force: 'immediate_or_cancel',
      [side + '_price_dollars']: limit.toFixed(4) };
    return orderLane(async () => {
      if (now() > deadline) { st.notSent++; const e = Error('Demo order not sent: decision too old'); e.notSent = true; e.definitelyRejected = true; throw e; }
      st.posts++; const sent = now();
      try { const data = await call('POST', '/portfolio/orders', body); const ackMs = now() - sent; st.lastAckMs = ackMs; return { order: readOrder(data?.order ?? data), ackMs, sentAt: sent }; }
      catch (e) { st.errors++; st.lastError = e.message; e.sentAt = sent; e.definitelyRejected = e.httpStatus >= 400 && e.httpStatus < 500 && e.httpStatus !== 408 && e.httpStatus !== 429; throw e; }
    });
  }
  return {
    placeIoc,
    order: id => get('/portfolio/orders/' + id).then(d => readOrder(d?.order ?? d)),
    ordersForTicker: t => get('/portfolio/orders?ticker=' + t + '&limit=100').then(d => (d?.orders || []).map(readOrder).filter(Boolean)),
    fills: id => get('/portfolio/fills?order_id=' + id + '&limit=100').then(d => sumFills(d?.fills, id)),
    market: t => get('/markets/' + t).then(d => d?.market ?? null),
    balance: () => get('/portfolio/balance'),
    status: () => ({ ...st, host: DEMO_BASE }),
  };
}
module.exports = { DEMO_BASE, createDemoTrader, readOrder, sumFills };
