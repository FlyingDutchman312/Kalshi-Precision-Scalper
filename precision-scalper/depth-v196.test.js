'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parseBook, asksFor, walkAsks, precheck, buildDepthRow, createDepthLogger, DEFAULTS, TABLE } = require('./depth-v196');
const { createKalshiReader } = require('./kalshi-reader');

const NOW = Date.parse('2026-12-14T15:00:00Z');
const CLOSE = NOW + 120 * 1000;
const T = 'KXBTC15M-26DEC141015-15';
const market = (over = {}) => ({ ticker: T, close: new Date(CLOSE).toISOString(), at: new Date(NOW - 1000).toISOString(),
  sides: [{ side: 'yes', ask: 0.91, bid: 0.9 }, { side: 'no', ask: 0.1, bid: 0.08 }], ...over });
// NO bids at 0.09 (10), 0.08 (500), 0.05 (7000): YES asks at 0.91 (10), 0.92 (500), 0.95 (7000)
const bookResp = { orderbook_fp: { yes_dollars: [['0.8800', '40.00'], ['0.9000', '25.00']], no_dollars: [['0.0500', '7000.00'], ['0.0800', '500.00'], ['0.0900', '10.00']] } };

test('parses the dollar format and the legacy cents format, best bid first', () => {
  const b = parseBook(bookResp);
  assert.deepEqual(b.no[0], [0.09, 10]);
  assert.deepEqual(b.yes[0], [0.9, 25]);
  const legacy = parseBook({ orderbook: { yes: [[88, 40], [90, 25]], no: [[5, 7000], [9, 10]] } });
  assert.deepEqual(legacy.no[0], [0.09, 10]);
  assert.equal(parseBook({}), null);
  assert.equal(parseBook(null), null);
});

test('drops junk levels instead of trusting them', () => {
  const b = parseBook({ orderbook_fp: { yes_dollars: [['x', '1'], ['0.5', '-3'], ['1.2', '4']], no_dollars: [['0.4', '0']] } });
  assert.deepEqual(b.yes, []); assert.deepEqual(b.no, []);
});

test('YES asks are the NO bids priced 1 - bid, cheapest first', () => {
  const asks = asksFor(parseBook(bookResp), 'yes');
  assert.deepEqual(asks, [[0.91, 10], [0.92, 500], [0.95, 7000]]);
  assert.deepEqual(asksFor(parseBook(bookResp), 'no')[0], [0.1, 25]);   // NO ask = 1 - best YES bid
});

test('walking $100 uses whole contracts and pays up through the levels', () => {
  const asks = [[0.91, 10], [0.92, 500]];
  const w = walkAsks(asks, 100);
  assert.equal(w.contracts, 10 + Math.floor((100 - 9.1) / 0.92));
  assert.ok(w.cost <= 100 && w.cost > 99);
  assert.ok(w.avg > 0.91 && w.avg < 0.92);
  assert.deepEqual(walkAsks([], 100), { contracts: 0, cost: 0, avg: null });
  assert.equal(walkAsks([[0.99, 1]], 100).contracts, 1);   // thin book: partial fill
});

test('builds a row with depth, fill and slippage in cents', () => {
  const [row, why] = buildDepthRow('BTC', market(), parseBook(bookResp), NOW);
  assert.equal(why, null);
  assert.equal(row.fav_side, 'yes');
  assert.equal(row.book_best_ask, 0.91); assert.equal(row.book_best_ask_size, 10);
  assert.equal(row.depth_within_1c, 510);          // 10 @0.91 + 500 @0.92
  assert.equal(row.fill_contracts, 10 + Math.floor((100 - 9.1) / 0.92));
  assert.ok(row.fill_slippage_c > 0 && row.fill_slippage_c < 1);
  assert.equal(row.fill_complete, true);
  assert.equal(row.bucket_s, 120);
  assert.ok(Date.parse(row.observed_at) < Date.parse(row.close_at));
});

test('a thin book is reported as an incomplete fill', () => {
  const thin = parseBook({ orderbook_fp: { yes_dollars: [], no_dollars: [['0.0900', '5.00']] } });
  const [row] = buildDepthRow('BTC', market(), thin, NOW);
  assert.equal(row.fill_contracts, 5); assert.equal(row.fill_complete, false);
});

test('skips markets outside the window, stale quotes, and favorites outside the band', () => {
  assert.equal(precheck(market({ close: new Date(NOW + 300000).toISOString() }), NOW)[1], 'outside_window');
  assert.equal(precheck(market({ close: new Date(NOW + 5000).toISOString() }), NOW)[1], 'outside_window');
  assert.equal(precheck(market({ at: new Date(NOW - 20000).toISOString() }), NOW)[1], 'stale_quote');
  assert.equal(precheck(market({ sides: [{ side: 'yes', ask: 0.6, bid: 0.58 }, { side: 'no', ask: 0.42, bid: 0.4 }] }), NOW)[1], 'no_favorite_in_band');
  assert.equal(precheck(market({ ticker: 'KXOTHER-1' }), NOW)[1], 'no_market');
  assert.equal(buildDepthRow('BTC', market(), null, NOW)[1], 'bad_book');
  assert.equal(buildDepthRow('BTC', market(), { yes: [], no: [] }, NOW)[1], 'empty_book');
});

