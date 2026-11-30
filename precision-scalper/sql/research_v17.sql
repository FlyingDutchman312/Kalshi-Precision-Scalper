create table public.precision_scalper_research_v17 (
 ticker text not null,
 symbol text not null check(symbol in ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 checkpoint integer not null check(checkpoint in (720,600,420,300,240,180,120,90,60,45,30,15)),
 observed_at timestamptz not null,
 close_at timestamptz not null,
 quote_at timestamptz not null,
 spot_at timestamptz not null,
 seconds_left double precision not null,
 model text not null,
 source text not null,
 spot double precision not null check(spot>0),
 target double precision not null check(target>0),
 p_yes double precision not null check(p_yes between 0 and 1),
 yes_bid double precision not null check(yes_bid between 0 and 1),
 yes_ask double precision not null check(yes_ask between 0 and 1),
 no_bid double precision not null check(no_bid between 0 and 1),
 no_ask double precision not null check(no_ask between 0 and 1),
 primary key(ticker,checkpoint),
 check(ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$' and ticker like 'KX'||symbol||'15M-%'),
 check(yes_bid<=yes_ask and no_bid<=no_ask),
 check(quote_at<=observed_at and observed_at-quote_at<=interval '12 seconds'),
 check(spot_at<=observed_at and observed_at-spot_at<=interval '12 seconds'),
 check(observed_at<close_at and seconds_left>=15 and seconds_left<=720),
 check(abs(extract(epoch from close_at-observed_at)-seconds_left)<0.01),
 check(seconds_left<=checkpoint and seconds_left>checkpoint-12 or checkpoint=15 and seconds_left>=15 and seconds_left<18)
);
alter table public.precision_scalper_research_v17 enable row level security;
revoke all on public.precision_scalper_research_v17 from public,anon,authenticated,service_role;
grant select,insert on public.precision_scalper_research_v17 to service_role;
create index precision_scalper_research_v17_symbol_close_idx on public.precision_scalper_research_v17(symbol,close_at desc);