'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createBookFeed, PROD_URL, DEMO_URL, asksFrom } = require('./kalshi-ws');

const T = 'KXBTC15M-26DEC281600-00', E = 'KXETH15M-26DEC281600-00';
function harness(opts = {}) {
  let clock = 1_800_000_000_000; const socks = [];
  class FakeWS { constructor(url, init) { this.url = url; this.init = init; this.sent = []; socks.push(this); } send(x) { this.sent.push(JSON.parse(x)); } close() { this.onclose?.(); } }
  const feed = createBookFeed({ signer: { websocket: () => ({ 'KALSHI-ACCESS-KEY': 'k' }) }, WebSocketImpl: FakeWS, now: () => clock,
    setTimer: () => 1, clearTimer: () => {}, ...opts });
  const sock = () => socks.at(-1);
  const open = () => { sock().onopen(); };
  const recv = m => sock().onmessage({ data: JSON.stringify(m) });
  const last = cmd => [...sock().sent].reverse().find(x => x.cmd === cmd);
  let seq = 0;
  const nextSeq = () => ++seq, setSeq = v => { seq = v; };
  return { feed, socks, sock, open, recv, last, nextSeq, setSeq, at: () => clock, set: v => { clock = v; }, adv: ms => { clock += ms; } };
}
const snap = (h, ticker = T, sid = 7, extra = {}, seq = h.nextSeq()) => h.recv({ type: 'orderbook_snapshot', sid, seq, sending_ts_ms: h.at(),
  msg: { market_ticker: ticker, yes_dollars_fp: [['0.0800', '300.00'], ['0.1000', '50.00']], no_dollars_fp: [['0.8600', '20.00'], ['0.8800', '146.00']], ...extra } });
const delta = (h, fields, { ticker = T, sid = 7, seq = h.nextSeq(), ts = h.at() } = {}) => h.recv({ type: 'orderbook_delta', sid, seq, msg: { market_ticker: ticker, ts_ms: ts, ...fields } });
function ready(opts, tickers = [T]) {
  const h = harness(opts); for (const tk of tickers) h.feed.track(tk, new Date(h.at() + 120000).toISOString()); h.open();
  const sub = h.last('subscribe');
  h.recv({ type: 'subscribed', id: sub.id, msg: { channel: 'orderbook_delta', sid: 7 } });
  for (const tk of tickers) snap(h, tk); return h;
}
const probeFail = (h, code = 7) => { const p = h.last('update_subscription'); h.recv({ type: 'error', id: p.id, msg: { code, msg: 'Unknown subscription ID' } }); return p; };

