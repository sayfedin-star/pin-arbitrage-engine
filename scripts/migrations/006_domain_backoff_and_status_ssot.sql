-- ============================================================================
-- scripts/migrations/006_domain_backoff_and_status_ssot.sql
-- Version: 006 (domain_backoff_and_status_ssot)
--
-- Canonical V6 PR #40 Domain Enrichment Exponential Backoff & Status SSOT:
--   - Adds PK-only HOT-clean exponential backoff columns on `public.domain_facts`:
--       * whois_fail_count SMALLINT NOT NULL DEFAULT 0 (CHECK >= 0)
--       * ads_fail_count   SMALLINT NOT NULL DEFAULT 0 (CHECK >= 0)
--       * whois_retry_after TIMESTAMPTZ
--       * ads_retry_after   TIMESTAMPTZ
--   - Drops redundant `public.domain_facts.age_status` column (`lookup_status`
--     remains the sole persisted WHOIS status SSOT; API wire `age_status` is
--     projected via `COALESCE(NULLIF(df.lookup_status, 'pending'), 'unchecked')`).
--   - Pure metadata DDL: zero UPDATE backfill (existing failed/protected rows
--     retain fail_count = 0, retry_after = NULL and re-run once cleanly under
--     fixed net-guard, still guarded by the 24h *_checked_at fallback).
--   - Zero new secondary indexes (`domain_facts` remains strictly PK-only, fillfactor=80).
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero new tables/matviews/functions/triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Add exponential backoff columns to domain_facts (PK-only, zero backfill UPDATE)
ALTER TABLE public.domain_facts
  ADD COLUMN IF NOT EXISTS whois_fail_count SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ads_fail_count SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS whois_retry_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ads_retry_after TIMESTAMPTZ;

-- 2. Idempotently attach non-negative CHECK constraints on fail counters
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.domain_facts'::regclass
      AND conname = 'chk_df_whois_fail_count_nonneg'
  ) THEN
    ALTER TABLE public.domain_facts
      ADD CONSTRAINT chk_df_whois_fail_count_nonneg CHECK (whois_fail_count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.domain_facts'::regclass
      AND conname = 'chk_df_ads_fail_count_nonneg'
  ) THEN
    ALTER TABLE public.domain_facts
      ADD CONSTRAINT chk_df_ads_fail_count_nonneg CHECK (ads_fail_count >= 0);
  END IF;
END $$;

-- 3. Drop redundant age_status column (lookup_status is the sole persisted WHOIS status SSOT)
ALTER TABLE public.domain_facts
  DROP COLUMN IF EXISTS age_status;
