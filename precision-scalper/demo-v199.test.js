'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { createSigner, createDemoSigner } = require('./kalshi-auth');
const { createDemoTrader, DEMO_BASE, readOrder, sumFills } = require('./kalshi-demo-trader');
const { createDemoMirror, limitPrice, clientId } = require('./demo-mirror-v199');

const ed = crypto.generateKeyPairSync('ed25519'), pem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' });
const T = 'KXBTC15M-26DEC281600-00';

test('the production signer cannot sign writes; the demo signer reads only the DEMO variables', () => {
  const prod = createSigner({ KALSHI_API_KEY_ID: 'p', KALSHI_API_PRIVATE_KEY: pem }).signer;
  assert.equal(prod.request, undefined);
  assert.equal(createDemoSigner({ KALSHI_API_KEY_ID: 'p', KALSHI_API_PRIVATE_KEY: pem }).signer, null);
  const demo = createDemoSigner({ KALSHI_DEMO_API_KEY_ID: 'd', KALSHI_DEMO_API_PRIVATE_KEY: pem }, { now: () => 1800000000000 }).signer;
  const h = demo.request('POST', '/portfolio/events/orders');
  assert.equal(h['KALSHI-ACCESS-KEY'], 'd');
  assert.ok(crypto.verify(null, Buffer.from('1800000000000POST/trade-api/v2/portfolio/events/orders'), ed.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64')));
  assert.throws(() => createDemoTrader({ signer: prod }));
});

function traderHarness(responses) {
  const calls = []; let clock = 1800000000000;
  const signer = createDemoSigner({ KALSHI_DEMO_API_KEY_ID: 'd', KALSHI_DEMO_API_PRIVATE_KEY: pem }).signer;
  const trader = createDemoTrader({ signer, now: () => clock, sleep: async ms => { clock += ms; }, fetchImpl: async (url, init) => {
    calls.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined }); clock += 90;
    const r = responses.shift(); if (r instanceof Error) throw r;
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  } });
  return { trader, calls };
}
test('one IOC limit buy to the demo host with the documented fields; never retried', async () => {
  const { trader, calls } = traderHarness([{ status: 201, body: { order_id: 'o1', fill_count: '5.00', remaining_count: '0.00', average_fill_price: '0.1400', average_fee_paid: '0.0100' } }]);
  const r = await trader.placeIoc({ deadline: 1800000001000, ticker: T, side: 'no', count: 5, limit: 0.9, clientOrderId: clientId('moderate', T) });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, DEMO_BASE + '/portfolio/events/orders'); assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { ticker: T, client_order_id: clientId('moderate', T), side: 'ask', count: '5.00', price: '0.1000', time_in_force: 'immediate_or_cancel', self_trade_prevention_type: 'taker_at_cross' });
  assert.equal(r.order.filled, 5); assert.equal(r.order.cost, null); assert.equal(r.order.fees, null); assert.equal(r.ackMs, 90);
  assert.equal(DEMO_BASE, 'https://external-api.demo.kalshi.co/trade-api/v2');
  const bad = traderHarness([new Error('socket hang up')]);
  await assert.rejects(bad.trader.placeIoc({ deadline: 1800000001000, ticker: T, side: 'yes', count: 1, limit: 0.5, clientOrderId: clientId('x', T) }), e => !e.definitelyRejected);
  assert.equal(bad.calls.length, 1);
  const rej = traderHarness([{ status: 400, body: { error: { code: 'invalid_order' } } }]);
  await assert.rejects(rej.trader.placeIoc({ deadline: 1800000001000, ticker: T, side: 'yes', count: 1, limit: 0.5, clientOrderId: clientId('x', T) }), e => e.definitelyRejected);
});
test('order inputs and GET paths are allow-listed', async () => {
  const { trader, calls } = traderHarness([]);
  for (const o of [{ ticker: 'KXOTHER-1', side: 'yes', count: 1, limit: .5 }, { ticker: T, side: 'yes', count: 26, limit: .5 }, { ticker: T, side: 'yes', count: 1, limit: 1 }, { ticker: T, side: 'sell', count: 1, limit: .5 }])
    await assert.rejects(trader.placeIoc({ ...o, clientOrderId: clientId('x', T) }));
  await assert.rejects(trader.placeIoc({ deadline: 1800000001000, ticker: T, side: 'yes', count: 1, limit: .5, clientOrderId: 'mine' }));
  assert.equal(calls.length, 0);
});
test('legacy integer orders parse and matching fill IDs count once', () => {
  assert.deepEqual(readOrder({ order_id: 'a', status: 'canceled', fill_count: 2, taker_fill_cost: 180, taker_fees: 2 }), { orderId: 'a', clientOrderId: null, ticker: null, status: 'canceled', outcomeSide:null, bookSide:null, initialCount:null, remaining:null, filled: 2, cost: 1.8, fees: 0.02 });
  assert.equal(readOrder({}), null);
  const fill = { order_id:'a', fill_id:'1', count_fp:'2.00', outcome_side:'no', book_side:'ask', is_taker:true, no_price_dollars:'0.9100', yes_price_dollars:'0.0900', fee_cost:'0.0200' };
  assert.deepEqual(sumFills([fill, {...fill}], 'a'), { filled: 2, cost: 1.82, fees: 0.02, fills: 1 });
});
test('limit is the highest whole cent that still clears the edge after fee', () => {
  const p = limitPrice(.95, 4); assert.equal(p, .9);       // 0.95-0.90-0.0063=0.0437 >= 0.04; 0.91 leaves 0.0344
  assert.equal(limitPrice(.85, 5), .78);  // 0.79 leaves 0.0484 after fee
  assert.equal(limitPrice(.04, 5), null);
});

