-- v1.9.4 research view: attach spot, strike and distance-to-strike to each observation.
-- READ-ONLY and additive: creates one view, changes no table and no app code, places no orders.
-- Needs the research tables (precision_scalper_research_v184c and _v17) that the app already fills.
--
-- distance_bps       |spot - strike| / strike * 10,000 at the research checkpoint nearest the observation
-- spot_agrees        true when spot sits on the favorite's side of the strike (yes: spot >= strike)
-- research_gap_s     seconds between the observation and the research checkpoint used (max 15)
-- A NULL distance means no research checkpoint within 15 s; those rows are not dropped.

create or replace view public.precision_scalper_enriched_v1 as
with research as (
  select ticker, checkpoint, seconds_left, spot, target, spot_at, source, 'v184c'::text as research_table
    from public.precision_scalper_research_v184c
   where spot is not null and target is not null and target <> 0
  union all
  select ticker, checkpoint, seconds_left, spot, target, spot_at, source, 'v17'::text
    from public.precision_scalper_research_v17
   where spot is not null and target is not null and target <> 0
)
select o.ticker, o.symbol, o.side, o.ask, o.bid, o.seconds_left, o.observed_at, o.close_at,
       o.result, o.settled_at,
       case when o.result is null then null when o.side = o.result then 1 else 0 end as won,
       r.research_table, r.checkpoint as research_checkpoint,
       abs(r.seconds_left - o.seconds_left) as research_gap_s,
       r.spot, r.target as strike, r.source as spot_source,
       abs(r.spot - r.target) / r.target * 10000 as distance_bps,
       ((o.side = 'yes' and r.spot >= r.target) or (o.side = 'no' and r.spot <= r.target)) as spot_agrees
  from public.precision_scalper_observations o
  left join lateral (
        select * from research x
         where x.ticker = o.ticker and abs(x.seconds_left - o.seconds_left) <= 15
         order by abs(x.seconds_left - o.seconds_left), x.research_table
         limit 1) r on true;

-- Keep it private: run as the caller (tables have RLS) and give no access to the public API roles.
alter view public.precision_scalper_enriched_v1 set (security_invoker = on);
revoke all on public.precision_scalper_enriched_v1 from anon, authenticated;
grant select on public.precision_scalper_enriched_v1 to service_role;
