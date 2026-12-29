-- v1.9.8 paper ledger priced off the live order book. Additive: new tables and RPCs only; v189 is left untouched
-- (its results were priced off REST quotes up to 12 s old and are kept for comparison, not continued).
--
-- Differences from v189:
--  * The caller sends the ask ladder it saw on the WebSocket book (price, contracts), cheapest first. The database
--    walks it under the portfolio lock: whole contracts, each level only while the per-contract edge after fee holds,
--    within the same budget, daily-loss and drawdown caps as v189. No synthetic +1 cent; real depth instead.
--  * Freshness is enforced here too: the book's age when it was read plus the time since then must be at most
--    1000 ms when the row is written (so a slow call cannot age a fresh book past 1 s), and the decision at most 2 s.
--  * Prices are fixed-point dollars (Kalshi quotes tenths of a cent on these markets), so money is numeric dollars.
--  * Fee per level: ceil to the cent of 0.07 * contracts * price * (1 - price) (Kalshi taker formula, rounded per fill).
begin;
create table public.scalper_paper_portfolios_v198 (
 symbol text not null check(symbol in ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 strategy text not null check(strategy in ('conservative','moderate','volatile')),
 starting_dollars numeric(12,4) not null default 100 check(starting_dollars=100),
 primary key(symbol,strategy)
);
insert into public.scalper_paper_portfolios_v198(symbol,strategy)
select s,t from unnest(array['BTC','ETH','SOL','XRP','BNB','DOGE']) s cross join unnest(array['conservative','moderate','volatile']) t;
create table public.scalper_paper_trades_v198 (
 symbol text not null,strategy text not null,ticker text not null,
 model text not null check(length(model) between 1 and 200),
 source text not null check(length(source) between 1 and 200),
 regime text not null,
 side text not null check(side in ('yes','no')),
 probability numeric not null check(probability between .8 and 1),
 observed_at timestamptz not null,close_at timestamptz not null,
 entered_at timestamptz not null default clock_timestamp(),
 best_ask numeric(8,4) not null check(best_ask>0 and best_ask<1),
 avg_price numeric(10,6) not null check(avg_price>=best_ask and avg_price<1),
 contracts integer not null check(contracts between 1 and 500),
 cost_dollars numeric(12,4) not null check(cost_dollars>0),
 fee_dollars numeric(12,4) not null check(fee_dollars>=0),
 total_dollars numeric(12,4) generated always as (cost_dollars+fee_dollars) stored,
 levels_used jsonb not null,                    -- [[price, contracts taken], ...]
 book_age_ms integer not null check(book_age_ms between 0 and 1000),
 lag_p90_ms integer,                            -- feed p90 exchange-to-receipt lag at entry (null if unmeasured)
 spot_age_ms integer not null check(spot_age_ms>=0),
 primary key(symbol,strategy,ticker),
 foreign key(symbol,strategy) references public.scalper_paper_portfolios_v198(symbol,strategy),
 check(ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$')),
 check(observed_at<=entered_at and entered_at-observed_at<=interval '2 seconds' and entered_at<close_at),
 check((strategy='conservative' and regime='low' and probability>=.90 and close_at-observed_at<=interval '120 seconds' and probability*contracts-cost_dollars-fee_dollars>=.03*contracts)
 or (strategy='moderate' and regime='normal' and probability>=.85 and close_at-observed_at<=interval '180 seconds' and probability*contracts-cost_dollars-fee_dollars>=.04*contracts)
 or (strategy='volatile' and regime='high' and probability>=.80 and close_at-observed_at<=interval '210 seconds' and probability*contracts-cost_dollars-fee_dollars>=.05*contracts))
);
create table public.scalper_paper_settlements_v198 (
 symbol text not null,strategy text not null,ticker text not null,
 result text not null check(result in ('yes','no')),
 payout_dollars numeric(12,4) not null check(payout_dollars between 0 and 500),
 settled_at timestamptz not null default clock_timestamp(),
 primary key(symbol,strategy,ticker),
 foreign key(symbol,strategy,ticker) references public.scalper_paper_trades_v198(symbol,strategy,ticker)
);
alter table public.scalper_paper_portfolios_v198 enable row level security;
alter table public.scalper_paper_trades_v198 enable row level security;
alter table public.scalper_paper_settlements_v198 enable row level security;
revoke all on public.scalper_paper_portfolios_v198,public.scalper_paper_trades_v198,public.scalper_paper_settlements_v198 from public,anon,authenticated,service_role;
grant select on public.scalper_paper_portfolios_v198,public.scalper_paper_trades_v198,public.scalper_paper_settlements_v198 to service_role;
create role scalper_paper_writer_v198 nologin noinherit;
grant scalper_paper_writer_v198 to current_user with set true, inherit false;
grant usage,create on schema public to scalper_paper_writer_v198;
grant select,update on public.scalper_paper_portfolios_v198 to scalper_paper_writer_v198;
grant select,insert on public.scalper_paper_trades_v198,public.scalper_paper_settlements_v198 to scalper_paper_writer_v198;
grant select on public.precision_scalper_evidence_v16 to scalper_paper_writer_v198;
create policy paper198_portfolio on public.scalper_paper_portfolios_v198 to scalper_paper_writer_v198 using(true) with check(true);
create policy paper198_trades on public.scalper_paper_trades_v198 to scalper_paper_writer_v198 using(true) with check(true);
create policy paper198_settlements on public.scalper_paper_settlements_v198 to scalper_paper_writer_v198 using(true) with check(true);
create policy paper198_evidence on public.precision_scalper_evidence_v16 for select to scalper_paper_writer_v198 using(true);

create function public.scalper_paper_enter_v198(p_symbol text,p_strategy text,p_ticker text,p_model text,p_source text,p_regime text,p_side text,
 p_probability numeric,p_observed_at timestamptz,p_close_at timestamptz,p_levels jsonb,p_book_age_ms integer,p_lag_p90_ms integer,p_spot_age_ms integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare equity numeric; peak numeric; exposure numeric; loss numeric; day_equity numeric; budget numeric; edge numeric;
 now_at timestamptz; day_start timestamptz; lvl jsonb; price numeric; size numeric; prev numeric:=0; take integer; n integer:=0;
 spent numeric:=0; fee numeric:=0; lvl_fee numeric; used jsonb:='[]'::jsonb; best numeric; i integer:=0; age_ms integer;
begin
 perform 1 from public.scalper_paper_portfolios_v198 where symbol=p_symbol and strategy=p_strategy for update;
 if not found then return false; end if;
 now_at:=clock_timestamp();
 day_start:=date_trunc('day',now_at at time zone 'America/New_York') at time zone 'America/New_York';
 if p_observed_at is null or p_close_at is null or p_observed_at>now_at or p_observed_at<now_at-interval '2 seconds' or p_close_at<=now_at then return false; end if;
 age_ms:=p_book_age_ms+ceil(extract(epoch from now_at-p_observed_at)*1000)::integer;
 if p_book_age_ms is null or p_book_age_ms<0 or age_ms>1000 or p_spot_age_ms is null or p_spot_age_ms<0 then return false; end if;
 if p_probability is null or p_side not in ('yes','no') then return false; end if;
 if jsonb_typeof(p_levels)<>'array' or jsonb_array_length(p_levels) not between 1 and 50 then return false; end if;
 if exists(select 1 from public.scalper_paper_trades_v198 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker)
  or exists(select 1 from public.precision_scalper_evidence_v16 where ticker=p_ticker) then return false; end if;
 edge:=case p_strategy when 'conservative' then .03 when 'moderate' then .04 else .05 end;
 select 100+coalesce(sum(case when s.ticker is not null then s.payout_dollars-t.total_dollars else 0 end),0),
  coalesce(sum(case when s.ticker is null then t.total_dollars else 0 end),0),
  coalesce(sum(case when s.settled_at>=day_start then greatest(t.total_dollars-s.payout_dollars,0) else 0 end),0)
 into equity,exposure,loss from public.scalper_paper_trades_v198 t left join public.scalper_paper_settlements_v198 s using(symbol,strategy,ticker)
 where t.symbol=p_symbol and t.strategy=p_strategy;
 select greatest(100,coalesce(max(running),100)) into peak from
  (select 100+sum(s.payout_dollars-t.total_dollars) over(order by s.settled_at,s.ticker rows unbounded preceding) running
   from public.scalper_paper_trades_v198 t join public.scalper_paper_settlements_v198 s using(symbol,strategy,ticker)
   where t.symbol=p_symbol and t.strategy=p_strategy) history;
 select 100+coalesce(sum(s.payout_dollars-t.total_dollars),0) into day_equity
  from public.scalper_paper_trades_v198 t join public.scalper_paper_settlements_v198 s using(symbol,strategy,ticker)
  where t.symbol=p_symbol and t.strategy=p_strategy and s.settled_at<day_start;
 budget:=least(equity/10, equity-exposure,
  greatest(0,day_equity)*(case p_strategy when 'conservative' then 5 when 'moderate' then 10 else 15 end)/100-loss-exposure,
  peak*(case p_strategy when 'conservative' then 5 when 'moderate' then 10 else 20 end)/100-(peak-equity)-exposure);
 if budget<=0 then return false; end if;
 -- Walk the ladder cheapest first. Stop at the first level whose per-contract edge after fee is too thin.
 for lvl in select value from jsonb_array_elements(p_levels) loop
  i:=i+1;
  if jsonb_typeof(lvl)<>'array' or jsonb_array_length(lvl)<>2 then return false; end if;
  price:=(lvl->>0)::numeric; size:=(lvl->>1)::numeric;
  if price is null or size is null or price<=0 or price>=1 or size<=0 or price<prev then return false; end if;
  if i=1 then best:=price; end if;
  prev:=price;
  exit when n>=500 or p_probability-price-.07*price*(1-price)<edge;
  take:=least(floor(size)::integer,500-n,floor((budget-spent-fee)/(price+.07*price*(1-price)))::integer);
  loop
   exit when take<=0;
   lvl_fee:=ceil(.07*take*price*(1-price)*100)/100;
   exit when spent+fee+take*price+lvl_fee<=budget;
   take:=take-1;
  end loop;
  exit when take<=0;
  -- Edge must hold for this level with its rounded fee; otherwise stop before it (earlier levels stand).
  exit when p_probability*take-take*price-lvl_fee<edge*take;
  spent:=spent+take*price; fee:=fee+lvl_fee; n:=n+take;
  used:=used||jsonb_build_array(jsonb_build_array(price,take));
 end loop;
 if n<=0 or best is null then return false; end if;
 if p_probability*n-spent-fee<edge*n then return false; end if;
 insert into public.scalper_paper_trades_v198(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,
  best_ask,avg_price,contracts,cost_dollars,fee_dollars,levels_used,book_age_ms,lag_p90_ms,spot_age_ms)
 values(p_symbol,p_strategy,p_ticker,p_model,p_source,p_regime,p_side,p_probability,p_observed_at,p_close_at,now_at,
  best,round(spent/n,6),n,spent,fee,used,age_ms,p_lag_p90_ms,p_spot_age_ms);
 return true;
end $$;

create function public.scalper_paper_settle_v198(p_symbol text,p_strategy text,p_ticker text)
returns boolean language plpgsql security definer set search_path='' as $$
declare t public.scalper_paper_trades_v198%rowtype; e public.precision_scalper_evidence_v16%rowtype;
begin
 perform 1 from public.scalper_paper_portfolios_v198 where symbol=p_symbol and strategy=p_strategy for update;
 if not found then return false; end if;
 select * into t from public.scalper_paper_trades_v198 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker;
 if not found or exists(select 1 from public.scalper_paper_settlements_v198 where symbol=p_symbol and strategy=p_strategy and ticker=p_ticker) then return false; end if;
 select * into e from public.precision_scalper_evidence_v16 where ticker=p_ticker;
 if not found or e.close_at is distinct from t.close_at or e.result is null or e.result not in ('yes','no') or e.official_settlement_at is null or e.checked_at is null
  or e.official_settlement_at<t.close_at or e.checked_at<e.official_settlement_at or e.checked_at>clock_timestamp() or e.source_url is null
  or e.source_url not in ('https://external-api.kalshi.com/trade-api/v2/markets/'||p_ticker,'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||p_ticker) then return false; end if;
 insert into public.scalper_paper_settlements_v198(symbol,strategy,ticker,result,payout_dollars) values(p_symbol,p_strategy,p_ticker,e.result,case when e.result=t.side then t.contracts else 0 end);
 return true;
end $$;
revoke all on function public.scalper_paper_enter_v198(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,jsonb,integer,integer,integer),public.scalper_paper_settle_v198(text,text,text) from public,anon,authenticated;
grant execute on function public.scalper_paper_enter_v198(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,jsonb,integer,integer,integer),public.scalper_paper_settle_v198(text,text,text) to service_role;
alter function public.scalper_paper_enter_v198(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,jsonb,integer,integer,integer) owner to scalper_paper_writer_v198;
alter function public.scalper_paper_settle_v198(text,text,text) owner to scalper_paper_writer_v198;
revoke create on schema public from scalper_paper_writer_v198;
revoke scalper_paper_writer_v198 from current_user;
commit;
