'use strict';
// v1.9.5 research only: fine-grained quote ticks for the last minutes of each 15-minute market.
// No order, no promotion, no trading path. Own table, own writer, read-only toward Kalshi
// (the only Kalshi read is the existing official settlement verification, via durable.verify).
//
// Why: the late-favorite question depends on price, time left and distance to the strike. This
// records the favorite's price every 5 seconds from 6 minutes before close (minute 9 of 15), for
// favorites priced 70c to 99c, so those three variables can be compared on the SAME markets.
//
// Independence: the 72 ticks of one market are highly correlated. The unit of evidence is the
// market, not the tick (see sql/v195-fine-ticks.sql, which keeps one entry per market per cell).

const TABLE = 'precision_scalper_fine_ticks';
const DEFAULTS = {
  intervalS: 5,          // bucket width in seconds
  windowS: 360,          // start logging this many seconds before close (minute 9 of 15)
  stopS: 5,              // stop this close to the close
  minAsk: 0.70,          // favorite price band, inclusive
  maxAsk: 0.99,
  maxQuoteAgeMs: 12000,  // same freshness bar the rest of the app uses
  maxSpotAgeMs: 12000,
  maxBuffer: 5000,       // drop the oldest ticks rather than grow without bound
  flushBatch: 500,
  settlePerRun: 2,
  settleRetryMs: 120000,
};
const TICKER_OK = t => typeof t === 'string' && /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const round = (v, d) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

function favoriteOf(sides, cfg) {
  // sides: [{side,ask,bid}] as produced by core.evaluate. The favorite is the higher ask.
  const ok = (sides || []).filter(s => Number.isFinite(s.ask) && Number.isFinite(s.bid) &&
    s.bid > 0 && s.ask < 1 && s.ask >= s.bid);
  if (!ok.length) return null;
  const fav = ok.reduce((a, b) => (b.ask > a.ask ? b : a));
  return fav.ask >= cfg.minAsk - 1e-9 && fav.ask <= cfg.maxAsk + 1e-9 ? fav : null;
}

// Pure: one tick row from a market snapshot and a spot snapshot, or [null, reason].
function buildTick(symbol, market, spot, now, cfg = DEFAULTS) {
  if (!market || !TICKER_OK(market.ticker)) return [null, 'no_market'];
  const close = Date.parse(market.close);
  const seconds = (close - now) / 1000;
  if (!Number.isFinite(seconds)) return [null, 'bad_close'];
  if (seconds > cfg.windowS || seconds < cfg.stopS) return [null, 'outside_window'];
  const at = Date.parse(market.at);
  if (!Number.isFinite(at) || at > now || now - at > cfg.maxQuoteAgeMs) return [null, 'stale_quote'];
  const fav = favoriteOf(market.sides, cfg);
  if (!fav) return [null, 'no_favorite_in_band'];
  const yes = (market.sides || []).find(s => s.side === 'yes');
  const no = (market.sides || []).find(s => s.side === 'no');
  const target = num(market.target);
  const spotPx = num(spot?.spot);
  const spotAt = num(spot?.spotAt);
  const spotAge = Number.isFinite(spotAt) ? now - spotAt : NaN;
  const haveSpot = Number.isFinite(spotPx) && spotPx > 0 && Number.isFinite(target) && target > 0 &&
    Number.isFinite(spotAge) && spotAge >= -1000 && spotAge <= cfg.maxSpotAgeMs;
  const bucket = Math.round(seconds / cfg.intervalS) * cfg.intervalS;
  return [{
    ticker: market.ticker, symbol, bucket_s: bucket,
    observed_at: new Date(now).toISOString(), close_at: new Date(close).toISOString(),
    seconds_left: round(seconds, 2), quote_age_ms: Math.max(0, Math.round(now - at)),
    fav_side: fav.side, fav_ask: fav.ask, fav_bid: fav.bid,
    yes_bid: yes?.bid ?? null, yes_ask: yes?.ask ?? null, no_bid: no?.bid ?? null, no_ask: no?.ask ?? null,
    spot: haveSpot ? spotPx : null, strike: Number.isFinite(target) ? target : null,
    spot_age_ms: haveSpot ? Math.max(0, Math.round(spotAge)) : null,
    // signed: positive means spot is above the strike
    distance_bps: haveSpot ? round((spotPx - target) / target * 1e4, 3) : null,
  }, null];
}

function createFineTicks({ getMarket, getSpot, symbols, db, verify, now = Date.now, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const buffer = [];
  const attempted = new Map();
  const st = { researchOnly: true, ordersEnabled: false, ticks: 0, dropped: 0, flushed: 0, flushErrors: 0,
    settled: 0, settleErrors: 0, skipped: {}, lastFlushAt: null, lastError: null };

  function tick() {
    const t = now();
    for (const symbol of symbols) {
      let row, why;
      try { [row, why] = buildTick(symbol, getMarket(symbol), getSpot(symbol), t, cfg); }
      catch (e) { row = null; why = 'error:' + e.message; }
      if (!row) { st.skipped[why] = (st.skipped[why] || 0) + 1; continue; }
      if (buffer.length >= cfg.maxBuffer) { buffer.shift(); st.dropped++; }
      buffer.push(row); st.ticks++;
    }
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

  // Outcomes come from the app's own independent official-settlement check (durable.verify),
  // which also stores the evidence row. Nothing is inferred from prices.
  async function settle() {
    const t = now();
    let rows;
    try {
      rows = await db('?select=ticker,close_at&result=is.null&close_at=lt.' + encodeURIComponent(new Date(t - 120000).toISOString()) +
        '&order=close_at.asc&limit=200', 'GET', null, TABLE);
    } catch (e) { st.settleErrors++; st.lastError = e.message; return; }
    if (!Array.isArray(rows)) return;
    const seen = new Map();
    for (const r of rows) if (TICKER_OK(r.ticker) && !seen.has(r.ticker)) seen.set(r.ticker, Date.parse(r.close_at));
    let done = 0;
    for (const [ticker, close] of seen) {
      if (done >= cfg.settlePerRun) break;
      if ((attempted.get(ticker) || 0) > t - cfg.settleRetryMs || !Number.isFinite(close)) continue;
      attempted.set(ticker, t); done++;
      try {
        const e = await verify(ticker, close);
        if (!e || !['yes', 'no'].includes(e.result)) continue;
        await db('?ticker=eq.' + encodeURIComponent(ticker) + '&result=is.null&observed_at=lt.' + encodeURIComponent(new Date(close).toISOString()),
          'PATCH', { result: e.result, settled_at: new Date(now()).toISOString() }, TABLE);
        st.settled++;
      } catch (err) {
        if (err && err.code === 'KALSHI_RATE_LIMIT') break;
        st.settleErrors++; st.lastError = err && err.message;
      }
    }
    for (const k of attempted.keys()) if (!seen.has(k)) attempted.delete(k);
  }

  return { tick, flush, settle, status: () => ({ ...st, buffered: buffer.length, symbols, config: cfg }) };
}

module.exports = { TABLE, DEFAULTS, buildTick, favoriteOf, createFineTicks };
