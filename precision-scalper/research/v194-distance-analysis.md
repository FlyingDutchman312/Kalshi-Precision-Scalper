# v1.9.4: does distance to the strike predict which late favorites lose?

**Status: a lead, not a finding.** The first look was post-hoc (5 distance buckets tried after seeing
the data). It must be confirmed on observations recorded *after* this note is written.

## First look (settled observations, 2026-11-24 to 2026-12-12, joined as in `sql/v194-enriched-observations-view.sql`)
Per-contract result after an approximate fee of 0.07 * p * (1 - p), buying at the observed ask.

| distance_bps | n | win rate | avg ask | result per contract |
|---|---|---|---|---|
| under 2 | 10 | 80.0% | 0.918 | -12.3 c +/- 13.2 c |
| 2 to 5 | 22 | 95.5% | 0.921 | +2.9 c +/- 4.6 c |
| 5 to 10 | 87 | 92.0% | 0.924 | -0.9 c +/- 2.9 c |
| 10 to 20 | 118 | 94.1% | 0.930 | +0.6 c +/- 2.2 c |
| 20 or more | 108 | 98.1% | 0.932 | +4.5 c +/- 1.3 c |

Only 345 of the settled observations matched a research checkpoint, because the research tables only
began on 2026-11-30 (v17) and 2026-12-04 (v184c).

## Confirmation test (write the rule down now, then do not change it)
- Slice: `distance_bps >= 20` versus everything else. No other slice counts toward this test.
- Data: observations with `observed_at` after the date this PR merges. Count independent markets.
- Pass: at least 300 settled observations in the slice, and the lower end of the 95% interval of the
  after-fee result per contract is above 0, still above 0 with fees doubled. Otherwise drop it.
- Never act on it automatically. The app stays research-only (`ordersEnabled: false`).

## Query
```sql
select case when distance_bps < 2 then '0-2' when distance_bps < 5 then '2-5'
            when distance_bps < 10 then '5-10' when distance_bps < 20 then '10-20' else '20+' end as bucket,
       count(*) n, round(avg(won)::numeric, 3) win, round(avg(ask)::numeric, 3) avg_ask,
       round((100 * avg(won - ask - 0.07 * ask * (1 - ask)))::numeric, 2) cents_per_contract,
       round((100 * stddev(won - ask - 0.07 * ask * (1 - ask)) / sqrt(count(*)))::numeric, 2) se_cents
  from public.precision_scalper_enriched_v1
 where won is not null and distance_bps is not null and observed_at >= :'start'
 group by 1 order by min(distance_bps);
```

## Not done on purpose
Order-book depth is not logged. The app already hits Kalshi HTTP 429 rate limits, and reading the
book per market would add calls. The trade feed is the safer source for size evidence.
