-- 005_v6_phase3_scale_and_rate_guard.sql
-- Unified V6 Phase 3 Scale & Rate-Guard Schema Migration:
-- 1. workspace_settings auth session guard columns (0 secondary indexes -> 100% PG16 HOT updates)
-- 2. keyword_serp_positions.auth_last_seen_at column + one-shot backfill (0 new indexes)
-- 3. Cmd+K trigram GIN indexes on tracked_keywords and universal_master_pins (pg_trgm installed in 001)
-- Note: Executed in a single transaction by scripts/migrate.mjs (0 BEGIN/COMMIT, 0 CONCURRENTLY, 0 new tables).

-- 1. Workspace Settings: Cross-worker Auth Session Lease, Cooldown & Daily Budget Columns
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS auth_lease_owner VARCHAR(96),
  ADD COLUMN IF NOT EXISTS auth_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS auth_cooldown_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS auth_daily_date DATE,
  ADD COLUMN IF NOT EXISTS auth_daily_requests INTEGER NOT NULL DEFAULT 0;

-- 2. Keyword SERP Positions: Dedicated Authenticated-Pass Last-Seen Timestamp + Backfill
ALTER TABLE public.keyword_serp_positions
  ADD COLUMN IF NOT EXISTS auth_last_seen_at TIMESTAMPTZ;

UPDATE public.keyword_serp_positions
SET auth_last_seen_at = crawled_at
WHERE auth_last_seen_at IS NULL
  AND rank_position IS NOT NULL
  AND crawled_at IS NOT NULL;

-- 3. Cmd+K Autocomplete Trigram GIN Indexes (Retains idx_ump_visual_annotations_tags_gin)
CREATE INDEX IF NOT EXISTS idx_tk_lower_keyword_trgm
  ON public.tracked_keywords
  USING gin (LOWER(keyword::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_ump_search_trgm
  ON public.universal_master_pins
  USING gin ((LOWER(COALESCE(title, '')) || ' ' || LOWER(COALESCE(clean_domain, ''))) public.gin_trgm_ops)
  WHERE COALESCE(is_repin, FALSE) = FALSE;
