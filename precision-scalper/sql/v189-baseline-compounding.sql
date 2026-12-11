-- Paper only. Additive policy change preserving all existing baseline trade and settlement rows.
begin;
-- Locate the exact old fixed-cost constraint without assuming its generated name.
do $$
declare names text[];
begin
 select array_agg(conname) into names from pg_constraint where conrelid='public.scalper_paper_trades_v188'::regclass and contype='c' and regexp_replace(pg_get_constraintdef(oid),'[[:space:]()]','','g')='CHECKprice_cents*contracts+fee_cents<=500';
 if coalesce(cardinality(names),0)<>1 then raise exception 'Expected exactly one legacy fixed-cost constraint'; end if;
 execute format('alter table public.scalper_paper_trades_v188 drop constraint %I',names[1]);
end $$;
-- Managed migration actor temporarily receives SET membership, not inherited privileges.
-- Remember the effective migration actor, which may differ from session_user.
select set_config('scalper.migration_actor',current_user,true);
grant scalper_paper_writer_v188 to current_user with set true, inherit false;
grant create on schema public to scalper_paper_writer_v188;
set local role scalper_paper_writer_v188;
create or replace function public.scalper_paper_enter_v188(p_symbol text,p_ticker text,p_model text,p_source text,p_side text,p_probability numeric,p_observed_at timestamptz,p_close_at timestamptz,p_price_cents integer,p_contracts integer,p_fee_cents integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare cash bigint; risk bigint; cost bigint; equity bigint; opening_equity bigint; budget bigint; n integer; fee integer; now_at timestamptz; day_start timestamptz;
begin
 perform 1 from public.scalper_paper_portfolios_v188 where symbol=p_symbol for update;
 if not found then raise exception 'Unknown portfolio'; end if;
 now_at:=clock_timestamp();
 day_start:=date_trunc('day',now_at at time zone 'America/New_York') at time zone 'America/New_York';
 if p_observed_at is null or p_close_at is null or p_observed_at>now_at or p_observed_at<now_at-interval '12 seconds' or p_close_at<=now_at then return false; end if;
 if exists(select 1 from public.scalper_paper_trades_v188 where symbol=p_symbol and ticker=p_ticker) then return false; end if;
 if exists(select 1 from public.precision_scalper_evidence_v16 where ticker=p_ticker) then return false; end if;
 if p_price_cents is null or p_price_cents not between 1 and 99 then return false; end if;
 select 10000-coalesce(sum(t.cost_cents),0)+coalesce(sum(s.payout_cents),0),
 coalesce(sum(case when s.ticker is null then t.cost_cents when s.settled_at>=day_start then greatest(t.cost_cents-s.payout_cents,0) else 0 end),0)
 into cash,risk from public.scalper_paper_trades_v188 t left join public.scalper_paper_settlements_v188 s using(symbol,ticker) where t.symbol=p_symbol;
 select 10000+coalesce(sum(s.payout_cents-t.cost_cents),0),
 10000+coalesce(sum(s.payout_cents-t.cost_cents) filter(where s.settled_at<day_start),0)
 into equity,opening_equity from public.scalper_paper_trades_v188 t join public.scalper_paper_settlements_v188 s using(symbol,ticker) where t.symbol=p_symbol;
 budget:=least(equity/10,cash,greatest(0,opening_equity)*15/100-risk);
 if budget<=0 then return false; end if;
 n:=least(500,budget/p_price_cents);
 while n>0 loop
  fee:=ceil(700::numeric*n*p_price_cents*(100-p_price_cents)/1000000);
  exit when n::bigint*p_price_cents+fee<=budget;
  n:=n-1;
 end loop;
 if n<=0 then return false; end if;
 cost:=n::bigint*p_price_cents+fee;
 if p_probability is null or p_probability*100*n<=cost then return false; end if;
 insert into public.scalper_paper_trades_v188(symbol,ticker,model,source,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
 values(p_symbol,p_ticker,p_model,p_source,p_side,p_probability,p_observed_at,p_close_at,now_at,p_price_cents,n,fee);
 return true;
end $$;
-- RESET ROLE would restore session_user, not necessarily the migration actor.
select set_config('role',current_setting('scalper.migration_actor'),true);
revoke create on schema public from scalper_paper_writer_v188;
-- Preserve creator ADMIN membership but explicitly remove effective SET and INHERIT access.
revoke scalper_paper_writer_v188 from current_user;
do $$
begin
 if pg_has_role(current_user,'scalper_paper_writer_v188','SET') or pg_has_role(current_user,'scalper_paper_writer_v188','USAGE') or has_schema_privilege('scalper_paper_writer_v188','public','CREATE') then raise exception 'Residual effective migration privilege: actor=%, SET=%, USAGE=%, CREATE=%',current_user,pg_has_role(current_user,'scalper_paper_writer_v188','SET'),pg_has_role(current_user,'scalper_paper_writer_v188','USAGE'),has_schema_privilege('scalper_paper_writer_v188','public','CREATE'); end if;
end $$;
commit;
