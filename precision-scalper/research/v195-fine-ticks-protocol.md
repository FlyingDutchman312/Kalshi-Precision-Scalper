# v1.9.5 fine-tick protocol (frozen on the date this file merges)

**Research only.** No order path. Off unless `SCALPER_FINE_TICKS=true`.

## What is logged
Every 5 seconds, from 6 minutes before close (minute 9 of 15) to 5 seconds before close, for each
symbol in `SCALPER_FINE_SYMBOLS` (default BTC,ETH,SOL,XRP): the favorite side and its bid and ask
when the favorite's ask is 70c to 99c, both sides' quotes, spot, strike, and signed distance in bps.
Outcomes come from the app's official settlement check, never from prices.

## Frozen cells (36)
price of the favorite's ask: 70-80, 80-88, 88-94, 94-99 (cents)
x time left: 240-360 s, 90-240 s, 5-90 s
x favorite's distance from the strike: under 5 bps (including wrong side), 5-20 bps, 20+ bps

Changing any boundary starts a new version and a new clock. Do not add cells after seeing results.

## Unit of evidence
One entry per market per cell (the earliest tick in the cell). The 72 ticks of one market are one
observation, not 72. The view `precision_scalper_fine_entries_v1` enforces this.

## Discover and confirm
A fixed hash of the ticker puts 30% of markets in `confirm`. Choose candidate cells using
`discover` markets only. Look at `confirm` once, for the cells already chosen.

## Pass rule for a cell
- At least 300 settled markets in `confirm` (and at least 300 in `discover`).
- Lower end of the 95% interval of cents per contract above 0 after fees (`lower95_cents`).
- Still above 0 with fees doubled (`cents_fee_x2`).
- With 36 cells examined, expect about 2 false positives at the 5% level by chance alone. A cell
  that wins in `discover` and also in `confirm` is a lead, not proof. Then it needs forward data
  recorded after the merge date.

## What this does not do
It does not place orders or relax any existing rule. A pass earns a review of a small paper-account
trial, never real money.

## Cost
About 72 rows per market per symbol at most. Four symbols at 96 markets a day is up to about 28,000
rows a day. A retention statement is at the bottom of `sql/v195-fine-ticks.sql`.
