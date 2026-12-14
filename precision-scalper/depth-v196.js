'use strict';
// v1.9.6 research only: order book depth for the favorite, so a $100 trade can be priced realistically.
// No order, no promotion, no trading path. Own table, own writer. One public GET per market per window
// (GET /markets/{ticker}/orderbook, no authentication), through the shared Kalshi reader so it obeys the
// same pacing and cool-downs as every other read and is the first thing dropped when the reader is busy.
//
// Kalshi only returns BIDS. To BUY the YES side you lift the YES asks, which are the NO bids:
//   yes ask level = 1 - (no bid price), size = that NO bid's size.  The same holds the other way round.
// Levels are walked best first. Prices are dollars; sizes are contracts.

const TABLE = 'precision_scalper_depth_v196';
const DEFAULTS = {
  windowStartS: 180,    // log from this many seconds before close ...
  windowEndS: 15,       // ... until this close to it (the scalper's own entry window)
  minAsk: 0.80,         // favorite price band, inclusive (wider than the strategies, which trade 84-96)
  maxAsk: 0.97,
  minGapS: 60,          // at most one book read per market per this many seconds (about 3 per market)
  maxPerTick: 1,        // at most this many book reads per tick across all symbols
  maxQuoteAgeMs: 12000,
  depthLevels: 10,      // levels stored per row
  bookLevels: 100,      // levels requested: Kalshi's depth limit does not keep the best prices, so read the whole book
  sizeUsd: 100,         // paper sizing walked through the book
  maxBuffer: 2000,
  flushBatch: 200,
};
const TICKER_OK = t => typeof t === 'string' && /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const round = (v, d) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

// Accept the current dollar format and the older cents format. Returns {yes:[[price,size]], no:[[price,size]]}
// sorted best (highest bid) first, or null if the shape is unrecognised.
function parseBook(resp) {
  const fp = resp && resp.orderbook_fp;
  const legacy = resp && resp.orderbook;
  let yes, no;
  if (fp && Array.isArray(fp.yes_dollars) && Array.isArray(fp.no_dollars)) {
    yes = fp.yes_dollars.map(l => [num(l[0]), num(l[1])]);
    no = fp.no_dollars.map(l => [num(l[0]), num(l[1])]);
  } else if (legacy && (Array.isArray(legacy.yes) || Array.isArray(legacy.no))) {
    yes = (legacy.yes || []).map(l => [num(l[0]) / 100, num(l[1])]);
    no = (legacy.no || []).map(l => [num(l[0]) / 100, num(l[1])]);
  } else return null;
  const clean = side => side.filter(([p, s]) => Number.isFinite(p) && Number.isFinite(s) && p > 0 && p < 1 && s > 0)
    .sort((a, b) => b[0] - a[0]);
  return { yes: clean(yes), no: clean(no) };
}

// Asks you can lift when buying `side`: the opposite side's bids, priced 1 - bid, best (cheapest) first.
function asksFor(book, side) {
  const opposite = side === 'yes' ? book.no : book.yes;
  return opposite.map(([p, s]) => [round(1 - p, 4), s]).sort((a, b) => a[0] - b[0]);
}

// Spend up to `usd` walking the asks, whole contracts only. Fee is not included here (the scoreboard adds it).
function walkAsks(asks, usd) {
  let spent = 0, filled = 0;
  for (const [price, size] of asks) {
    const take = Math.min(size, Math.floor((usd - spent) / price + 1e-9));
    if (take <= 0) break;
    spent += take * price; filled += take;
    if (take < size) break;
  }
  return { contracts: filled, cost: round(spent, 4), avg: filled ? round(spent / filled, 4) : null };
}

const within = (asks, cents) => (asks.length ? asks.filter(([p]) => p <= asks[0][0] + cents / 100 + 1e-9).reduce((a, [, s]) => a + s, 0) : 0);

// Pure: is this market worth a book read right now? Returns [favorite, null] or [null, reason].
function precheck(market, now, cfg = DEFAULTS) {
  if (!market || !TICKER_OK(market.ticker)) return [null, 'no_market'];
  const close = Date.parse(market.close);
  const seconds = (close - now) / 1000;
  if (!Number.isFinite(seconds) || seconds > cfg.windowStartS || seconds < cfg.windowEndS) return [null, 'outside_window'];
  const at = Date.parse(market.at);
  if (!Number.isFinite(at) || at > now || now - at > cfg.maxQuoteAgeMs) return [null, 'stale_quote'];
  const fav = favoriteOf(market.sides, cfg);
  return fav ? [fav, null] : [null, 'no_favorite_in_band'];
}

