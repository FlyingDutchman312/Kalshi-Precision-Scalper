-- Retrospective screen only. No regime labels, quote size or fills reconstructed.
-- One contract at first common qualifying observation per asset/strategy/market.
with params as (select '2026-12-11 13:07:35+00'::timestamptz as at),
src as (
 select * from public.precision_scalper_research_v184c where symbol in ('BTC','ETH','SOL','XRP') and observed_at between (select at-interval '24h' from params) and (select at from params)
 union all
 select * from public.precision_scalper_experimental_v187 where symbol in ('BNB','DOGE') and observed_at between (select at-interval '24h' from params) and (select at from params)
), pol(strategy,confidence,window_sec,edge) as (values ('conservative',.90,120,3),('moderate',.85,180,4),('volatile',.80,210,5)),
stage as (select s.*,p.*,greatest(p_yes,1-p_yes) prob,case when p_yes>=.5 then 'yes' else 'no' end side,case when p_yes>=.5 then yes_ask else no_ask end ask,
 (close_at>observed_at and extract(epoch from close_at-observed_at)<=p.window_sec) timing,
 (p_yes between 0 and 1 and quote_at between observed_at-interval '12 seconds' and observed_at and spot_at between observed_at-interval '12 seconds' and observed_at and yes_bid between 0 and 1 and yes_ask between 0 and 1 and no_bid between 0 and 1 and no_ask between 0 and 1 and yes_bid<=yes_ask and no_bid<=no_ask and length(model)>0 and length(source)>0) fresh
 from src s cross join pol p),
cost as (select *,case when ask>0 and ask<=1 then ceil(ask::numeric*100-0.000000001)::int+1 end px from stage),
gate as (select *,case when px between 1 and 98 then ceil(700::numeric*px*(100-px)/1000000) end fee1,case when px between 1 and 98 then ceil(700::numeric*(px+1)*(99-px)/1000000) end fee2 from cost),
eligible as (select *, (timing and fresh and prob>=confidence and px between 1 and 98 and prob*100-px-fee1>=edge and prob*100-px-1-fee2>=edge) passes from gate),
summary as (select symbol,strategy,count(*) obs,count(distinct ticker) markets,count(*) filter(where timing) time_pass,count(*) filter(where timing and fresh) fresh_pass,count(*) filter(where timing and fresh and prob>=confidence) confidence_pass,count(*) filter(where passes) stress_edge_pass,count(distinct ticker) filter(where passes) candidate_markets from eligible group by symbol,strategy),
firsts as (select distinct on(symbol,strategy,ticker) * from eligible where passes order by symbol,strategy,ticker,observed_at,checkpoint),
settled as (select f.*,e.result from firsts f join public.precision_scalper_evidence_v16 e on e.ticker=f.ticker and e.close_at=f.close_at and e.official_settlement_at>=f.close_at and e.checked_at>=e.official_settlement_at and e.checked_at<=(select at from params) and e.result in ('yes','no') and e.source_url in ('https://external-api.kalshi.com/trade-api/v2/markets/'||f.ticker,'https://external-api.kalshi.com/trade-api/v2/historical/markets/'||f.ticker)),
outcome as (select symbol,strategy,count(*) n,count(*) filter(where side=result) wins,sum(case when side=result then 100 else 0 end-px-fee1) net1,sum(case when side=result then 100 else 0 end-px-1-fee2) net2,avg(power(prob-(case when side=result then 1 else 0 end),2)) brier from settled group by symbol,strategy)
select s.*,coalesce(o.n,0) settled_markets,o.wins,o.net1,o.net2,round(o.brier::numeric,6) brier from summary s left join outcome o using(symbol,strategy) order by symbol,strategy;
