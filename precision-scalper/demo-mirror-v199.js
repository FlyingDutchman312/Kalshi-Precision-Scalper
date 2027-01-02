'use strict';
// v1.9.9 mirror accepted live-book paper entries (v198) onto the Kalshi DEMO exchange as small immediate-or-cancel
// limit buys, so real fills can be compared with paper fills. Fake money only; see kalshi-demo-trader.js.
//
// Per entry: the demo order book must be fresh (<= 1000 ms, same rule as production), the limit is the worst price
// that still clears the strategy edge after fee (the same rule the paper ledger walks with), and the database
// reserves the order under lock (stop switch, size, hourly and daily-loss caps, one per strategy and market) before
// anything is sent. One POST, never retried. Unclear outcomes are reconciled from the demo account.
const { armed,createCheck } = require('./demo-check');
const { confirmedFill } = require('./demo-protocol-v2');
const crypto = require('node:crypto');
const { createStats } = require('./kalshi-ws');
const TABLE = 'scalper_demo_orders_v199';
const FEE = p => .07 * p * (1 - p);
const DEFAULTS = Object.freeze({ contracts: 5, maxSendDelayMs: 1500, reconcileAfterMs: 3000, reviewAfterMs: 120000, settleAfterMs: 120000 });

// Highest whole-cent price p with probability - p - fee(p) >= edge. Whole cents are valid on every Kalshi price grid.
function limitPrice(probability, edgeCents) {
  for (let c = 99; c >= 1; c--) { const p = c / 100; if (probability - p - FEE(p) >= edgeCents / 100 - 1e-9) return p; }
  return null;
}
const clientId = (strategy, ticker) => 'scalper199-' + crypto.createHash('sha256').update('v199|' + strategy + '|' + ticker).digest('hex').slice(0, 24);
const eq = v => 'eq.' + encodeURIComponent(v);
const round4 = v => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
const clip = s => (s == null ? null : String(s).slice(0, 300));

