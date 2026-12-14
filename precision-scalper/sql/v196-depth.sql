-- v1.9.6 research: order book depth for the favorite, 15-180 s before close. Additive: one new table. No order path.
-- Written only when SCALPER_DEPTH_LOG=true (default off). One row per market per 60 s bucket.
create table if not exists public.precision_scalper_depth_v196 (
  ticker       text not null check (ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'),
  bucket_s     smallint not null check (bucket_s between 0 and 600),
  symbol       text not null,
  observed_at  timestamptz not null,
  close_at     timestamptz not null,
  seconds_left numeric not null,
  fav_side     text not null check (fav_side in ('yes','no')),
  quoted_ask   numeric not null check (quoted_ask > 0 and quoted_ask < 1),
  book_best_ask numeric not null check (book_best_ask > 0 and book_best_ask < 1),
  book_best_ask_size numeric not null,
  depth_within_1c numeric not null,
  depth_within_3c numeric not null,
  levels       jsonb not null,                       -- [[ask price, contracts], ...] best first, at most 10
  size_usd     numeric not null,
  fill_contracts numeric not null,
  fill_cost    numeric,
  fill_avg_price numeric,
  fill_slippage_c numeric,                           -- cents per contract paid above the best ask
  fill_complete boolean not null,
  primary key (ticker, bucket_s),
  check (observed_at < close_at)
);
alter table public.precision_scalper_depth_v196 enable row level security;
revoke all on public.precision_scalper_depth_v196 from public, anon, authenticated;
grant select, insert, update on public.precision_scalper_depth_v196 to service_role;
create index if not exists precision_scalper_depth_close_idx on public.precision_scalper_depth_v196 (close_at);
