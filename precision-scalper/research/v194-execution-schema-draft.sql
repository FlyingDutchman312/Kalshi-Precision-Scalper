-- DESIGN DRAFT ONLY: do not execute until dedicated owner/writer/auditor design,
-- exact schema/role review, validated append RPC and tests are complete.
-- No broker order or portfolio table references.
create schema scalper_execution_private;
revoke all on schema scalper_execution_private from public, anon, authenticated, service_role;
create table scalper_execution_private.candidate_evidence (
 symbol text not null check(symbol in ('BTC','BNB','ETH','SOL','XRP','DOGE')),
 ticker text not null check(length(ticker)<=120 and ticker ~ ('^KX'||symbol||'15M-[A-Z0-9-]+$')),
 strategy text not null check(strategy in ('conservative','moderate','volatile')),
 algorithm_version text not null check(length(algorithm_version) between 1 and 80),
 source_kind text not null check(source_kind in ('rest_indicative','ws_indicative')),
 close_at timestamptz not null,
 observed_at timestamptz not null check(observed_at<close_at),
 received_at timestamptz not null default clock_timestamp(),
 reason text not null check(length(reason) between 1 and 80),
 -- Canonical JSON string retained byte-exact for future independent hash/replay.
 canonical_payload text not null check(octet_length(canonical_payload) between 2 and 4096 and jsonb_typeof(canonical_payload::jsonb)='object'),
 payload_sha256 text not null check(payload_sha256 ~ '^[0-9a-f]{64}$'),
 primary key(symbol,ticker,strategy,algorithm_version,source_kind)
);
alter table scalper_execution_private.candidate_evidence enable row level security;
revoke all on scalper_execution_private.candidate_evidence from public,anon,authenticated,service_role;
create index candidate_evidence_received_idx on scalper_execution_private.candidate_evidence(received_at);
-- Intentionally no runtime grants, append RPC, retention deletion, or activation.
-- Next: validate semantic payload, verify digest, serialize capacity + idempotent insert,
-- and grant only restricted procedure access after independent tests.
