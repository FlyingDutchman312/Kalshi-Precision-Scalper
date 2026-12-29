-- v1.9.9 Kalshi DEMO-exchange order journal (fake money). Additive. Nothing here can reach production Kalshi.
--
-- Every demo order is reserved here first, under a lock, by scalper_demo_reserve_v199, which refuses unless:
--   * the control row says stopped = false (it is created STOPPED; you switch it on deliberately),
--   * the order is small (max_contracts), the hourly order cap and the daily realized-loss cap are not hit,
--   * the same strategy has not already ordered this market, the decision is under 2 s old and the demo book under 1 s.
-- The worker then submits one immediate-or-cancel order and records the exchange's answer. Ambiguous outcomes are
-- marked UNKNOWN_RECONCILE and never retried; reconciliation reads them back from the demo account.
begin;
create table public.scalper_demo_control_v199 (
 id integer primary key check(id=1),
 stopped boolean not null default true,
 max_contracts integer not null default 5 check(max_contracts between 1 and 25),
 max_orders_per_hour integer not null default 30 check(max_orders_per_hour between 1 and 120),
 max_daily_loss_dollars numeric(10,2) not null default 25 check(max_daily_loss_dollars between 0 and 1000),
 updated_at timestamptz not null default clock_timestamp()
);
insert into public.scalper_demo_control_v199(id) values(1);
create table public.scalper_demo_orders_v199 (
 strategy text not null check(strategy in ('conservative','moderate','volatile')),
 ticker text not null check(ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'),
 symbol text not null check(symbol in ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 side text not null check(side in ('yes','no')),
 probability numeric not null check(probability between .5 and 1),
 edge numeric not null check(edge between 0 and .5),
 observed_at timestamptz not null,
 close_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 -- what the signal saw on production, and what the demo book showed when the order was sent
 prod_best_ask numeric(8,4) not null, prod_book_age_ms integer not null check(prod_book_age_ms between 0 and 1000), prod_lag_p90_ms integer, prod_levels jsonb not null,
 demo_best_ask numeric(8,4) not null, demo_book_age_ms integer not null check(demo_book_age_ms between 0 and 1000), demo_lag_p90_ms integer, demo_levels jsonb not null,
 limit_price numeric(8,4) not null check(limit_price>0 and limit_price<1),
 count_requested integer not null check(count_requested>=1),
 client_order_id text not null unique check(client_order_id ~ '^scalper199-[a-f0-9]{24}$'),
 status text not null default 'RESERVED' check(status in ('RESERVED','SUBMITTED','REJECTED','UNKNOWN_RECONCILE','FILLED','PARTIAL','NO_FILL','SETTLED')),
 demo_order_id text,
 exchange_status text,
 filled_count numeric(12,2),
 fill_cost_dollars numeric(12,4),
 fee_dollars numeric(12,4),
 avg_fill_price numeric(10,6),
 signal_to_send_ms integer,
 send_to_ack_ms integer,
 error text check(length(error)<=300),
 result text check(result in ('yes','no')),
 payout_dollars numeric(12,4),
 pnl_dollars numeric(12,4),
 settled_at timestamptz,
 primary key(strategy,ticker),
 check(observed_at<=created_at and created_at-observed_at<=interval '2 seconds' and created_at<close_at)
);
create index scalper_demo_orders_v199_open on public.scalper_demo_orders_v199(close_at) where status<>'SETTLED';
alter table public.scalper_demo_control_v199 enable row level security;
alter table public.scalper_demo_orders_v199 enable row level security;
revoke all on public.scalper_demo_control_v199,public.scalper_demo_orders_v199 from public,anon,authenticated,service_role;
grant select on public.scalper_demo_control_v199 to service_role;
-- The worker may read the journal and record exchange answers; it can never insert (only the RPC can) or delete.
grant select on public.scalper_demo_orders_v199 to service_role;
grant update(updated_at,status,demo_order_id,exchange_status,filled_count,fill_cost_dollars,fee_dollars,avg_fill_price,signal_to_send_ms,send_to_ack_ms,error,result,payout_dollars,pnl_dollars,settled_at)
 on public.scalper_demo_orders_v199 to service_role;
create policy demo199_service_read on public.scalper_demo_orders_v199 for select to service_role using(true);
create policy demo199_service_update on public.scalper_demo_orders_v199 for update to service_role using(true) with check(true);
create policy demo199_control_read on public.scalper_demo_control_v199 for select to service_role using(true);
create role scalper_demo_writer_v199 nologin noinherit;
grant scalper_demo_writer_v199 to current_user with set true, inherit false;
grant usage,create on schema public to scalper_demo_writer_v199;
grant select,update on public.scalper_demo_control_v199 to scalper_demo_writer_v199;
grant select,insert on public.scalper_demo_orders_v199 to scalper_demo_writer_v199;
create policy demo199_writer_control on public.scalper_demo_control_v199 to scalper_demo_writer_v199 using(true) with check(true);
create policy demo199_writer_orders on public.scalper_demo_orders_v199 to scalper_demo_writer_v199 using(true) with check(true);

create function public.scalper_demo_reserve_v199(p_strategy text,p_symbol text,p_ticker text,p_side text,p_probability numeric,p_edge numeric,
 p_observed_at timestamptz,p_close_at timestamptz,p_prod jsonb,p_demo jsonb,p_limit_price numeric,p_count integer,p_client_order_id text)
returns text language plpgsql security definer set search_path='' as $$
declare c public.scalper_demo_control_v199%rowtype; now_at timestamptz:=clock_timestamp(); day_start timestamptz; lost numeric; orders integer;
begin
 select * into c from public.scalper_demo_control_v199 where id=1 for update;
 if not found or c.stopped then return 'STOPPED'; end if;
 if p_count is null or p_count<1 or p_count>c.max_contracts then return 'SIZE'; end if;
 if p_observed_at is null or p_observed_at>now_at or p_observed_at<now_at-interval '2 seconds' or p_close_at is null or p_close_at<=now_at then return 'STALE_DECISION'; end if;
 if (p_demo->>'ageMs')::integer is null or (p_demo->>'ageMs')::integer not between 0 and 1000 then return 'STALE_DEMO_BOOK'; end if;
 if (p_prod->>'ageMs')::integer is null or (p_prod->>'ageMs')::integer not between 0 and 1000 then return 'STALE_PROD_BOOK'; end if;
 if p_limit_price is null or p_limit_price<=0 or p_limit_price>=1 or p_limit_price>p_probability-p_edge then return 'LIMIT'; end if;
 if exists(select 1 from public.scalper_demo_orders_v199 where strategy=p_strategy and ticker=p_ticker) then return 'DUPLICATE'; end if;
 select count(*) into orders from public.scalper_demo_orders_v199 where created_at>now_at-interval '1 hour';
 if orders>=c.max_orders_per_hour then return 'HOURLY_CAP'; end if;
 day_start:=date_trunc('day',now_at at time zone 'America/New_York') at time zone 'America/New_York';
 select coalesce(-sum(least(pnl_dollars,0)),0) into lost from public.scalper_demo_orders_v199 where settled_at>=day_start;
 -- Unresolved orders count against the cap at their full possible loss.
 select lost+coalesce(sum(count_requested*limit_price),0) into lost from public.scalper_demo_orders_v199
  where status in ('RESERVED','SUBMITTED','UNKNOWN_RECONCILE','FILLED','PARTIAL');   -- any day: still at risk until settled
 if lost+p_count*p_limit_price>c.max_daily_loss_dollars then return 'DAILY_LOSS_CAP'; end if;
 insert into public.scalper_demo_orders_v199(strategy,ticker,symbol,side,probability,edge,observed_at,close_at,created_at,updated_at,
  prod_best_ask,prod_book_age_ms,prod_lag_p90_ms,prod_levels,demo_best_ask,demo_book_age_ms,demo_lag_p90_ms,demo_levels,limit_price,count_requested,client_order_id)
 values(p_strategy,p_ticker,p_symbol,p_side,p_probability,p_edge,p_observed_at,p_close_at,now_at,now_at,
  (p_prod->>'bestAsk')::numeric,(p_prod->>'ageMs')::integer,(p_prod->>'lagP90Ms')::integer,coalesce(p_prod->'levels','[]'),
  (p_demo->>'bestAsk')::numeric,(p_demo->>'ageMs')::integer,(p_demo->>'lagP90Ms')::integer,coalesce(p_demo->'levels','[]'),
  p_limit_price,p_count,p_client_order_id);
 return 'RESERVED';
end $$;
revoke all on function public.scalper_demo_reserve_v199(text,text,text,text,numeric,numeric,timestamptz,timestamptz,jsonb,jsonb,numeric,integer,text) from public,anon,authenticated;
grant execute on function public.scalper_demo_reserve_v199(text,text,text,text,numeric,numeric,timestamptz,timestamptz,jsonb,jsonb,numeric,integer,text) to service_role;
alter function public.scalper_demo_reserve_v199(text,text,text,text,numeric,numeric,timestamptz,timestamptz,jsonb,jsonb,numeric,integer,text) owner to scalper_demo_writer_v199;
revoke create on schema public from scalper_demo_writer_v199;
revoke scalper_demo_writer_v199 from current_user;
commit;
-- To start demo trading after deploying:   update public.scalper_demo_control_v199 set stopped=false, updated_at=now() where id=1;
-- To stop immediately (checked before every order): update public.scalper_demo_control_v199 set stopped=true, updated_at=now() where id=1;
