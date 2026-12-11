-- Additive research-only ledger. Existing V1.8.8 portfolios remain unchanged.
begin;
create table public.scalper_paper_portfolios_v189 (
 symbol text not null check(symbol in ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 strategy text not null check(strategy in ('conservative','moderate','volatile')),
 starting_cents integer not null default 10000 check(starting_cents=10000),
 primary key(symbol,strategy)
);
insert into public.scalper_paper_portfolios_v189(symbol,strategy)
select symbol,strategy from public.scalper_paper_portfolios_v188 cross join (values ('conservative'),('moderate'),('volatile')) s(strategy);
create table public.scalper_paper_trades_v189 (
 symbol text not null,strategy text not null,ticker text not null,
 model text not null check(length(model) between 1 and 200),
 source text not null check(length(source) between 1 and 200),
 regime text not null,
 side text not null check(side in ('yes','no')),
 probability numeric not null check(probability between .8 and 1),
 observed_at timestamptz not null,close_at timestamptz not null,
 entered_at timestamptz not null default clock_timestamp(),
 price_cents integer not null check(price_cents between 1 and 99),
 contracts integer not null check(contracts between 1 and 500),
 fee_cents integer not null,
 cost_cents integer generated always as (price_cents*contracts+fee_cents) stored,
 primary key(symbol,strategy,ticker),
 foreign key(symbol,strategy) references public.scalper_paper_portfolios_v189(symbol,strategy),
 check(ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$')),
 check(observed_at<=entered_at and entered_at<close_at),
 check(fee_cents=ceil(700::numeric*contracts*price_cents*(100-price_cents)/1000000)),
 check((strategy='conservative' and regime='low' and probability>=.90 and close_at-observed_at<=interval '120 seconds' and probability*100*contracts-price_cents*contracts-fee_cents>=3*contracts)
 or (strategy='moderate' and regime='normal' and probability>=.85 and close_at-observed_at<=interval '180 seconds' and probability*100*contracts-price_cents*contracts-fee_cents>=4*contracts)
 or (strategy='volatile' and regime='high' and probability>=.80 and close_at-observed_at<=interval '210 seconds' and probability*100*contracts-price_cents*contracts-fee_cents>=5*contracts))
);
create table public.scalper_paper_settlements_v189 (
 symbol text not null,strategy text not null,ticker text not null,
 result text not null check(result in ('yes','no')),
 payout_cents integer not null check(payout_cents between 0 and 50000),
 settled_at timestamptz not null default clock_timestamp(),
 primary key(symbol,strategy,ticker),
 foreign key(symbol,strategy,ticker) references public.scalper_paper_trades_v189(symbol,strategy,ticker)
);
alter table public.scalper_paper_portfolios_v189 enable row level security;
alter table public.scalper_paper_trades_v189 enable row level security;
alter table public.scalper_paper_settlements_v189 enable row level security;
revoke all on public.scalper_paper_portfolios_v189,public.scalper_paper_trades_v189,public.scalper_paper_settlements_v189 from public,anon,authenticated,service_role;
grant select on public.scalper_paper_portfolios_v189,public.scalper_paper_trades_v189,public.scalper_paper_settlements_v189 to service_role;
create role scalper_paper_writer_v189 nologin noinherit;
grant scalper_paper_writer_v189 to current_user with set true, inherit false;
grant usage,create on schema public to scalper_paper_writer_v189;
grant select,update on public.scalper_paper_portfolios_v189 to scalper_paper_writer_v189;
grant select,insert on public.scalper_paper_trades_v189,public.scalper_paper_settlements_v189 to scalper_paper_writer_v189;
grant select on public.precision_scalper_evidence_v16 to scalper_paper_writer_v189;
create policy paper189_portfolio on public.scalper_paper_portfolios_v189 to scalper_paper_writer_v189 using(true) with check(true);
create policy paper189_trades on public.scalper_paper_trades_v189 to scalper_paper_writer_v189 using(true) with check(true);
create policy paper189_settlements on public.scalper_paper_settlements_v189 to scalper_paper_writer_v189 using(true) with check(true);
create policy paper189_evidence on public.precision_scalper_evidence_v16 for select to scalper_paper_writer_v189 using(true);
create function public.scalper_paper_enter_v189(p_symbol text,p_strategy text,p_ticker text,p_model text,p_source text,p_regime text,p_side text,p_probability numeric,p_observed_at timestamptz,p_close_at timestamptz,p_price_cents integer,p_contracts integer,p_fee_cents integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare cash bigint; equity bigint; peak bigint; exposure bigint; loss bigint; cost bigint; now_at timestamptz; day_start timestamptz; daily_cap bigint; dd_cap bigint; day_equity bigint; budget bigint; n integer; fee integer;
begin
 perform 1 from public.scalper_paper_portfolios_v189 where symbol=p_symbol and strategy=p_strategy for update;
 if not found then return false; end if;
 now_at:=clock_timestamp();
 day_start:=date_trunc('day',now_at at time zone 'America/New_York') at time zone 'America/New_York';
 if p_observed_at is null or p_close_at is null or p_observed_at>now_at or p_observed_at<now_at-interval '12 seconds' or p_close_at<=now_at then return false; end if;
 if exists(select 1 from public.scalper_paper_trades_v189 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker) or exists(select 1 from public.precision_scalper_evidence_v16 where ticker=p_ticker) then return false; end if;
 if p_price_cents is null or p_price_cents not between 1 and 99 then return false; end if;
 select 10000+coalesce(sum(case when s.ticker is not null then s.payout_cents-t.cost_cents else 0 end),0),
 coalesce(sum(case when s.ticker is null then t.cost_cents else 0 end),0),
 coalesce(sum(case when s.settled_at>=day_start then greatest(t.cost_cents-s.payout_cents,0) else 0 end),0)
 into equity,exposure,loss from public.scalper_paper_trades_v189 t left join public.scalper_paper_settlements_v189 s using(symbol,strategy,ticker) where t.symbol=p_symbol and t.strategy=p_strategy;
 select greatest(10000,coalesce(max(running),10000)) into peak from
 (select 10000+sum(s.payout_cents-t.cost_cents) over(order by s.settled_at,s.ticker rows unbounded preceding) running
 from public.scalper_paper_trades_v189 t join public.scalper_paper_settlements_v189 s using(symbol,strategy,ticker)
 where t.symbol=p_symbol and t.strategy=p_strategy) history;
 -- Daily capacity is based on opening realized equity, not intraday gains.
 select 10000+coalesce(sum(s.payout_cents-t.cost_cents),0) into day_equity
 from public.scalper_paper_trades_v189 t join public.scalper_paper_settlements_v189 s using(symbol,strategy,ticker)
 where t.symbol=p_symbol and t.strategy=p_strategy and s.settled_at<day_start;
 daily_cap:=greatest(0,day_equity)*(case p_strategy when 'conservative' then 5 when 'moderate' then 10 else 15 end)/100;
 dd_cap:=peak*(case p_strategy when 'conservative' then 5 when 'moderate' then 10 else 20 end)/100;
 cash:=equity-exposure;
 budget:=least(equity/10,cash,daily_cap-loss-exposure,dd_cap-(peak-equity)-exposure);
 if budget<=0 then return false; end if;
 -- Server-authoritative sizing; caller-supplied quantity and fee never determine exposure.
 n:=least(500,budget/p_price_cents);
 while n>0 loop
   fee:=ceil(700::numeric*n*p_price_cents*(100-p_price_cents)/1000000);
   exit when n::bigint*p_price_cents+fee<=budget;
   n:=n-1;
 end loop;
 if n<=0 then return false; end if;
 cost:=n::bigint*p_price_cents+fee;
 if p_probability is null or p_probability*100*n-cost<(case p_strategy when 'conservative' then 3 when 'moderate' then 4 else 5 end)*n then return false; end if;
 insert into public.scalper_paper_trades_v189(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
 values(p_symbol,p_strategy,p_ticker,p_model,p_source,p_regime,p_side,p_probability,p_observed_at,p_close_at,now_at,p_price_cents,n,fee);
 return true;
end $$;
create function public.scalper_paper_settle_v189(p_symbol text,p_strategy text,p_ticker text)
returns boolean language plpgsql security definer set search_path='' as $$
declare t public.scalper_paper_trades_v189%rowtype; e public.precision_scalper_evidence_v16%rowtype;
begin
 perform 1 from public.scalper_paper_portfolios_v189 where symbol=p_symbol and strategy=p_strategy for update;
 if not found then return false; end if;
 select * into t from public.scalper_paper_trades_v189 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker;
 if not found or exists(select 1 from public.scalper_paper_settlements_v189 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker) then return false; end if;
 select * into e from public.precision_scalper_evidence_v16 where ticker=p_ticker;
 if not found or e.close_at is distinct from t.close_at or e.result is null or e.result not in ('yes','no') or e.official_settlement_at is null or e.checked_at is null or e.official_settlement_at<t.close_at or e.checked_at<e.official_settlement_at or e.checked_at>clock_timestamp() or e.source_url is null or e.source_url not in ('https://external-api.kalshi.com/trade-api/v2/markets/'||p_ticker,'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||p_ticker) then return false; end if;
 insert into public.scalper_paper_settlements_v189(symbol,strategy,ticker,result,payout_cents) values(p_symbol,p_strategy,p_ticker,e.result,case when e.result=t.side then t.contracts*100 else 0 end);
 return true;
end $$;
revoke all on function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer),public.scalper_paper_settle_v189(text,text,text) from public,anon,authenticated;
grant execute on function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer),public.scalper_paper_settle_v189(text,text,text) to service_role;
alter function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer) owner to scalper_paper_writer_v189;
alter function public.scalper_paper_settle_v189(text,text,text) owner to scalper_paper_writer_v189;
revoke create on schema public from scalper_paper_writer_v189;
revoke scalper_paper_writer_v189 from current_user;
commit;
