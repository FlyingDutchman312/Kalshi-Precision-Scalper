create table public.precision_scalper_quote_v175 (like public.precision_scalper_research_v17 including all);
alter table public.precision_scalper_quote_v175 add constraint quote_lane_identity check (symbol in ('BNB','DOGE') and model='proxy-average-bbo-experimental-v1' and source='Kraken BBO '||symbol||'/USD');
alter table public.precision_scalper_quote_v175 enable row level security;
revoke all on public.precision_scalper_quote_v175 from public,anon,authenticated,service_role;
grant select,insert on public.precision_scalper_quote_v175 to service_role;