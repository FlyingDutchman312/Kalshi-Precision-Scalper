# Precision Scalper V1.0
Standalone research-only market scanner. No order endpoints. Kalshi credentials are optional and used only to sign public market reads (see v1.9.8). Node 22+, no dependencies. `npm test`, `npm start`, then http://localhost:3000.

Deploy: create a new private GitHub repo, upload these files at the root (keep public/index.html in public). Create a new Supabase project or run schema.sql in an existing project's SQL editor; this creates only a new isolated table. In Render create a Web Service from the repo, build command `npm install`, start `npm start`. Set SUPABASE_URL to project URL and SUPABASE_SERVICE_ROLE_KEY to server-side legacy service_role key. Never commit keys. Optional environment settings MIN_PRICE_CENTS=90, MAX_PRICE_CENTS=96, WINDOW_SECONDS=180, MAX_SPREAD_CENTS=2. Use always-on hosting for continuous collection; free services may sleep. Dashboard is public and contains market data and observation history only; do not add private account information. Without storage the live scanner works but no observations are saved.

One first qualifying quote per ticker is saved via database primary key. Settlement catch-up checks pending records after close and records only finalized binary results. No assumed fills, fees, profits, or model probabilities. Polling is best effort, not tick-level; quote retrieval time is not exchange quote timestamp. Series names use conventional KX{symbol}15M and must be verified in deployment. Dashboard journal is limited to 100 recent rows. Live external API and Supabase integration must be verified after deployment. For more robust production research, add a dedicated worker, quote timestamps, pagination and settlement retry monitoring.

## V1.1 upgrade
Run schema_v11.sql in the existing Supabase SQL editor first. Replace files in the existing precision-scalper directory, preserving Render root and environment variables. No order routes or credentials. Coinbase Exchange USD spot proxies (BNB via Binance.US BNBUSD) may be unavailable or stale; no model estimate is emitted in that case. The zero-drift normal model uses a projected 60-second average with an assumed 5bp basis floor, not official CF index observations or calibrated probabilities. Checkpoints are first valid snapshot within 12 seconds after 180/120/60/30 seconds remaining, duplicate-protected. Missing snapshots are not backfilled. Compare paired Brier scores; latest 100 rows are not independent samples. No fee or execution simulation in this release.

## V1.2
No schema migration. Historical quote scenarios are derived from the existing durable baseline journal, using whole contracts and a $5 all-in hypothetical budget, standard multiplier 1 and conservative cent-rounded fee estimates. No fills, capital allocation, trading signals or orders. History capped at 10,000 records; latest 100 scenarios displayed. Model Brier comparison remains separate; model-filtered profitability is not implemented because V1.1 did not persist executable ask quotes alongside model checkpoints. Kraken BNB/USD is attempted if Binance.US fails; availability must be verified on Render. Switching sources resets model warmup rather than mixing prices.

## V1.2.1 reliability patch
Accepts query strings on dashboard/API routes, adds automatic reconnect status and local-file warning, and tries Coinbase Exchange BNB-USD before existing fallbacks. Actual trade timestamps and the 12-second freshness limit remain mandatory. Live provider availability must be checked after deployment. No SQL changes; all orders disabled.

## V1.3 forward strategy research
Run `schema_v13.sql` in Supabase before deployment. Existing tables and environment variables are unchanged. Four fixed experimental policies collect separate first qualifying observations per strategy/ticker, starting at deployment (no backfill). Reports use hypothetical $5 all-in whole-contract scenarios and official settlement, not fills. Current rejection reasons are displayed; rejection history is not persisted. Each strategy report is capped at the latest 10,000 records. Quote freshness uses local fetch time, not an exchange event timestamp. BNB remains baseline-only whenever its timestamped spot providers fail; no new provider is guaranteed. No order execution exists.

## V1.3.1 low bandwidth
Five-second scanner and strategy polling unchanged. Settlement and historical reports refresh every five minutes; status supports gzip and hidden tabs skip polling. Successful observation inserts are deduplicated in memory until one hour after close; database uniqueness remains authoritative and failed writes retry. Both existing application directories are patched; keep existing Render root. No SQL changes. Live integration and savings require verification.

## V1.4.0 research-only economic edge
Before deploying, execute `schema_v14.sql` in the existing Supabase SQL editor. It extends the existing strategy check constraint only. Existing strategy rows are unchanged. The new `economic_edge_v14` label is collected prospectively, with a fixed 90% proxy probability floor and 2 percentage point estimated fee-adjusted edge. These are experimental, not calibrated or validated. The original four policies are unchanged. Dashboard diagnostics use settled selected observations, not all forecasts; grouped close-time costs are not actual portfolio exposure. No orders or account access added. Reports remain capped and refresh every five minutes. Existing data is not a new common holdout; compare cohorts by date before interpreting results.


