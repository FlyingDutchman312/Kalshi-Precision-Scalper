\set ON_ERROR_STOP on
-- Fixture only: never execute this file against production.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create table public.precision_scalper_evidence_v16(ticker text primary key,close_at timestamptz,result text,official_settlement_at timestamptz,checked_at timestamptz,source_url text);
grant select on public.precision_scalper_evidence_v16 to service_role;
-- Match managed PostgreSQL: CREATEROLE but no superuser or BYPASSRLS.
create role paper_migration_actor nologin createrole noinherit;
grant usage,create on schema public to paper_migration_actor with grant option;
alter table public.precision_scalper_evidence_v16 owner to paper_migration_actor;
alter table public.precision_scalper_evidence_v16 enable row level security;
set role paper_migration_actor;
set createrole_self_grant='';
\ir v188-paper-ledger.sql
reset role;
do $$
begin
 -- PostgreSQL 17 retains creator ADMIN membership; neither SET nor inherited access may remain.
 if pg_has_role('paper_migration_actor','scalper_paper_writer_v188','SET') or pg_has_role('paper_migration_actor','scalper_paper_writer_v188','USAGE') then raise exception 'Temporary effective privileges retained'; end if;
 if exists(select 1 from pg_auth_members m join pg_roles r on r.oid=m.roleid join pg_roles u on u.oid=m.member where r.rolname='scalper_paper_writer_v188' and u.rolname='paper_migration_actor' and (m.set_option or m.inherit_option or not m.admin_option)) then raise exception 'Unexpected residual membership'; end if;
 if has_schema_privilege('scalper_paper_writer_v188','public','CREATE') then raise exception 'Temporary CREATE retained'; end if;
 if (select rolcanlogin or rolsuper or rolbypassrls from pg_roles where rolname='scalper_paper_writer_v188') then raise exception 'Writer role elevated'; end if;
end $$;
do $$
begin
 if (select count(*) from public.scalper_paper_portfolios_v188)<>6 then raise exception 'portfolio count'; end if;
 if has_table_privilege('anon','public.scalper_paper_trades_v188','SELECT') or has_table_privilege('authenticated','public.scalper_paper_settlements_v188','INSERT') then raise exception 'public permissions'; end if;
 if has_function_privilege('anon','public.scalper_paper_settle_v188(text,text)','EXECUTE') then raise exception 'public execute'; end if;
end $$;
set role service_role;
do $$
declare t timestamptz:=clock_timestamp(); i integer; ok boolean;
begin
 for i in 1..4 loop
 ok:=public.scalper_paper_enter_v188('BTC','KXBTC15M-TEST'||i,'fixture','fixture','yes',.95,t,t+interval '60 seconds',81,6,7);
 if ok is distinct from (i<=3) then raise exception 'risk bound failed %',i; end if;
 end loop;
 if public.scalper_paper_enter_v188('BTC','KXBTC15M-TEST1','fixture','fixture','yes',.95,t,t+interval '60 seconds',81,6,7) then raise exception 'duplicate entry'; end if;
 if public.scalper_paper_enter_v188('ETH','KXETH15M-STALE','fixture','fixture','yes',.95,t-interval '20 seconds',t+interval '60 seconds',81,6,7) then raise exception 'stale entry'; end if;
 if not public.scalper_paper_enter_v188('ETH','KXETH15M-TEST1','fixture','fixture','yes',.95,t,t+interval '60 seconds',81,6,7) then raise exception 'independent portfolio'; end if;
 if public.scalper_paper_settle_v188('BTC','KXBTC15M-TEST1') then raise exception 'settlement without evidence'; end if;
end $$;
reset role;
-- Historical fixture represents a previously entered trade, never a live backfill.
insert into public.scalper_paper_trades_v188(symbol,ticker,model,source,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
values('SOL','KXSOL15M-FIXTURE','fixture','fixture','yes',.95,now()-interval '120 seconds',now()-interval '60 seconds',now()-interval '119 seconds',81,6,7);
insert into public.precision_scalper_evidence_v16 values('KXSOL15M-FIXTURE',now()-interval '60 seconds','yes',now()-interval '30 seconds',now()-interval '20 seconds','https://external-api.kalshi.com/trade-api/v2/markets/KXSOL15M-FIXTURE');
-- Align exact timestamps across separate statements.
update public.precision_scalper_evidence_v16 e set close_at=t.close_at from public.scalper_paper_trades_v188 t where e.ticker=t.ticker;
set role service_role;
do $$
begin
 if not public.scalper_paper_settle_v188('SOL','KXSOL15M-FIXTURE') then raise exception 'valid settlement rejected'; end if;
 if public.scalper_paper_settle_v188('SOL','KXSOL15M-FIXTURE') then raise exception 'duplicate settlement'; end if;
 if (select payout_cents from public.scalper_paper_settlements_v188 where ticker='KXSOL15M-FIXTURE')<>600 then raise exception 'incorrect payout'; end if;
end $$;
reset role;
select 'Paper ledger assertions passed' as result;
