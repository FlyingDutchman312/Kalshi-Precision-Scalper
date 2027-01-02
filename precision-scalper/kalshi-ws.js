'use strict';
// v1.9.8 real-time Kalshi order books over the authenticated WebSocket (market data only; no order commands).
//
// Why: the REST market list used before was polled through one shared queue (2-8 s per refresh) and quotes up to
// 12 s old were accepted, so paper entries were priced off stale asks. This keeps a local copy of each tracked
// market's book from orderbook_snapshot + orderbook_delta messages and reports how old it is.
//
// Freshness, measured three ways (all exposed in status()):
//   exchangeLagMs  = local receive time - exchange ts_ms (or sending_ts_ms). Depends on both clocks agreeing.
//   probeRttMs     = round trip of a get_snapshot probe. Clock-independent; one-way delay is about half of it.
//   ageMs          = how old the book's state is: the larger of (now - exchange time of the last message that confirmed
//                    it) and (now - when that message arrived). A message that arrives late therefore counts as old.
// quote() refuses to price a book that is unsynced, whose ageMs is above maxAgeMs, that has no exchange timestamp
// (unless requireExchangeTime is false), or on a feed whose recent p90 lag is above maxLagMs. Quiet books in the
// final minutes are re-confirmed with get_snapshot probes; a silent or never-opening socket is dropped and redialed.

//
// Book semantics (Kalshi reports bids only): buying YES lifts YES asks = 1 - NO bids, and the reverse.
// use_yes_price:false pins the documented "no-side in no-leg pricing" format.

const PROD_URL = 'wss://external-api-ws.kalshi.com/trade-api/ws/v2';
const DEMO_URL = 'wss://external-api-ws.demo.kalshi.co/trade-api/ws/v2';
const TICKER_OK = t => typeof t === 'string' && /^KX(?:BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$/.test(t);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const r4 = v => Math.round(v * 10000) / 10000;

function percentile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}
function createStats(windowMs, max = 5000) {
  const xs = [];
  return {
    add(at, v) { if (!Number.isFinite(v)) return; xs.push([at, v]); if (xs.length > max) xs.shift(); },
    summary(now) {
      while (xs.length && xs[0][0] < now - windowMs) xs.shift();
      const s = xs.map(x => x[1]).sort((a, b) => a - b);
      return { n: s.length, p50: percentile(s, .5), p90: percentile(s, .9), p99: percentile(s, .99), max: s.length ? s[s.length - 1] : null };
    },
  };
}

// Levels from a snapshot side: current fixed-point format, then older dollar and cent formats.
function levelsFrom(msg, side) {
  const fp = msg[side + '_dollars_fp'], dollars = msg[side + '_dollars'], cents = msg[side];
  const raw = Array.isArray(fp) ? fp : Array.isArray(dollars) ? dollars : Array.isArray(cents) ? cents.map(([p, s]) => [num(p) / 100, s]) : [];
  const out = new Map();
  for (const l of raw) {
    const p = r4(num(l[0])), s = num(l[1]);
    if (Number.isFinite(p) && Number.isFinite(s) && p > 0 && p < 1 && s > 0) out.set(p, s);
  }
  return out;
}
function deltaFrom(msg) {
  const side = msg.side;
  const p = r4(msg.price_dollars !== undefined ? num(msg.price_dollars) : num(msg.price) / 100);
  const d = msg.delta_fp !== undefined ? num(msg.delta_fp) : num(msg.delta);
  return (side === 'yes' || side === 'no') && Number.isFinite(p) && p > 0 && p < 1 && Number.isFinite(d) ? { side, p, d } : null;
}
// Asks you can lift when buying `side`, cheapest first: the opposite side's bids at 1 - price.
function asksFrom(book, side) {
  const opp = side === 'yes' ? book.no : book.yes;
  return [...opp].map(([p, s]) => [r4(1 - p), s]).sort((a, b) => a[0] - b[0]);
}
function bestBid(book, side) {
  let best = null;
  for (const p of book[side].keys()) if (best === null || p > best) best = p;
  return best;
}

