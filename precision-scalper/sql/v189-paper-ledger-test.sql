\set ON_ERROR_STOP on
-- Isolated PostgreSQL fixture only. Never run against production.
\ir v188-paper-ledger-test.sql
set role paper_migration_actor;
\ir v189-paper-ledger.sql
reset role;
do $$
declare r record; f record;
begin
 if (select count(*) from public.scalper_paper_portfolios_v189)<>18 or (select count(*) from public.scalper_paper_portfolios_v188)<>6 then raise exception 'portfolio isolation'; end if;
 if exists(select symbol from public.scalper_paper_portfolios_v189 group by symbol having count(*)<>3 or sum(starting_cents)<>30000) then raise exception 'incorrect seed'; end if;
 for r in select oid,relrowsecurity from pg_class where relnamespace='public'::regnamespace and relname in ('scalper_paper_portfolios_v189','scalper_paper_trades_v189','scalper_paper_settlements_v189') loop
 if not r.relrowsecurity or has_table_privilege('anon',r.oid,'SELECT,INSERT,UPDATE,DELETE') or has_table_privilege('authenticated',r.oid,'SELECT,INSERT,UPDATE,DELETE') or has_table_privilege('service_role',r.oid,'INSERT,UPDATE,DELETE,TRUNCATE') or not has_table_privilege('service_role',r.oid,'SELECT') then raise exception 'table privilege failure'; end if;
 end loop;
 for f in select oid,proowner,prosecdef,proconfig from pg_proc where pronamespace='public'::regnamespace and proname in ('scalper_paper_enter_v189','scalper_paper_settle_v189') loop
 if pg_get_userbyid(f.proowner)<>'scalper_paper_writer_v189' or not f.prosecdef or not ('search_path=""'=any(f.proconfig)) or has_function_privilege('anon',f.oid,'EXECUTE') or has_function_privilege('authenticated',f.oid,'EXECUTE') or not has_function_privilege('service_role',f.oid,'EXECUTE') then raise exception 'RPC privilege failure'; end if;
 end loop;
 if pg_has_role('paper_migration_actor','scalper_paper_writer_v189','SET') or pg_has_role('paper_migration_actor','scalper_paper_writer_v189','USAGE') or pg_has_role('service_role','scalper_paper_writer_v189','MEMBER') or has_schema_privilege('scalper_paper_writer_v189','public','CREATE') or (select rolcanlogin or rolsuper or rolbypassrls or rolcreaterole from pg_roles where rolname='scalper_paper_writer_v189') then raise exception 'writer privilege failure'; end if;
end $$;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); i integer;
begin
 -- 3*81+4=247 cents; two conservative entries fit, third cannot.
 for i in 1..3 loop
 if public.scalper_paper_enter_v189('BTC','conservative','KXBTC15M-ISO'||i,'fixture','fixture','low','yes',.95,t,t+interval '60 seconds',81,3,4) is distinct from (i<=2) then raise exception 'conservative risk %',i; end if;
 end loop;
 if not public.scalper_paper_enter_v189('BTC','moderate','KXBTC15M-ISO1','fixture','fixture','normal','yes',.95,t,t+interval '60 seconds',81,4,5) then raise exception 'strategy isolation'; end if;
 if not public.scalper_paper_enter_v189('ETH','conservative','KXETH15M-ISO1','fixture','fixture','low','yes',.95,t,t+interval '60 seconds',81,3,4) then raise exception 'asset isolation'; end if;
 if public.scalper_paper_enter_v189('BTC','moderate','KXBTC15M-ISO1','fixture','fixture','normal','yes',.95,t,t+interval '60 seconds',81,4,5) then raise exception 'duplicate'; end if;
 if public.scalper_paper_enter_v189('SOL','volatile','KXSOL15M-STALE','fixture','fixture','high','yes',.95,t-interval '20 seconds',t+interval '60 seconds',81,6,7) then raise exception 'stale'; end if;
 if public.scalper_paper_settle_v189('BTC','conservative','KXBTC15M-ISO1') then raise exception 'missing official evidence'; end if;
 begin
 perform public.scalper_paper_enter_v189('SOL','conservative','KXSOL15M-BADREGIME','fixture','fixture','extreme','yes',.95,t,t+interval '60 seconds',81,3,4);
 raise exception 'invalid regime accepted';
 exception when check_violation then null; end;
end $$;
reset role;
-- Historical closed losses on a prior Eastern day: peak drawdown must survive daily reset.
insert into public.scalper_paper_trades_v189(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
select 'SOL','conservative','KXSOL15M-DD'||i,'fixture','fixture','low','yes',.95,now()-interval '2 days'-interval '120 seconds',now()-interval '2 days'-interval '60 seconds',now()-interval '2 days'-interval '119 seconds',81,3,4 from generate_series(1,2) i;
insert into public.scalper_paper_settlements_v189(symbol,strategy,ticker,result,payout_cents,settled_at)
select symbol,strategy,ticker,'no',0,close_at+interval '30 seconds' from public.scalper_paper_trades_v189 where ticker like 'KXSOL15M-DD%';
set role service_role;
do $$ begin
 if public.scalper_paper_enter_v189('SOL','conservative','KXSOL15M-DDNEXT','fixture','fixture','low','yes',.95,clock_timestamp(),clock_timestamp()+interval '60 seconds',81,3,4) then raise exception 'drawdown survived daily reset incorrectly'; end if;
end $$;
reset role;
-- Official settlement fixture with wrong source first, then valid evidence.
insert into public.scalper_paper_trades_v189(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
values('BNB','volatile','KXBNB15M-SETTLE','fixture','fixture','high','yes',.95,now()-interval '120 seconds',now()-interval '60 seconds',now()-interval '119 seconds',81,6,7);
insert into public.precision_scalper_evidence_v16
select ticker,close_at,'yes',close_at+interval '10 seconds',close_at+interval '20 seconds','https://invalid.example' from public.scalper_paper_trades_v189 where ticker='KXBNB15M-SETTLE';
set role service_role;
do $$ begin
 if public.scalper_paper_settle_v189('BNB','volatile','KXBNB15M-SETTLE') then raise exception 'invalid source accepted'; end if;
end $$;
reset role;
update public.precision_scalper_evidence_v16 set source_url='https://external-api.kalshi.com/trade-api/v2/markets/'||ticker where ticker='KXBNB15M-SETTLE';
set role service_role;
do $$ begin
 if not public.scalper_paper_settle_v189('BNB','volatile','KXBNB15M-SETTLE') or public.scalper_paper_settle_v189('BNB','volatile','KXBNB15M-SETTLE') then raise exception 'settlement idempotency'; end if;
 if (select payout_cents from public.scalper_paper_settlements_v189 where ticker='KXBNB15M-SETTLE')<>600 then raise exception 'settlement payout'; end if;
end $$;
reset role;
select 'V189 isolation, permissions, risk and settlement assertions passed' as result;
