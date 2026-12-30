'use strict';
// v1.9.9 mirror accepted live-book paper entries (v198) onto the Kalshi DEMO exchange as small immediate-or-cancel
// limit buys, so real fills can be compared with paper fills. Fake money only; see kalshi-demo-trader.js.
//
// Per entry: the demo order book must be fresh (<= 1000 ms, same rule as production), the limit is the worst price
// that still clears the strategy edge after fee (the same rule the paper ledger walks with), and the database
// reserves the order under lock (stop switch, size, hourly and daily-loss caps, one per strategy and market) before
// anything is sent. One POST, never retried. Unclear outcomes are reconciled from the demo account.
const crypto = require('node:crypto');
const { createStats } = require('./kalshi-ws');
const TABLE = 'scalper_demo_orders_v199';
const FEE = p => .07 * p * (1 - p);
const DEFAULTS = Object.freeze({ contracts: 5, maxSendDelayMs: 1500, reconcileAfterMs: 3000, unknownGiveUpMs: 120000, settleAfterMs: 120000 });

// Highest whole-cent price p with probability - p - fee(p) >= edge. Whole cents are valid on every Kalshi price grid.
function limitPrice(probability, edgeCents) {
  for (let c = 99; c >= 1; c--) { const p = c / 100; if (probability - p - FEE(p) >= edgeCents / 100 - 1e-9) return p; }
  return null;
}
const clientId = (strategy, ticker) => 'scalper199-' + crypto.createHash('sha256').update('v199|' + strategy + '|' + ticker).digest('hex').slice(0, 24);
const eq = v => 'eq.' + encodeURIComponent(v);
const round4 = v => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
const clip = s => (s == null ? null : String(s).slice(0, 300));

