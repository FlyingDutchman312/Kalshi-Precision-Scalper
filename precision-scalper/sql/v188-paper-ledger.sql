-- Research only. Review and test in isolated PostgreSQL before production installation.
begin;
create table public.scalper_paper_portfolios_v188 (
 symbol text primary key check(symbol in ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 starting_cents integer not null default 10000 check(starting_cents=10000),
 created_at timestamptz not null default clock_timestamp()
);
insert into public.scalper_paper_portfolios_v188(symbol) values ('BTC'),('ETH'),('SOL'),('XRP'),('BNB'),('DOGE');
create table public.scalper_paper_trades_v188 (
 symbol text not null references public.scalper_paper_portfolios_v188(symbol),
 ticker text not null,
 model text not null check(length(model) between 1 and 200),
 source text not null check(length(source) between 1 and 200),
 side text not null check(side in ('yes','no')),
 probability numeric not null check(probability between .8 and 1),
 observed_at timestamptz not null,
 close_at timestamptz not null,
 entered_at timestamptz not null default clock_timestamp(),
 price_cents integer not null check(price_cents between 1 and 99),
 contracts integer not null check(contracts between 1 and 500),
 fee_cents integer not null,
 cost_cents integer generated always as (price_cents*contracts+fee_cents) stored,
 primary key(symbol,ticker),
 check(ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$')),
 check(observed_at <= entered_at and entered_at < close_at and close_at-observed_at <= interval '210 seconds'),
 check(fee_cents=ceil(700::numeric*contracts*price_cents*(100-price_cents)/1000000)),
 check(price_cents*contracts+fee_cents <= 500),
 check(probability*contracts*100 > price_cents*contracts+fee_cents)
);
create table public.scalper_paper_settlements_v188 (
 symbol text not null, ticker text not null,
 result text not null check(result in ('yes','no')),
 payout_cents integer not null check(payout_cents between 0 and 50000),
 settled_at timestamptz not null default clock_timestamp(),
 primary key(symbol,ticker),
 foreign key(symbol,ticker) references public.scalper_paper_trades_v188(symbol,ticker)
);
alter table public.scalper_paper_portfolios_v188 enable row level security;
alter table public.scalper_paper_trades_v188 enable row level security;
alter table public.scalper_paper_settlements_v188 enable row level security;
revoke all on public.scalper_paper_portfolios_v188,public.scalper_paper_trades_v188,public.scalper_paper_settlements_v188 from public,anon,authenticated,service_role;
grant select on public.scalper_paper_portfolios_v188,public.scalper_paper_trades_v188,public.scalper_paper_settlements_v188 to service_role;
-- A dedicated NOLOGIN role owns the two narrowly scoped RPCs; no client membership.
create role scalper_paper_writer_v188 nologin noinherit;
-- PostgreSQL 17: creator receives ADMIN but not necessarily SET membership.
grant scalper_paper_writer_v188 to current_user with set true, inherit false;
grant create on schema public to scalper_paper_writer_v188;
grant usage on schema public to scalper_paper_writer_v188;
grant select,update on public.scalper_paper_portfolios_v188 to scalper_paper_writer_v188;
grant select,insert on public.scalper_paper_trades_v188,public.scalper_paper_settlements_v188 to scalper_paper_writer_v188;
grant select on public.precision_scalper_evidence_v16 to scalper_paper_writer_v188;
create policy paper_writer_portfolios on public.scalper_paper_portfolios_v188 to scalper_paper_writer_v188 using (true) with check (true);
create policy paper_writer_trades on public.scalper_paper_trades_v188 to scalper_paper_writer_v188 using (true) with check (true);
create policy paper_writer_settlements on public.scalper_paper_settlements_v188 to scalper_paper_writer_v188 using (true) with check (true);
create policy paper_writer_evidence on public.precision_scalper_evidence_v16 for select to scalper_paper_writer_v188 using (true);
-- Single portfolio lock serializes every entry and settlement. No mutable cash counter.
create function public.scalper_paper_enter_v188(p_symbol text,p_ticker text,p_model text,p_source text,p_side text,p_probability numeric,p_observed_at timestamptz,p_close_at timestamptz,p_price_cents integer,p_contracts integer,p_fee_cents integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare cash bigint; risk bigint; cost bigint; now_at timestamptz; day_start timestamptz;
begin
 perform 1 from public.scalper_paper_portfolios_v188 where symbol=p_symbol for update;
 if not found then raise exception 'Unknown portfolio'; end if;
 now_at:=clock_timestamp();
 day_start:=date_trunc('day',now_at at time zone 'America/New_York') at time zone 'America/New_York';
 if p_observed_at is null or p_close_at is null or p_observed_at>now_at or p_observed_at<now_at-interval '12 seconds' or p_close_at<=now_at then return false; end if;
 if exists(select 1 from public.scalper_paper_trades_v188 where symbol=p_symbol and ticker=p_ticker) then return false; end if;
 if exists(select 1 from public.precision_scalper_evidence_v16 where ticker=p_ticker) then return false; end if;
 cost:=p_price_cents::bigint*p_contracts+p_fee_cents;
 if cost is null or cost<=0 or cost>500 then return false; end if;
 select 10000-coalesce(sum(t.cost_cents),0)+coalesce(sum(s.payout_cents),0),
 coalesce(sum(case when s.ticker is null then t.cost_cents when s.settled_at>=day_start then greatest(t.cost_cents-s.payout_cents,0) else 0 end),0)
 into cash,risk from public.scalper_paper_trades_v188 t left join public.scalper_paper_settlements_v188 s using(symbol,ticker) where t.symbol=p_symbol;
 if cash<cost or risk+cost>1500 then return false; end if;
 insert into public.scalper_paper_trades_v188(symbol,ticker,model,source,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
 values(p_symbol,p_ticker,p_model,p_source,p_side,p_probability,p_observed_at,p_close_at,now_at,p_price_cents,p_contracts,p_fee_cents);
 return true;
end $$;
create function public.scalper_paper_settle_v188(p_symbol text,p_ticker text)
returns boolean language plpgsql security definer set search_path='' as $$
declare t public.scalper_paper_trades_v188%rowtype; e public.precision_scalper_evidence_v16%rowtype;
begin
 perform 1 from public.scalper_paper_portfolios_v188 where symbol=p_symbol for update;
 if not found then return false; end if;
 select * into t from public.scalper_paper_trades_v188 where symbol=p_symbol and ticker=p_ticker;
 if not found then return false; end if;
 if exists(select 1 from public.scalper_paper_settlements_v188 where symbol=p_symbol and ticker=p_ticker) then return false; end if;
 select * into e from public.precision_scalper_evidence_v16 where ticker=p_ticker;
 if not found or e.close_at is distinct from t.close_at or e.result is null or e.result not in ('yes','no') or e.official_settlement_at is null or e.checked_at is null or e.official_settlement_at<t.close_at or e.checked_at<e.official_settlement_at or e.checked_at>clock_timestamp() or e.source_url is null or e.source_url not in ('https://external-api.kalshi.com/trade-api/v2/markets/'||p_ticker,'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||p_ticker) then return false; end if;
 insert into public.scalper_paper_settlements_v188(symbol,ticker,result,payout_cents) values(p_symbol,p_ticker,e.result,case when e.result=t.side then t.contracts*100 else 0 end);
 return true;
end $$;
revoke all on function public.scalper_paper_enter_v188(text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer),public.scalper_paper_settle_v188(text,text) from public,anon,authenticated;
grant execute on function public.scalper_paper_enter_v188(text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer),public.scalper_paper_settle_v188(text,text) to service_role;
alter function public.scalper_paper_enter_v188(text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer) owner to scalper_paper_writer_v188;
alter function public.scalper_paper_settle_v188(text,text) owner to scalper_paper_writer_v188;
revoke create on schema public from scalper_paper_writer_v188;
revoke scalper_paper_writer_v188 from current_user;
commit;