test('the logger reads at most one book per market per gap, respects canRead, and flushes', async () => {
  let t = NOW; const calls = []; const written = [];
  let allowed = true;
  const d = createDepthLogger({
    getMarket: () => market({ at: new Date(t - 500).toISOString() }), symbols: ['BTC'], now: () => t,
    fetchBook: async tk => { calls.push(tk); return bookResp; }, canRead: () => allowed,
    db: async (p, m, rows, table) => { written.push({ p, m, table, n: rows.length }); },
  });
  await d.tick(); assert.equal(calls.length, 1);
  t += 5000; await d.tick(); assert.equal(calls.length, 1);          // same market, inside the gap
  t += 60000; allowed = false; await d.tick(); assert.equal(calls.length, 1);   // reader busy
  assert.equal(d.status().deferred, 1);
  allowed = true; await d.tick(); assert.equal(calls.length, 2);
  await d.flush();
  assert.equal(written.length, 1); assert.equal(written[0].table, TABLE); assert.equal(written[0].p, '?on_conflict=ticker,bucket_s');
  assert.equal(d.status().researchOnly, true); assert.equal(d.status().ordersEnabled, false);
});

test('a failed read or failed write never throws and keeps rows for retry', async () => {
  let fail = true;
  const d = createDepthLogger({ getMarket: () => market(), symbols: ['BTC'], now: () => NOW,
    fetchBook: async () => { if (fail) throw new Error('boom'); return bookResp; }, canRead: () => true,
    db: async () => { throw new Error('db down'); } });
  await d.tick(); assert.equal(d.status().readErrors, 1);
  fail = false; d.status(); const d2 = createDepthLogger({ getMarket: () => market(), symbols: ['BTC'], now: () => NOW,
    fetchBook: async () => bookResp, canRead: () => true, db: async () => { throw new Error('db down'); } });
  await d2.tick(); await d2.flush();
  assert.equal(d2.status().flushErrors, 1); assert.equal(d2.status().buffered, 1);
});

test('the shared reader accepts only the 15-minute crypto order book path, at the lowest priority', async () => {
  const seen = [];
  const reader = createKalshiReader({ fetchImpl: async url => { seen.push(url); return { ok: true, status: 200, json: async () => ({}), headers: { get: () => null } }; },
    sleep: async () => {}, intervalMs: 0, maxIntervalMs: 0 });
  await assert.rejects(reader.get('/markets/KXHIGHNY-24JAN01-T60/orderbook?depth=10'), /Only public market GET paths/);
  await assert.rejects(reader.get('/markets/' + T + '/orderbook?depth=10&x=1'), /Only public market GET paths/);
  await reader.get('/markets/' + T + '/orderbook?depth=10', { independent: true });
  assert.ok(seen[0].endsWith('/markets/' + T + '/orderbook?depth=10'));
  assert.equal(reader.status().depthBook, 1);
});

test('no order path: the module and its SQL contain no order, trade or portfolio endpoints', () => {
  const src = fs.readFileSync(require.resolve('./depth-v196'), 'utf8');
  assert.ok(!/portfolio|\/orders|method\s*:\s*['"]POST['"]|createOrder|placeOrder/i.test(src.replace(/GET \/markets.*|No order.*/g, '')));
  assert.equal(DEFAULTS.sizeUsd, 100);
});

test('a queued order book read is served after quote reads', async () => {
  const order = [];
  let release;
  const gate = new Promise(r => { release = r; });
  const reader = createKalshiReader({ fetchImpl: async url => { order.push(url); if (order.length === 1) await gate;
    return { ok: true, status: 200, json: async () => ({}), headers: { get: () => null } }; },
    sleep: async () => {}, intervalMs: 0, maxIntervalMs: 0 });
  const first = reader.get('/markets?tickers=KXBTC15M-AAA');          // occupies the reader
  const book = reader.get('/markets/' + T + '/orderbook?depth=10', { independent: true });
  const quote = reader.get('/markets?tickers=KXETH15M-BBB');
  release(); await Promise.all([first, book, quote]);
  assert.ok(order[1].includes('tickers=KXETH15M-BBB'), 'quote must go before the book read');
  assert.ok(order[2].includes('/orderbook'));
});

test('requests the whole book, not just 10 levels, so the best prices are never cut off', async () => {
  const asked = [];
  const d = createDepthLogger({ getMarket: () => market(), symbols: ['BTC'], now: () => NOW, canRead: () => true, db: async () => {},
    fetchBook: async (t, n) => { asked.push(n); return bookResp; } });
  await d.tick();
  assert.deepEqual(asked, [100]);
});
