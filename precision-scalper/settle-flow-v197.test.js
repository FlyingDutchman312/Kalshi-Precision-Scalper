'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parseTrade, buildRow, createSettleFlow, TABLE } = require('./settle-flow-v197');
const { createKalshiReader } = require('./kalshi-reader');

const CLOSE = Date.parse('2026-12-14T15:15:00Z');
const T = 'KXBTC15M-26DEC141015-15';
const fin = (o = {}) => ({ ticker: T, status: 'finalized', result: 'yes', close_time: new Date(CLOSE).toISOString(),
  settlement_ts: new Date(CLOSE + 60000).toISOString(), floor_strike: 100000, expiration_value: '100123.45', rules_primary: 'If the CF Benchmarks index ...', ...o });
const tr = (sBefore, yes, n, side) => ({ created_time: new Date(CLOSE - sBefore * 1000).toISOString(), yes_price_dollars: String(yes), count_fp: String(n), taker_side: side });

test('parses dollar and cents trade formats and rejects junk', () => {
  assert.deepEqual(parseTrade(tr(10, 0.93, 5, 'yes')), { at: CLOSE - 10000, yes: 0.93, count: 5, side: 'yes' });
  assert.equal(parseTrade({ created_time: new Date(CLOSE).toISOString(), yes_price: 91, count: 3, taker_side: 'no' }).yes, 0.91);
  assert.equal(parseTrade({ created_time: 'x', yes_price: 91, count: 3 }), null);
  assert.equal(parseTrade({ created_time: new Date(CLOSE).toISOString(), yes_price: 0, count: 3 }), null);
});

test('builds the settlement value and a summary of the last 5 minutes of trades', () => {
  const resp = { trades: [tr(10, 0.95, 10, 'yes'), tr(100, 0.9, 30, 'no'), tr(400, 0.5, 99, 'yes')] };   // last is outside the window
  const [row, why] = buildRow('BTC', fin(), resp, CLOSE, CLOSE + 200000);
  assert.equal(why, null);
  assert.equal(row.expiration_value, 100123.45); assert.equal(row.floor_strike, 100000); assert.equal(row.result, 'yes');
  assert.equal(row.trades_n, 2); assert.equal(row.trades_contracts, 40);
  assert.equal(row.yes_taker_contracts, 10); assert.equal(row.no_taker_contracts, 30);
  assert.equal(row.vwap_yes_price, round4((0.95 * 10 + 0.9 * 30) / 40));
  assert.equal(row.last_yes_price, 0.95);
  assert.deepEqual(row.trades[1], [10, 0.95, 10, 'yes']);
});
function round4(x) { return Number(x.toFixed(4)); }

test('refuses markets that are not finalized or whose close time does not match', () => {
  assert.equal(buildRow('BTC', fin({ status: 'closed' }), {}, CLOSE, CLOSE)[1], 'not_final');
  assert.equal(buildRow('BTC', fin({ close_time: new Date(CLOSE + 1000).toISOString() }), {}, CLOSE, CLOSE)[1], 'close_mismatch');
  assert.equal(buildRow('BTC', fin({ ticker: 'X' }), {}, CLOSE, CLOSE)[1], 'bad_market');
  assert.equal(buildRow('BTC', fin(), { trades: [] }, CLOSE, CLOSE)[0].trades_n, 0);
});

