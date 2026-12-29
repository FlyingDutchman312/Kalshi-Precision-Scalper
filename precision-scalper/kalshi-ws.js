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
// v1.9.10: a failed probe no longer tears down a book whose delta chain is intact (that churn left books unsynced for
// seconds at a time). If probes keep failing (probeFailLimit in a row, no success), the feed switches to
// "make-before-break" refreshes: it opens a second subscription for the market, and when that subscription's snapshot
// arrives it becomes the book and the old subscription is cancelled. The book stays quotable throughout. One
// get_snapshot probe is retried every probeRetryMs so the feed returns to probes if they start working.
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

function createBookFeed({ url = PROD_URL, signer = null, WebSocketImpl = globalThis.WebSocket, now = Date.now,
  setTimer = (f, ms) => setInterval(f, ms), clearTimer = clearInterval, label = 'production',
  maxAgeMs = 1000, maxLagMs = 1000, minLagSamples = 5, keepaliveMs = 700, hotWindowS = 240, requireExchangeTime = true,
  connectTimeoutMs = 10000, idleProbeMs = 10000, deadSocketMs = 25000, unsyncedResubscribeMs = 10000,
  probeFailLimit = 20, probeRetryMs = 60000, refreshTimeoutMs = 1200, traceSize = 40,
  maxProbesPerSecond = 15, statsWindowMs = 60000, reconnectBaseMs = 1000, reconnectMaxMs = 30000, autoStart = true } = {}) {
  if (url !== PROD_URL && url !== DEMO_URL) throw Error('Unknown Kalshi WebSocket host');
  const tracked = new Map();        // ticker -> state
  const bySid = new Map();          // sid -> ticker
  const pendingCmd = new Map();     // command id -> {ticker, kind, at}
  const retired = new Set();        // sids we unsubscribed: their late messages are ignored, never adopted
  const lag = createStats(statsWindowMs), sendLag = createStats(statsWindowMs), rtt = createStats(statsWindowMs);
  const st = { label, url, connected: false, connects: 0, disconnects: 0, messages: 0, snapshots: 0, deltas: 0, gaps: 0,
    probes: 0, probeErrors: 0, probeOk: 0, probeFailStreak: 0, probeMode: 'get_snapshot', lastProbeError: null, errorsByCode: {},
    refreshes: 0, refreshTimeouts: 0, staleSidMessages: 0, resubscribes: 0, watchdogDrops: 0, errors: 0, lastError: null, lastFrameAt: null, authError: signer ? null : 'No Kalshi API key: WebSocket feed needs one' };
  let ws = null, nextId = 1, timer = null, reconnectAt = 0, failures = 0, probeTimes = [], stopped = !autoStart, connectStartedAt = 0, lastProbeTrialAt = 0;

  const state = t => tracked.get(t);
  // v1.9.11: the last few control commands and Kalshi's replies, so refused commands can be diagnosed from /api/health.
  const trace = [];
  const traceAdd = e => { trace.push({ at: now(), ...e }); if (trace.length > traceSize) trace.shift(); };
  function send(obj) { if (obj && obj.cmd) traceAdd({ out: obj.cmd, id: obj.id, params: { ...obj.params, channels: undefined, use_yes_price: undefined } }); if (ws && st.connected) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) { st.errors++; st.lastError = e.message; } } return false; }
  function subscribe(ticker) {
    const s = state(ticker); if (!s || !st.connected) return;
    const id = nextId++; pendingCmd.set(id, { ticker, kind: 'subscribe', at: now() });
    s.synced = false; s.sid = null; s.subscribing = id; s.subscribedAt = now();
    send({ id, cmd: 'subscribe', params: { channels: ['orderbook_delta'], market_tickers: [ticker], use_yes_price: false } });
  }
  // Cancel a pending make-before-break refresh (and its second subscription, if Kalshi already acknowledged it).
  function dropRefresh(s) {
    if (s.nextSid != null) { retire(s.nextSid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [s.nextSid] } }); }
    s.refreshId = null; s.nextSid = null; s.refreshAt = null;
  }
  function retire(sid) { retired.add(sid); if (retired.size > 500) retired.delete(retired.values().next().value); }
  function unsubscribe(s) { dropRefresh(s); if (s.sid != null) { bySid.delete(s.sid); retire(s.sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [s.sid] } }); } s.sid = null; }
  function resync(ticker) { const s = state(ticker); if (!s) return; st.gaps++; unsubscribe(s); s.synced = false; subscribe(ticker); }
  function budget(t) { probeTimes = probeTimes.filter(x => x > t - 1000); return probeTimes.length < maxProbesPerSecond; }
  // Make-before-break: a second subscription whose first snapshot replaces the book; the old one is then cancelled.
  function refresh(ticker, t) {
    const s = state(ticker); if (!s || s.sid == null || s.refreshId != null || !budget(t)) return false;
    const id = nextId++; pendingCmd.set(id, { ticker, kind: 'refresh', at: t });
    s.refreshId = id; s.refreshAt = t; s.nextSid = null; s.lastProbeAt = t; probeTimes.push(t);
    return send({ id, cmd: 'subscribe', params: { channels: ['orderbook_delta'], market_tickers: [ticker], use_yes_price: false } });
  }
  // Keep a quiet book confirmed: get_snapshot while it works, otherwise refresh (with an occasional probe trial).
  function confirm(ticker, t) {
    if (st.probeMode === 'get_snapshot') return probe(ticker, t);
    if (t - lastProbeTrialAt >= probeRetryMs) { lastProbeTrialAt = t; if (probe(ticker, t)) return true; }
    return refresh(ticker, t);
  }
  function probe(ticker, t) {
    const s = state(ticker); if (!s || s.sid == null) return false;
    if (!budget(t)) return false;
    const id = nextId++; pendingCmd.set(id, { ticker, kind: 'probe', at: t });
    s.lastProbeAt = t; s.probeId = id; probeTimes.push(t); st.probes++;
    return send({ id, cmd: 'update_subscription', params: { sids: [s.sid], market_tickers: [ticker], action: 'get_snapshot' } });
  }

  function onMessage(raw) {
    const t = now(); st.messages++; st.lastFrameAt = t;
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { st.errors++; return; }
    if (m.type !== 'orderbook_snapshot' && m.type !== 'orderbook_delta') traceAdd({ in: m.type, id: m.id, sid: m.sid ?? m.msg?.sid, code: m.msg?.code, msg: m.type === 'error' ? m.msg?.msg : undefined });
    if (m.type === 'subscribed') {
      const c = pendingCmd.get(m.id); const sid = m.msg?.sid ?? m.sid;
      if (c && c.kind === 'refresh' && Number.isFinite(Number(sid))) { pendingCmd.delete(m.id); const s = state(c.ticker); if (s && s.refreshId === m.id && s.synced) { s.nextSid = sid; } else { retire(sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [sid] } }); if (s && s.refreshId === m.id) { s.refreshId = null; s.refreshAt = null; } } return; }
      if (c && c.kind === 'subscribe' && Number.isFinite(Number(sid))) { pendingCmd.delete(m.id); const s = state(c.ticker); if (s && s.subscribing === m.id) { s.sid = sid; bySid.set(sid, c.ticker); } else { retire(sid); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [sid] } }); } }
      return;
    }
    if (m.type === 'error') {
      st.errors++; const code = m.msg?.code ?? 'none'; st.errorsByCode[code] = (st.errorsByCode[code] || 0) + 1;
      st.lastError = 'Kalshi WS error ' + (m.msg?.code ?? '') + ' ' + (m.msg?.msg ?? '');
      const c = pendingCmd.get(m.id);
      if (c && c.kind === 'probe') {
        // A refused probe says nothing about the book: its delta chain is still intact, so keep it. Only its age decides.
        pendingCmd.delete(m.id); st.probeErrors++; st.probeFailStreak++;
        st.lastProbeError = String(JSON.stringify(m)).slice(0, 300);
        if (st.probeMode === 'get_snapshot' && st.probeOk === 0 && st.probeFailStreak >= probeFailLimit) { st.probeMode = 'refresh'; lastProbeTrialAt = now(); }
        return;
      }
      if (c && c.kind === 'refresh') { pendingCmd.delete(m.id); const s = state(c.ticker); if (s && s.refreshId === m.id) { s.refreshId = null; s.refreshAt = null; } return; }
      if (c) { pendingCmd.delete(m.id); if (c.kind === 'subscribe') setTimeout(() => { if (state(c.ticker) && !state(c.ticker).synced) subscribe(c.ticker); }, 2000).unref?.(); }
      return;
    }
    if (m.type !== 'orderbook_snapshot' && m.type !== 'orderbook_delta') return;
    const msg = m.msg || {}; const ticker = msg.market_ticker; const s = state(ticker);
    if (!s) return;
    if (m.sid != null && retired.has(m.sid)) { st.staleSidMessages++; return; }   // late message from an old subscription
    if (s.refreshId != null && m.sid != null && m.sid !== s.sid) {
      if (s.nextSid == null && m.type === 'orderbook_snapshot') s.nextSid = m.sid;   // snapshot before its acknowledgement
      if (m.sid !== s.nextSid) return;
      if (m.type !== 'orderbook_snapshot') return;                               // nothing before the snapshot counts
      // Swap: the new subscription's snapshot becomes the book; the old subscription is cancelled.
      const old = s.sid; s.sid = m.sid; bySid.set(m.sid, ticker); if (old != null) { bySid.delete(old); retire(old); send({ id: nextId++, cmd: 'unsubscribe', params: { sids: [old] } }); }
      rtt.add(t, t - s.refreshAt); st.refreshes++; s.refreshId = null; s.nextSid = null; s.refreshAt = null;
    }
    if (m.type === 'orderbook_snapshot' && m.sid != null && s.sid == null && s.subscribing != null) { s.sid = m.sid; bySid.set(m.sid, ticker); }
    if (m.sid != null && s.sid != null && m.sid !== s.sid) return;   // stale subscription
    const exch = num(msg.ts_ms ?? m.sending_ts_ms), sent = num(m.sending_ts_ms);
    if (Number.isFinite(exch)) lag.add(t, t - exch);
    if (Number.isFinite(sent)) sendLag.add(t, t - sent);
    if (m.type === 'orderbook_snapshot') {
      s.book = { yes: levelsFrom(msg, 'yes'), no: levelsFrom(msg, 'no') };
      s.synced = true; s.seq = num(m.seq); s.lastEventAt = t; s.confirmedAt = t; s.exchangeAt = Number.isFinite(exch) ? exch : null; st.snapshots++;
      for (const [id, c] of pendingCmd) if (c.kind === 'probe' && c.ticker === ticker) { rtt.add(t, t - c.at); pendingCmd.delete(id); st.probeOk++; st.probeFailStreak = 0; st.probeMode = 'get_snapshot'; }
      return;
    }
    st.deltas++;
    if (!s.synced) return;
    const seq = num(m.seq);
    // A delta without a usable sequence number cannot be proven gap-free: resync.
    if (!Number.isFinite(seq) || !Number.isFinite(s.seq) || seq !== s.seq + 1) { resync(ticker); return; }
    s.seq = seq;
    const d = deltaFrom(msg); if (!d) { resync(ticker); return; }
    const side = s.book[d.side]; const v = (side.get(d.p) || 0) + d.d;
    if (v > 1e-9) side.set(d.p, r4(v)); else side.delete(d.p);
    s.lastEventAt = t; s.confirmedAt = t; s.exchangeAt = Number.isFinite(exch) ? exch : null;
  }

  function connect() {
    if (stopped || ws || !signer || typeof WebSocketImpl !== 'function') return;
    let headers; try { headers = signer.websocket(); } catch { st.authError = 'Kalshi WebSocket signing failed'; return; }
    const sock = new WebSocketImpl(url, { headers }); ws = sock; connectStartedAt = now();
    sock.onopen = () => { if (ws !== sock) return; st.connected = true; st.connects++; failures = 0; for (const tk of tracked.keys()) subscribe(tk); };
    sock.onmessage = e => { if (ws === sock) onMessage(e.data); };
    sock.onerror = e => { st.errors++; st.lastError = (e && e.message) || 'WebSocket error'; };
    sock.onclose = () => drop(sock);
  }
  // Forget the socket and every book on it, then schedule a redial with backoff.
  function drop(sock) {
    if (ws !== sock) return; ws = null; if (st.connected) st.disconnects++; st.connected = false;
    bySid.clear(); pendingCmd.clear();
    for (const s of tracked.values()) { s.synced = false; s.sid = null; s.subscribing = null; s.refreshId = null; s.nextSid = null; s.refreshAt = null; }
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
      else if (silent > idleProbeMs) { const any = [...tracked].find(([, s]) => s.synced && s.sid != null && t - (s.lastProbeAt ?? 0) >= idleProbeMs); if (any) confirm(any[0], t); }
    }
    if (!ws && t >= reconnectAt) connect();
    for (const [ticker, s] of tracked) {
      if (Number.isFinite(s.closeMs) && s.closeMs < t - 5000) { untrack(ticker); continue; }
      if (!st.connected) continue;
      // Never acknowledged, or acknowledged but no snapshot: subscribe again.
      if (!s.synced && t - (s.subscribedAt ?? t) > unsyncedResubscribeMs) { st.resubscribes++; unsubscribe(s); subscribe(ticker); }
      const hot = Number.isFinite(s.closeMs) && s.closeMs - t <= hotWindowS * 1000 && s.closeMs > t;
      if (s.refreshId != null && t - s.refreshAt > refreshTimeoutMs) { st.refreshTimeouts++; dropRefresh(s); }
      if (hot && s.synced && t - (s.confirmedAt ?? 0) >= keepaliveMs && t - (s.lastProbeAt ?? 0) >= keepaliveMs) confirm(ticker, t);
    }
    for (const [id, c] of pendingCmd) if (t - c.at > 15000) pendingCmd.delete(id);
  }

  function track(ticker, closeIso) {
    if (!TICKER_OK(ticker)) return false;
    const closeMs = Date.parse(closeIso);
    if (tracked.has(ticker)) { if (Number.isFinite(closeMs)) tracked.get(ticker).closeMs = closeMs; return true; }
    if (tracked.size >= 24) return false;
    tracked.set(ticker, { book: { yes: new Map(), no: new Map() }, synced: false, sid: null, seq: NaN, closeMs, lastEventAt: null, confirmedAt: null });
    subscribe(ticker); return true;
  }
  function untrack(ticker) { const s = state(ticker); if (!s) return; unsubscribe(s); tracked.delete(ticker); }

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
    return { ...st, tracked: tracked.size, synced: [...tracked.values()].filter(s => s.synced).length,
      exchangeLagMs: lag.summary(t), sendLagMs: sendLag.summary(t), probeRttMs: rtt.summary(t),
      books: Object.fromEntries([...tracked].map(([k, s]) => [k, { synced: s.synced, receiveAgeMs: s.confirmedAt == null ? null : t - s.confirmedAt, exchangeAgeMs: Number.isFinite(s.exchangeAt) ? t - s.exchangeAt : null }])),
      trace: trace.slice(),
      limits: { maxAgeMs, maxLagMs, keepaliveMs, hotWindowS, requireExchangeTime, deadSocketMs, probeFailLimit, probeRetryMs, refreshTimeoutMs, maxProbesPerSecond } };
  }
  function start() { stopped = false; if (!timer) timer = setTimer(tick, 250); connect(); }
  function stop() { stopped = true; if (timer) clearTimer(timer); timer = null; if (ws) { const w = ws; ws = null; st.connected = false; try { w.close(); } catch {} } }
  if (autoStart && signer) start();
  return { track, untrack, quote, status, start, stop, tick, _onMessage: onMessage };
}

module.exports = { PROD_URL, DEMO_URL, createBookFeed, asksFrom, levelsFrom, deltaFrom, createStats, percentile };
