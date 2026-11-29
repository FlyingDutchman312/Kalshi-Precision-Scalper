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
COMMIT;