test('waits for the close, retries until finalized, then writes once', async () => {
  let t = CLOSE - 60000; let status = 'closed'; const paths = []; const rows = [];
  const f = createSettleFlow({ getMarket: () => ({ ticker: T, close: new Date(CLOSE).toISOString() }), symbols: ['BTC'], now: () => t,
    canRead: () => true, db: async (p, m, row, table) => rows.push({ p, table, row }),
    get: async p => { paths.push(p); return p.startsWith('/markets/trades') ? { trades: [tr(5, 0.97, 2, 'yes')] } : { market: fin({ status }) }; } });
  f.observe(); f.observe();
  assert.equal(f.status().pending, 1);
  await f.work(); assert.equal(paths.length, 0);                    // not closed yet
  t = CLOSE + 130000; await f.work(); assert.equal(paths.length, 1); assert.equal(f.status().notFinal, 1);
  t += 30000; await f.work(); assert.equal(paths.length, 1);         // retry not due yet
  status = 'finalized'; t += 120000; await f.work();
  assert.equal(paths.length, 3);
  assert.match(paths[2], /^\/markets\/trades\?ticker=KXBTC15M-26DEC141015-15&min_ts=\d{10}&max_ts=\d{10}&limit=1000$/);
  assert.equal(rows.length, 1); assert.equal(rows[0].table, TABLE); assert.equal(rows[0].p, '?on_conflict=ticker');
  assert.equal(f.status().pending, 0);
});

test('gives up an hour after close and never reads while the reader is busy', async () => {
  let t = CLOSE + 200000; const paths = [];
  const f = createSettleFlow({ getMarket: () => ({ ticker: T, close: new Date(CLOSE).toISOString() }), symbols: ['BTC'], now: () => t,
    canRead: () => false, db: async () => {}, get: async p => { paths.push(p); return {}; } });
  f.observe(); await f.work();
  assert.equal(paths.length, 0); assert.equal(f.status().deferred, 1);
  t = CLOSE + 3600001; await f.work();
  assert.equal(f.status().pending, 0); assert.equal(f.status().gaveUp, 1);
});

test('the shared reader accepts only the bounded trade-history path', async () => {
  const seen = [];
  const reader = createKalshiReader({ fetchImpl: async u => { seen.push(u); return { ok: true, status: 200, json: async () => ({}), headers: { get: () => null } }; },
    sleep: async () => {}, intervalMs: 0, maxIntervalMs: 0 });
  await assert.rejects(reader.get('/markets/trades?ticker=KXHIGHNY-1&min_ts=1797200000&max_ts=1797200300&limit=1000'), /Only public market GET paths/);
  await assert.rejects(reader.get('/markets/trades?ticker=' + T + '&limit=1000'), /Only public market GET paths/);
  await reader.get('/markets/trades?ticker=' + T + '&min_ts=1797200000&max_ts=1797200300&limit=1000', { independent: true });
  assert.equal(reader.status().tradeFlow, 1);
});

test('no order path', () => {
  const src = fs.readFileSync(require.resolve('./settle-flow-v197'), 'utf8');
  assert.ok(!/portfolio|\/orders|createOrder|placeOrder/i.test(src));
});

test('follows the cursor across pages and records whether the history is complete', async () => {
  let t = CLOSE + 200000; const paths = []; const rows = [];
  const pages = [{ trades: [tr(5, 0.97, 2, 'yes')], cursor: 'abc=' }, { trades: [tr(50, 0.9, 3, 'no')], cursor: '' }];
  const f = createSettleFlow({ getMarket: () => ({ ticker: T, close: new Date(CLOSE).toISOString() }), symbols: ['BTC'], now: () => t,
    canRead: () => true, db: async (p, m, row) => rows.push(row),
    get: async p => { paths.push(p); return p.startsWith('/markets/trades') ? pages.shift() : { market: fin() }; } });
  f.observe(); await f.work();
  assert.match(paths[2], /&cursor=abc%3D$/);
  assert.equal(rows[0].trades_n, 2); assert.equal(rows[0].trade_pages, 2); assert.equal(rows[0].trades_complete, true);
});

test('the reader accepts an encoded cursor on the trade-history path', async () => {
  const reader = createKalshiReader({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), headers: { get: () => null } }),
    sleep: async () => {}, intervalMs: 0, maxIntervalMs: 0 });
  await reader.get('/markets/trades?ticker=' + T + '&min_ts=1797200000&max_ts=1797200300&limit=1000&cursor=abc%3D', { independent: true });
  await assert.rejects(reader.get('/markets/trades?ticker=' + T + '&min_ts=1797200000&max_ts=1797200300&limit=1000&cursor=a/b'), /Only public market GET paths/);
});
