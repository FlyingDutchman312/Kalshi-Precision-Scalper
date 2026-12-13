'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { buildTick, favoriteOf, createFineTicks, DEFAULTS, TABLE } = require('./fine-ticks-v195');

const NOW = Date.parse('2026-12-13T15:00:00Z');
const CLOSE = NOW + 200 * 1000;                      // 200 s left
const market = (over = {}) => ({
  ticker: 'KXBTC15M-26DEC131015-15', close: new Date(CLOSE).toISOString(), at: new Date(NOW - 1500).toISOString(),
  target: 100000, status: 'FILTERED',
  sides: [{ side: 'yes', ask: 0.91, bid: 0.9 }, { side: 'no', ask: 0.1, bid: 0.08 }], ...over,
});
const spot = (over = {}) => ({ spot: 100050, spotAt: NOW - 800, ...over });

test('builds a tick for a favorite in band, with signed distance in bps', () => {
  const [row, why] = buildTick('BTC', market(), spot(), NOW);
  assert.equal(why, null);
  assert.equal(row.fav_side, 'yes');
  assert.equal(row.fav_ask, 0.91);
  assert.equal(row.bucket_s, 200);
  assert.equal(row.distance_bps, 5);                 // (100050-100000)/100000*1e4
  assert.equal(row.spot_age_ms, 800);
  assert.ok(Date.parse(row.observed_at) < Date.parse(row.close_at));
});

test('picks the NO side when it is the favorite and keeps the distance sign of spot', () => {
  const m = market({ sides: [{ side: 'yes', ask: 0.12, bid: 0.1 }, { side: 'no', ask: 0.88, bid: 0.87 }] });
  const [row] = buildTick('BTC', m, spot({ spot: 99900 }), NOW);
  assert.equal(row.fav_side, 'no');
  assert.equal(row.distance_bps, -10);               // spot below strike; agrees with a NO favorite
});

test('window: nothing earlier than 6 minutes or later than 5 seconds before close', () => {
  for (const [secs, expected] of [[361, 'outside_window'], [360, null], [5, null], [4, 'outside_window'], [0, 'outside_window'], [-3, 'outside_window']]) {
    const m = market({ close: new Date(NOW + secs * 1000).toISOString() });
    assert.equal(buildTick('BTC', m, spot(), NOW)[1], expected, 'secs=' + secs);
  }
});

test('price band is inclusive at 70c and 99c and excludes outside', () => {
  const sides = a => [{ side: 'yes', ask: a, bid: a - 0.01 }, { side: 'no', ask: 1 - a + 0.02, bid: 1 - a }];
  assert.ok(favoriteOf(sides(0.70), DEFAULTS));
  assert.ok(favoriteOf(sides(0.99), DEFAULTS));
  assert.equal(favoriteOf(sides(0.69), DEFAULTS), null);
  assert.equal(favoriteOf([{ side: 'yes', ask: 1, bid: 0.99 }], DEFAULTS), null);   // ask 1.00 is not a quote
  assert.equal(favoriteOf([{ side: 'yes', ask: 0.9, bid: 0 }], DEFAULTS), null);    // no bid, not a real book
});

test('stale or future quotes are rejected; stale spot keeps the quote but not the distance', () => {
  assert.equal(buildTick('BTC', market({ at: new Date(NOW - 13000).toISOString() }), spot(), NOW)[1], 'stale_quote');
  assert.equal(buildTick('BTC', market({ at: new Date(NOW + 5000).toISOString() }), spot(), NOW)[1], 'stale_quote');
  const [row] = buildTick('BTC', market(), spot({ spotAt: NOW - 20000 }), NOW);
  assert.equal(row.spot, null);
  assert.equal(row.distance_bps, null);
  assert.equal(row.fav_ask, 0.91);
});

test('missing strike gives no distance, never a guessed one', () => {
  const [row] = buildTick('BTC', market({ target: null }), spot(), NOW);
  assert.equal(row.distance_bps, null);
  assert.equal(row.strike, null);
});

test('no lookahead: a tick uses only the values passed at that instant', () => {
  const a = buildTick('BTC', market(), spot(), NOW)[0];
  const later = market({ sides: [{ side: 'yes', ask: 0.99, bid: 0.98 }, { side: 'no', ask: 0.02, bid: 0.01 }], close: new Date(CLOSE).toISOString() });
  buildTick('BTC', later, spot({ spot: 120000 }), NOW + 100000);
  assert.deepEqual(buildTick('BTC', market(), spot(), NOW)[0], a);
});

test('bad tickers are refused', () => {
  assert.equal(buildTick('BTC', market({ ticker: 'KXBTC15M-x;drop table' }), spot(), NOW)[1], 'no_market');
  assert.equal(buildTick('BTC', market({ ticker: 'KXHIGHNY-26DEC13' }), spot(), NOW)[1], 'no_market');
});

