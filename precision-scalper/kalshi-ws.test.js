'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createBookFeed, PROD_URL, DEMO_URL, asksFrom } = require('./kalshi-ws');

const T = 'KXBTC15M-26DEC281600-00';
function harness(opts = {}) {
  let clock = 1_800_000_000_000; const socks = [];
  class FakeWS { constructor(url, init) { this.url = url; this.init = init; this.sent = []; socks.push(this); } send(x) { this.sent.push(JSON.parse(x)); } close() { this.onclose?.(); } }
  const feed = createBookFeed({ signer: { websocket: () => ({ 'KALSHI-ACCESS-KEY': 'k' }) }, WebSocketImpl: FakeWS, now: () => clock,
    setTimer: () => 1, clearTimer: () => {}, ...opts });
  const sock = () => socks.at(-1);
  const open = () => { sock().onopen(); };
  const recv = m => sock().onmessage({ data: JSON.stringify(m) });
  return { feed, socks, sock, open, recv, at: () => clock, set: v => { clock = v; }, adv: ms => { clock += ms; } };
}
const snapshot = (h, seq = 1, sid = 7, extra = {}) => h.recv({ type: 'orderbook_snapshot', sid, seq, sending_ts_ms: h.at(),
  msg: { market_ticker: T, yes_dollars_fp: [['0.0800', '300.00'], ['0.1000', '50.00']], no_dollars_fp: [['0.8600', '20.00'], ['0.8800', '146.00']], ...extra } });
function ready(opts) {
  const h = harness(opts); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
  const sub = h.sock().sent.find(x => x.cmd === 'subscribe');
  h.recv({ type: 'subscribed', id: sub.id, msg: { channel: 'orderbook_delta', sid: 7 } }); snapshot(h); return h;
}