## V1.4.1 public-read reliability
All Kalshi market reads now use one GET-only queue with a one-second minimum
spacing and live discovery ahead of settlement work. Concurrent identical reads
share one request. A 429 stops queued requests and applies shared exponential
backoff (10 seconds up to 120 seconds plus jitter; response retry/reset headers
can extend it). Scheduled polling resumes after the backoff; there is no retry
burst. Public limits can vary, so this reduces load rather than guaranteeing zero
429s. Discovery quotes are not cached or relabeled as fresh during backoff.

One bounded settlement worker checks at most 20 distinct pending tickers per
five-minute pass, then updates every matching research table from the same
finalized official result. Unfinished tickers rotate between passes; failed
writes remain pending. Market details are cached for one minute, finalized
results for one hour. `/api/status` exposes `kalshiReads` request, rate-limit,
coalescing, queue and backoff diagnostics plus `settlement` progress. Journal and
historical report reads remain every five minutes. No SQL or environment changes
are needed; preserve the existing Render root. Both existing application copies
are updated. No orders, account credentials, model formulas or strategy thresholds
are added or changed.

## V1.5 strategy qualification

Open `/qualification` from the scanner. Its read-only API is
`/api/qualification`. Both application roots are supported. No migration or
configuration change is required. Qualification reports refresh every five
minutes. The API blocks qualification when results are stale or a refresh fails.

The cohorts are frozen at 2026-12-01 00:00 UTC. Development contains markets
closed before that time. Holdout requires an observation at or after that time.
Markets spanning the boundary are excluded. Existing strategy rows were
collected before close and feed the development cohort without backfill. This
split is only prospective if the research protocol was frozen before inspecting
the holdout. Treat later changes to the analysis as exploratory.

The report deduplicates by strategy and ticker within each asset. Only a
stored settlement matching Kalshi's finalized ticker, result and close time
contributes to metrics. Reconciliation checks at most 20 distinct tickers per
pass via the shared public reader, with historical lookup after a 404. The
verification cache is in memory, so a restart temporarily blocks groups as
checks catch up. A closed market with no stored result is overdue after 30
minutes. A reached 10,000-row cap per strategy blocks qualification globally.