// v1.9.12: one orderbook_delta subscription per connection, as Kalshi's API is built. v1.9.11's trace showed that a
// second subscribe for a market Kalshi already streams is answered "ok" with an existing sid: the market moves to that
// subscription and the old sid disappears. Every later command naming the old sid (get_snapshot probes, unsubscribes)
// was refused with error 7 "Unknown subscription ID". Now markets are added and removed with update_subscription
// add_markets / delete_markets on the one sid, and get_snapshot names that sid. seq belongs to the subscription and
// runs across all its markets, so a gap means some book missed a message: every book is marked unsynced and
// re-snapshotted.
function createBookFeed({ url = PROD_URL, signer = null, WebSocketImpl = globalThis.WebSocket, now = Date.now,
  setTimer = (f, ms) => setInterval(f, ms), clearTimer = clearInterval, label = 'production',
  maxAgeMs = 1000, maxLagMs = 1000, minLagSamples = 5, keepaliveMs = 700, hotWindowS = 240, requireExchangeTime = true,
  connectTimeoutMs = 10000, idleProbeMs = 10000, deadSocketMs = 25000, subscribeTimeoutMs = 10000,
  unsyncedSnapshotMs = 3000, unsyncedResubscribeMs = 10000, resubscribeMinGapMs = 5000,
  probeFailLimit = 20, probeRetryMs = 60000, maxProbesPerSecond = 15, traceSize = 40,
  statsWindowMs = 60000, reconnectBaseMs = 1000, reconnectMaxMs = 30000, autoStart = true } = {}) {
  if (url !== PROD_URL && url !== DEMO_URL) throw Error('Unknown Kalshi WebSocket host');
  const tracked = new Map();        // ticker -> book state
  const pendingCmd = new Map();     // command id -> {kind, ticker?, at}
  const retired = new Set();        // sids we replaced: their late messages are ignored, never adopted
  const lag = createStats(statsWindowMs), sendLag = createStats(statsWindowMs), rtt = createStats(statsWindowMs);
  const st = { label, url, connected: false, connects: 0, disconnects: 0, messages: 0, snapshots: 0, deltas: 0, gaps: 0,
    probes: 0, probeOk: 0, probeErrors: 0, probeFailStreak: 0, probeMode: 'get_snapshot', lastProbeError: null, errorsByCode: {},
    adds: 0, removes: 0, staleSidMessages: 0, resubscribes: 0, watchdogDrops: 0, errors: 0, lastError: null, lastFrameAt: null,
    authError: signer ? null : 'No Kalshi API key: WebSocket feed needs one' };
  let ws = null, nextId = 1, timer = null, reconnectAt = 0, failures = 0, probeTimes = [], stopped = !autoStart, connectStartedAt = 0;
  let sub = { sid: null, cmdId: null, at: 0, seq: NaN }, lastResubscribeAt = -Infinity, lastProbeTrialAt = 0;
  const trace = [];
  const traceAdd = e => { trace.push({ at: now(), ...e }); if (trace.length > traceSize) trace.shift(); };

  const state = t => tracked.get(t);
  function send(obj) {
    if (obj && obj.cmd) traceAdd({ out: obj.cmd, id: obj.id, params: { sids: obj.params?.sids, market_tickers: obj.params?.market_tickers, action: obj.params?.action } });
    if (ws && st.connected) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) { st.errors++; st.lastError = e.message; } }
    return false;
  }
  function retire(sid) { if (sid == null) return; retired.add(sid); if (retired.size > 500) retired.delete(retired.values().next().value); }
  function markAllUnsynced() { for (const s of tracked.values()) { s.synced = false; s.unsyncedAt = now(); } }

  // (Re)create the one subscription holding every tracked market. The old one, if any, is cancelled first.
  function subscribeAll() {
    if (!st.connected) return;
    if (sub.sid != null) { retire(sub.sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [sub.sid] } }); }
    sub = { sid: null, cmdId: null, at: now(), seq: NaN };
    markAllUnsynced();
    const tickers = [...tracked.keys()];
    for (const s of tracked.values()) s.added = true;
    if (!tickers.length) return;
    const id = nextId++; sub.cmdId = id; pendingCmd.set(id, { kind: 'subscribe', at: now() });
    send({ id, cmd: 'subscribe', params: { channels: ['orderbook_delta'], market_tickers: tickers, use_yes_price: false } });
  }
  function resubscribe() { const t = now(); if (t - lastResubscribeAt < resubscribeMinGapMs) return false; lastResubscribeAt = t; st.resubscribes++; subscribeAll(); return true; }
  function addMarket(ticker) {
    const s = state(ticker); if (!s || !st.connected) return;
    s.synced = false; s.unsyncedAt = now(); s.addAt = now();
    if (sub.sid == null) { if (sub.cmdId == null) subscribeAll(); else s.added = false; return; }   // added after the ack
    s.added = true; st.adds++;
    const id = nextId++; pendingCmd.set(id, { kind: 'add', ticker, at: now() });
    send({ id, cmd: 'update_subscription', params: { sids: [sub.sid], market_tickers: [ticker], action: 'add_markets' } });
  }
  function budget(t) { probeTimes = probeTimes.filter(x => x > t - 1000); return probeTimes.length < maxProbesPerSecond; }
  function probe(ticker, t, force = false) {
    const s = state(ticker); if (!s || sub.sid == null || !st.connected) return false;
    if (!force && !budget(t)) return false;
    const id = nextId++; pendingCmd.set(id, { kind: 'probe', ticker, at: t });
    s.lastProbeAt = t; s.probeId = id; probeTimes.push(t); st.probes++;
    return send({ id, cmd: 'update_subscription', params: { sids: [sub.sid], market_tickers: [ticker], action: 'get_snapshot' } });
  }
  // Probes while they work; if they never have and keep failing, one trial per probeRetryMs.
  function confirm(ticker, t) {
    if (st.probeMode === 'get_snapshot') return probe(ticker, t);
    if (t - lastProbeTrialAt >= probeRetryMs) { lastProbeTrialAt = t; return probe(ticker, t); }
    return false;
  }
  // Some message on the subscription was lost: no book can be trusted until it is re-snapshotted.
  function onGap() {
    st.gaps++; markAllUnsynced();
    if (st.probeMode === 'get_snapshot') { const t = now(); for (const tk of tracked.keys()) probe(tk, t, true); }
    else resubscribe();
  }

  function onMessage(raw) {
    const t = now(); st.messages++; st.lastFrameAt = t;
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { st.errors++; return; }
    if (m.type !== 'orderbook_snapshot' && m.type !== 'orderbook_delta') traceAdd({ in: m.type, id: m.id, sid: m.sid ?? m.msg?.sid, code: m.msg?.code, msg: m.type === 'error' ? m.msg?.msg : undefined, markets: Array.isArray(m.msg?.market_tickers) ? m.msg.market_tickers.length : undefined });
    if (m.type === 'subscribed') {
      const c = pendingCmd.get(m.id); const sid = m.msg?.sid ?? m.sid;
      if (c && c.kind === 'subscribe') pendingCmd.delete(m.id);
      if (c && c.kind === 'subscribe' && m.id === sub.cmdId && Number.isFinite(Number(sid))) {
        sub.sid = sid; sub.cmdId = null;
        for (const [tk, s] of tracked) if (!s.added) addMarket(tk);
      } else if (Number.isFinite(Number(sid)) && sid !== sub.sid) { retire(sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [sid] } }); }
      return;
    }
    if (m.type === 'error') {
      st.errors++; const code = m.msg?.code ?? 'none'; st.errorsByCode[code] = (st.errorsByCode[code] || 0) + 1;
      st.lastError = 'Kalshi WS error ' + (m.msg?.code ?? '') + ' ' + (m.msg?.msg ?? '');
      const c = pendingCmd.get(m.id); if (!c) return; pendingCmd.delete(m.id);
      if (c.kind === 'probe') {
        st.probeErrors++; st.probeFailStreak++; st.lastProbeError = String(JSON.stringify(m)).slice(0, 300);
        // Probes that have never worked are switched off rather than allowed to churn the subscription.
        if (st.probeMode === 'get_snapshot' && st.probeOk === 0 && st.probeFailStreak >= (code === 7 ? 3 : probeFailLimit)) { st.probeMode = 'off'; lastProbeTrialAt = now(); return; }
        // Once probes are known to work, error 7 means Kalshi no longer knows our subscription: rebuild it.
        if (code === 7 && st.probeOk > 0 && st.probeMode === 'get_snapshot') resubscribe();
        return;
      }
      if (c.kind === 'add') { const s = state(c.ticker); if (s) s.added = false; if (code === 7) resubscribe(); return; }
      if (c.kind === 'subscribe' && m.id === sub.cmdId) { sub.cmdId = null; setTimeout(() => { if (sub.sid == null && sub.cmdId == null) subscribeAll(); }, 2000).unref?.(); }
      return;
    }
    if (m.type === 'ok' || m.type === 'unsubscribed') { pendingCmd.delete(m.id); return; }
    if (m.type !== 'orderbook_snapshot' && m.type !== 'orderbook_delta') return;
    if (m.sid != null && retired.has(m.sid)) { st.staleSidMessages++; return; }
    // Ack normally comes first; a snapshot from our pending subscribe may be used to learn its sid.
    if (m.sid != null && sub.sid == null && sub.cmdId != null && m.type === 'orderbook_snapshot') { sub.sid = m.sid; }
    if (m.sid != null && m.sid !== sub.sid) { st.staleSidMessages++; return; }
    // seq runs across the whole subscription. A snapshot is self-contained, so it never causes a gap; it advances the
    // chain only when it is the next number (whether or not Kalshi numbers snapshot replies, deltas stay checkable).
    const seq = num(m.seq);
    if (m.type === 'orderbook_snapshot') { if (Number.isFinite(seq) && (!Number.isFinite(sub.seq) || seq === sub.seq + 1)) sub.seq = seq; }
    else if (!Number.isFinite(sub.seq) && Number.isFinite(seq)) sub.seq = seq;
    else if (!Number.isFinite(seq) || seq !== sub.seq + 1) { if (Number.isFinite(seq)) sub.seq = seq; onGap(); return; }
    else sub.seq = seq;
    const msg = m.msg || {}; const ticker = msg.market_ticker; const s = state(ticker);
    if (!s) return;
    const exch = num(msg.ts_ms ?? m.sending_ts_ms), sent = num(m.sending_ts_ms);
    if (Number.isFinite(exch)) lag.add(t, t - exch);
    if (Number.isFinite(sent)) sendLag.add(t, t - sent);
    if (m.type === 'orderbook_snapshot') {
      s.book = { yes: levelsFrom(msg, 'yes'), no: levelsFrom(msg, 'no') };
      s.synced = true; s.added = true; s.confirmedAt = t; s.exchangeAt = Number.isFinite(exch) ? exch : null; st.snapshots++;
      for (const [id, c] of pendingCmd) if (c.kind === 'probe' && c.ticker === ticker) { rtt.add(t, t - c.at); pendingCmd.delete(id); st.probeOk++; st.probeFailStreak = 0; st.probeMode = 'get_snapshot'; }
      return;
    }
    st.deltas++;
    if (!s.synced) return;
    const d = deltaFrom(msg); if (!d) { onGap(); return; }
    const side = s.book[d.side]; const v = (side.get(d.p) || 0) + d.d;
    if (v > 1e-9) side.set(d.p, r4(v)); else side.delete(d.p);
    s.confirmedAt = t; s.exchangeAt = Number.isFinite(exch) ? exch : null;
  }

  function connect() {
    if (stopped || ws || !signer || typeof WebSocketImpl !== 'function') return;
    let headers; try { headers = signer.websocket(); } catch { st.authError = 'Kalshi WebSocket signing failed'; return; }
    const sock = new WebSocketImpl(url, { headers }); ws = sock; connectStartedAt = now();
    sock.onopen = () => { if (ws !== sock) return; st.connected = true; st.connects++; failures = 0; subscribeAll(); };
    sock.onmessage = e => { if (ws === sock) onMessage(e.data); };
    sock.onerror = e => { st.errors++; st.lastError = (e && e.message) || 'WebSocket error'; };
    sock.onclose = () => drop(sock);
  }
  // Forget the socket, the subscription and every book on it, then schedule a redial with backoff.
  function drop(sock) {
    if (ws !== sock) return; ws = null; if (st.connected) st.disconnects++; st.connected = false;
    pendingCmd.clear(); sub = { sid: null, cmdId: null, at: 0, seq: NaN };
    for (const s of tracked.values()) { s.synced = false; s.added = false; }
    failures++; reconnectAt = now() + Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(failures - 1, 6));
    try { sock.onopen = sock.onmessage = sock.onclose = null; sock.close(); } catch {}
  }

  function tick() {
    const t = now();
    // Watchdog: a socket that never opens, or goes silent, is dropped so it can redial.
    if (ws && !st.connected && t - connectStartedAt > connectTimeoutMs) { st.watchdogDrops++; drop(ws); }
    if (ws && st.connected) {
      const silent = t - (st.lastFrameAt ?? connectStartedAt);
      if (silent > deadSocketMs) { st.watchdogDrops++; drop(ws); }
      else if (silent > idleProbeMs) { const any = [...tracked].find(([, s]) => s.synced && t - (s.lastProbeAt ?? 0) >= idleProbeMs); if (any) confirm(any[0], t); }
    }
    if (!ws && t >= reconnectAt) connect();
    for (const [ticker, s] of tracked) if (Number.isFinite(s.closeMs) && s.closeMs < t - 5000) untrack(ticker);
    if (!st.connected) return;
    if (sub.sid == null && sub.cmdId == null && tracked.size) subscribeAll();
    else if (sub.cmdId != null && t - sub.at > subscribeTimeoutMs) resubscribe();
    for (const [ticker, s] of tracked) {
      if (!s.added && sub.sid != null) { if (t - (s.addAt ?? 0) >= 2000) addMarket(ticker); continue; }
      if (!s.synced) {
        // Not synced for a while: ask for its snapshot; still nothing, rebuild the subscription.
        const since = t - (s.unsyncedAt ?? t);
        if (since > unsyncedResubscribeMs) { if (resubscribe()) break; }
        else if (since > unsyncedSnapshotMs && sub.sid != null && t - (s.lastProbeAt ?? 0) >= unsyncedSnapshotMs) confirm(ticker, t);
        continue;
      }
      const hot = Number.isFinite(s.closeMs) && (s.closeMs - t <= hotWindowS * 1000 || t < verifyUntil) && s.closeMs > t;
      if (hot && t - (s.confirmedAt ?? 0) >= keepaliveMs && t - (s.lastProbeAt ?? 0) >= keepaliveMs) confirm(ticker, t);
    }
    for (const [id, c] of pendingCmd) if (t - c.at > 15000) pendingCmd.delete(id);
  }

  function track(ticker, closeIso) {
    if (!TICKER_OK(ticker)) return false;
    const closeMs = Date.parse(closeIso);
    if (tracked.has(ticker)) { if (Number.isFinite(closeMs)) tracked.get(ticker).closeMs = closeMs; return true; }
    if (tracked.size >= 24) return false;
    tracked.set(ticker, { book: { yes: new Map(), no: new Map() }, synced: false, added: false, closeMs, confirmedAt: null, unsyncedAt: now() });
    addMarket(ticker); return true;
  }
  function untrack(ticker) {
    const s = state(ticker); if (!s) return;
    tracked.delete(ticker);
    if (sub.sid == null || !st.connected) return;
    if (!tracked.size) {   // an empty subscription would be dropped by Kalshi anyway: cancel it outright
      retire(sub.sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [sub.sid] } }); sub = { sid: null, cmdId: null, at: now(), seq: NaN }; return;
    }
    st.removes++;
    send({ id: nextId++, cmd: 'update_subscription', params: { sids: [sub.sid], market_tickers: [ticker], action: 'delete_markets' } });
  }

  // Price check for buying `side` now. Returns {quote} or {reason}; never a stale book.
  function quote(ticker, side, t = now()) {
    const s = state(ticker);
    if (!s) return { reason: 'BOOK_NOT_TRACKED' };
    if (!st.connected) return { reason: 'BOOK_FEED_DISCONNECTED' };
    if (!s.synced) return { reason: 'BOOK_NOT_SYNCED' };
    const receiveAge = t - (s.confirmedAt ?? -Infinity);
    const exchangeAge = Number.isFinite(s.exchangeAt) ? Math.max(0, t - s.exchangeAt) : null;
    if (exchangeAge == null && requireExchangeTime) return { reason: 'BOOK_NO_EXCHANGE_TIME' };
    const ageMs = Math.max(receiveAge, exchangeAge ?? -Infinity);
    if (!(ageMs <= maxAgeMs)) return { reason: 'BOOK_STALE', ageMs, exchangeAgeMs: exchangeAge };
    const l = lag.summary(t);
    if (l.n >= minLagSamples && l.p90 > maxLagMs) return { reason: 'BOOK_FEED_LAGGING', lagP90Ms: l.p90 };
    const asks = asksFrom(s.book, side);
    if (!asks.length) return { reason: 'BOOK_NO_ASKS' };
    return { quote: { ticker, side, asks, bestAsk: asks[0][0], bestBid: bestBid(s.book, side), ageMs, lagP90Ms: l.p90,
      exchangeAgeMs: exchangeAge, receiveAgeMs: receiveAge, source: label } };
  }

  function status() {
    const t = now();
    return { ...st, subscription: { sid: sub.sid, pending: sub.cmdId != null, seq: Number.isFinite(sub.seq) ? sub.seq : null },
      tracked: tracked.size, synced: [...tracked.values()].filter(s => s.synced).length,
      exchangeLagMs: lag.summary(t), sendLagMs: sendLag.summary(t), probeRttMs: rtt.summary(t),
      books: Object.fromEntries([...tracked].map(([k, s]) => [k, { synced: s.synced, receiveAgeMs: s.confirmedAt == null ? null : t - s.confirmedAt, exchangeAgeMs: Number.isFinite(s.exchangeAt) ? t - s.exchangeAt : null }])),
      trace: trace.slice(),
      limits: { maxAgeMs, maxLagMs, keepaliveMs, hotWindowS, requireExchangeTime, deadSocketMs, probeFailLimit, probeRetryMs, maxProbesPerSecond } };
  }
  let verifyUntil = 0;
  function prioritizeUntil(expiry) {
    if (Number.isSafeInteger(expiry) && expiry > now() && expiry <= now()+900000) verifyUntil = expiry;
  }
  function start() { stopped = false; if (!timer) timer = setTimer(tick, 250); connect(); }
  function stop() { stopped = true; if (timer) clearTimer(timer); timer = null; if (ws) { const w = ws; ws = null; st.connected = false; try { w.close(); } catch {} } }
  if (autoStart && signer) start();
  return { track, untrack, quote, status, start, stop, tick, prioritizeUntil, _onMessage: onMessage };
}

module.exports = { PROD_URL, DEMO_URL, createBookFeed, asksFrom, levelsFrom, deltaFrom, createStats, percentile };
