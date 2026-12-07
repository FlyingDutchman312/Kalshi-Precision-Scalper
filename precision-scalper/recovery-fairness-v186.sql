BEGIN;
SET LOCAL lock_timeout='3s';
CREATE TABLE public.precision_scalper_fairness_v186 (
 inventory text PRIMARY KEY CHECK(inventory IN ('precision_scalper_research_v17','precision_scalper_quote_v175','precision_scalper_research_v184c')),
 last_asset text NOT NULL CHECK(last_asset IN ('BTC','ETH','SOL','XRP','BNB','DOGE')),
 sequence bigint NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
 CHECK(inventory <> 'precision_scalper_quote_v175' OR last_asset IN ('BNB','DOGE'))
);
ALTER TABLE public.precision_scalper_fairness_v186 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.precision_scalper_fairness_v186 FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.precision_scalper_fairness_v186 TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