function createDemoMirror({ enabled = false, trader, demoFeed, rpc, db, now = Date.now, config = {}, log = console.log }) {
  const cfg = { ...DEFAULTS, ...config };
  const on = !!(enabled && trader && demoFeed);
  const st = { enabled: on, demoExchangeOnly: true, reserved: 0, sent: 0, filledOrders: 0, filledContracts: 0, requestedContracts: 0,
    rejected: 0, unknown: 0, settled: 0, errors: 0, reasons: {}, lastOrder: null };
  const ack = createStats(3600000), signalToSend = createStats(3600000), priceGap = createStats(86400000);
  let lastReason = null;
  const note = r => { lastReason = r; st.reasons[r] = (st.reasons[r] || 0) + 1; return false; };
  const patch = (row, body) => db('?strategy=' + eq(row.strategy) + '&ticker=' + eq(row.ticker), 'PATCH', { ...body, updated_at: new Date(now()).toISOString() }, TABLE);
  let busy = false;

  function track(ticker, closeAt) { if (on) demoFeed.track(ticker, closeAt); }

  function finalFromOrder(o, requested) {
    if (!o || o.filled == null) return null;
    if (o.status === 'executed') return o.filled >= requested ? 'FILLED' : 'PARTIAL';
    if (o.status === 'canceled') return o.filled > 0 ? 'PARTIAL' : 'NO_FILL';
    return null;
  }
  function fillFields(o, status) {
    const avg = o.filled > 0 && o.cost != null ? o.cost / o.filled : null;
    return { status, exchange_status: o.status, filled_count: o.filled, fill_cost_dollars: round4(o.cost), fee_dollars: round4(o.fees), avg_fill_price: avg == null ? null : Math.round(avg * 1e6) / 1e6 };
  }

  // One log line per mirrored paper entry (sent, or why not), readable from the service logs after restarts.
  async function onEntry(e) {
    if (!on) return false;
    lastReason = null;
    const sent = await onEntryInner(e);
    try { const d = demoFeed.quote(e.ticker, e.side, now()); log('DEMO_MIRROR ' + JSON.stringify({ ticker: e.ticker, strategy: e.strategy, side: e.side, outcome: sent ? st.lastOrder?.status : lastReason,
      limit: limitPrice(e.probability, e.edgeCents), prodAsk: e.quote?.bestAsk, demoAsk: d.quote?.bestAsk ?? null, demoBook: d.quote ? Math.round(d.quote.ageMs) + 'ms' : d.reason })); } catch {}
    return sent;
  }
  async function onEntryInner(e) {
    try {
      demoFeed.track(e.ticker, e.closeAt);
      const d = demoFeed.quote(e.ticker, e.side, now());
      if (!d.quote) return note('DEMO_' + d.reason);
      const limit = limitPrice(e.probability, e.edgeCents);
      if (limit == null) return note('NO_LIMIT_CLEARS_EDGE');
      if (d.quote.bestAsk > limit) return note('DEMO_ASK_ABOVE_LIMIT');
      const id = clientId(e.strategy, e.ticker), pq = e.quote, dq = d.quote;
      const r = await rpc('scalper_demo_reserve_v199', { p_strategy: e.strategy, p_symbol: e.symbol, p_ticker: e.ticker, p_side: e.side,
        p_probability: e.probability, p_edge: e.edgeCents / 100, p_observed_at: new Date(e.observedAt).toISOString(), p_close_at: e.closeAt,
        p_prod: { bestAsk: pq.bestAsk, ageMs: Math.round(pq.ageMs), lagP90Ms: pq.lagP90Ms == null ? null : Math.round(pq.lagP90Ms), levels: pq.asks.slice(0, 10) },
        p_demo: { bestAsk: dq.bestAsk, ageMs: Math.round(dq.ageMs), lagP90Ms: dq.lagP90Ms == null ? null : Math.round(dq.lagP90Ms), levels: dq.asks.slice(0, 10) },
        p_limit_price: limit, p_count: cfg.contracts, p_client_order_id: id });
      if (r !== 'RESERVED') return note('RESERVE_' + (typeof r === 'string' ? r : 'INVALID'));
      st.reserved++;
      const row = { strategy: e.strategy, ticker: e.ticker };
      // Re-check at the moment of sending: the reserve call took time, and the book may have moved or aged.
      const d2 = demoFeed.quote(e.ticker, e.side, now());
      const why = now() - e.observedAt > cfg.maxSendDelayMs ? 'DECISION_TOO_OLD_AT_SEND' : !d2.quote ? 'DEMO_' + d2.reason + '_AT_SEND' : d2.quote.bestAsk > limit ? 'DEMO_ASK_ABOVE_LIMIT_AT_SEND' : null;
      if (why) { await patch(row, { status: 'REJECTED', error: 'Not sent: ' + why }); return note(why); }
      let res;
      try { res = await trader.placeIoc({ ticker: e.ticker, side: e.side, count: cfg.contracts, limit, clientOrderId: id, deadline: e.observedAt + cfg.maxSendDelayMs }); }
      catch (err) {
        if (err.definitelyRejected) { st.rejected++; await patch(row, { status: 'REJECTED', error: clip(err.message), signal_to_send_ms: err.sentAt ? err.sentAt - e.observedAt : null }); return note(err.notSent ? 'NOT_SENT_DEADLINE' : 'ORDER_REJECTED'); }
        st.unknown++; await patch(row, { status: 'UNKNOWN_RECONCILE', error: clip(err.message), signal_to_send_ms: err.sentAt ? err.sentAt - e.observedAt : null }); return note('ORDER_UNKNOWN');
      }
      st.sent++; st.requestedContracts += cfg.contracts;
      ack.add(now(), res.ackMs); signalToSend.add(now(), res.sentAt - e.observedAt); priceGap.add(now(), (dq.bestAsk - pq.bestAsk) * 100);
      const o = res.order;
      if (!o) { st.unknown++; await patch(row, { status: 'UNKNOWN_RECONCILE', error: 'No order id in response', send_to_ack_ms: res.ackMs, signal_to_send_ms: res.sentAt - e.observedAt }); return note('ORDER_UNKNOWN'); }
      const fin = finalFromOrder(o, cfg.contracts);
      await patch(row, { demo_order_id: o.orderId, send_to_ack_ms: res.ackMs, signal_to_send_ms: res.sentAt - e.observedAt,
        ...(fin ? fillFields(o, fin) : { status: 'SUBMITTED', exchange_status: o.status }) });
      if (fin && o.filled > 0) { st.filledOrders++; st.filledContracts += o.filled; }
      st.lastOrder = { ticker: e.ticker, strategy: e.strategy, side: e.side, limit, prodAsk: pq.bestAsk, demoAsk: dq.bestAsk, filled: o.filled, status: fin || 'SUBMITTED', ackMs: res.ackMs };
      return true;
    } catch (err) { st.errors++; return note('MIRROR_ERROR'); }
  }

  // Confirm fills from the fills endpoint; resolve unknown outcomes by client order id. Then settle closed markets.
  // RESERVED rows older than a few seconds are orders whose send or record step was interrupted: look them up too.
  async function reconcileRow(row, age) {
    if (age < cfg.reconcileAfterMs) return;
    let o = null;
    if (row.demo_order_id) o = await trader.order(row.demo_order_id);
    else {
      const m = (await trader.ordersForTicker(row.ticker)).filter(x => x.clientOrderId === row.client_order_id);
      if (m.length > 1) { await patch(row, { error: 'Several exchange orders share this client id' }); return; }
      o = m[0] || null;
    }
    if (!o) { if (age > cfg.unknownGiveUpMs) await patch(row, { status: 'REJECTED', error: 'Order not found on the demo exchange' }); return; }
    // Prefer the fills list, but only once it accounts for at least what the order reports filled.
    const f = await trader.fills(o.orderId);
    let merged = o;
    if (f && (o.filled == null || f.filled >= o.filled)) merged = { ...o, filled: f.filled, cost: f.cost, fees: f.fees };
    else if (o.filled > 0 && age < cfg.unknownGiveUpMs) return;     // fills not listed yet: wait
    const fin = finalFromOrder(merged, row.count_requested);
    if (fin) { await patch(row, { demo_order_id: o.orderId, ...fillFields(merged, fin) }); if (merged.filled > 0) { st.filledOrders++; st.filledContracts += merged.filled; } }
    else if (!row.demo_order_id) await patch(row, { status: 'SUBMITTED', demo_order_id: o.orderId, exchange_status: o.status });
  }
  async function settleRow(row) {
    if (now() - Date.parse(row.close_at) < cfg.settleAfterMs) return;
    const m = await trader.market(row.ticker);
    const result = m?.result;
    if (!['yes', 'no'].includes(result) || !['settled', 'finalized', 'determined'].includes(m?.status)) return;
    const filled = Number(row.filled_count) || 0, payout = result === row.side ? filled : 0;
    const pnl = payout - (Number(row.fill_cost_dollars) || 0) - (Number(row.fee_dollars) || 0);
    await patch(row, { status: 'SETTLED', result, payout_dollars: round4(payout), pnl_dollars: round4(pnl), settled_at: new Date(now()).toISOString() });
    st.settled++;
  }
  async function refresh() {
    if (!on || busy) return; busy = true;
    try {
      const rows = await db('?select=strategy,ticker,side,status,demo_order_id,client_order_id,count_requested,created_at,close_at,filled_count,fill_cost_dollars,fee_dollars,error&status=in.(RESERVED,SUBMITTED,UNKNOWN_RECONCILE,FILLED,PARTIAL,NO_FILL)&order=created_at.asc&limit=40', 'GET', null, TABLE);
      if (!Array.isArray(rows)) throw Error('Invalid journal read');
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
    return { ...st, reasons: { ...st.reasons }, fillRate: st.requestedContracts ? Math.round(1000 * st.filledContracts / st.requestedContracts) / 1000 : null,
      sendToAckMs: ack.summary(t), signalToSendMs: signalToSend.summary(t), demoMinusProdAskCents: priceGap.summary(t),
      demoBook: demoFeed?.status?.() ?? null, trader: trader?.status?.() ?? null, config: cfg };
  }
  return { track, onEntry, refresh, status };
}
module.exports = { createDemoMirror, limitPrice, clientId, DEFAULTS };
