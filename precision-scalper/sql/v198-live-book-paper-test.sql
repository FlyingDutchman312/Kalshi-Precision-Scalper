\set ON_ERROR_STOP on
-- Isolated PostgreSQL fixture only. Never run against production.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create table public.precision_scalper_evidence_v16(ticker text primary key,close_at timestamptz,result text,official_settlement_at timestamptz,checked_at timestamptz,source_url text);
grant select on public.precision_scalper_evidence_v16 to service_role;
create role paper_migration_actor nologin createrole noinherit;
grant usage,create on schema public to paper_migration_actor with grant option;
alter table public.precision_scalper_evidence_v16 owner to paper_migration_actor;
alter table public.precision_scalper_evidence_v16 enable row level security;
set role paper_migration_actor;
set createrole_self_grant='';
\ir v198-live-book-paper.sql
reset role;
do $$
declare r record; f record;
begin
 if (select count(*) from public.scalper_paper_portfolios_v198)<>18 then raise exception 'portfolio seed'; end if;
 for r in select oid,relrowsecurity from pg_class where relnamespace='public'::regnamespace and relname in ('scalper_paper_portfolios_v198','scalper_paper_trades_v198','scalper_paper_settlements_v198') loop
  if not r.relrowsecurity or has_table_privilege('anon',r.oid,'SELECT,INSERT,UPDATE,DELETE') or has_table_privilege('authenticated',r.oid,'SELECT,INSERT,UPDATE,DELETE')
   or has_table_privilege('service_role',r.oid,'INSERT,UPDATE,DELETE,TRUNCATE') or not has_table_privilege('service_role',r.oid,'SELECT') then raise exception 'table privilege failure'; end if;
 end loop;
 for f in select oid,proowner,prosecdef,proconfig from pg_proc where pronamespace='public'::regnamespace and proname in ('scalper_paper_enter_v198','scalper_paper_settle_v198') loop
  if pg_get_userbyid(f.proowner)<>'scalper_paper_writer_v198' or not f.prosecdef or not ('search_path=""'=any(f.proconfig)) or has_function_privilege('anon',f.oid,'EXECUTE')
   or has_function_privilege('authenticated',f.oid,'EXECUTE') or not has_function_privilege('service_role',f.oid,'EXECUTE') then raise exception 'RPC privilege failure'; end if;
 end loop;
 if pg_has_role('paper_migration_actor','scalper_paper_writer_v198','SET') or pg_has_role('paper_migration_actor','scalper_paper_writer_v198','USAGE')
  or has_schema_privilege('scalper_paper_writer_v198','public','CREATE') or (select rolcanlogin or rolsuper or rolbypassrls from pg_roles where rolname='scalper_paper_writer_v198') then raise exception 'writer privilege failure'; end if;
end $$;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); c timestamptz:=clock_timestamp()+interval '60 seconds'; r record;
 lv jsonb:='[[0.80,5],[0.85,20],[0.93,100]]';