function mirrorHarness({ demoQuote, reserve = 'RESERVED', order, fail } = {}) {
  let clock = 1800000000000; const rpcs = [], patches = [];
  const trader = { placeIoc: async o => { if (fail) throw fail; clock += 70; return { order: order === undefined ? { orderId: 'o1', status: 'executed', filled: 5, cost: 4.4, fees: .05 } : order, ackMs: 70, sentAt: clock - 70 }; },
    status: () => ({}) };
  const demoFeed = { track() {}, quote: () => demoQuote ?? { quote: { asks: [[0.88, 10]], bestAsk: 0.88, ageMs: 200, lagP90Ms: 60 } }, status: () => ({}) };
  const m = createDemoMirror({ enabled: true, trader, demoFeed, now: () => clock, rpc: async (n, a) => { rpcs.push([n, a]); return reserve; },
    db: async (q, method, body) => { patches.push({ q, method, body }); return []; } });
  const entry = { symbol: 'BTC', strategy: 'moderate', ticker: T, side: 'yes', probability: .95, edgeCents: 4, closeAt: new Date(clock + 90000).toISOString(), observedAt: clock - 30,
    quote: { asks: [[0.86, 40]], bestAsk: 0.86, ageMs: 120, lagP90Ms: 80 } };
  return { m, rpcs, patches, entry };
}
test('mirror reserves first, then sends one demo order and records a provisional acknowledgement and timings', async () => {
  const h = mirrorHarness();
  assert.equal(await h.m.onEntry(h.entry), true);
  assert.equal(h.rpcs[0][0], 'scalper_demo_reserve_v199'); assert.equal(h.rpcs[0][1].p_limit_price, .9); assert.equal(h.rpcs[0][1].p_count, 5);
  assert.equal(h.rpcs[0][1].p_demo.ageMs, 200); assert.equal(h.rpcs[0][1].p_prod.bestAsk, .86);
  const p = h.patches[0]; assert.equal(p.method, 'PATCH'); assert.match(p.q, /strategy=eq\.moderate&ticker=eq\.KXBTC15M/);
  assert.equal(p.body.status, 'SUBMITTED'); assert.equal(p.body.filled_count, 5); assert.equal(p.body.avg_fill_price, undefined); assert.equal(p.body.send_to_ack_ms, 70); assert.equal(p.body.signal_to_send_ms, 30);
  assert.equal(h.m.status().fillRate, null);
});
test('no order when the demo book is stale, the ask is above the limit, or the database refuses', async () => {
  for (const [opts, reason] of [[{ demoQuote: { reason: 'BOOK_STALE' } }, 'DEMO_BOOK_STALE'], [{ demoQuote: { quote: { asks: [[0.93, 5]], bestAsk: .93, ageMs: 10 } } }, 'DEMO_ASK_ABOVE_LIMIT'], [{ reserve: 'STOPPED' }, 'RESERVE_STOPPED'], [{ reserve: 'DAILY_LOSS_CAP' }, 'RESERVE_DAILY_LOSS_CAP']]) {
    let sent = 0; const h = mirrorHarness(opts); h.m.status(); const orig = h.m;
    assert.equal(await orig.onEntry(h.entry), false); assert.equal(orig.status().reasons[reason], 1, reason); assert.equal(orig.status().sent, sent);
  }
});
test('an ambiguous send is marked UNKNOWN_RECONCILE and never resent; a clear rejection is REJECTED', async () => {
  const u = mirrorHarness({ fail: Object.assign(Error('timeout'), { sentAt: 1800000000000 }) });
  assert.equal(await u.m.onEntry(u.entry), false); assert.equal(u.patches[0].body.status, 'UNKNOWN_RECONCILE'); assert.equal(u.m.status().unknown, 1);
  const r = mirrorHarness({ fail: Object.assign(Error('Kalshi demo HTTP 400'), { definitelyRejected: true }) });
  assert.equal(await r.m.onEntry(r.entry), false); assert.equal(r.patches[0].body.status, 'REJECTED');
});
test('reconcile resolves unknown orders by client id and settles closed markets from the demo result', async () => {
  let clock = 1800000000000; const patches = [];
  const rows = [
    { strategy: 'moderate', ticker: T, side: 'yes', status: 'UNKNOWN_RECONCILE', demo_order_id: null, client_order_id: clientId('moderate', T), count_requested: 5, limit_price: .90, created_at: new Date(clock - 10000).toISOString(), close_at: new Date(clock + 60000).toISOString() },
    { strategy: 'volatile', ticker: 'KXETH15M-OLD', side: 'no', status: 'FILLED', demo_order_id: 'o9', count_requested: 5, limit_price: .90, created_at: new Date(clock - 900000).toISOString(), close_at: new Date(clock - 300000).toISOString(), filled_count: '5', fill_cost_dollars: '4.4', fee_dollars: '0.05' }];
  const trader = { ordersForTicker: async () => [{ orderId: 'o1', clientOrderId: clientId('moderate', T), ticker:T, outcomeSide:'yes', bookSide:'bid', initialCount:5, remaining:0, status: 'canceled', filled: 2 }], fills: async () => ({ filled: 2, cost: 1.76, fees: .02 }),
    order: async () => null, market: async ticker => ({ticker, close_time:rows[1].close_at, status: 'finalized', result: 'no' }), status: () => ({}) };
  const m = createDemoMirror({ enabled: true, trader, demoFeed: { track() {}, status: () => ({}) }, now: () => clock, rpc: async () => 'RESERVED', db: async (q, method, body) => { if (method === 'GET') return rows; patches.push(body); return null; } });
  await m.refresh();
  assert.equal(patches[0].status, 'PARTIAL'); assert.equal(patches[0].demo_order_id, 'o1'); assert.equal(patches[0].filled_count, 2);
  assert.equal(patches[1].status, 'SETTLED'); assert.equal(patches[1].payout_dollars, 5); assert.equal(patches[1].pnl_dollars, 0.55);
});
test('disabled mirror does nothing', async () => {
  const m = createDemoMirror({ enabled: false, trader: null, demoFeed: null, rpc: async () => { throw Error('no'); }, db: async () => { throw Error('no'); } });
  assert.equal(await m.onEntry({}), false); await m.refresh(); assert.equal(m.status().enabled, false);
});

