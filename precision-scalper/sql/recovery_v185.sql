begin;
create table if not exists public.precision_scalper_recovery_v185 (
 inventory text not null check (inventory in ('precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c')),
 symbol text not null check (symbol in ('BTC','BNB','ETH','SOL','XRP','DOGE')),
 cursor jsonb,
 primary key (inventory,symbol),
 check (cursor is null or (jsonb_typeof(cursor)='object' and cursor ? 'close' and cursor ? 'ticker'))
);
alter table public.precision_scalper_recovery_v185 enable row level security;
revoke all on public.precision_scalper_recovery_v185 from public,anon,authenticated;
grant select,insert,update on public.precision_scalper_recovery_v185 to service_role;
create table if not exists public.precision_scalper_retry_v185 (
 inventory text not null check (inventory in ('precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c')),
 symbol text not null check (symbol in ('BTC','BNB','ETH','SOL','XRP','DOGE')),
 ticker text not null,
 close_at timestamptz not null,
 next_retry_at timestamptz not null,
 attempts integer not null default 0 check (attempts between 0 and 1000000),
 resolved_at timestamptz,
 primary key (inventory,symbol,ticker),
 check (ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$'))
);
create index if not exists precision_scalper_retry_v185_due on public.precision_scalper_retry_v185(inventory,symbol,next_retry_at,ticker) where resolved_at is null;
alter table public.precision_scalper_retry_v185 enable row level security;
revoke all on public.precision_scalper_retry_v185 from public,anon,authenticated;
grant select,insert,update on public.precision_scalper_retry_v185 to service_role;
commit;
