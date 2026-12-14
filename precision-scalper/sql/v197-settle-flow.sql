-- v1.9.7 research: official settlement value and last-5-minute trade flow per 15-minute market. Additive, one table, no order path.
-- Written only when SCALPER_SETTLE_FLOW=true (default off).
create table if not exists public.precision_scalper_settle_flow_v197 (
  ticker        text primary key check (ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'),
  symbol        text not null,
  close_at      timestamptz not null,
  result        text not null check (result in ('yes','no')),
  settlement_at timestamptz,
  floor_strike  double precision,
  expiration_value double precision,      -- the index value Kalshi settled on
  rules_primary text,
  flow_window_s smallint not null,
  trades_n      integer not null,
  trades_contracts numeric not null,
  yes_taker_contracts numeric not null,
  no_taker_contracts numeric not null,
  vwap_yes_price numeric,
  last_yes_price numeric,
  last_trade_at timestamptz,
  trades        jsonb not null,           -- [[seconds before close, yes price, contracts, taker side], ...] last 60
  checked_at    timestamptz not null
);
alter table public.precision_scalper_settle_flow_v197 enable row level security;
revoke all on public.precision_scalper_settle_flow_v197 from public, anon, authenticated;
grant select, insert, update on public.precision_scalper_settle_flow_v197 to service_role;
create index if not exists precision_scalper_settle_flow_close_idx on public.precision_scalper_settle_flow_v197 (close_at);