begin
 -- Conservative budget is $5 (5% daily-loss and drawdown caps bind before the 10% allocation).
 -- 5 @ 0.80 (+0.06 fee) + 1 @ 0.85 (+0.01 fee) = $4.92; 0.93 would be too thin for a 3 cent edge after fee anyway.
 if not public.scalper_paper_enter_v198('BTC','conservative','KXBTC15M-W1','m','s','low','yes',.95,t,c,lv,120,80,500) then raise exception 'walk entry rejected'; end if;
 select * into r from public.scalper_paper_trades_v198 where ticker='KXBTC15M-W1';
 if r.contracts<>6 or r.cost_dollars<>4.85 or r.fee_dollars<>.07 or r.best_ask<>.80 or r.avg_price<>.808333 or r.levels_used<>'[[0.80,5],[0.85,1]]'::jsonb or r.book_age_ms not between 120 and 400 then
  raise exception 'walk result % % % % %',r.contracts,r.cost_dollars,r.fee_dollars,r.avg_price,r.levels_used; end if;
 if public.scalper_paper_enter_v198('BTC','conservative','KXBTC15M-W1','m','s','low','yes',.95,t,c,lv,120,80,500) then raise exception 'duplicate accepted'; end if;
 if public.scalper_paper_enter_v198('ETH','conservative','KXETH15M-STALEBOOK','m','s','low','yes',.95,t,c,lv,1001,80,500) then raise exception 'stale book accepted'; end if;
 if public.scalper_paper_enter_v198('ETH','conservative','KXETH15M-SLOW','m','s','low','yes',.95,t-interval '3 seconds',c,lv,100,80,500) then raise exception 'slow decision accepted'; end if;
 if public.scalper_paper_enter_v198('ETH','conservative','KXETH15M-THIN','m','s','low','yes',.95,t,c,'[[0.93,100]]',100,80,500) then raise exception 'thin edge accepted'; end if;
 if public.scalper_paper_enter_v198('ETH','conservative','KXETH15M-UNSORTED','m','s','low','yes',.95,t,c,'[[0.85,1],[0.80,1]]',100,80,500) then raise exception 'unsorted accepted'; end if;
 if public.scalper_paper_enter_v198('ETH','conservative','KXETH15M-EMPTY','m','s','low','yes',.95,t,c,'[]',100,80,500) then raise exception 'empty accepted'; end if;
 -- Thin top-of-book: only 2 contracts available, so only 2 are bought (v189 would have assumed the whole size).
 if not public.scalper_paper_enter_v198('SOL','volatile','KXSOL15M-THINTOP','m','s','high','no',.95,t,c,'[[0.60,2]]',10,null,500) then raise exception 'thin top rejected'; end if;
 if (select contracts from public.scalper_paper_trades_v198 where ticker='KXSOL15M-THINTOP')<>2 then raise exception 'depth not respected'; end if;
 if public.scalper_paper_settle_v198('BTC','conservative','KXBTC15M-W1') then raise exception 'settled without evidence'; end if;
 -- Review finding 7: a level whose edge only holds before fee rounding is left out, and does not sink the entry.
 if not public.scalper_paper_enter_v198('XRP','volatile','KXXRP15M-ROUND1','m','s','high','yes',.90,t,c,'[[0.80,10],[0.8405,1]]',10,null,500) then raise exception 'round1 rejected'; end if;
 if (select levels_used from public.scalper_paper_trades_v198 where ticker='KXXRP15M-ROUND1')<>'[[0.80,10]]'::jsonb then raise exception 'thin rounded level included'; end if;
 if not public.scalper_paper_enter_v198('DOGE','volatile','KXDOGE15M-ROUND2','m','s','high','yes',.8625,t,c,'[[0.80,10],[0.801,1]]',10,null,500) then raise exception 'small trailing level sank entry'; end if;
 -- Review finding 8: book age is counted up to the write, not just to the decision.
 if public.scalper_paper_enter_v198('BNB','volatile','KXBNB15M-AGED','m','s','high','yes',.95,t-interval '600 milliseconds',c,lv,500,null,500) then raise exception 'book aged past 1 s accepted'; end if;
 begin
  perform public.scalper_paper_enter_v198('XRP','conservative','KXXRP15M-BADREGIME','m','s','extreme','yes',.95,t,c,lv,100,80,500);
  raise exception 'invalid regime accepted';
 exception when check_violation then null; end;
end $$;
reset role;
-- Settlement: a closed trade (inserted directly; entry RPCs only accept open markets) plus official evidence.
insert into public.scalper_paper_trades_v198(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,best_ask,avg_price,contracts,cost_dollars,fee_dollars,levels_used,book_age_ms,lag_p90_ms,spot_age_ms)
values('ETH','moderate','KXETH15M-DONE','m','s','normal','no',.95,now()-interval '5 minutes',now()-interval '4 minutes',now()-interval '5 minutes',.80,.80,4,3.20,.04,'[[0.8,4]]',50,40,300);
insert into public.precision_scalper_evidence_v16 select ticker,close_at,'no',close_at+interval '1 minute',close_at+interval '2 minutes','https://external-api.kalshi.com/trade-api/v2/markets/'||ticker from public.scalper_paper_trades_v198 where ticker='KXETH15M-DONE';
set role service_role;
do $$
begin
 if not public.scalper_paper_settle_v198('ETH','moderate','KXETH15M-DONE') then raise exception 'settlement rejected'; end if;
 if public.scalper_paper_settle_v198('ETH','moderate','KXETH15M-DONE') then raise exception 'double settlement'; end if;
 if (select payout_dollars from public.scalper_paper_settlements_v198 where ticker='KXETH15M-DONE')<>4 then raise exception 'payout'; end if;
end $$;
reset role;
\echo v198 ledger tests passed
