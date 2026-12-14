-- Additive: record how many trade pages were read and whether the last-5-minute history is complete.
alter table public.precision_scalper_settle_flow_v197 add column if not exists trade_pages smallint;
alter table public.precision_scalper_settle_flow_v197 add column if not exists trades_complete boolean;