test('only the two documented Kalshi WebSocket hosts are accepted', () => {
  assert.throws(() => createBookFeed({ url: 'wss://example.com/ws', autoStart: false }));
  assert.ok(createBookFeed({ url: DEMO_URL, autoStart: false })); assert.ok(createBookFeed({ url: PROD_URL, autoStart: false }));
});
test('connects with signed headers and subscribes each tracked market to orderbook_delta', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 600000).toISOString()); h.open();
  assert.equal(h.sock().url, PROD_URL); assert.equal(h.sock().init.headers['KALSHI-ACCESS-KEY'], 'k');
  const sub = h.sock().sent[0];
  assert.deepEqual(sub.params, { channels: ['orderbook_delta'], market_tickers: [T], use_yes_price: false });
  assert.equal(h.feed.track('NOT-A-TICKER'), false);
});
test('without a key nothing connects and quotes refuse', () => {
  const f = createBookFeed({ signer: null, WebSocketImpl: class { constructor() { throw Error('must not connect'); } } });
  f.track(T); assert.equal(f.quote(T, 'yes').reason, 'BOOK_FEED_DISCONNECTED'); assert.match(f.status().authError, /key/);
});
test('asks for buying a side are the opposite bids at 1 - price, cheapest first', () => {
  const h = ready(); const q = h.feed.quote(T, 'yes').quote;
  assert.deepEqual(q.asks, [[0.12, 146], [0.14, 20]]);
  assert.equal(q.bestAsk, 0.12); assert.equal(q.bestBid, 0.1);
  assert.deepEqual(h.feed.quote(T, 'no').quote.asks, [[0.9, 50], [0.92, 300]]);
  assert.deepEqual(asksFrom({ yes: new Map(), no: new Map() }, 'yes'), []);
});
test('deltas update levels in sequence; a sequence gap unsubscribes, resubscribes and blocks quotes', () => {
  const h = ready();
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 2, msg: { market_ticker: T, price_dollars: '0.8800', delta_fp: '-146.00', side: 'no', ts_ms: h.at() - 30 } });
  assert.deepEqual(h.feed.quote(T, 'yes').quote.asks, [[0.14, 20]]);
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 3, msg: { market_ticker: T, price_dollars: '0.9000', delta_fp: '5.00', side: 'no', ts_ms: h.at() - 30 } });
  assert.deepEqual(h.feed.quote(T, 'yes').quote.asks, [[0.1, 5], [0.14, 20]]);
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 9, msg: { market_ticker: T, price_dollars: '0.9000', delta_fp: '5.00', side: 'no' } });
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED');
  const cmds = h.sock().sent.map(x => x.cmd); assert.deepEqual(cmds.slice(-2), ['unsubscribe', 'subscribe']);
  assert.equal(h.feed.status().gaps, 1);
});
test('older cent-format books parse too', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
  h.recv({ type: 'orderbook_snapshot', sid: 3, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, yes: [[8, 300]], no: [[86, 20]] } });
  h.recv({ type: 'orderbook_delta', sid: 3, seq: 2, msg: { market_ticker: T, price: 86, delta: -20, side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NO_ASKS');
  assert.deepEqual(h.feed.quote(T, 'no').quote.asks, [[0.92, 300]]);
});
test('a book not confirmed within 1 second is refused as stale; probes re-confirm quiet books near close', () => {
  const h = ready();
  h.adv(999); assert.ok(h.feed.quote(T, 'yes').quote);
  h.adv(2); assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_STALE');
  h.feed.tick();
  const p = h.sock().sent.at(-1); assert.equal(p.cmd, 'update_subscription'); assert.deepEqual(p.params, { sids: [7], market_tickers: [T], action: 'get_snapshot' });
  h.adv(80); snapshot(h, 2);
  assert.ok(h.feed.quote(T, 'yes').quote);
  assert.equal(h.feed.status().probeRttMs.p50, 80);
});
test('probes run only for markets in the final window and are rate limited', () => {
  const h = harness({ maxProbesPerSecond: 1 });
  const far = 'KXETH15M-26DEC281600-00';
  h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.feed.track(far, new Date(h.at() + 800000).toISOString()); h.open();
  for (const [sid, tk] of [[1, T], [2, far]]) h.recv({ type: 'orderbook_snapshot', sid, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: tk, no_dollars_fp: [['0.5', '1']] } });
  h.adv(5000); h.feed.tick(); h.feed.tick();
  assert.equal(h.sock().sent.filter(x => x.cmd === 'update_subscription').length, 1);
  assert.equal(h.sock().sent.find(x => x.cmd === 'update_subscription').params.market_tickers[0], T);
});
test('a feed whose p90 exchange lag exceeds 1 second refuses quotes', () => {
  const h = ready({ minLagSamples: 3 });
  for (let i = 2; i <= 5; i++) h.recv({ type: 'orderbook_delta', sid: 7, seq: i, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: h.at() - 1500 } });
  snapshot(h, 6);                     // a fresh snapshot does not clear a lagging feed
  const r = h.feed.quote(T, 'yes'); assert.equal(r.reason, 'BOOK_FEED_LAGGING'); assert.equal(h.feed.status().exchangeLagMs.p90, 1500);
});
test('disconnect clears every book; reconnect resubscribes after backoff', () => {
  const h = ready(); h.sock().onclose();
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_FEED_DISCONNECTED');
  h.feed.tick(); assert.equal(h.socks.length, 1);
  h.adv(1000); h.feed.tick(); assert.equal(h.socks.length, 2);
  h.open(); assert.equal(h.sock().sent[0].cmd, 'subscribe');
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED');
});
test('closed markets are dropped and messages for other subscriptions are ignored', () => {
  const h = ready();
  h.recv({ type: 'orderbook_snapshot', sid: 99, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.01', '1']] } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.12);
  // Keep the socket talking (probe replies) while time passes, so only the market close matters here.
  for (let i = 0; i < 26; i++) { h.adv(5000); snapshot(h, 2 + i); }
  h.feed.tick(); assert.equal(h.feed.status().tracked, 0);
  assert.equal(h.sock().sent.at(-1).cmd, 'unsubscribe');
});

test('a book whose exchange time is old is stale even if it just arrived (review finding 1)', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
  h.recv({ type: 'orderbook_snapshot', sid: 7, seq: 1, sending_ts_ms: h.at() - 5000, msg: { market_ticker: T, no_dollars_fp: [['0.86', '20']] } });
  const r = h.feed.quote(T, 'yes'); assert.equal(r.reason, 'BOOK_STALE'); assert.equal(r.exchangeAgeMs, 5000);
  const g = ready();
  for (let i = 2; i <= 31; i++) g.recv({ type: 'orderbook_delta', sid: 7, seq: i, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: g.at() - 10 } });
  assert.ok(g.feed.quote(T, 'yes').quote);
  g.recv({ type: 'orderbook_delta', sid: 7, seq: 32, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: g.at() - 4000 } });
  assert.equal(g.feed.quote(T, 'yes').reason, 'BOOK_STALE');
});
test('books without any exchange timestamp are refused unless explicitly allowed', () => {
  for (const [opts, ok] of [[{}, false], [{ requireExchangeTime: false }, true]]) {
    const h = harness(opts); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
    h.recv({ type: 'orderbook_snapshot', sid: 7, seq: 1, msg: { market_ticker: T, no_dollars_fp: [['0.86', '20']] } });
    const r = h.feed.quote(T, 'yes'); assert.equal(!!r.quote, ok); if (!ok) assert.equal(r.reason, 'BOOK_NO_EXCHANGE_TIME');
  }
});
test('a delta without a sequence number forces a resync', () => {
  const h = ready();
  h.recv({ type: 'orderbook_delta', sid: 7, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED'); assert.equal(h.feed.status().gaps, 1);
});
test('watchdog: a never-opening or silent socket is dropped and redialed; an acked book with no snapshot resubscribes', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 600000).toISOString());
  h.adv(10001); h.feed.tick(); assert.equal(h.feed.status().watchdogDrops, 1);
  h.adv(1000); h.feed.tick(); assert.equal(h.socks.length, 2);
  h.open(); h.recv({ type: 'subscribed', id: h.sock().sent[0].id, msg: { sid: 4 } });
  h.adv(10001); h.feed.tick(); assert.equal(h.feed.status().resubscribes, 1); assert.equal(h.sock().sent.at(-1).cmd, 'subscribe');
  h.recv({ type: 'orderbook_snapshot', sid: 5, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.5', '1']] } });
  h.adv(10001); h.feed.tick();
  assert.equal(h.sock().sent.at(-1).cmd, 'update_subscription');      // idle probe first
  h.adv(15000); h.feed.tick(); assert.equal(h.feed.status().watchdogDrops, 2); assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_FEED_DISCONNECTED');
});

test('after a resync, late messages from the old subscription are ignored, never adopted; the new snapshot syncs', () => {
  const h = ready();                                     // synced on sid 7
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 9, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: h.at() } });
  assert.equal(h.feed.status().gaps, 1);                 // gap -> unsubscribe 7, subscribe again
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 10, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: h.at() } });
  assert.equal(h.feed.status().staleSidMessages, 1);
  h.recv({ type: 'orderbook_snapshot', sid: 8, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.86', '20']] } });
  const q = h.feed.quote(T, 'yes'); assert.ok(q.quote, q.reason); assert.equal(q.quote.bestAsk, 0.14);
  h.adv(800); h.feed.tick();
  const p = h.sock().sent.at(-1); assert.equal(p.cmd, 'update_subscription'); assert.deepEqual(p.params.sids, [8]);
});
test('a refused probe keeps an intact book (no unsubscribe/resubscribe churn) and records the error', () => {
  const h = ready(); h.adv(800); h.feed.tick();
  const p = h.sock().sent.at(-1); assert.equal(p.cmd, 'update_subscription'); assert.deepEqual(p.params, { sids: [7], market_tickers: [T], action: 'get_snapshot' });
  const before = h.sock().sent.length;
  h.recv({ type: 'error', id: p.id, sid: 7, msg: { code: 7, msg: 'Unknown subscription ID' } });
  const st = h.feed.status();
  assert.equal(st.probeErrors, 1); assert.equal(st.gaps, 0); assert.deepEqual(st.errorsByCode, { 7: 1 }); assert.match(st.lastProbeError, /Unknown subscription ID/);
  assert.equal(h.sock().sent.length, before, 'nothing sent in response');
  assert.equal(h.feed.status().books[T].synced, true);
  // The book is old (800 ms + no confirmation), so it is stale, but a delta re-confirms it without any resync.
  h.adv(300); assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_STALE');
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 2, msg: { market_ticker: T, price_dollars: '0.8800', delta_fp: '-146.00', side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.14);
});
function failProbes(h, n) {
  for (let i = 0; i < n; i++) {
    h.adv(1000); h.feed.tick();
    const p = [...h.sock().sent].reverse().find(x => x.cmd === 'update_subscription');
    h.recv({ type: 'error', id: p.id, msg: { code: 7, msg: 'Unknown subscription ID' } });
  }
}
test('after repeated probe failures the feed refreshes quiet books make-before-break; the book stays quotable', () => {
  const h = ready({ probeFailLimit: 3 });
  failProbes(h, 3);
  assert.equal(h.feed.status().probeMode, 'refresh');
  h.adv(1000); h.feed.tick();
  const r = h.sock().sent.at(-1);
  assert.equal(r.cmd, 'subscribe'); assert.deepEqual(r.params.market_tickers, [T]);
  h.recv({ type: 'subscribed', id: r.id, msg: { channel: 'orderbook_delta', sid: 9 } });
  // Until the new snapshot arrives the old subscription keeps the book current.
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 2, msg: { market_ticker: T, price_dollars: '0.8800', delta_fp: '-146.00', side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.14);
  h.adv(40);
  h.recv({ type: 'orderbook_snapshot', sid: 9, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.8000', '10.00']] } });
  const q = h.feed.quote(T, 'yes').quote; assert.equal(q.bestAsk, 0.2);
  const st = h.feed.status(); assert.equal(st.refreshes, 1); assert.equal(st.gaps, 0); assert.equal(st.probeRttMs.p50, 40);
  assert.deepEqual(h.sock().sent.at(-1), { id: h.sock().sent.at(-1).id, cmd: 'unsubscribe', params: { sids: [7] } });
  // Old-subscription messages are now ignored; the new one continues from its own sequence.
  h.recv({ type: 'orderbook_delta', sid: 7, seq: 3, msg: { market_ticker: T, price_dollars: '0.8000', delta_fp: '-10.00', side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.status().staleSidMessages, 1); assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.2);
  h.recv({ type: 'orderbook_delta', sid: 9, seq: 2, msg: { market_ticker: T, price_dollars: '0.8500', delta_fp: '5.00', side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.15);
  h.adv(800); h.feed.tick(); assert.equal(h.sock().sent.at(-1).cmd, 'subscribe', 'refreshes keep going on the new sid');
});
test('a refresh whose snapshot arrives before its acknowledgement still swaps; a silent refresh times out and is cancelled', () => {
  const h = ready({ probeFailLimit: 1, refreshTimeoutMs: 3000 });
  failProbes(h, 1);
  h.adv(1000); h.feed.tick(); let r = h.sock().sent.at(-1); assert.equal(r.cmd, 'subscribe');
  h.recv({ type: 'orderbook_snapshot', sid: 11, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.7000', '3.00']] } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.3); assert.equal(h.feed.status().refreshes, 1);
  h.recv({ type: 'subscribed', id: r.id, msg: { channel: 'orderbook_delta', sid: 11 } });   // late ack: harmless
  h.adv(1000); h.feed.tick(); r = h.sock().sent.at(-1); assert.equal(r.cmd, 'subscribe');
  h.recv({ type: 'subscribed', id: r.id, msg: { channel: 'orderbook_delta', sid: 12 } });
  h.adv(3100); h.feed.tick();
  assert.equal(h.feed.status().refreshTimeouts, 1);
  assert.ok(h.sock().sent.some(x => x.cmd === 'unsubscribe' && x.params.sids[0] === 12), 'the unanswered second subscription is cancelled');
  assert.equal(h.feed.status().books[T].synced, true);
});
test('in refresh mode one probe is retried every probeRetryMs; a successful probe switches back to probes', () => {
  const h = ready({ probeFailLimit: 2, probeRetryMs: 6000 });
  failProbes(h, 2); assert.equal(h.feed.status().probeMode, 'refresh');
  let probes = h.feed.status().probes;
  for (let i = 0; i < 4; i++) { h.adv(1000); h.feed.tick(); const r = h.sock().sent.at(-1); if (r.cmd === 'subscribe') h.recv({ type: 'orderbook_snapshot', sid: 20 + i, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.8', '1']] } }); }
  assert.equal(h.feed.status().probes, probes, 'no probes inside the retry interval');
  h.adv(2100); h.feed.tick();
  const p = h.sock().sent.at(-1); assert.equal(p.cmd, 'update_subscription');
  h.adv(30); h.recv({ type: 'orderbook_snapshot', sid: p.params.sids[0], seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.8', '1']] } });
  const st = h.feed.status(); assert.equal(st.probeMode, 'get_snapshot'); assert.equal(st.probeOk, 1); assert.equal(st.probeFailStreak, 0);
});
test('once any probe has succeeded, later probe failures do not switch to refresh mode', () => {
  const h = ready({ probeFailLimit: 2 });
  h.adv(800); h.feed.tick(); const p = h.sock().sent.at(-1);
  h.recv({ type: 'orderbook_snapshot', sid: 7, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.8', '1']] } });
  failProbes(h, 5); assert.equal(h.feed.status().probeMode, 'get_snapshot'); assert.equal(p.cmd, 'update_subscription');
});

test('defaults keep six hot markets under the 1 s rule; the control trace records commands and replies', () => {
  const h = ready(); const lim = h.feed.status().limits;
  assert.ok(6 * 1000 / lim.keepaliveMs <= lim.maxProbesPerSecond, 'probe budget covers 6 markets');
  assert.ok(lim.refreshTimeoutMs <= 1500);
  h.adv(800); h.feed.tick(); const p = h.sock().sent.at(-1);
  h.recv({ type: 'error', id: p.id, msg: { code: 7, msg: 'Unknown subscription ID' } });
  const tr = h.feed.status().trace;
  assert.deepEqual(tr.at(-2).params.sids, [7]); assert.equal(tr.at(-2).out, 'update_subscription');
  assert.deepEqual({ in: tr.at(-1).in, id: tr.at(-1).id, code: tr.at(-1).code }, { in: 'error', id: p.id, code: 7 });
});
