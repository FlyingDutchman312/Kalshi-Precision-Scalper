-- One-time upgrade. The only earlier check eligible for replacement is a pre-migration
-- insufficient_shard_balance rejection, with no order receipt or execution evidence.
do $migration$
declare
 f record; actor name:=current_user; def text; changed text;
 needle text:=$a$if exists(select from public.scalper_demo_orders_v199 where strategy='verification') then return 'DUPLICATE'; end if;$a$;
begin
 perform set_config('lock_timeout','2500ms',true);
 perform set_config('search_path','pg_catalog,public',true);
 alter table public.scalper_demo_control_v199 add column mock_setup_id uuid;
 if exists(select 1 from public.scalper_demo_control_v199 where verify_until is not null)
    then raise exception 'Disarm first'; end if;
 alter table public.scalper_demo_orders_v199 add column retired_check boolean not null default false,
   add constraint demo_v1914_retirement check(not retired_check or
    (strategy='verification' and status='REJECTED' and error is not distinct from 'Kalshi demo HTTP 404 insufficient_shard_balance'
     and demo_order_id is null and exchange_status is null and filled_count is null and verified_at is null
     and verified_fill_count is null and fill_cost_dollars is null and fee_dollars is null and send_to_ack_ms is null
     and avg_fill_price is null and settled_at is null and payout_dollars is null and pnl_dollars is null and result is null));
 update public.scalper_demo_orders_v199 set retired_check=true
 where strategy='verification' and status='REJECTED' and error='Kalshi demo HTTP 404 insufficient_shard_balance'
   and demo_order_id is null and exchange_status is null and filled_count is null and verified_at is null
   and verified_fill_count is null and fill_cost_dollars is null and fee_dollars is null and send_to_ack_ms is null
   and avg_fill_price is null and settled_at is null and payout_dollars is null and pnl_dollars is null and result is null;
 create unique index demo_v1914_one_per_slot on public.scalper_demo_orders_v199(retired_check) where strategy='verification';
 drop index public.demo_v1913_one_check;

 -- An operator-only grant for a single, fixed mock allocation. Never grant UPDATE or DELETE to the worker.
 create table public.scalper_demo_claim_v1914 (
   id integer primary key check(id=1), setup_id uuid not null, claim_id uuid not null,
   created_at timestamptz not null default clock_timestamp()
 );
 alter table public.scalper_demo_claim_v1914 enable row level security;
 revoke all on public.scalper_demo_claim_v1914 from public,anon,authenticated,service_role;
 grant select,insert(id,setup_id,claim_id) on public.scalper_demo_claim_v1914 to service_role;
 create policy demo_claim_read on public.scalper_demo_claim_v1914 for select to service_role using(true);
 create policy demo_claim_insert on public.scalper_demo_claim_v1914 for insert to service_role with check(id=1);

 select p.oid,p.proowner,pg_get_userbyid(p.proowner) as writer,p.proacl,p.prosecdef,p.proconfig into strict f
 from pg_proc p where p.oid='public.scalper_demo_reserve_v199(text,text,text,text,numeric,numeric,timestamptz,timestamptz,jsonb,jsonb,numeric,integer,text)'::regprocedure;
 if f.writer<>'scalper_demo_writer_v199' or not f.prosecdef or not coalesce('search_path=""'=any(f.proconfig),false)
    or pg_has_role(actor,f.writer,'SET') or pg_has_role(actor,f.writer,'USAGE')
    or has_schema_privilege(f.writer,'public','CREATE') or has_function_privilege('anon',f.oid,'EXECUTE')
    or has_function_privilege('authenticated',f.oid,'EXECUTE') or not has_function_privilege('service_role',f.oid,'EXECUTE')
    then raise exception 'Unexpected privilege boundary'; end if;
 def:=pg_get_functiondef(f.oid);
 changed:=replace(def,needle,$b$if exists(select from public.scalper_demo_orders_v199 where strategy='verification' and not retired_check) then return 'DUPLICATE'; end if;$b$);
 if changed=def or strpos(def,'VERIFY_BLOCKED')=0 then raise exception 'Unexpected reserve function'; end if;
 execute format('grant %I to %I with set true, inherit false',f.writer,actor);
 execute format('grant create on schema public to %I',f.writer);
 perform set_config('role',f.writer,true);
 execute changed;
 perform set_config('role',actor,true);
 execute format('revoke create on schema public from %I',f.writer);
 execute format('revoke %I from %I',f.writer,actor);
 if pg_has_role(actor,f.writer,'SET') or pg_has_role(actor,f.writer,'USAGE')
    or has_schema_privilege(f.writer,'public','CREATE')
    or not exists(select from pg_proc p where p.oid=f.oid and p.proowner=f.proowner and p.proacl=f.proacl
                  and p.prosecdef and p.proconfig=f.proconfig)
    or has_column_privilege('service_role','public.scalper_demo_control_v199','mock_setup_id','UPDATE')
    or has_column_privilege('service_role','public.scalper_demo_orders_v199','retired_check','UPDATE')
    or has_table_privilege('service_role','public.scalper_demo_claim_v1914','DELETE')
    then raise exception 'Privilege drift'; end if;
 notify pgrst,'reload schema';
end $migration$;
