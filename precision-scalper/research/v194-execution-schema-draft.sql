-- Research migration candidate. Apply only after production-specific review.
begin;
create role scalper_exec_owner_v194 nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role scalper_exec_writer_v194 nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role scalper_exec_auditor_v194 nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role scalper_exec_login_v194 nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2 password null;
grant scalper_exec_writer_v194 to scalper_exec_login_v194 with inherit false, set true, admin false;
-- Grant SET before CREATE SCHEMA AUTHORIZATION; production installers are not superusers.
grant scalper_exec_owner_v194 to current_user with set true, inherit false;
create schema scalper_execution_private authorization scalper_exec_owner_v194;
set local role scalper_exec_owner_v194;
revoke all on schema scalper_execution_private from public,anon,authenticated,service_role;
grant usage on schema scalper_execution_private to scalper_exec_writer_v194,scalper_exec_auditor_v194;
create table scalper_execution_private.candidate_evidence (
 symbol text not null check(symbol in ('BTC','BNB','ETH','SOL','XRP','DOGE')),
 ticker text not null check(length(ticker)<=120 and ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$')),
 strategy text not null check(strategy in ('conservative','moderate','volatile')),
 algorithm_version text not null check(algorithm_version='v193-b1af621-rest-v1'),
 source_kind text not null check(source_kind='rest_indicative'),
 close_at timestamptz not null,observed_at timestamptz not null check(observed_at<close_at),
 received_at timestamptz not null default clock_timestamp(),
 reason text not null check(length(reason) between 1 and 80),
 canonical_payload text not null check(octet_length(canonical_payload) between 2 and 4096 and jsonb_typeof(canonical_payload::jsonb)='object'),
 payload_sha256 text not null check(payload_sha256=encode(sha256(convert_to(canonical_payload,'UTF8')),'hex')),
 primary key(symbol,ticker,strategy,algorithm_version,source_kind)
);
alter table scalper_execution_private.candidate_evidence enable row level security;
revoke all on scalper_execution_private.candidate_evidence from public,anon,authenticated,service_role,scalper_exec_writer_v194;
grant select on scalper_execution_private.candidate_evidence to scalper_exec_auditor_v194;
create policy execution_auditor_read on scalper_execution_private.candidate_evidence for select to scalper_exec_auditor_v194 using(true);
create index candidate_evidence_received_idx on scalper_execution_private.candidate_evidence(received_at);
create table scalper_execution_private.capacity(singleton boolean primary key default true check(singleton),rows_used integer not null check(rows_used between 0 and 12096),bytes_used bigint not null check(bytes_used between 0 and 8388608));
insert into scalper_execution_private.capacity values(true,0,0);
alter table scalper_execution_private.capacity enable row level security;
revoke all on scalper_execution_private.capacity from public,anon,authenticated,service_role,scalper_exec_writer_v194;
grant select on scalper_execution_private.capacity to scalper_exec_auditor_v194;
create policy capacity_auditor_read on scalper_execution_private.capacity for select to scalper_exec_auditor_v194 using(true);
create function scalper_execution_private.append_evidence(p_payload text,p_sha text) returns text
language plpgsql security definer set search_path='' as $$
declare j jsonb;c jsonb;s text;t text;st text;v text;src text;why text;obs timestamptz;cl timestamptz;old scalper_execution_private.candidate_evidence%rowtype;cap scalper_execution_private.capacity%rowtype;n integer;
begin
 if current_setting('transaction_isolation')<>'read committed' or session_user<>'scalper_exec_login_v194' or not pg_has_role(session_user,'scalper_exec_writer_v194','MEMBER') then return 'denied'; end if;
 if p_payload is null or octet_length(p_payload) not between 2 and 4096 or p_sha is null or p_sha<>encode(sha256(convert_to(p_payload,'UTF8')),'hex') then return 'invalid'; end if;
 begin
 j:=p_payload::jsonb;c:=j->'signal';s:=c->>'symbol';t:=c->>'ticker';st:=c->>'strategy';v:=j->>'algorithmVersion';src:=j->>'sourceKind';why:=j#>>'{result,reason}';obs:=(c->>'observedAt')::timestamptz;cl:=(c->>'closeAt')::timestamptz;
 if jsonb_typeof(j)<>'object' or jsonb_typeof(c)<>'object' or not (j ?& array['schemaVersion','algorithmVersion','policyDigest','sourceKind','signal','first','next','budgetCents','finalizedAt','terminal','result']) or (select count(*) from jsonb_object_keys(j))<>11
 or j->>'schemaVersion' is distinct from '1' or coalesce(j->>'policyDigest','') !~ '^[0-9a-f]{64}$' or v is distinct from 'v193-b1af621-rest-v1' or src is distinct from 'rest_indicative'
 or s is null or s not in ('BTC','BNB','ETH','SOL','XRP','DOGE') or t is null or length(t)>120 or t !~ ('^KX'||s||'15M-[A-Z0-9-]+$') or st is null or st not in ('conservative','moderate','volatile')
 or not (c ?& array['symbol','ticker','strategy','side','model','source','observedAt','closeAt','quoteAt','spotAt','probability','priceCents','regime']) or (select count(*) from jsonb_object_keys(c))<>13
 or coalesce(c->>'side','') not in ('yes','no') or coalesce(length(c->>'model'),0) not between 1 and 100 or coalesce(length(c->>'source'),0) not between 1 and 100
 or coalesce(c->>'regime','')<>(case st when 'conservative' then 'low' when 'moderate' then 'normal' else 'high' end)
 or jsonb_typeof(c->'probability') is distinct from 'number' or (c->>'probability')::numeric not between (case st when 'conservative' then .90 when 'moderate' then .85 else .80 end) and 1
 or coalesce(c->>'priceCents','') !~ '^[1-9][0-9]?$' or (c->>'quoteAt')::timestamptz is null or (c->>'spotAt')::timestamptz is null
 or jsonb_typeof(j->'budgetCents') is distinct from 'number' or (j->>'budgetCents')::numeric<>(case st when 'conservative' then 500 else 1000 end)
 or jsonb_typeof(j->'finalizedAt') is distinct from 'number' or (j->>'finalizedAt')::numeric<extract(epoch from obs)*1000 or (j->>'finalizedAt')::numeric>extract(epoch from cl)*1000+60000
 or obs is null or cl is null or obs>=cl or obs>clock_timestamp()+interval '5 seconds' or cl-obs>interval '210 seconds'
 or why is null or why not in ('NO_FRESH_SIZE_SNAPSHOT','CONFIRMATION_TIMEOUT','UPSTREAM_SNAPSHOT_INVALIDATED','INVALID_CANDIDATE','MISSING_OR_MISMATCHED_SNAPSHOT','STALE_OR_UNCONFIRMED_SNAPSHOT','SIGNAL_SNAPSHOT_MISMATCH','MISSING_DISPLAYED_SIZE','INVALID_ASK','INSUFFICIENT_DISPLAYED_SIZE','PRICE_LIMIT','BUDGET_OR_LIQUIDITY','FEE_ADJUSTED_EDGE','INDICATIVE_FILL_SCENARIO') then return 'invalid';end if;
 exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range then return 'invalid';end;
 -- One row lock serializes exact retry, new insert and both capacity counters.
 select * into strict cap from scalper_execution_private.capacity where singleton for update;
 select * into old from scalper_execution_private.candidate_evidence where (symbol,ticker,strategy,algorithm_version,source_kind)=(s,t,st,v,src);
 if found then if old.payload_sha256=p_sha and old.canonical_payload=p_payload then return 'duplicate:'||p_sha;else return 'conflict';end if;end if;
 n:=octet_length(p_payload);
 if cap.rows_used>=12096 or cap.bytes_used+n>8388608 then return 'capacity';end if;
 insert into scalper_execution_private.candidate_evidence(symbol,ticker,strategy,algorithm_version,source_kind,close_at,observed_at,reason,canonical_payload,payload_sha256) values(s,t,st,v,src,cl,obs,why,p_payload,p_sha);
 update scalper_execution_private.capacity set rows_used=rows_used+1,bytes_used=bytes_used+n where singleton;
 return 'inserted:'||p_sha;
end$$;
revoke all on function scalper_execution_private.append_evidence(text,text) from public,anon,authenticated,service_role;
grant execute on function scalper_execution_private.append_evidence(text,text) to scalper_exec_writer_v194;
reset role;
revoke scalper_exec_owner_v194 from current_user;
-- Resolve catalog OIDs after dropping installer membership: name-based privilege
-- checks require schema USAGE, which the installer deliberately no longer has.
do $$declare ns oid;tab oid;fn oid;begin
 select oid into strict ns from pg_namespace where nspname='scalper_execution_private';
 select oid into strict tab from pg_class where relnamespace=ns and relname='candidate_evidence' and relkind='r';
 select oid into strict fn from pg_proc where pronamespace=ns and proname='append_evidence' and pronargs=2;
 if has_schema_privilege('scalper_exec_writer_v194',ns,'CREATE') or has_table_privilege('scalper_exec_writer_v194',tab,'INSERT') or has_table_privilege('scalper_exec_writer_v194',tab,'SELECT') or has_function_privilege('service_role',fn,'EXECUTE') or has_function_privilege('anon',fn,'EXECUTE') or has_function_privilege('authenticated',fn,'EXECUTE') or pg_has_role(current_user,'scalper_exec_owner_v194','SET') and not (select rolsuper from pg_roles where rolname=current_user) then raise exception 'permission gate failed';end if;
end$$;
commit;
