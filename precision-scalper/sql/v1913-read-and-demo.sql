-- PostgreSQL 17, atomically applied. No row rewrites or new callable functions.
-- Installed by the existing schema owner. Roll back the transaction on any failure.
do $migration$
declare
  f record; before_acl aclitem[]; def text; changed text; n integer:=0;
  actor name:=current_user;
  needle text:=$q$'https://external-api.kalshi.com/trade-api/v2/markets/'||p_ticker,'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||p_ticker$q$;
  more text:=$q$,'https://external-api-read.kalshi.com/trade-api/v2/markets/'||p_ticker,'https://external-api-read.kalshi.com/trade-api/v2/historical/markets/'||p_ticker$q$;
begin
  perform set_config('lock_timeout','2500ms',true);
  perform set_config('search_path','pg_catalog,public',true);
  if not exists(select from pg_constraint where conrelid='public.precision_scalper_evidence_v16'::regclass
      and conname='precision_scalper_evidence_v16_check1' and convalidated
      and pg_get_constraintdef(oid) like '%external-api.kalshi.com/trade-api/v2/historical/markets/%')
      then raise exception 'Unexpected evidence constraint'; end if;
  alter table public.precision_scalper_evidence_v16
    add constraint scalper_evidence_exact_origin_v1913 check (
       source_url in ('https://external-api.kalshi.com/trade-api/v2/markets/'||ticker,
                      'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||ticker,
                      'https://external-api-read.kalshi.com/trade-api/v2/markets/'||ticker,
                      'https://external-api-read.kalshi.com/trade-api/v2/historical/markets/'||ticker));
  alter table public.precision_scalper_evidence_v16 drop constraint precision_scalper_evidence_v16_check1;

  -- An administrator has to arm the single verification slot separately. No defaults or inherited login can arm it.
  alter table public.scalper_demo_control_v199 add column verify_until timestamptz;
  alter table public.scalper_demo_orders_v199
    drop constraint scalper_demo_orders_v199_strategy_check,
    alter column probability drop not null, alter column edge drop not null,
    add column verified_fill_count integer check(verified_fill_count>=0),
    add column verified_at timestamptz,
    add constraint demo_v1913_origin check(
      (strategy in ('conservative','moderate','volatile') and probability is not null and edge is not null)
      or (strategy='verification' and probability is null and edge is null and count_requested=1
          and limit_price=demo_best_ask and limit_price between .001 and .999));
  create unique index demo_v1913_one_check on public.scalper_demo_orders_v199(strategy) where strategy='verification';
  grant update(verified_fill_count,verified_at) on public.scalper_demo_orders_v199 to service_role;

  -- Reuse each existing security boundary. No ownership transfers, default grants or permanent role grants.
  for f in select p.oid,p.proname,p.proowner,pg_get_userbyid(p.proowner) as writer,p.proacl,p.prosecdef,p.proconfig
    from pg_proc p where p.oid in (
      'public.scalper_paper_settle_v188(text,text)'::regprocedure,
      'public.scalper_paper_settle_v189(text,text,text)'::regprocedure,
      'public.scalper_paper_settle_v198(text,text,text)'::regprocedure,
      'public.scalper_demo_reserve_v199(text,text,text,text,numeric,numeric,timestamptz,timestamptz,jsonb,jsonb,numeric,integer,text)'::regprocedure)
  loop
    if f.writer<>replace(replace(f.proname,'_settle_','_writer_'),'_reserve_','_writer_')
       or not f.prosecdef or not coalesce('search_path=""'=any(f.proconfig),false)
       or pg_has_role(actor,f.writer,'SET') or pg_has_role(actor,f.writer,'USAGE')
       or has_schema_privilege(f.writer,'public','CREATE') or has_function_privilege('anon',f.oid,'EXECUTE')
       or has_function_privilege('authenticated',f.oid,'EXECUTE') or not has_function_privilege('service_role',f.oid,'EXECUTE')
       then raise exception 'Unexpected privilege boundary %',f.proname; end if;
    before_acl:=f.proacl;
    def:=pg_get_functiondef(f.oid);
    if f.proname like 'scalper_paper_settle_%' then
      if strpos(def,needle)=0 or strpos(def,more)>0 then raise exception 'Unexpected validator %',f.proname; end if;
      changed:=replace(def,needle,needle||more);
    else
      changed:=replace(def,$a$if not found or c.stopped then return 'STOPPED'; end if;$a$,
        $b$if not found or c.stopped then return 'STOPPED'; end if;
 now_at:=clock_timestamp();
 if p_strategy='verification' then
   if c.verify_until is null or c.verify_until<=now_at or c.verify_until>now_at+interval '15 minutes'
      or p_count is distinct from 1 or p_probability is not null or p_edge is not null
      or p_ticker not like 'KX'||p_symbol||'15M-%' or p_limit_price is distinct from (p_demo->>'bestAsk')::numeric
      or p_limit_price not between .001 and .999 or p_close_at<=now_at+interval '10 seconds'
      or coalesce((p_demo->'levels'->0->>1)::numeric,0)<1
      or (p_demo->'levels'->0->>0)::numeric is distinct from p_limit_price then return 'VERIFY_BLOCKED'; end if;
   if exists(select from public.scalper_demo_orders_v199 where strategy='verification') then return 'DUPLICATE'; end if;
 elsif p_strategy not in ('conservative','moderate','volatile') or p_probability is null or p_edge is null then return 'INVALID'; end if;$b$);
      -- Bound each unresolved demo order with a conservative additional fee reserve.
      changed:=replace(changed,'sum(count_requested*limit_price)','sum(greatest(count_requested*(limit_price+.03),coalesce(fill_cost_dollars+fee_dollars,0)))');
      changed:=replace(changed,'lost+p_count*p_limit_price','lost+p_count*(p_limit_price+.03)');
      if strpos(changed,'VERIFY_BLOCKED')=0 or strpos(changed,'count_requested*(limit_price+.03)')=0
         or strpos(changed,'lost+p_count*(p_limit_price+.03)')=0 then raise exception 'Unexpected demo reserve function'; end if;
    end if;
    execute format('grant %I to %I with set true, inherit false',f.writer,actor);
    execute format('grant create on schema public to %I',f.writer);
    perform set_config('role',f.writer,true);
    execute changed;
    perform set_config('role',actor,true);
    execute format('revoke create on schema public from %I',f.writer);
    execute format('revoke %I from %I',f.writer,actor);
    if pg_has_role(actor,f.writer,'SET') or pg_has_role(actor,f.writer,'USAGE')
       or has_schema_privilege(f.writer,'public','CREATE')
       or not exists(select from pg_proc p where p.oid=f.oid and p.proowner=f.proowner and p.proacl=before_acl
                     and p.prosecdef and p.proconfig=f.proconfig)
       then raise exception 'Privilege drift %',f.proname; end if;
    n:=n+1;
  end loop;
  if n<>4 or has_column_privilege('service_role','public.scalper_demo_control_v199','verify_until','UPDATE')
    then raise exception 'Migration validation failed'; end if;
  notify pgrst,'reload schema';
end $migration$;
