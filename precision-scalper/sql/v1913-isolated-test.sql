\set ON_ERROR_STOP on
-- Ephemeral test cluster only, database must be named scalper_fixture.
do $$begin if current_database()<>'scalper_fixture' then raise exception 'Fixture database required'; end if; end$$;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role paper_migration_actor nologin createrole noinherit;
grant usage, create on schema public to paper_migration_actor with grant option;
set role paper_migration_actor;
set createrole_self_grant='';
\ir ../schema_v16.sql
\ir v188-paper-ledger.sql
\ir v189-paper-ledger.sql
\ir v198-live-book-paper.sql
\ir v199-demo-orders.sql
insert into public.precision_scalper_evidence_v16 values ('KXBTC15M-OLD',now(), 'yes',now(),now(),'https://external-api.kalshi.com/trade-api/v2/markets/KXBTC15M-OLD');
\ir v1913-read-and-demo.sql
reset role;

do $$
declare k text; i integer; c timestamptz:=clock_timestamp()-interval '1 minute'; entered timestamptz:=c-interval '45 seconds';
begin
 if (select count(*) from public.precision_scalper_evidence_v16)<>1 then raise exception 'Legacy evidence changed'; end if;
 for i in 1..4 loop
  k:='KXBTC15M-MIG'||i;
  insert into public.precision_scalper_evidence_v16 values(k,c,'yes',c,c,
   'https://external-api'||case when i>2 then '-read' else '' end||'.kalshi.com/trade-api/v2/'||case when i%2=0 then 'historical/' else '' end||'markets/'||k);
  insert into public.scalper_paper_trades_v188(symbol,ticker,model,source,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
   values('BTC',k,'fixture','fixture','yes',.95,entered,c,entered,80,1,2);
  insert into public.scalper_paper_trades_v189(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
   values('BTC','conservative',k,'fixture','fixture','low','yes',.95,entered,c,entered,80,1,2);
  insert into public.scalper_paper_trades_v198(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,best_ask,avg_price,contracts,cost_dollars,fee_dollars,levels_used,book_age_ms,spot_age_ms)
   values('BTC','conservative',k,'fixture','fixture','low','yes',.95,entered,c,entered,.80,.80,1,.80,.02,'[[0.80,1]]',100,200);
 end loop;
 begin
  insert into public.precision_scalper_evidence_v16 values('KXBTC15M-BAD',c,'yes',c,c,'https://external-api-read.kalshi.com/trade-api/v2/markets/OTHER');
  raise exception 'Wrong ticker accepted';
 exception when check_violation then null; end;
 begin
  insert into public.precision_scalper_evidence_v16 values('KXBTC15M-BAD',c,'yes',c,c,'https://external-api-read.demo.kalshi.co/trade-api/v2/markets/KXBTC15M-BAD');
  raise exception 'Demo source accepted';
 exception when check_violation then null; end;
end $$;
set role service_role;
do $$
declare k text; i integer;
begin
 for i in 1..4 loop
  k:='KXBTC15M-MIG'||i;
  if not public.scalper_paper_settle_v188('BTC',k) or not public.scalper_paper_settle_v189('BTC','conservative',k)
    or not public.scalper_paper_settle_v198('BTC','conservative',k) then raise exception 'Source refused %',i; end if;
  if public.scalper_paper_settle_v188('BTC',k) or public.scalper_paper_settle_v189('BTC','conservative',k)
    or public.scalper_paper_settle_v198('BTC','conservative',k) then raise exception 'Duplicate award'; end if;
 end loop;
 if (select sum(payout_cents) from public.scalper_paper_settlements_v188)<>400
   or (select sum(payout_cents) from public.scalper_paper_settlements_v189)<>400
   or (select sum(payout_dollars) from public.scalper_paper_settlements_v198)<>4 then raise exception 'Payout incorrect'; end if;
end $$;
reset role;
create function public.fixture_check(n int, k text) returns text language sql as $$
 select public.scalper_demo_reserve_v199('verification','BTC',k,'yes',null,null,clock_timestamp(),clock_timestamp()+interval '90 seconds',
 '{"bestAsk":0.5,"ageMs":10,"levels":[[0.5,1]]}','{"bestAsk":0.999,"ageMs":10,"levels":[[0.999,2]]}',.999,n,'scalper199-000000000000000000000001');
$$;
do $$begin
 if public.fixture_check(1,'KXBTC15M-TEST')<>'STOPPED' then raise exception 'Stop bypassed'; end if;
 update public.scalper_demo_control_v199 set stopped=false;
 if public.fixture_check(1,'KXBTC15M-TEST')<>'VERIFY_BLOCKED' then raise exception 'No permit'; end if;
 update public.scalper_demo_control_v199 set verify_until=now()+interval '5 minutes',max_daily_loss_dollars=1;
 if public.fixture_check(1,'KXBTC15M-TEST')<>'DAILY_LOSS_CAP' then raise exception 'Fee unreserved'; end if;
 update public.scalper_demo_control_v199 set max_daily_loss_dollars=5;
 if public.fixture_check(2,'KXBTC15M-TEST')<>'VERIFY_BLOCKED' then raise exception 'Size'; end if;
end $$;
set role service_role;
do $$begin
 if public.fixture_check(1,'KXBTC15M-TEST')<>'RESERVED' then raise exception 'Missing reservation'; end if;
 if public.fixture_check(1,'KXBTC15M-TEST2')<>'DUPLICATE' then raise exception 'Repeated verification'; end if;
 update public.scalper_demo_orders_v199 set verified_fill_count=1,verified_at=now() where strategy='verification';
 begin
  update public.scalper_demo_control_v199 set verify_until=now();
  raise exception 'Service can arm verification';
 exception when insufficient_privilege then null; end;
end $$;
reset role;
\echo SCALPER_MIGRATION_AND_PROBE_TESTS_OK

-- Prior definitive shard rejection, recorded before the migration.
update public.scalper_demo_control_v199 set verify_until=null;
update public.scalper_demo_orders_v199 set status='REJECTED',error='Kalshi demo HTTP 404 insufficient_shard_balance',
 verified_fill_count=null,verified_at=null where strategy='verification';
set role paper_migration_actor;
\ir v1914-shard-check.sql
reset role;
do $$begin
 if (select count(*) from public.scalper_demo_orders_v199 where retired_check)<>1 then raise exception 'History'; end if;
 if public.fixture_check(1,'KXBTC15M-FRESH')<>'VERIFY_BLOCKED' then raise exception 'No permit'; end if;
 update public.scalper_demo_control_v199 set verify_until=clock_timestamp()+interval '3 minutes';
end $$;
set role service_role;
do $$declare i uuid:=gen_random_uuid(); j uuid:=gen_random_uuid();
begin
 insert into public.scalper_demo_claim_v1914(id,setup_id,claim_id) values(1,i,j) on conflict do nothing;
 insert into public.scalper_demo_claim_v1914(id,setup_id,claim_id) values(1,i,gen_random_uuid()) on conflict do nothing;
 if (select claim_id from public.scalper_demo_claim_v1914 where id=1)<>j then raise exception 'Claim replaced'; end if;
 begin
  update public.scalper_demo_orders_v199 set retired_check=false;
  raise exception 'Worker can release reservation';
 exception when insufficient_privilege then null; end;
 if public.fixture_check(1,'KXBTC15M-TEST')<>'DUPLICATE' then raise exception 'Reused old market'; end if;
 if public.scalper_demo_reserve_v199('verification','BTC','KXBTC15M-FRESH','yes',null,null,clock_timestamp(),clock_timestamp()+interval '90 seconds',
 '{"bestAsk":0.5,"ageMs":10,"levels":[[0.5,1]]}','{"bestAsk":0.999,"ageMs":10,"levels":[[0.999,2]]}',.999,1,'scalper199-000000000000000000000002')<>'RESERVED' then raise exception 'Missing replacement'; end if;
 update public.scalper_demo_orders_v199 set status='REJECTED',error='Kalshi demo HTTP 404 insufficient_shard_balance' where not retired_check;
 if public.fixture_check(1,'KXBTC15M-EXTRA')<>'DUPLICATE' then raise exception 'Third attempt'; end if;
end $$;
reset role;
\echo SCALPER_SHARD_RECOVERY_OK
