-- V1.8.7 isolated experimental research; apply only after review.
begin;
create table public.precision_scalper_experimental_v187 (
 ticker text not null, symbol text not null check(symbol in ('BNB','DOGE')),
 checkpoint integer not null check(checkpoint between 3 and 210 and checkpoint % 3 = 0),
 observed_at timestamptz not null, close_at timestamptz not null,
 quote_at timestamptz not null, spot_at timestamptz not null,
 seconds_left double precision not null check(seconds_left > 0 and seconds_left <= 210),
 model text not null check(model = 'proxy-average-bbo-experimental-v1'),
 source text not null check(length(source)>0),
 p_yes double precision not null check(p_yes between 0 and 1),
 spot double precision not null check(spot > 0), target double precision not null check(target > 0),
 yes_bid double precision not null check(yes_bid between 0 and 1),
 yes_ask double precision not null check(yes_ask between 0 and 1),
 no_bid double precision not null check(no_bid between 0 and 1),
 no_ask double precision not null check(no_ask between 0 and 1),
 quote_age_ms integer not null check(quote_age_ms between 0 and 12000),
 spot_age_ms integer not null check(spot_age_ms between 0 and 12000),
 repeated_quote boolean not null, repeated_spot boolean not null,
 primary key(ticker,checkpoint,model,source),
 check(ticker like 'KX'||symbol||'15M-%'),
 check(yes_bid <= yes_ask and no_bid <= no_ask),
 check(spot_at <= observed_at and quote_at <= observed_at and observed_at < close_at)
);
alter table public.precision_scalper_experimental_v187 enable row level security;
revoke all on public.precision_scalper_experimental_v187 from public, anon, authenticated, service_role;
grant select, insert on public.precision_scalper_experimental_v187 to service_role;
create index on public.precision_scalper_experimental_v187(symbol, observed_at desc);
commit;