// Review follow-ups
test('orders use their own lane: a slow read in flight does not delay a POST; a past deadline sends nothing', async () => {
  const signer = createDemoSigner({ KALSHI_DEMO_API_KEY_ID: 'd', KALSHI_DEMO_API_PRIVATE_KEY: pem }).signer;
  let clock = 1800000000000, releaseGet; const seen = [];
  const trader = createDemoTrader({ signer, now: () => clock, sleep: async ms => { clock += ms; }, fetchImpl: async (url, init) => {
    seen.push(init.method);
    if (init.method === 'GET') await new Promise(r => { releaseGet = r; });
    return { ok: true, status: 200, json: async () => ({order_id:'o1', fill_count:'1.00', remaining_count:'0.00'}) };
  } });
  const g = trader.order('abc');
  await new Promise(r => setImmediate(r));
  const r = await trader.placeIoc({ ticker: T, side: 'yes', count: 1, limit: .5, clientOrderId: clientId('m', T), deadline: clock + 1000 });
  assert.equal(r.order.orderId, 'o1'); assert.deepEqual(seen, ['GET', 'POST']);
  releaseGet(); await g;
  await assert.rejects(trader.placeIoc({ ticker: T, side: 'yes', count: 1, limit: .5, clientOrderId: clientId('n', T), deadline: clock - 1 }), e => e.notSent && e.definitelyRejected);
  assert.deepEqual(seen, ['GET', 'POST']);
});
test('the demo book is re-checked at send time; an aged or moved book is recorded as not sent', async () => {
  let n = 0; const h = mirrorHarness({ demoQuote: undefined });
  const quotes = [{ quote: { asks: [[0.88, 10]], bestAsk: .88, ageMs: 200 } }, { reason: 'BOOK_STALE' }];
  const m = createDemoMirror({ enabled: true, trader: { placeIoc: async () => { n++; throw Error('must not send'); }, status: () => ({}) },
    demoFeed: { track() {}, quote: () => quotes.shift(), status: () => ({}) }, now: () => h.entry.observedAt + 30, rpc: async () => 'RESERVED',
    db: async (q, method, body) => { h.patches.push(body); } });
  assert.equal(await m.onEntry(h.entry), false); assert.equal(n, 0);
  assert.equal(h.patches[0].status, 'REJECTED'); assert.match(h.patches[0].error, /DEMO_BOOK_STALE_AT_SEND/);
});
test('reconcile: interrupted RESERVED rows are found by client id; one failing row does not block others; fills must catch up', async () => {
  const clock = 1800000000000; const patches = [];
  const mk = (ticker, status, extra = {}) => ({ strategy: 'moderate', ticker, side: 'yes', status, demo_order_id: null, client_order_id: clientId('moderate', ticker), count_requested: 5, limit_price: .90,
    created_at: new Date(clock - 10000).toISOString(), close_at: new Date(clock + 60000).toISOString(), ...extra });
  const A = 'KXBTC15M-A', B = 'KXETH15M-B', C = 'KXSOL15M-C';
  const rows = [mk(A, 'RESERVED'), mk(B, 'UNKNOWN_RECONCILE'), mk(C, 'SUBMITTED', { demo_order_id: 'oc' })];
  const trader = {
    ordersForTicker: async t => { if (t === A) throw Error('Kalshi demo HTTP 500'); return [{ orderId: 'ob', clientOrderId: clientId('moderate', B), ticker:B, bookSide:'bid', outcomeSide:'yes', initialCount:5, remaining:0, status: 'executed', filled: 5, cost: 4.4, fees: .05 }]; },
    order: async () => ({ orderId: 'oc', clientOrderId:clientId('moderate',C), ticker:C, bookSide:'bid', outcomeSide:'yes', initialCount:5, remaining:0, status: 'executed', filled: 5, cost: 4.4, fees: .05 }),
    fills: async id => (id === 'ob' ? { filled: 5, cost: 4.4, fees: .05 } : { filled: 0, cost: 0, fees: 0 }),
    market: async () => null, status: () => ({}) };
  const m = createDemoMirror({ enabled: true, trader, demoFeed: { track() {}, status: () => ({}) }, now: () => clock, rpc: async () => 'RESERVED',
    db: async (q, method, body) => { if (method === 'GET') return rows; patches.push([q, body]); return null; } });
  await m.refresh();
  assert.equal(patches.length, 1, 'A failed alone, C waits for its fills');
  assert.match(patches[0][0], /KXETH15M-B/); assert.equal(patches[0][1].status, 'FILLED'); assert.equal(patches[0][1].demo_order_id, 'ob');
  assert.equal(m.status().errors, 1);
});

test('every mirrored entry logs one DEMO_MIRROR line with the outcome', async () => {
  for (const [opts, outcome] of [[{}, 'SUBMITTED'], [{ demoQuote: { reason: 'BOOK_NOT_SYNCED' } }, 'DEMO_BOOK_NOT_SYNCED']]) {
    const h = mirrorHarness(opts); const lines = [];
    const m = createDemoMirror({ enabled: true, trader: { placeIoc: async () => ({ order: { orderId: 'o1', status: 'executed', filled: 5, cost: 4.4, fees: .05 }, ackMs: 70, sentAt: h.entry.observedAt + 10 }), status: () => ({}) },
      demoFeed: { track() {}, quote: () => opts.demoQuote ?? { quote: { asks: [[0.88, 10]], bestAsk: .88, ageMs: 200 } }, status: () => ({}) }, now: () => h.entry.observedAt + 30,
      rpc: async () => 'RESERVED', db: async () => null, log: l => lines.push(l) });
    await m.onEntry(h.entry);
    assert.equal(lines.length, 1); const j = JSON.parse(lines[0].slice(12)); assert.equal(j.outcome, outcome); assert.equal(j.limit, .9);
  }
});