Economic scenarios use one contract at recorded ask plus 0–3¢ adverse
slippage, held to settlement. Prices at or above $1 after slippage are
unpriceable and block qualification. Expectancy is per reconciled signal.
Drawdown starts at zero and follows close order. Break-even uses mean
fee-inclusive cost for priced contracts. The current Kalshi general fee
schedule lists a 7% taker coefficient. The report assumes a multiplier of 1
and deliberately rounds up to the whole cent. Series-specific multipliers,
historical fee changes, depth and execution are unverified.
[Kalshi fee schedule](https://kalshi.com/docs/kalshi-fee-schedule.pdf)

Paired Brier compares the chosen-side forecast against its contemporaneous
quote midpoint on exactly the same reconciled observations. Calibration uses
fixed 10 percentage-point bins and sample-weighted absolute calibration error.
Baseline may lack model probabilities. Model-dependent strategies require
complete pairs. See the dashboard for the fixed research thresholds. These
thresholds are provisional criteria for research review. The report cannot
promote a strategy, alter collection policies, or place orders.

## v1.9.6 order book depth logging (research only, default off)

`SCALPER_DEPTH_LOG=true` (with `SCALPER_DEPTH_SYMBOLS`, default BTC,ETH,SOL,XRP) records, for a favorite priced 80-97 cents in its last
180 s, the YES/NO asks you could lift (Kalshi only returns bids, so asks are `1 - opposite bid`), the contracts available within 1 and 3 cents
of the best ask, and what spending $100 would have paid on average. Table `precision_scalper_depth_v196` (`sql/v196-depth.sql`, additive).

Load control: at most one public order book read per market per 60 s and one per 5 s tick, only when the shared reader's queue is empty and
no cool-down is active, at the lowest priority (a quote or settlement read always goes first). A read can still delay the next quote poll by
one pacing slot, so switch the flag off if `/api/status` shows `quotes` going stale. No orders, no account access.

## v1.9.7 settlement value and closing trade flow (research only, default off)

`SCALPER_SETTLE_FLOW=true` records, once per market after Kalshi finalizes it, the official settlement value (`expiration_value`), strike,
rules text, and every trade in the last 300 s before close (taker side, price, size). Table `precision_scalper_settle_flow_v197`
(`sql/v197-settle-flow.sql`, additive). Two public reads per market, at the lowest priority, only when the shared reader queue has at most
one job and no cool-down is active (about 8 reads per 15 minutes for 4 coins). No orders, no account access.

## v1.9.8 optional signed market reads (default off)

Unsigned reads share the host's outbound address and were being rate limited, leaving gaps in the logs. With an API key, the same
market GETs are signed and the reader runs faster: one request per 2 s (8 s at most) with a 5-60 s backoff, instead of 8-30 s and
30-300 s. No new paths are allowed and nothing but GET is ever signed.

1. Create a Kalshi API key with **read access only** (`scopes: ["read"]`). Kalshi's default is full read and write, and the app
   cannot check which you chose.
2. In Render set `KALSHI_API_KEY_ID`, plus either `KALSHI_API_PRIVATE_KEY` (the PEM text) or `KALSHI_API_PRIVATE_KEY_FILE`
   (path to a secret file, for example `/etc/secrets/kalshi.key`). RSA and Ed25519 keys both work.
3. After the restart, `/api/status` should show `kalshiReads.signed: true` and `authError: null`.

If the key does not load, or Kalshi answers 401/403, the reader continues unsigned at the old pace and reports why in
`kalshiReads.authError`. To switch off, remove the variables.

## V1.9.8 live-book paper pricing (research only; no orders)

Why: the v189 paper ledger priced entries off the REST market list. That list is polled through one shared queue
(2-8 s per refresh) and quotes up to 12 s old were accepted. Measured on 2026-12-28: the quotes v189 acted on were
2.0 s old at the median and 4.0 s at p99, and on trades with an order book read within 15 s the paper price was a median
12 cents below the real ask (volatile: 17 cents). Paper P&L on those trades fell from +$362 to +$66 at the real book.

What changes when both flags below are on:
* `kalshi-ws.js` keeps every current market's order book from the authenticated WebSocket
  (`wss://external-api-ws.kalshi.com/trade-api/ws/v2`, `orderbook_delta`), checks message sequence numbers and
  resubscribes on any gap. It measures exchange-to-receipt lag (`ts_ms`/`sending_ts_ms`), probe round trips and book age.
  Quiet books in the last 4 minutes are re-confirmed with `get_snapshot` probes. A quote is refused when the book is
  unsynced, older than 1000 ms, or the feed's p90 lag over the last minute is above 1000 ms.
* `paper-live-v198.js` runs the same regimes, strategies, thresholds and risk caps as v189, priced from that book.
* `scalper_paper_enter_v198` walks the real ask ladder under the portfolio lock: whole contracts, only the depth that
  exists, only levels that still clear the strategy edge after fee. The database also refuses a book older than
  1000 ms and a decision older than 2 s. Prices and money are fixed-point dollars (these markets quote tenths of a cent).
* v189 keeps running unchanged for comparison; its history is not carried into v198 (fresh $100 per portfolio).

Deploy: run `sql/v198-live-book-paper.sql` in the Supabase SQL editor, then set `SCALPER_WS_BOOK=true` and
`SCALPER_V198_PAPER=true` (needs the existing `KALSHI_API_KEY_ID` / `KALSHI_API_PRIVATE_KEY`; a read-only key is enough).
Optional: `SCALPER_V198_MAX_SPOT_AGE_MS` (default 3000). Check `/api/health` → `liveBook198.exchangeLagMs`,
`probeRttMs` and `livePaper198.reasons`. Fixture test: `sql/v198-live-book-paper-test.sql` (throwaway database only).

Known limits: decisions still run from the 2 s spot poll, so reaction to spot moves can lag by up to ~2 s (this delays
entries; it cannot make them cheaper than the book). Paper fills assume the whole visible depth is still there when the
order would arrive; the demo-exchange path (v1.9.9) measures that.

## V1.9.12 one order-book subscription per connection

v1.9.11's control trace showed the cause of every error 7: when the feed subscribed to a market Kalshi was already
streaming, Kalshi answered "ok" with an existing sid and moved the market there, so the old sid vanished and every later
command naming it (get_snapshot probes, unsubscribes) was refused. Demo books also went unrefreshed: one market's probes
worked, which kept the v1.9.10 fallback off for the other five, whose books were over 8 minutes old in the final minutes
(a 2:12 PM paper entry was not mirrored: `DEMO_BOOK_STALE`).

Now each connection has one `orderbook_delta` subscription. Markets are added and removed with `update_subscription`
`add_markets` / `delete_markets` on its sid, and `get_snapshot` names that sid. Its `seq` runs across all its markets, so
a gap marks every book unsynced and re-snapshots each one (no resubscribe). Error 7 rebuilds the subscription once probes
are known to work. Probes that have never worked are switched off after 3 refusals (no churn) and retried once a minute.
The make-before-break refresh of v1.9.10/11 is removed. Health shows `subscription` (sid, seq, pending), `adds`, `removes`.

## V1.9.11 refresh budget and control trace

v1.9.10 live: Kalshi still refused every probe (error 7), and also every unsubscribe of a swapped-out subscription, so
the feed ran in refresh mode (production refresh round trip p50 13 ms, demo 64 ms). Paper skips for `BOOK_NOT_SYNCED`
went to zero, but books in the final minutes were still often over 1 s old: 6 hot markets at one refresh per 700 ms need
about 9 commands a second, and the budget was 5; a refresh with no answer also blocked that market for 3 s (about half
of demo refreshes). The budget is now 15 a second and the refresh timeout 1.2 s. `/api/health` shows the last 40
control commands and replies (`trace`) for each feed, to pin down what Kalshi rejects.

## V1.9.10 order-book freshness checks that don't tear books down

Live status after v1.9.9 showed Kalshi refusing nearly every `get_snapshot` freshness probe ("error 7 Unknown
subscription ID": 38,138 of 38,206 on production, 30,007 of 51,171 on demo, with no successful round trip). Each refusal
resynced the book (cancel, resubscribe, wait for a new snapshot), so books were unsynced for seconds at a time: 5,430
live-book paper checks were skipped as `BOOK_NOT_SYNCED`, and the demo mirror skipped half its entries the same way.

- Subscriptions now use `market_tickers: [ticker]`, the form Kalshi documents for `get_snapshot`.
- A refused probe no longer touches the book: its delta chain is intact, so only its age decides whether it can be quoted.
- If 20 probes in a row fail with none succeeding, the feed switches to make-before-break refreshes: a second
  subscription is opened for the market, its snapshot becomes the book, and the old subscription is then cancelled. The
  book stays quotable throughout. One probe is retried each minute, and a success switches back.
- `/api/health` shows `probeMode`, `probeOk`, `probeFailStreak`, `lastProbeError`, `errorsByCode`, `refreshes` and
  `refreshTimeouts` for each feed (`liveBook198` and `demoOrders199.demoBook`).

The 1-second freshness rule is unchanged.

## V1.9.9 Kalshi DEMO-exchange orders (fake money)

Mirrors each accepted v198 live-book paper entry onto Kalshi's demo exchange as one small immediate-or-cancel limit
buy, so real fills can be compared with paper fills. It cannot reach production Kalshi: the trader's host is fixed to
`https://external-api.demo.kalshi.co/trade-api/v2`, the demo WebSocket to `wss://external-api-ws.demo.kalshi.co/...`,
it signs only with the separate `KALSHI_DEMO_*` key (the production signer has no write method), and its order path
allow-list is one endpoint.

Per order: the demo book must be confirmed within 1000 ms (same rule as production). The limit is the highest whole cent
that still clears the strategy edge after fee, the same rule the paper ledger walks with. If the demo best ask is above
it, nothing is sent. `scalper_demo_reserve_v199` then reserves the order under lock and refuses unless the control row
says `stopped=false` (it starts stopped). It also enforces size (default 5 contracts, max 25), the hourly order cap
(30), the daily loss cap ($25 including open orders at full risk), one order per strategy and market, and a decision
under 2 s old. One POST, never retried. Timeouts become `UNKNOWN_RECONCILE` and are resolved from the demo account by
client order id; fills are confirmed from `/portfolio/fills`, and closed markets are settled from the demo result.
Stored per order: production and demo books at decision (best ask, age, lag, top levels), limit, fills, fees,
signal-to-send and send-to-acknowledge times.

Deploy (after v1.9.8): run `sql/v199-demo-orders.sql`. Create a demo API key at demo.kalshi.co. Set
`KALSHI_DEMO_API_KEY_ID`, `KALSHI_DEMO_API_PRIVATE_KEY`, `SCALPER_DEMO_ORDERS=true` and optionally
`SCALPER_DEMO_CONTRACTS` (default 5). Then switch it on in SQL with
`update scalper_demo_control_v199 set stopped=false where id=1` (set `true` to stop; it is checked before every order).
Watch `/api/health` → `demoOrders199` for `fillRate`, `sendToAckMs`, `demoMinusProdAskCents` and `demoBook.exchangeLagMs`.

Caveat: the demo book is a separate, usually thinner market with fake liquidity. Demo fills test execution mechanics
and latency, not production depth. Production depth is what v198 measures.
