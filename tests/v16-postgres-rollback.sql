BEGIN;
CREATE TABLE public.precision_scalper_evidence_v16 (
 ticker text PRIMARY KEY CHECK (ticker ~ '^KX(BTC|ETH|SOL|XRP|BNB|DOGE)15M-[A-Z0-9-]+$'),
 close_at timestamptz NOT NULL,
 result text NOT NULL CHECK (result IN ('yes','no')),
 official_settlement_at timestamptz NOT NULL,
 checked_at timestamptz NOT NULL,
 source_url text NOT NULL,
 CHECK (close_at <= official_settlement_at AND official_settlement_at <= checked_at),
 CHECK (source_url IN ('https://external-api.kalshi.com/trade-api/v2/markets/' || ticker, 'https://external-api.kalshi.com/trade-api/v2/historical/markets/' || ticker))
);
ALTER TABLE public.precision_scalper_evidence_v16 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.precision_scalper_evidence_v16 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.precision_scalper_evidence_v16 TO service_role;

DO $test$ DECLARE r text; p text; BEGIN
IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.precision_scalper_evidence_v16'::regclass) THEN RAISE EXCEPTION 'RLS missing'; END IF;
FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
IF has_table_privilege(r,'public.precision_scalper_evidence_v16',p) <> (r='service_role' AND p IN ('SELECT','INSERT')) THEN RAISE EXCEPTION 'privilege mismatch % %',r,p; END IF;
END LOOP; END LOOP;
END $test$;
SET LOCAL ROLE service_role;
INSERT INTO public.precision_scalper_evidence_v16 VALUES ('KXBTC15M-TEST','2026-11-01 00:00Z','yes','2026-11-01 00:01Z','2026-11-01 00:02Z','https://external-api.kalshi.com/trade-api/v2/markets/KXBTC15M-TEST'),('KXETH15M-TEST','2026-11-01 00:00Z','no','2026-11-01 00:01Z','2026-11-01 00:02Z','https://external-api.kalshi.com/trade-api/v2/historical/markets/KXETH15M-TEST');
DO $test$ BEGIN
IF (SELECT count(*) FROM public.precision_scalper_evidence_v16)<>2 THEN RAISE EXCEPTION 'read failed';END IF;
BEGIN INSERT INTO public.precision_scalper_evidence_v16 SELECT * FROM public.precision_scalper_evidence_v16 LIMIT 1; RAISE EXCEPTION 'duplicate accepted'; EXCEPTION WHEN unique_violation THEN NULL; END;
BEGIN UPDATE public.precision_scalper_evidence_v16 SET result='no'; RAISE EXCEPTION 'update accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
BEGIN DELETE FROM public.precision_scalper_evidence_v16; RAISE EXCEPTION 'delete accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
BEGIN INSERT INTO public.precision_scalper_evidence_v16 VALUES ('KXBTC15M-BAD','2026-11-01 00:00Z','yes','2026-11-01 00:01Z','2026-11-01 00:02Z','https://example.com'); RAISE EXCEPTION 'bad provenance accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
BEGIN INSERT INTO public.precision_scalper_evidence_v16 VALUES ('KXBTC15M-BAD','2026-11-01 00:00Z','yes','2026-10-31 00:01Z','2026-11-01 00:02Z','https://external-api.kalshi.com/trade-api/v2/markets/KXBTC15M-BAD'); RAISE EXCEPTION 'bad time accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
END $test$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $test$ BEGIN BEGIN PERFORM count(*) FROM public.precision_scalper_evidence_v16; RAISE EXCEPTION 'anon read accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $test$;
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $test$ BEGIN BEGIN PERFORM count(*) FROM public.precision_scalper_evidence_v16; RAISE EXCEPTION 'authenticated read accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $test$;
RESET ROLE;
SELECT 'V16_POSTGRES_SECURITY_PASS' AS result;

ROLLBACK;
