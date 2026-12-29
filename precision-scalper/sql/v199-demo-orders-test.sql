\set ON_ERROR_STOP on
-- Isolated PostgreSQL fixture only. Never run against production.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role paper_migration_actor nologin createrole noinherit;
grant usage,create on schema public to paper_migration_actor with grant option;
set role paper_migration_actor;
set createrole_self_grant='';
\ir v199-demo-orders.sql
reset role;
do $$
begin
 if has_table_privilege('service_role','public.scalper_demo_orders_v199','INSERT') or has_table_privilege('service_role','public.scalper_demo_orders_v199','DELETE')
  or has_table_privilege('service_role','public.scalper_demo_control_v199','UPDATE') or has_table_privilege('anon','public.scalper_demo_orders_v199','SELECT')
  or has_column_privilege('service_role','public.scalper_demo_orders_v199','limit_price','UPDATE') or not has_column_privilege('service_role','public.scalper_demo_orders_v199','status','UPDATE')
  then raise exception 'privileges'; end if;
 if pg_has_role('paper_migration_actor','scalper_demo_writer_v199','SET') or (select rolcanlogin or rolbypassrls from pg_roles where rolname='scalper_demo_writer_v199') then raise exception 'writer role'; end if;
end $$;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); c timestamptz:=clock_timestamp()+interval '90 seconds';
 prod jsonb:='{"bestAsk":0.86,"ageMs":120,"lagP90Ms":80,"levels":[[0.86,40]]}'; demo jsonb:='{"bestAsk":0.87,"ageMs":300,"lagP90Ms":90,"levels":[[0.87,10]]}';
begin
 if public.scalper_demo_reserve_v199('moderate','BTC','KXBTC15M-D1','yes',.95,.04,t,c,prod,demo,.90,5,'scalper199-000000000000000000000001')<>'STOPPED' then raise exception 'starts stopped'; end if;
end $$;
reset role;
update public.scalper_demo_control_v199 set stopped=false, max_daily_loss_dollars=10 where id=1;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); c timestamptz:=clock_timestamp()+interval '90 seconds';
 prod jsonb:='{"bestAsk":0.86,"ageMs":120,"lagP90Ms":80,"levels":[[0.86,40]]}'; demo jsonb:='{"bestAsk":0.87,"ageMs":300,"lagP90Ms":90,"levels":[[0.87,10]]}';
 r text;
begin
 r:=public.scalper_demo_reserve_v199('moderate','BTC','KXBTC15M-D1','yes',.95,.04,t,c,prod,demo,.90,5,'scalper199-000000000000000000000001');
 if r<>'RESERVED' then raise exception 'reserve %',r; end if;
 if public.scalper_demo_reserve_v199('moderate','BTC','KXBTC15M-D1','yes',.95,.04,t,c,prod,demo,.90,5,'scalper199-000000000000000000000002')<>'DUPLICATE' then raise exception 'duplicate'; end if;
 if public.scalper_demo_reserve_v199('volatile','BTC','KXBTC15M-D2','yes',.95,.04,t,c,prod,demo,.90,6,'scalper199-000000000000000000000003')<>'SIZE' then raise exception 'size'; end if;
 if public.scalper_demo_reserve_v199('volatile','BTC','KXBTC15M-D2','yes',.95,.04,t-interval '3 seconds',c,prod,demo,.90,5,'scalper199-000000000000000000000003')<>'STALE_DECISION' then raise exception 'stale decision'; end if;
 if public.scalper_demo_reserve_v199('volatile','BTC','KXBTC15M-D2','yes',.95,.04,t,c,prod,'{"bestAsk":0.87,"ageMs":1001,"levels":[]}',.90,5,'scalper199-000000000000000000000003')<>'STALE_DEMO_BOOK' then raise exception 'stale demo'; end if;
 if public.scalper_demo_reserve_v199('volatile','BTC','KXBTC15M-D2','yes',.95,.04,t,c,prod,demo,.92,5,'scalper199-000000000000000000000003')<>'LIMIT' then raise exception 'limit above edge'; end if;
 -- $4.50 already at risk of a $10 cap; another 5 @ 0.90 = $4.50 fits, a third does not.
 if public.scalper_demo_reserve_v199('volatile','ETH','KXETH15M-D3','no',.95,.04,t,c,prod,demo,.90,5,'scalper199-000000000000000000000004')<>'RESERVED' then raise exception 'second'; end if;
 if public.scalper_demo_reserve_v199('volatile','SOL','KXSOL15M-D4','no',.95,.04,t,c,prod,demo,.90,5,'scalper199-000000000000000000000005')<>'DAILY_LOSS_CAP' then raise exception 'loss cap'; end if;
 begin
  insert into public.scalper_demo_orders_v199(strategy,ticker,symbol,side,probability,edge,observed_at,close_at,prod_best_ask,prod_book_age_ms,prod_levels,demo_best_ask,demo_book_age_ms,demo_levels,limit_price,count_requested,client_order_id)
  values('moderate','KXBTC15M-X','BTC','yes',.95,.04,t,c,.8,1,'[]',.8,1,'[]',.8,1,'scalper199-000000000000000000000009');
  raise exception 'direct insert allowed';
 exception when insufficient_privilege then null; end;
 update public.scalper_demo_orders_v199 set status='SUBMITTED',demo_order_id='abc',filled_count=3 where client_order_id='scalper199-000000000000000000000001';
 if (select status from public.scalper_demo_orders_v199 where ticker='KXBTC15M-D1')<>'SUBMITTED' then raise exception 'update'; end if;
