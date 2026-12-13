-- v1.9.5 research: fine-grained ticks for the last 6 minutes of each market (favorites 70c-99c).
-- Additive: one new table and two read-only views. Touches no existing table. No order path.
-- Written only when SCALPER_FINE_TICKS=true (default off).

create table if not exists public.precision_scalper_fine_ticks (
  ticker       text not null check (ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'),
  bucket_s     smallint not null check (bucket_s between 0 and 600),   -- seconds before close, in 5 s steps
  symbol       text not null,
  observed_at  timestamptz not null,
  close_at     timestamptz not null,
  seconds_left numeric not null,
  quote_age_ms integer,
  fav_side     text not null check (fav_side in ('yes','no')),
  fav_ask      numeric not null check (fav_ask > 0 and fav_ask < 1),
  fav_bid      numeric not null,
  yes_bid numeric, yes_ask numeric, no_bid numeric, no_ask numeric,
  spot         double precision,
  strike       double precision,
  spot_age_ms  integer,
  distance_bps double precision,       -- signed: positive = spot above the strike
  result       text check (result in ('yes','no')),
  settled_at   timestamptz,
  primary key (ticker, bucket_s),
  check (observed_at < close_at)
);
alter table public.precision_scalper_fine_ticks enable row level security;
revoke all on public.precision_scalper_fine_ticks from public, anon, authenticated;
grant select, insert, update on public.precision_scalper_fine_ticks to service_role;
create index if not exists precision_scalper_fine_pending_idx
  on public.precision_scalper_fine_ticks (close_at) where result is null;

-- One entry per market per cell: the FIRST tick (most time left) that falls in the cell.
-- The 72 ticks of a market are not independent; this keeps the market as the unit of evidence.
-- Cells are frozen: price (4) x time left (3) x favorite distance from strike (3) = 36.
-- split: 30% of markets are a fixed hash-chosen confirm set. Choose cells on 'discover' only.
create or replace view public.precision_scalper_fine_entries_v1 as
with t as (
  select f.*,
    case when f.fav_side = 'yes' then f.distance_bps else -f.distance_bps end as fav_dist_bps,
    f.fav_ask * (1 - f.fav_ask) * 0.07 as fee
  from public.precision_scalper_fine_ticks f
  where f.result is not null and f.distance_bps is not null
), c as (
  select t.*,
    case when fav_ask < 0.80 then '70-80' when fav_ask < 0.88 then '80-88'
         when fav_ask < 0.94 then '88-94' else '94-99' end as price_band,
    case when seconds_left > 240 then 'T240-360' when seconds_left > 90 then 'T90-240'
         else 'T5-90' end as time_band,
    case when fav_dist_bps < 5 then 'D<5' when fav_dist_bps < 20 then 'D5-20'
         else 'D20+' end as dist_band
  from t)
select distinct on (ticker, price_band, time_band, dist_band)
  ticker, symbol, price_band, time_band, dist_band,
  price_band || '|' || time_band || '|' || dist_band as cell,
  fav_side, fav_ask, seconds_left, fav_dist_bps, observed_at, close_at,
  (fav_side = result)::int as won,
  (fav_side = result)::int - fav_ask - fee as pnl,
  (fav_side = result)::int - fav_ask - 2 * fee as pnl_fee_x2,
  case when abs(('x' || substr(md5(ticker), 1, 6))::bit(24)::int) % 10 < 3
       then 'confirm' else 'discover' end as split
from c
order by ticker, price_band, time_band, dist_band, bucket_s desc;

create or replace view public.precision_scalper_fine_cells_v1 as
select cell, split, count(*) as n_markets,
  round(avg(won)::numeric, 3) as win_rate, round(avg(fav_ask)::numeric, 3) as avg_ask,
  round((100 * avg(pnl))::numeric, 2) as cents_per_contract,
  round((100 * stddev_samp(pnl) / sqrt(nullif(count(*), 0)))::numeric, 2) as se_cents,
  round((100 * (avg(pnl) - 1.96 * stddev_samp(pnl) / sqrt(nullif(count(*), 0))))::numeric, 2) as lower95_cents,
  round((100 * avg(pnl_fee_x2))::numeric, 2) as cents_fee_x2
from public.precision_scalper_fine_entries_v1
group by cell, split;

alter view public.precision_scalper_fine_entries_v1 set (security_invoker = on);
alter view public.precision_scalper_fine_cells_v1 set (security_invoker = on);
revoke all on public.precision_scalper_fine_entries_v1, public.precision_scalper_fine_cells_v1 from public, anon, authenticated;
grant select on public.precision_scalper_fine_entries_v1, public.precision_scalper_fine_cells_v1 to service_role;

-- Retention (run by hand when storage matters; deletes only settled ticks older than 60 days):
-- delete from public.precision_scalper_fine_ticks where settled_at < now() - interval '60 days';