function createDemoMirror({ enabled = false, trader, demoFeed, rpc, db, readControl, markets, prod, now = Date.now, config = {}, log = console.log }) {
  const cfg = { ...DEFAULTS, ...config };
  const on = !!(enabled && trader && demoFeed);
  const st = { enabled: on, demoExchangeOnly: true, reserved: 0, sent: 0, confirmedRequested: 0, filledOrders: 0, filledContracts: 0, requestedContracts: 0,
    rejected: 0, unknown: 0, settled: 0, errors: 0, reasons: {}, lastOrder: null };
  const ack = createStats(3600000), signalToSend = createStats(3600000), priceGap = createStats(86400000);
  let offset = 0;
  const record = r => { st.reasons[r] = (st.reasons[r] || 0) + 1; return false; };
  const patch = (row, body) => db('?strategy=' + eq(row.strategy) + '&ticker=' + eq(row.ticker) + '&status=' + eq(row.status), 'PATCH', { ...body, updated_at: new Date(now()).toISOString() }, TABLE);
  let busy = false;

  function track(ticker, closeAt) { if (on) demoFeed.track(ticker, closeAt); }

  function executable(q, limit) {
    return q && Number.isFinite(q.bestAsk) && q.bestAsk > 0 && q.bestAsk <= limit &&
      Number.isFinite(q.ageMs) && q.ageMs >= 0 && q.ageMs <= 1000 &&
      Array.isArray(q.asks) && q.asks[0]?.[0] === q.bestAsk && q.asks[0][1] > 0;
  }

  // One log line per mirrored paper entry (sent, or why not), readable from the service logs after restarts.
  async function onEntry(e) {
    if (!on || !['conservative','moderate','volatile'].includes(e?.strategy)) return false;
    let outcome = 'SUBMITTED';
    const note = reason => { outcome = reason; return record(reason); };
    const sent = await onEntryInner(e, note);
    try { const d = demoFeed.quote(e.ticker, e.side, now()); log('DEMO_MIRROR ' + JSON.stringify({ ticker: e.ticker, strategy: e.strategy, side: e.side, outcome,
      limit: limitPrice(e.probability, e.edgeCents), prodAsk: e.quote?.bestAsk, demoAsk: d.quote?.bestAsk ?? null, demoBook: d.quote ? Math.round(d.quote.ageMs) + 'ms' : d.reason })); } catch {}
    return sent;
  }
  async function onEntryInner(e, note, expires = null) {
    const check = expires != null;
    const count = check ? 1 : cfg.contracts;
    try {
      demoFeed.track(e.ticker, e.closeAt);
      const d = demoFeed.quote(e.ticker, e.side, now());
      if (!d.quote) return note(check ? 'VERIFY_QUOTE_MOVED' : 'DEMO_' + d.reason);
      if (check && (d.quote.bestAsk !== e.limit || d.quote.asks[0][1] < 1)) return note('VERIFY_QUOTE_MOVED');
      const limit = check ? e.limit : limitPrice(e.probability, e.edgeCents);
      if (limit == null) return note('NO_LIMIT_CLEARS_EDGE');
      if (d.quote.bestAsk > limit) return note('DEMO_ASK_ABOVE_LIMIT');
      if (!executable(d.quote, limit)) return note('INVALID_DEMO_QUOTE');
      if ((!check && (!Number.isFinite(e.probability) || e.probability < .8 || e.probability > 1 ||
          !Number.isFinite(e.edgeCents) || e.edgeCents < 0)) || !e.ticker.startsWith('KX' + e.symbol + '15M-') ||
          !['yes','no'].includes(e.side)) return note('INVALID_SIGNAL');
      const close = Date.parse(e.closeAt);
      const deadline = Math.min(expires ?? Infinity, close, e.observedAt + cfg.maxSendDelayMs, e.observedAt + 1001 - Math.ceil(e.quote.ageMs));
      if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(e.observedAt) || now() < e.observedAt ||
          now() >= deadline || !executable(e.quote, 1)) return note('INVALID_OR_EXPIRED_DECISION');
      const id = clientId(e.strategy, e.ticker), pq = e.quote, dq = d.quote;
      const r = await rpc('scalper_demo_reserve_v199', { p_strategy: e.strategy, p_symbol: e.symbol, p_ticker: e.ticker, p_side: e.side,
        p_probability: e.probability, p_edge: check ? null : e.edgeCents / 100, p_observed_at: new Date(e.observedAt).toISOString(), p_close_at: e.closeAt,
        p_prod: { bestAsk: pq.bestAsk, ageMs: Math.round(pq.ageMs), lagP90Ms: pq.lagP90Ms == null ? null : Math.round(pq.lagP90Ms), levels: pq.asks.slice(0, 10) },
        p_demo: { bestAsk: dq.bestAsk, ageMs: Math.round(dq.ageMs), lagP90Ms: dq.lagP90Ms == null ? null : Math.round(dq.lagP90Ms), levels: dq.asks.slice(0, 10) },
        p_limit_price: limit, p_count: count, p_client_order_id: id });
      if (r !== 'RESERVED') return note('RESERVE_' + (typeof r === 'string' ? r : 'INVALID'));
      if (!check) st.reserved++;
      const row = { strategy: e.strategy, ticker: e.ticker, status: 'RESERVED' };
      // Re-check at the moment of sending: the reserve call took time, and the book may have moved or aged.
      const d2 = demoFeed.quote(e.ticker, e.side, now());
      const why = now() >= deadline ? 'DECISION_TOO_OLD_AT_SEND' : !d2.quote ? 'DEMO_' + d2.reason + '_AT_SEND' : d2.quote.bestAsk > limit ? 'DEMO_ASK_ABOVE_LIMIT_AT_SEND' : null;
      if (why) { await patch(row, { status: 'REJECTED', error: 'Not sent: ' + why }); return note(why); }
      let res;
      try { res = await trader.placeIoc({ ticker: e.ticker, side: e.side, count, limit, clientOrderId: id, deadline, verification: check,
        beforeSend: async () => {
          if (readControl) {
            const c = await readControl().catch(() => null);
            if (c?.stopped !== false || (check && (!armed(c,now()) || Date.parse(c.verify_until)!==expires))) return false;
          }
          const fresh = demoFeed.quote(e.ticker,e.side,now()).quote;
          return executable(fresh,limit) && (!check || fresh.asks[0][1]>=1);
        } }); }
      catch (err) {
        if (err.definitelyRejected) { st.rejected++; await patch(row, { status: 'REJECTED', error: clip(err.message), signal_to_send_ms: err.sentAt ? err.sentAt - e.observedAt : null }); return note(err.notSent ? 'NOT_SENT_DEADLINE' : 'ORDER_REJECTED'); }
        st.unknown++; await patch(row, { status: 'UNKNOWN_RECONCILE', error: clip(err.message), signal_to_send_ms: err.sentAt ? err.sentAt - e.observedAt : null }); return note('ORDER_UNKNOWN');
      }
      if (!check) { st.sent++; st.requestedContracts += count; }
      if (!check) { ack.add(now(), res.ackMs); signalToSend.add(now(), res.sentAt - e.observedAt); priceGap.add(now(), (dq.bestAsk - pq.bestAsk) * 100); }
      const o = res.order;
      if (!o) { st.unknown++; await patch(row, { status: 'UNKNOWN_RECONCILE', error: 'Unverified demo order receipt', send_to_ack_ms: res.ackMs, signal_to_send_ms: res.sentAt - e.observedAt }); return note('ORDER_UNKNOWN'); }
      // Acknowledgement is provisional even for IOC. Confirm against authenticated reads on refresh.
      await patch(row, { demo_order_id: o.orderId, send_to_ack_ms: res.ackMs, signal_to_send_ms: res.sentAt - e.observedAt,
        status: 'SUBMITTED', exchange_status: o.status, filled_count: o.filled });
      if (!check) st.lastOrder = { ticker: e.ticker, strategy: e.strategy, side: e.side, limit, prodAsk: pq.bestAsk, demoAsk: dq.bestAsk,
        filled: null, status: 'SUBMITTED', ackMs: res.ackMs };
      return true;
    } catch (err) { st.errors++; return note('MIRROR_ERROR'); }
  }

  // Confirm fills from the fills endpoint; resolve unknown outcomes by client order id. Then settle closed markets.
  // RESERVED rows older than a few seconds are orders whose send or record step was interrupted: look them up too.
  async function reconcileRow(row, age) {
    if (!Number.isFinite(age) || age < cfg.reconcileAfterMs) return;
    let o = null;
    if (row.demo_order_id) o = await trader.order(row.demo_order_id);
    else {
      const m = (await trader.ordersForTicker(row.ticker)).filter(x => x.clientOrderId === row.client_order_id);
      if (m.length > 1) { await patch(row, { error: 'Several exchange orders share this client id' }); return; }
      o = m[0] || null;
    }
    if (!o) {
      if (age > cfg.reviewAfterMs && row.status !== 'UNKNOWN_RECONCILE')
        await patch(row, { status: 'UNKNOWN_RECONCILE', error: 'No matching order yet. Review required.' });
      return;
    }
    const matches = o.ticker === row.ticker && o.clientOrderId === row.client_order_id &&
      row.client_order_id === clientId(row.strategy, row.ticker) && (!row.demo_order_id || row.demo_order_id === o.orderId) &&
      o.outcomeSide === row.side && o.bookSide === (row.side === 'yes' ? 'bid' : 'ask') &&
      o.initialCount === row.count_requested && o.remaining === 0 && /^[a-zA-Z0-9-]{1,80}$/.test(o.orderId);
    if (!matches) throw Error('Order identity, size or remaining quantity differs from reservation');
    const items = await trader.fills(o.orderId, row);
    if (row.strategy==='verification' && (!Number.isInteger(items?.fills) || (o.filled>0 && !items.fills))) {
      throw Error('Missing itemized demo evidence');
    }
    const fields = confirmedFill(row, o, items);
    if (!fields) {
      if (age > cfg.reviewAfterMs && row.status !== 'UNKNOWN_RECONCILE')
        await patch(row, { status: 'UNKNOWN_RECONCILE', error: 'Incomplete or inconsistent fills. Review required.' });
      return;
    }
    await patch(row, { ...fields, verified_at: new Date(now()).toISOString(), verified_fill_count: items.fills ?? null });
    if (row.strategy === 'verification') {
      log('DEMO_VERIFY MATCHED_' + fields.status);
      return;
    }
    st.confirmedRequested += row.count_requested;
    if (fields.filled_count > 0) { st.filledOrders++; st.filledContracts += fields.filled_count; }
    if (st.lastOrder?.ticker === row.ticker && st.lastOrder.strategy === row.strategy)
      Object.assign(st.lastOrder, { status: fields.status, filled: fields.filled_count });
  }
  async function settleRow(row) {
    if (now() - Date.parse(row.close_at) < cfg.settleAfterMs) return;
    const m = await trader.market(row.ticker);
    const result = m?.result;
    if (m?.ticker !== row.ticker || Date.parse(m.close_time) !== Date.parse(row.close_at) ||
        !['yes', 'no'].includes(result) || m.status !== 'finalized') return;
    const filled = Number(row.filled_count), cost = Number(row.fill_cost_dollars), fees = Number(row.fee_dollars);
    if ([row.filled_count, row.fill_cost_dollars, row.fee_dollars].some(v => v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) ||
        filled > row.count_requested || (row.status === 'NO_FILL' ? filled !== 0 || cost !== 0 || fees !== 0 : !filled || !cost) ||
        (row.status === 'FILLED' && filled !== row.count_requested) || (row.status === 'PARTIAL' && filled >= row.count_requested))
      throw Error('Incomplete demo settlement evidence');
    const payout = result === row.side ? filled : 0;
    const pnl = payout - cost - fees;
    await patch(row, { status: 'SETTLED', result, payout_dollars: round4(payout), pnl_dollars: round4(pnl), settled_at: new Date(now()).toISOString() });
    if (row.strategy !== 'verification') st.settled++;
  }
  // Rotate bounded batches so unresolved older rows cannot starve new acknowledgements.
  async function refresh() {
    if (!on || busy) return; busy = true;
    try {
      const rows = await db('?select=strategy,ticker,side,status,demo_order_id,client_order_id,count_requested,limit_price,created_at,close_at,filled_count,fill_cost_dollars,fee_dollars,error&status=in.(RESERVED,SUBMITTED,UNKNOWN_RECONCILE,FILLED,PARTIAL,NO_FILL)&order=created_at.asc,strategy.asc,ticker.asc&limit=40&offset=' + offset, 'GET', null, TABLE);
      if (!Array.isArray(rows)) throw Error('Invalid journal read');
      offset = rows.length === 40 ? offset + 40 : 0;
      for (const row of rows) {
        // One bad row must not block the rest.
        try {
          if (String(row.error || '').startsWith('Several exchange orders')) continue;   // needs a person; do not poll forever
          if (['RESERVED', 'SUBMITTED', 'UNKNOWN_RECONCILE'].includes(row.status)) await reconcileRow(row, now() - Date.parse(row.created_at));
          else await settleRow(row);
        } catch (err) { st.errors++; st.lastError = clip(row.ticker + ': ' + err.message); }
      }
    } catch (err) { st.errors++; st.lastError = clip(err.message); } finally { busy = false; }
  }

  function status() {
    const t = now();
    return { ...st, reasons: { ...st.reasons }, fillRate: st.confirmedRequested ? Math.round(1000 * st.filledContracts / st.confirmedRequested) / 1000 : null,
      sendToAckMs: ack.summary(t), signalToSendMs: signalToSend.summary(t), demoMinusProdAskCents: priceGap.summary(t),
      demoBook: demoFeed?.status?.() ?? null, trader: trader?.status?.() ?? null, config: cfg };
  }
  const check = on && readControl && markets && prod ?
    createCheck({db,readControl,markets,prod,demo:demoFeed,trader,submit:onEntryInner,now,log}) : null;
  return { track, onEntry, refresh, status, verifyTick: () => check?.tick() };
}
module.exports = { createDemoMirror, limitPrice, clientId, DEFAULTS };
