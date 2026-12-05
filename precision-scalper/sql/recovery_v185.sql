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
commit;