end $$;
reset role;
update public.scalper_demo_control_v199 set stopped=false, max_orders_per_hour=2, max_daily_loss_dollars=1000 where id=1;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); c timestamptz:=clock_timestamp()+interval '90 seconds';
 prod jsonb:='{"bestAsk":0.86,"ageMs":120,"levels":[]}'; demo jsonb:='{"bestAsk":0.87,"ageMs":300,"levels":[]}';
begin
 if public.scalper_demo_reserve_v199('volatile','XRP','KXXRP15M-D5','no',.95,.04,t,c,prod,demo,.90,1,'scalper199-000000000000000000000006')<>'HOURLY_CAP' then raise exception 'hourly cap'; end if;
end $$;
reset role;
-- Review follow-ups: stale production book; an order still open from the previous day counts against today's cap.
delete from public.scalper_demo_orders_v199;
insert into public.scalper_demo_orders_v199(strategy,ticker,symbol,side,probability,edge,observed_at,close_at,created_at,prod_best_ask,prod_book_age_ms,prod_levels,demo_best_ask,demo_book_age_ms,demo_levels,limit_price,count_requested,client_order_id,status)
values('moderate','KXBTC15M-YDAY','BTC','yes',.95,.04,now()-interval '1 day',now()-interval '1 day'+interval '90 seconds',now()-interval '1 day',.86,100,'[]',.87,100,'[]',.90,5,'scalper199-00000000000000000000000a','FILLED');
update public.scalper_demo_control_v199 set max_daily_loss_dollars=5, max_orders_per_hour=30 where id=1;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); c timestamptz:=clock_timestamp()+interval '90 seconds';
 demo jsonb:='{"bestAsk":0.87,"ageMs":300,"levels":[]}';
begin
 if public.scalper_demo_reserve_v199('volatile','XRP','KXXRP15M-D6','no',.95,.04,t,c,'{"bestAsk":0.86,"ageMs":1500,"levels":[]}',demo,.90,1,'scalper199-00000000000000000000000b')<>'STALE_PROD_BOOK' then raise exception 'stale prod book'; end if;
 if public.scalper_demo_reserve_v199('volatile','XRP','KXXRP15M-D6','no',.95,.04,t,c,'{"bestAsk":0.86,"ageMs":100,"levels":[]}',demo,.90,1,'scalper199-00000000000000000000000b')<>'DAILY_LOSS_CAP' then raise exception 'prior-day open order ignored'; end if;
end $$;
reset role;
\echo v199 demo journal tests passed