// Pure: one row from the market snapshot, the favorite and the parsed book, or [null, reason].
function buildDepthRow(symbol, market, book, now, cfg = DEFAULTS) {
  const [fav, why] = precheck(market, now, cfg);
  if (!fav) return [null, why];
  if (!book) return [null, 'bad_book'];
  const close = Date.parse(market.close);
  const seconds = (close - now) / 1000;
  const asks = asksFor(book, fav.side);
  if (!asks.length) return [null, 'empty_book'];
  const w = walkAsks(asks, cfg.sizeUsd);
  const bucket = Math.round(seconds / cfg.minGapS) * cfg.minGapS;
  return [{
    ticker: market.ticker, symbol, bucket_s: bucket,
    observed_at: new Date(now).toISOString(), close_at: new Date(close).toISOString(), seconds_left: round(seconds, 2),
    fav_side: fav.side, quoted_ask: fav.ask, book_best_ask: asks[0][0], book_best_ask_size: asks[0][1],
    depth_within_1c: within(asks, 1), depth_within_3c: within(asks, 3),
    levels: asks.slice(0, cfg.depthLevels),
    size_usd: cfg.sizeUsd, fill_contracts: w.contracts, fill_cost: w.cost, fill_avg_price: w.avg,
    // cents per contract paid above the best ask when spending size_usd; null if nothing filled
    fill_slippage_c: w.avg == null ? null : round((w.avg - asks[0][0]) * 100, 3),
    // true only if the whole budget (to within one best-priced contract) was filled from the book
    fill_complete: w.contracts > 0 && w.cost >= cfg.sizeUsd - asks[0][0] - 1e-6,
  }, null];
}

function favoriteOf(sides, cfg) {
  const ok = (sides || []).filter(s => Number.isFinite(s.ask) && Number.isFinite(s.bid) && s.bid > 0 && s.ask < 1 && s.ask >= s.bid);
  if (!ok.length) return null;
  const fav = ok.reduce((a, b) => (b.ask > a.ask ? b : a));
  return fav.ask >= cfg.minAsk - 1e-9 && fav.ask <= cfg.maxAsk + 1e-9 ? fav : null;
}

function createDepthLogger({ getMarket, fetchBook, canRead, db, symbols, now = Date.now, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const buffer = [];
  const lastRead = new Map();   // ticker -> ms of last read attempt
  const st = { researchOnly: true, ordersEnabled: false, reads: 0, rows: 0, dropped: 0, flushed: 0, flushErrors: 0,
    readErrors: 0, deferred: 0, skipped: {}, lastFlushAt: null, lastError: null };

  async function tick() {
    const t = now();
    let budget = cfg.maxPerTick;
    for (const symbol of symbols) {
      if (budget <= 0) break;
      const m = getMarket(symbol);
      const [fav, pwhy] = precheck(m, t, cfg);
      if (!fav) { st.skipped[pwhy] = (st.skipped[pwhy] || 0) + 1; continue; }
      if ((lastRead.get(m.ticker) || 0) > t - cfg.minGapS * 1000) continue;
      if (!canRead()) { st.deferred++; continue; }
      lastRead.set(m.ticker, t); budget--; st.reads++;
      try {
        const resp = await fetchBook(m.ticker, cfg.bookLevels);
        const [row, why] = buildDepthRow(symbol, m, parseBook(resp), t, cfg);
        if (!row) { st.skipped[why] = (st.skipped[why] || 0) + 1; continue; }
        if (buffer.length >= cfg.maxBuffer) { buffer.shift(); st.dropped++; }
        buffer.push(row); st.rows++;
      } catch (e) { st.readErrors++; st.lastError = e && e.message; if (e && e.code === 'KALSHI_RATE_LIMIT') break; }
    }
    for (const k of lastRead.keys()) if (lastRead.get(k) < t - 600000) lastRead.delete(k);
  }

  async function flush() {
    while (buffer.length) {
      const batch = buffer.splice(0, cfg.flushBatch);
      try {
        await db('?on_conflict=ticker,bucket_s', 'POST', batch, TABLE);
        st.flushed += batch.length; st.lastFlushAt = new Date(now()).toISOString(); st.lastError = null;
      } catch (e) {
        st.flushErrors++; st.lastError = e.message;
        buffer.unshift(...batch.slice(-Math.max(0, cfg.maxBuffer - buffer.length)));
        return;
      }
    }
  }

  return { tick, flush, status: () => ({ ...st, buffered: buffer.length, symbols, config: cfg }) };
}

module.exports = { TABLE, DEFAULTS, parseBook, asksFor, walkAsks, precheck, buildDepthRow, favoriteOf, createDepthLogger };