function harness(over = {}) {
  const calls = [];
  const clock = { t: NOW };
  const db = async (p, method, body, table) => { calls.push({ p, method, body, table }); if (over.db) return over.db(p, method, body, table); return method === 'GET' ? [] : null; };
  const ft = createFineTicks({
    getMarket: () => market(), getSpot: () => spot(), symbols: ['BTC'], db, now: () => clock.t,
    verify: over.verify || (async () => null), config: over.config || {},
  });
  return { ft, calls, clock };
}

test('tick buffers, flush writes to the fine-tick table with an idempotent upsert key', async () => {
  const { ft, calls } = harness();
  ft.tick();
  assert.equal(ft.status().buffered, 1);
  await ft.flush();
  assert.equal(ft.status().buffered, 0);
  assert.equal(calls[0].table, TABLE);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].p, /on_conflict=ticker,bucket_s/);
});

test('a failed write keeps the ticks for retry and records the error', async () => {
  const { ft } = harness({ db: async () => { throw new Error('Database HTTP 500'); } });
  ft.tick(); await ft.flush();
  assert.equal(ft.status().buffered, 1);
  assert.equal(ft.status().flushErrors, 1);
  assert.equal(ft.status().lastError, 'Database HTTP 500');
});

test('the buffer is bounded: oldest ticks are dropped and counted', () => {
  const { ft, clock } = harness({ config: { maxBuffer: 3 } });
  for (let i = 0; i < 6; i++) { clock.t = NOW + i * 100; ft.tick(); }
  assert.equal(ft.status().buffered, 3);
  assert.equal(ft.status().dropped, 3);
});

test('settlement uses the independent official check, never price inference', async () => {
  const close = CLOSE;
  const verified = [];
  const { ft, calls, clock } = harness({
    db: async (p, method) => (method === 'GET' ? [{ ticker: 'KXBTC15M-26DEC131015-15', close_at: new Date(close).toISOString() }] : null),
    verify: async (t, c) => { verified.push([t, c]); return { result: 'yes' }; },
  });
  clock.t = close + 5 * 60 * 1000;
  await ft.settle();
  assert.deepEqual(verified, [['KXBTC15M-26DEC131015-15', close]]);
  const patch = calls.find(c => c.method === 'PATCH');
  assert.equal(patch.body.result, 'yes');
  assert.match(patch.p, /result=is\.null/);          // never overwrites an existing result
  assert.match(patch.p, /observed_at=lt\./);
  assert.equal(ft.status().settled, 1);
});

test('settlement ignores unverified markets and stops on rate limits', async () => {
  const rows = ['A', 'B'].map(x => ({ ticker: 'KXBTC15M-26DEC13' + x + '-15', close_at: new Date(CLOSE).toISOString() }));
  const seen = [];
  const { ft, calls, clock } = harness({
    db: async (p, m) => (m === 'GET' ? rows : null),
    verify: async t => { seen.push(t); const e = new Error('429'); e.code = 'KALSHI_RATE_LIMIT'; throw e; },
  });
  clock.t = CLOSE + 600000;
  await ft.settle();
  assert.equal(seen.length, 1);                      // stopped after the first rate limit
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 0);
  const h2 = harness({ db: async (p, m) => (m === 'GET' ? rows : null), verify: async () => null });
  h2.clock.t = CLOSE + 600000;
  await h2.ft.settle();
  assert.equal(h2.calls.filter(c => c.method === 'PATCH').length, 0);
});

test('safety: no order, no promotion, flag defaults off, own table only', () => {
  const src = fs.readFileSync(__dirname + '/fine-ticks-v195.js', 'utf8');
  for (const bad of [/\/portfolio\/orders/i, /createOrder|placeOrder|submitOrder/i, /private.?key/i, /KALSHI_(API|ACCESS)/i])
    assert.doesNotMatch(src, bad);
  assert.deepEqual([...new Set([...src.matchAll(/'POST'|'PATCH'|'GET'/g)].map(m => m[0]))].sort(), ["'GET'", "'PATCH'", "'POST'"]);
  const server = fs.readFileSync(__dirname + '/server.js', 'utf8');
  assert.match(server, /process\.env\.SCALPER_FINE_TICKS==='true'&&configured/);
  assert.equal(createFineTicks({ getMarket() {}, getSpot() {}, symbols: [], db() {}, verify() {} }).status().ordersEnabled, false);
});

test('sql: table is private, ticks must precede close, views are private and frozen at 36 cells', () => {
  const sql = fs.readFileSync(__dirname + '/sql/v195-fine-ticks.sql', 'utf8');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on public\.precision_scalper_fine_ticks from public, anon, authenticated/);
  assert.match(sql, /check \(observed_at < close_at\)/);
  assert.match(sql, /security_invoker = on/g);
  assert.equal((sql.match(/when fav_ask </g) || []).length, 3);        // 4 price bands
  assert.equal((sql.match(/when seconds_left >/g) || []).length, 2);   // 3 time bands
  assert.equal((sql.match(/when fav_dist_bps </g) || []).length, 2);   // 3 distance bands
  assert.doesNotMatch(sql, /grant [^;]*(anon|authenticated)/i);
});
