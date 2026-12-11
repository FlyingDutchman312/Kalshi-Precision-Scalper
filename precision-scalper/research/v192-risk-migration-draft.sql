-- V1.9.2 proposed additive migration; apply only after disposable PostgreSQL validation.
-- No portfolio, research, trade or settlement modifications.
begin;
do $$begin
 if has_schema_privilege('scalper_paper_writer_v189','public','CREATE') then raise exception 'unexpected schema CREATE privilege'; end if;
 if (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('scalper_paper_enter_v189','scalper_paper_settle_v189') and p.proowner='scalper_paper_writer_v189'::regrole)<>2 then raise exception 'unexpected existing function owner'; end if;
end$$;
-- Preserve the existing membership graph, including the admin-only grant.
create temporary table v192_membership_before on commit drop as
 select roleid,member,grantor,admin_option,inherit_option,set_option from pg_auth_members where roleid='scalper_paper_writer_v189'::regrole;
grant scalper_paper_writer_v189 to current_user with set true;
grant create on schema public to scalper_paper_writer_v189;
set local role scalper_paper_writer_v189;
CREATE OR REPLACE FUNCTION public.scalper_paper_enter_v189(p_symbol text, p_strategy text, p_ticker text, p_model text, p_source text, p_regime text, p_side text, p_probability numeric, p_observed_at timestamp with time zone, p_close_at timestamp with time zone, p_price_cents integer, p_contracts integer, p_fee_cents integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare cash bigint; equity bigint; peak bigint; exposure bigint; loss bigint; cost bigint; now_at timestamptz; day_start timestamptz; daily_cap bigint; dd_cap bigint; day_equity bigint; budget bigint; n integer; fee integer;
begin
 -- Row-lock serialization assumes fresh READ COMMITTED statement snapshots.
 if current_setting('transaction_isolation') <> 'read committed' then return false; end if;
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
 -- Row-lock serialization assumes fresh READ COMMITTED statement snapshots.
 if current_setting('transaction_isolation') <> 'read committed' then return false; end if;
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

reset role;
create table public.scalper_gate_batches_v192(
 batch_id uuid primary key,started_at timestamptz not null,ended_at timestamptz not null,
 counts jsonb not null,received_at timestamptz not null default clock_timestamp(),
 check(started_at<=ended_at),check(jsonb_typeof(counts)='object'),check(octet_length(counts::text)<=8192));
create index scalper_gate_batches_v192_ended on public.scalper_gate_batches_v192(ended_at);
alter table public.scalper_gate_batches_v192 enable row level security;
revoke all on public.scalper_gate_batches_v192 from public,anon,authenticated,service_role;
grant select on public.scalper_gate_batches_v192 to service_role;
grant select,insert,delete on public.scalper_gate_batches_v192 to scalper_paper_writer_v189;
create policy gate192_writer on public.scalper_gate_batches_v192 for all to scalper_paper_writer_v189 using(true) with check(true);
create function public.scalper_gate_batch_v192(p_batch_id uuid,p_started_at timestamptz,p_ended_at timestamptz,p_counts jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare existing public.scalper_gate_batches_v192%rowtype; k text; v jsonb; at_now timestamptz;
begin
 if current_setting('transaction_isolation') <> 'read committed' then return false; end if;
 perform pg_advisory_xact_lock(19220261211::bigint);
 at_now:=clock_timestamp();
 if p_batch_id is null or p_started_at is null or p_ended_at is null or p_started_at>p_ended_at or p_started_at<at_now-interval '7 days' or p_ended_at>at_now+interval '5 seconds' or p_counts is null or jsonb_typeof(p_counts)<>'object' or p_counts='{}'::jsonb or octet_length(p_counts::text)>8192 then return false; end if;
 for k,v in select key,value from jsonb_each(p_counts) loop
  if k !~ '^(BTC|ETH|SOL|XRP|BNB|DOGE):(REGIME_UNKNOWN_OR_EXTREME|REGIME_LOW|REGIME_NORMAL|REGIME_HIGH|OBSERVATION_INVALID|WINDOW|CONFIDENCE_BELOW_FLOOR|ACCOUNTING_ENTRY_GATE|CLIENT_EDGE_GATE|DUPLICATE_OR_RETRY_THROTTLE|PAPER_RPC_ACCEPTED|PAPER_RPC_REJECTED|PAPER_RPC_ERROR|SHADOW_CANDIDATE_NO_ENTRY)$' or jsonb_typeof(v)<>'number' or v::text !~ '^[1-9][0-9]{0,9}$' then return false; end if;
  if (v::text)::numeric>1000000000 then return false; end if;
 end loop;
 select * into existing from public.scalper_gate_batches_v192 where batch_id=p_batch_id;
 if found then return existing.started_at=p_started_at and existing.ended_at=p_ended_at and existing.counts=p_counts; end if;
 delete from public.scalper_gate_batches_v192 where ended_at<at_now-interval '7 days';
 if (select count(*) from public.scalper_gate_batches_v192)>=12000 then return false; end if;
 insert into public.scalper_gate_batches_v192(batch_id,started_at,ended_at,counts) values(p_batch_id,p_started_at,p_ended_at,p_counts);
 return true;
end$$;
create function public.scalper_risk_contract_v192() returns jsonb language sql immutable security invoker set search_path='' as $$select '{"version":"v192","startingCents":10000,"feeBps":700,"slippageCents":1,"maxContracts":500,"dayTimezone":"America/New_York","isolation":"read committed","policies":{"conservative":{"threshold":90,"windowSeconds":120,"allocationPct":10,"dailyLossPct":5,"drawdownPct":5,"edgeCents":3,"regime":"low"},"moderate":{"threshold":85,"windowSeconds":180,"allocationPct":10,"dailyLossPct":10,"drawdownPct":10,"edgeCents":4,"regime":"normal"},"volatile":{"threshold":80,"windowSeconds":210,"allocationPct":10,"dailyLossPct":15,"drawdownPct":20,"edgeCents":5,"regime":"high"}}}'::jsonb$$;
revoke all on function public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb),public.scalper_risk_contract_v192() from public,anon,authenticated,service_role;
alter function public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb) owner to scalper_paper_writer_v189;
set local role scalper_paper_writer_v189;
grant execute on function public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb) to service_role;
reset role;
grant execute on function public.scalper_risk_contract_v192() to service_role;
revoke create on schema public from scalper_paper_writer_v189;
revoke scalper_paper_writer_v189 from current_user;
do $$begin
 if exists(
 (select roleid,member,grantor,admin_option,inherit_option,set_option from pg_auth_members where roleid='scalper_paper_writer_v189'::regrole
 except select * from pg_temp.v192_membership_before)
 union all
 (select * from pg_temp.v192_membership_before except
 select roleid,member,grantor,admin_option,inherit_option,set_option from pg_auth_members where roleid='scalper_paper_writer_v189'::regrole)
 ) then raise exception 'role membership graph changed'; end if;
 if has_schema_privilege('scalper_paper_writer_v189','public','CREATE') or has_function_privilege('anon','public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb)','EXECUTE') or has_function_privilege('authenticated','public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb)','EXECUTE') or has_table_privilege('service_role','public.scalper_gate_batches_v192','INSERT') then raise exception 'permission gate failed'; end if;
end$$;
commit;