test('only the two documented Kalshi WebSocket hosts are accepted', () => {
  assert.throws(() => createBookFeed({ url: 'wss://example.com/ws', autoStart: false }));
  assert.ok(createBookFeed({ url: DEMO_URL, autoStart: false })); assert.ok(createBookFeed({ url: PROD_URL, autoStart: false }));
});
test('one subscription per connection: all tracked markets in one subscribe; later markets are added to its sid', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 600000).toISOString()); h.feed.track(E, new Date(h.at() + 600000).toISOString()); h.open();
  assert.equal(h.sock().url, PROD_URL); assert.equal(h.sock().init.headers['KALSHI-ACCESS-KEY'], 'k');
  const subs = h.sock().sent.filter(x => x.cmd === 'subscribe');
  assert.equal(subs.length, 1); assert.deepEqual(subs[0].params, { channels: ['orderbook_delta'], market_tickers: [T, E], use_yes_price: false });
  const X = 'KXXRP15M-26DEC281600-00';
  h.feed.track(X, new Date(h.at() + 600000).toISOString());          // before the ack: waits
  assert.equal(h.sock().sent.length, 1);
  h.recv({ type: 'subscribed', id: subs[0].id, msg: { channel: 'orderbook_delta', sid: 7 } });
  assert.deepEqual(h.sock().sent.at(-1).params, { sids: [7], market_tickers: [X], action: 'add_markets' });
  const S = 'KXSOL15M-26DEC281600-00'; h.feed.track(S, new Date(h.at() + 600000).toISOString());
  assert.deepEqual(h.sock().sent.at(-1).params, { sids: [7], market_tickers: [S], action: 'add_markets' });
  assert.equal(h.sock().sent.filter(x => x.cmd === 'subscribe').length, 1);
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
test('seq runs across all markets of the subscription; interleaved deltas apply without gaps', () => {
  const h = ready({}, [T, E]);
  delta(h, { price_dollars: '0.8800', delta_fp: '-146.00', side: 'no' });
  delta(h, { price_dollars: '0.8600', delta_fp: '-20.00', side: 'no' }, { ticker: E });
  delta(h, { price_dollars: '0.9000', delta_fp: '5.00', side: 'no' });
  assert.deepEqual(h.feed.quote(T, 'yes').quote.asks, [[0.1, 5], [0.14, 20]]);
  assert.deepEqual(h.feed.quote(E, 'yes').quote.asks, [[0.12, 146]]);
  assert.equal(h.feed.status().gaps, 0); assert.equal(h.feed.status().subscription.seq, 5);
});
test('a sequence gap unsyncs every book and asks for each snapshot on the same sid; snapshots re-sync', () => {
  const h = ready({}, [T, E]);
  h.setSeq(8); delta(h, { price_dollars: '0.9000', delta_fp: '5.00', side: 'no' });      // seq 9 after 2: gap
  assert.equal(h.feed.status().gaps, 1);
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED'); assert.equal(h.feed.quote(E, 'yes').reason, 'BOOK_NOT_SYNCED');
  const probes = h.sock().sent.filter(x => x.cmd === 'update_subscription' && x.params.action === 'get_snapshot');
  assert.deepEqual(probes.map(p => [p.params.sids, p.params.market_tickers[0]]), [[[7], T], [[7], E]]);
  assert.equal(h.sock().sent.filter(x => x.cmd === 'subscribe').length, 1, 'no resubscribe');
  snap(h, T); assert.ok(h.feed.quote(T, 'yes').quote); assert.equal(h.feed.quote(E, 'yes').reason, 'BOOK_NOT_SYNCED');
  snap(h, E); assert.ok(h.feed.quote(E, 'yes').quote);
  assert.equal(h.feed.status().probeOk, 2);
});
test('snapshot replies keep deltas checkable whether or not Kalshi gives them a sequence number', () => {
  for (const numbered of [true, false]) {
    const h = ready(); h.adv(800); h.feed.tick();                      // keepalive probe
    if (numbered) snap(h); else snap(h, T, 7, {}, 1);                   // reply: next number, or a stale one
    if (!numbered) h.setSeq(1);
    delta(h, { price_dollars: '0.8800', delta_fp: '-146.00', side: 'no' });
    assert.equal(h.feed.status().gaps, 0, 'numbered=' + numbered); assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.14);
    delta(h, { price_dollars: '0.5000', delta_fp: '1.00', side: 'yes' }, { seq: 50 });
    assert.equal(h.feed.status().gaps, 1, 'a real gap is still caught');
  }
});
test('older cent-format books parse too', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
  h.recv({ type: 'orderbook_snapshot', sid: 3, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, yes: [[8, 300]], no: [[86, 20]] } });
  h.recv({ type: 'orderbook_delta', sid: 3, seq: 2, msg: { market_ticker: T, price: 86, delta: -20, side: 'no', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NO_ASKS');
  assert.deepEqual(h.feed.quote(T, 'no').quote.asks, [[0.92, 300]]);
});
test('a book not confirmed within 1 second is refused as stale; probes on the subscription sid re-confirm quiet books near close', () => {
  const h = ready();
  h.adv(999); assert.ok(h.feed.quote(T, 'yes').quote);
  h.adv(2); assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_STALE');
  h.feed.tick();
  const p = h.sock().sent.at(-1); assert.equal(p.cmd, 'update_subscription'); assert.deepEqual(p.params, { sids: [7], market_tickers: [T], action: 'get_snapshot' });
  h.adv(80); snap(h);
  assert.ok(h.feed.quote(T, 'yes').quote);
  assert.equal(h.feed.status().probeRttMs.p50, 80); assert.equal(h.feed.status().probeOk, 1);
});
test('probes run only for markets in the final window and are rate limited', () => {
  const h = harness({ maxProbesPerSecond: 1 });
  const far = E;
  h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.feed.track(far, new Date(h.at() + 800000).toISOString()); h.open();
  h.recv({ type: 'subscribed', id: h.last('subscribe').id, msg: { sid: 7 } });
  snap(h, T); snap(h, far);
  h.adv(5000); h.feed.tick(); h.feed.tick();
  const ps = h.sock().sent.filter(x => x.cmd === 'update_subscription');
  assert.equal(ps.length, 1); assert.equal(ps[0].params.market_tickers[0], T);
});
test('a feed whose p90 exchange lag exceeds 1 second refuses quotes', () => {
  const h = ready({ minLagSamples: 3 });
  for (let i = 0; i < 4; i++) delta(h, { price_dollars: '0.5000', delta_fp: '1.00', side: 'yes' }, { ts: h.at() - 1500 });
  snap(h);                     // a fresh snapshot does not clear a lagging feed
  const r = h.feed.quote(T, 'yes'); assert.equal(r.reason, 'BOOK_FEED_LAGGING'); assert.equal(h.feed.status().exchangeLagMs.p90, 1500);
});
test('disconnect clears every book; reconnect resubscribes after backoff', () => {
  const h = ready(); h.sock().onclose();
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_FEED_DISCONNECTED');
  h.feed.tick(); assert.equal(h.socks.length, 1);
  h.adv(1000); h.feed.tick(); assert.equal(h.socks.length, 2);
  h.open(); assert.equal(h.sock().sent[0].cmd, 'subscribe'); assert.deepEqual(h.sock().sent[0].params.market_tickers, [T]);
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED'); assert.equal(h.feed.status().subscription.sid, null);
});
test('closed markets are removed from the subscription; the last one cancels it; other sids are ignored', () => {
  const h = ready({}, [T, E]);
  h.recv({ type: 'orderbook_snapshot', sid: 99, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.01', '1']] } });
  assert.equal(h.feed.quote(T, 'yes').quote.bestAsk, 0.12); assert.equal(h.feed.status().staleSidMessages, 1);
  h.feed.untrack(E);
  assert.deepEqual(h.sock().sent.at(-1).params, { sids: [7], market_tickers: [E], action: 'delete_markets' });
  for (let i = 0; i < 26; i++) { h.adv(5000); snap(h); }
  h.feed.tick(); assert.equal(h.feed.status().tracked, 0);
  assert.deepEqual(h.sock().sent.at(-1), { id: h.sock().sent.at(-1).id, cmd: 'unsubscribe', params: { sids: [7] } });
  assert.equal(h.feed.status().subscription.sid, null);
});
test('a book whose exchange time is old is stale even if it just arrived', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
  h.recv({ type: 'orderbook_snapshot', sid: 7, seq: 1, sending_ts_ms: h.at() - 5000, msg: { market_ticker: T, no_dollars_fp: [['0.86', '20']] } });
  const r = h.feed.quote(T, 'yes'); assert.equal(r.reason, 'BOOK_STALE'); assert.equal(r.exchangeAgeMs, 5000);
  const g = ready();
  for (let i = 0; i < 30; i++) delta(g, { price_dollars: '0.5000', delta_fp: '1.00', side: 'yes' }, { ts: g.at() - 10 });
  assert.ok(g.feed.quote(T, 'yes').quote);
  delta(g, { price_dollars: '0.5000', delta_fp: '1.00', side: 'yes' }, { ts: g.at() - 4000 });
  assert.equal(g.feed.quote(T, 'yes').reason, 'BOOK_STALE');
});
test('books without any exchange timestamp are refused unless explicitly allowed', () => {
  for (const [opts, ok] of [[{}, false], [{ requireExchangeTime: false }, true]]) {
    const h = harness(opts); h.feed.track(T, new Date(h.at() + 120000).toISOString()); h.open();
    h.recv({ type: 'orderbook_snapshot', sid: 7, seq: 1, msg: { market_ticker: T, no_dollars_fp: [['0.86', '20']] } });
    const r = h.feed.quote(T, 'yes'); assert.equal(!!r.quote, ok); if (!ok) assert.equal(r.reason, 'BOOK_NO_EXCHANGE_TIME');
  }
});
test('a delta without a sequence number counts as a gap', () => {
  const h = ready();
  h.recv({ type: 'orderbook_delta', sid: 7, msg: { market_ticker: T, price_dollars: '0.5000', delta_fp: '1.00', side: 'yes', ts_ms: h.at() } });
  assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_NOT_SYNCED'); assert.equal(h.feed.status().gaps, 1);
});
test('watchdog: a never-opening or silent socket is redialed; an acked market with no snapshot is re-asked, then resubscribed', () => {
  const h = harness(); h.feed.track(T, new Date(h.at() + 600000).toISOString());
  h.adv(10001); h.feed.tick(); assert.equal(h.feed.status().watchdogDrops, 1);
  h.adv(1000); h.feed.tick(); assert.equal(h.socks.length, 2);
  h.open(); h.recv({ type: 'subscribed', id: h.sock().sent[0].id, msg: { sid: 4 } });
  h.adv(3100); h.feed.tick();
  assert.deepEqual(h.sock().sent.at(-1).params, { sids: [4], market_tickers: [T], action: 'get_snapshot' });
  h.adv(7000); h.feed.tick();
  assert.equal(h.feed.status().resubscribes, 1); assert.equal(h.sock().sent.at(-2).cmd, 'unsubscribe'); assert.equal(h.sock().sent.at(-1).cmd, 'subscribe');
  h.recv({ type: 'subscribed', id: h.sock().sent.at(-1).id, msg: { sid: 5 } });
  h.recv({ type: 'orderbook_snapshot', sid: 5, seq: 1, sending_ts_ms: h.at(), msg: { market_ticker: T, no_dollars_fp: [['0.5', '1']] } });
  h.adv(10001); h.feed.tick();
  assert.equal(h.sock().sent.at(-1).cmd, 'update_subscription');      // idle probe first
  h.adv(15000); h.feed.tick(); assert.equal(h.feed.status().watchdogDrops, 2); assert.equal(h.feed.quote(T, 'yes').reason, 'BOOK_FEED_DISCONNECTED');
});
test('error 7 on a probe after probes have worked rebuilds the subscription; the old sid is retired', () => {
  const h = ready({}, [T, E]);
  h.adv(800); h.feed.tick(); snap(h);                                   // a probe that worked
  h.adv(800); h.feed.tick(); probeFail(h);
  const s = h.last('subscribe'); assert.deepEqual(s.params.market_tickers, [T, E]);
  assert.equal(h.feed.status().resubscribes, 1);
  h.recv({ type: 'subscribed', id: s.id, msg: { sid: 8 } });
  delta(h, { price_dollars: '0.5000', delta_fp: '1.00', side: 'yes' }, { sid: 7 });
  assert.equal(h.feed.status().staleSidMessages, 1);
  h.setSeq(0); snap(h, T, 8); assert.ok(h.feed.quote(T, 'yes').quote);
  h.adv(800); h.feed.tick(); assert.deepEqual(h.last('update_subscription').params.sids, [8]);
});
test('probes that have never worked are switched off without churning the subscription, and retried once a minute', () => {
  const h = ready({ probeRetryMs: 6000 });
  for (let i = 0; i < 3; i++) { h.adv(800); h.feed.tick(); probeFail(h); }
  const st = h.feed.status(); assert.equal(st.probeMode, 'off'); assert.match(st.lastProbeError, /Unknown subscription ID/);
  assert.equal(st.resubscribes, 0); const subs = h.sock().sent.filter(x => x.cmd === 'subscribe').length;
  const probes = st.probes;
  for (let i = 0; i < 4; i++) { h.adv(800); h.feed.tick(); }
  assert.equal(h.feed.status().probes, probes); assert.equal(h.sock().sent.filter(x => x.cmd === 'subscribe').length, subs);
  h.adv(3000); h.feed.tick(); assert.equal(h.feed.status().probes, probes + 1);
  h.adv(30); snap(h, T, h.feed.status().subscription.sid);
  assert.equal(h.feed.status().probeMode, 'get_snapshot');
});
test('an add_markets refused with error 7 rebuilds the subscription with every market', () => {
  const h = ready();
  h.feed.track(E, new Date(h.at() + 120000).toISOString());
  const a = h.last('update_subscription'); assert.equal(a.params.action, 'add_markets');
  h.recv({ type: 'error', id: a.id, msg: { code: 7, msg: 'Unknown subscription ID' } });
  assert.deepEqual(h.last('subscribe').params.market_tickers, [T, E]);
});
test('defaults keep six hot markets under the 1 s rule; the control trace records commands and replies', () => {
  const h = ready(); const lim = h.feed.status().limits;
  assert.ok(6 * 1000 / lim.keepaliveMs <= lim.maxProbesPerSecond, 'probe budget covers 6 markets');
  h.adv(800); h.feed.tick(); const p = h.sock().sent.at(-1);
  h.recv({ type: 'error', id: p.id, msg: { code: 7, msg: 'Unknown subscription ID' } });
  const tr = h.feed.status().trace;
  assert.ok(tr.some(x => x.in === 'subscribed' && x.sid === 7));
  assert.ok(tr.some(x => x.out === 'update_subscription' && x.id === p.id && x.params.sids[0] === 7));
  assert.ok(tr.some(x => x.in === 'error' && x.id === p.id && x.code === 7));
});
