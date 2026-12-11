-- Disposable PostgreSQL fixture, schema copied from read-only production introspection. No production records.
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role scalper_paper_writer_v189 nologin;
grant usage on schema public to anon,authenticated,service_role,scalper_paper_writer_v189;
create table public.precision_scalper_evidence_v16 (
ticker text not null,
close_at timestamp with time zone not null,
result text not null,
official_settlement_at timestamp with time zone not null,
checked_at timestamp with time zone not null,
source_url text not null,
constraint precision_scalper_evidence_v16_check CHECK (((close_at <= official_settlement_at) AND (official_settlement_at <= checked_at))),
constraint precision_scalper_evidence_v16_check1 CHECK (((source_url = ('https://external-api.kalshi.com/trade-api/v2/markets/'::text || ticker)) OR (source_url = ('https://external-api.kalshi.com/trade-api/v2/historical/markets/'::text || ticker)))),
constraint precision_scalper_evidence_v16_pkey PRIMARY KEY (ticker),
constraint precision_scalper_evidence_v16_result_check CHECK ((result = ANY (ARRAY['yes'::text, 'no'::text]))),
constraint precision_scalper_evidence_v16_ticker_check CHECK ((ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'::text))
);
alter table public.precision_scalper_evidence_v16 enable row level security;
create policy writer_fixture on public.precision_scalper_evidence_v16 for all to scalper_paper_writer_v189 using(true) with check(true);
grant select on public.precision_scalper_evidence_v16 to service_role,scalper_paper_writer_v189;
create table public.scalper_paper_portfolios_v189 (
symbol text not null,
strategy text not null,
starting_cents integer default 10000 not null,
constraint scalper_paper_portfolios_v189_pkey PRIMARY KEY (symbol, strategy),
constraint scalper_paper_portfolios_v189_starting_cents_check CHECK ((starting_cents = 10000)),
constraint scalper_paper_portfolios_v189_strategy_check CHECK ((strategy = ANY (ARRAY['conservative'::text, 'moderate'::text, 'volatile'::text]))),
constraint scalper_paper_portfolios_v189_symbol_check CHECK ((symbol = ANY (ARRAY['BTC'::text, 'ETH'::text, 'SOL'::text, 'XRP'::text, 'BNB'::text, 'DOGE'::text])))
);
alter table public.scalper_paper_portfolios_v189 enable row level security;
create policy writer_fixture on public.scalper_paper_portfolios_v189 for all to scalper_paper_writer_v189 using(true) with check(true);
grant select on public.scalper_paper_portfolios_v189 to service_role,scalper_paper_writer_v189;
create table public.scalper_paper_trades_v189 (
symbol text not null,
strategy text not null,
ticker text not null,
model text not null,
source text not null,
regime text not null,
side text not null,
probability numeric not null,
observed_at timestamp with time zone not null,
close_at timestamp with time zone not null,
entered_at timestamp with time zone default clock_timestamp() not null,
price_cents integer not null,
contracts integer not null,
fee_cents integer not null,
cost_cents integer generated always as (((price_cents * contracts) + fee_cents)) stored,
constraint scalper_paper_trades_v189_check CHECK ((ticker ~ (('^KX'::text || symbol) || '15M-[A-Z0-9-]+$'::text))),
constraint scalper_paper_trades_v189_check1 CHECK (((observed_at <= entered_at) AND (entered_at < close_at))),
constraint scalper_paper_trades_v189_check2 CHECK (((fee_cents)::numeric = ceil((((((700)::numeric * (contracts)::numeric) * (price_cents)::numeric) * ((100 - price_cents))::numeric) / (1000000)::numeric)))),
constraint scalper_paper_trades_v189_check3 CHECK ((((strategy = 'conservative'::text) AND (regime = 'low'::text) AND (probability >= 0.90) AND ((close_at - observed_at) <= '00:02:00'::interval) AND (((((probability * (100)::numeric) * (contracts)::numeric) - ((price_cents * contracts))::numeric) - (fee_cents)::numeric) >= ((3 * contracts))::numeric)) OR ((strategy = 'moderate'::text) AND (regime = 'normal'::text) AND (probability >= 0.85) AND ((close_at - observed_at) <= '00:03:00'::interval) AND (((((probability * (100)::numeric) * (contracts)::numeric) - ((price_cents * contracts))::numeric) - (fee_cents)::numeric) >= ((4 * contracts))::numeric)) OR ((strategy = 'volatile'::text) AND (regime = 'high'::text) AND (probability >= 0.80) AND ((close_at - observed_at) <= '00:03:30'::interval) AND (((((probability * (100)::numeric) * (contracts)::numeric) - ((price_cents * contracts))::numeric) - (fee_cents)::numeric) >= ((5 * contracts))::numeric)))),
constraint scalper_paper_trades_v189_contracts_check CHECK (((contracts >= 1) AND (contracts <= 500))),
constraint scalper_paper_trades_v189_model_check CHECK (((length(model) >= 1) AND (length(model) <= 200))),
constraint scalper_paper_trades_v189_pkey PRIMARY KEY (symbol, strategy, ticker),
constraint scalper_paper_trades_v189_price_cents_check CHECK (((price_cents >= 1) AND (price_cents <= 99))),
constraint scalper_paper_trades_v189_probability_check CHECK (((probability >= 0.8) AND (probability <= (1)::numeric))),
constraint scalper_paper_trades_v189_side_check CHECK ((side = ANY (ARRAY['yes'::text, 'no'::text]))),
constraint scalper_paper_trades_v189_source_check CHECK (((length(source) >= 1) AND (length(source) <= 200))),
constraint scalper_paper_trades_v189_symbol_strategy_fkey FOREIGN KEY (symbol, strategy) REFERENCES scalper_paper_portfolios_v189(symbol, strategy)
);
alter table public.scalper_paper_trades_v189 enable row level security;
create policy writer_fixture on public.scalper_paper_trades_v189 for all to scalper_paper_writer_v189 using(true) with check(true);
grant select on public.scalper_paper_trades_v189 to service_role,scalper_paper_writer_v189;
create table public.scalper_paper_settlements_v189 (
symbol text not null,
strategy text not null,
ticker text not null,
result text not null,
payout_cents integer not null,
settled_at timestamp with time zone default clock_timestamp() not null,
constraint scalper_paper_settlements_v189_payout_cents_check CHECK (((payout_cents >= 0) AND (payout_cents <= 50000))),
constraint scalper_paper_settlements_v189_pkey PRIMARY KEY (symbol, strategy, ticker),
constraint scalper_paper_settlements_v189_result_check CHECK ((result = ANY (ARRAY['yes'::text, 'no'::text]))),
constraint scalper_paper_settlements_v189_symbol_strategy_ticker_fkey FOREIGN KEY (symbol, strategy, ticker) REFERENCES scalper_paper_trades_v189(symbol, strategy, ticker)
);
alter table public.scalper_paper_settlements_v189 enable row level security;
create policy writer_fixture on public.scalper_paper_settlements_v189 for all to scalper_paper_writer_v189 using(true) with check(true);
grant select on public.scalper_paper_settlements_v189 to service_role,scalper_paper_writer_v189;
grant update on public.scalper_paper_portfolios_v189 to scalper_paper_writer_v189;
grant insert on public.scalper_paper_trades_v189,public.scalper_paper_settlements_v189 to scalper_paper_writer_v189;
CREATE OR REPLACE FUNCTION public.scalper_paper_enter_v189(p_symbol text, p_strategy text, p_ticker text, p_model text, p_source text, p_regime text, p_side text, p_probability numeric, p_observed_at timestamp with time zone, p_close_at timestamp with time zone, p_price_cents integer, p_contracts integer, p_fee_cents integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$
;

CREATE OR REPLACE FUNCTION public.scalper_paper_settle_v189(p_symbol text, p_strategy text, p_ticker text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$
;
grant create on schema public to scalper_paper_writer_v189;
alter function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer) owner to scalper_paper_writer_v189;
revoke all on function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer) from public,anon,authenticated,service_role;
grant execute on function public.scalper_paper_enter_v189(text,text,text,text,text,text,text,numeric,timestamptz,timestamptz,integer,integer,integer) to service_role;
alter function public.scalper_paper_settle_v189(text,text,text) owner to scalper_paper_writer_v189;
revoke all on function public.scalper_paper_settle_v189(text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.scalper_paper_settle_v189(text,text,text) to service_role;
revoke create on schema public from scalper_paper_writer_v189;
insert into public.scalper_paper_portfolios_v189(symbol,strategy) select s,p from unnest(array['BTC','ETH','SOL','XRP','BNB','DOGE']) s cross join unnest(array['conservative','moderate','volatile']) p;
