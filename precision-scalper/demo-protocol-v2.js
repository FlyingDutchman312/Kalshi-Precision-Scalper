'use strict';
// Kalshi event-market V2. No I/O, credentials or host selection here.
const CREATE = '/portfolio/events/orders';
const ID = /^[a-zA-Z0-9-]{1,80}$/;
const TICKER = /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/;
const decimal = (v, digits) => {
  if (!['number', 'string'].includes(typeof v) || !/^\d+(?:\.\d+)?$/.test(String(v))) return null;
  const [whole, fraction = ''] = String(v).split('.');
  if (fraction.length > digits) return null;
  const n = Number(whole + fraction.padEnd(digits, '0'));
  return Number.isSafeInteger(n) ? n : null;
};

function buildIoc({ ticker, side, count, limit, clientOrderId, verification = false }) {
  const units = decimal(limit, 4);
  if (typeof ticker !== 'string' || !TICKER.test(ticker) || !['yes', 'no'].includes(side) ||
      !Number.isInteger(count) || count < 1 || count > 25 || typeof limit !== 'number' ||
      !units || units >= 10000 || (verification ? count !== 1 || units < 10 || units > 9990 : units % 100) || typeof clientOrderId !== 'string' ||
      !/^scalper199-[a-f0-9]{24}$/.test(clientOrderId)) throw Error('Invalid demo order');
  // Buy NO at a maximum of L by offering YES at a minimum of 1-L.
  return { ticker, client_order_id: clientOrderId, side: side === 'yes' ? 'bid' : 'ask',
    count: count.toFixed(2), price: ((side === 'yes' ? units : 10000 - units) / 10000).toFixed(4),
    time_in_force: 'immediate_or_cancel', self_trade_prevention_type: 'taker_at_cross' };
}

// A receipt is never a fill confirmation. Order and fill reads must agree before booking P&L.
function parseReceipt(data, request) {
  if (typeof data?.order_id !== 'string' || !ID.test(data.order_id) ||
      (data.client_order_id != null && data.client_order_id !== request.client_order_id)) return null;
  const units = decimal(data.fill_count, 2);
  if (units == null || units > decimal(request.count, 2) || decimal(data.remaining_count, 2) !== 0) return null;
  return { orderId: data.order_id, clientOrderId: request.client_order_id, ticker: request.ticker,
    status: 'pending_confirmation', filled: units / 100, cost: null, fees: null };
}

// Convert each fill to millionths of a dollar, then round once to the existing journal precision.
// An incomplete, foreign or contradictory list cannot release reserved exposure.
function sumFills(fills, orderId, expected) {
  if (!Array.isArray(fills) || !ID.test(orderId)) return null;
  const seen = new Map();
  let units = 0, cost = 0, fees = 0;
  for (const f of fills) {
    if (!f || f.order_id !== orderId || typeof f.fill_id !== 'string' || !f.fill_id) return null;
    const side = f.outcome_side;
    if (!['yes', 'no'].includes(side) || f.book_side !== (side === 'yes' ? 'bid' : 'ask')) return null;
    const count = decimal(f.count_fp, 2), price = decimal(f[side + '_price_dollars'], 6);
    const other = decimal(f[side === 'yes' ? 'no_price_dollars' : 'yes_price_dollars'], 6);
    const fee = decimal(f.fee_cost, 6);
    if (!count || count > 2500 || !price || !other || price + other !== 1000000 ||
        fee == null || fee > count * 10000 || f.is_taker !== true) return null;
    if (expected && (f.ticker !== expected.ticker || side !== expected.side ||
        price > decimal(expected.limit_price, 6))) return null;
    const key = JSON.stringify([f.ticker, side, count, price, fee]);
    if (seen.has(f.fill_id)) {
      if (seen.get(f.fill_id) !== key) return null;
      continue;
    }
    seen.set(f.fill_id, key);
    units += count;
    if (units > 2500) return null;
    cost += count * price;
    fees += fee;
  }
  return { filled: units / 100, cost: Math.round(cost / 10000) / 10000,
    fees: Math.round(fees / 100) / 10000, fills: seen.size };
}

function confirmedFill(row, o, f) {
  const requested = row.count_requested, n = o?.filled;
  if (!o || !f || !Number.isInteger(requested) || requested < 1 || requested > 25 ||
      !Number.isFinite(n) || n < 0 || n > requested || n !== f.filled ||
      (row.filled_count != null && n !== Number(row.filled_count)) ||
      !['executed','canceled'].includes(o.status) || (o.status === 'executed' && !n) ||
      !Number.isFinite(f.cost) || !Number.isFinite(f.fees) || f.fees < 0 || f.cost < 0 ||
      !(Number(row.limit_price) > 0 && Number(row.limit_price) < 1) ||
      (n === 0 ? f.cost !== 0 || f.fees !== 0 : f.cost <= 0 || f.cost > n * Number(row.limit_price) + .000051)) return null;
  return { status: n === 0 ? 'NO_FILL' : n === requested ? 'FILLED' : 'PARTIAL',
    demo_order_id: o.orderId, exchange_status: o.status, filled_count: n, fill_cost_dollars: f.cost,
    fee_dollars: f.fees, avg_fill_price: n === 0 ? null : Math.round(f.cost / n * 1e6) / 1e6, error: null };
}

module.exports = { CREATE, buildIoc, parseReceipt, sumFills, confirmedFill, decimal };
