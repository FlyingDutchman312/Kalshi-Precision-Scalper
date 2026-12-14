'use strict';
// v1.9.7 research only: what each 15-minute market actually settled on, and how it traded at the end.
// No order, no promotion, no trading path. Own table, own writer, public GETs only, lowest priority.
//
// For every market the scanner sees, once it has closed (and Kalshi has finalized it):
//   1. GET /markets/{ticker}          -> official result, settlement value (expiration_value), strike, rules text
//   2. GET /markets/trades?ticker=... -> every trade in the last 300 s before close (taker side, price, size)
// So spot-vs-settlement gaps and late order flow can be studied on the same markets as the strategies.

const TABLE = 'precision_scalper_settle_flow_v197';
const DEFAULTS = {
  waitAfterCloseMs: 120000,  // Kalshi usually finalizes within a couple of minutes
  giveUpAfterMs: 3600000,    // stop retrying a market an hour after its close
  retryMs: 120000,
  flowWindowS: 300,          // trades in the last 5 minutes before close
  maxTrades: 1000,           // trades per page
  maxPages: 8,               // busy markets trade more than 1,000 times in the last 5 minutes
  keepTrades: 60,            // stored in full (the rest are summarised)
  maxPending: 400,
};
const TICKER_OK = t => typeof t === 'string' && /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const round = (v, d) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

// Accepts the dollar and the older cents fields.
function parseTrade(t) {
  const yes = Number.isFinite(num(t.yes_price_dollars)) ? num(t.yes_price_dollars) : num(t.yes_price) / 100;
  const count = Number.isFinite(num(t.count_fp)) ? num(t.count_fp) : num(t.count);
  const at = Date.parse(t.created_time);
  const side = t.taker_side === 'yes' || t.taker_side === 'no' ? t.taker_side : null;
  if (!(yes > 0 && yes < 1) || !(count > 0) || !Number.isFinite(at)) return null;
  return { at, yes, count, side };
}

// Pure: summary row from the finalized market and its trades, or [null, reason].
function buildRow(symbol, market, tradesResp, close, now, cfg = DEFAULTS) {
  if (!market || !TICKER_OK(market.ticker)) return [null, 'bad_market'];
  if (market.status !== 'finalized' || !['yes', 'no'].includes(market.result)) return [null, 'not_final'];
  if (Date.parse(market.close_time) !== close) return [null, 'close_mismatch'];
  const lo = close - cfg.flowWindowS * 1000;
  const trades = ((tradesResp && tradesResp.trades) || []).map(parseTrade).filter(x => x && x.at >= lo && x.at <= close)
    .sort((a, b) => a.at - b.at);
  const sum = f => trades.reduce((a, x) => a + f(x), 0);
  const contracts = sum(x => x.count);
  const taker = s => sum(x => (x.side === s ? x.count : 0));
  return [{
    ticker: market.ticker, symbol,
    close_at: new Date(close).toISOString(),
    result: market.result,
    settlement_at: Number.isFinite(Date.parse(market.settlement_ts)) ? new Date(Date.parse(market.settlement_ts)).toISOString() : null,
    floor_strike: Number.isFinite(num(market.floor_strike)) ? num(market.floor_strike) : null,
    expiration_value: Number.isFinite(num(market.expiration_value)) ? num(market.expiration_value) : null,
    rules_primary: typeof market.rules_primary === 'string' ? market.rules_primary.slice(0, 600) : null,
    flow_window_s: cfg.flowWindowS,
    trades_n: trades.length,
    trades_contracts: round(contracts, 2),
    yes_taker_contracts: round(taker('yes'), 2),
    no_taker_contracts: round(taker('no'), 2),
    vwap_yes_price: contracts ? round(sum(x => x.yes * x.count) / contracts, 4) : null,
    last_yes_price: trades.length ? trades[trades.length - 1].yes : null,
    last_trade_at: trades.length ? new Date(trades[trades.length - 1].at).toISOString() : null,
    trades: trades.slice(-cfg.keepTrades).map(x => [Math.round((close - x.at) / 100) / 10, x.yes, x.count, x.side]),
    checked_at: new Date(now).toISOString(),
  }, null];
}

function createSettleFlow({ getMarket, symbols, get, canRead, db, now = Date.now, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const pending = new Map();   // ticker -> {symbol, close, next}
  const st = { researchOnly: true, ordersEnabled: false, seen: 0, written: 0, notFinal: 0, gaveUp: 0, errors: 0,
    deferred: 0, lastError: null, lastWriteAt: null };

  function observe() {
    for (const s of symbols) {
      const m = getMarket(s);
      const close = Date.parse(m && m.close);
      if (!m || !TICKER_OK(m.ticker) || !Number.isFinite(close) || pending.has(m.ticker)) continue;
      if (pending.size >= cfg.maxPending) break;
      pending.set(m.ticker, { symbol: s, close, next: close + cfg.waitAfterCloseMs });
      st.seen++;
    }
  }

  // One market per call: two public reads at most.
  async function work() {
    const t = now();
    for (const [ticker, p] of pending) if (t > p.close + cfg.giveUpAfterMs) { pending.delete(ticker); st.gaveUp++; }
    const due = [...pending.entries()].filter(([, p]) => p.next <= t).sort((a, b) => a[1].close - b[1].close)[0];
    if (!due) return;
    if (!canRead()) { st.deferred++; return; }
    const [ticker, p] = due;
    p.next = t + cfg.retryMs;
    try {
      const detail = await get('/markets/' + ticker, { independent: true });
      const m = detail && detail.market;
      if (!m || m.status !== 'finalized') { st.notFinal++; return; }
      const minTs = Math.floor(p.close / 1000) - cfg.flowWindowS, maxTs = Math.floor(p.close / 1000);
      const base = '/markets/trades?ticker=' + ticker + '&min_ts=' + minTs + '&max_ts=' + maxTs + '&limit=' + cfg.maxTrades;
      const all = []; let cursor = null, pages = 0, complete = false;
      while (pages < cfg.maxPages) {
        const page = await get(base + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { independent: true });
        pages++; all.push(...((page && page.trades) || []));
        cursor = page && typeof page.cursor === 'string' && page.cursor ? page.cursor : null;
        if (!cursor || !((page && page.trades) || []).length) { complete = true; break; }
      }
      const [row, why] = buildRow(p.symbol, m, { trades: all }, p.close, now(), cfg);
      if (row) { row.trade_pages = pages; row.trades_complete = complete; }
      if (!row) { st.errors++; st.lastError = why; pending.delete(ticker); return; }
      await db('?on_conflict=ticker', 'POST', row, TABLE);
      pending.delete(ticker); st.written++; st.lastWriteAt = row.checked_at;
    } catch (e) { st.errors++; st.lastError = e && e.message; }
  }

  return { observe, work, status: () => ({ ...st, pending: pending.size, symbols, config: cfg }) };
}

module.exports = { TABLE, DEFAULTS, parseTrade, buildRow, createSettleFlow };
