-- ============================================================================
-- scripts/migrations/005_pg16_scaling_indexes_and_btree_hygiene.sql
-- Version: 005 (pg16_scaling_indexes_and_btree_hygiene)
--
-- Canonical V6 PR #34 PG16 Scaling Indexes & B-Tree Hygiene:
--   - Rebuilds `idx_cp_verified_website_domain` with `LEFT(..., 255)` B-Tree
--     bound to prevent PG16 SQLSTATE 54000 on long raw `website_url` values.
--   - P1-06: Eliminates all 5 `DELETE /api/pins/:pin_id` sequential scans across
--     `keyword_ignored_pins`, `keyword_serp_promoted_pins`,
--     `keyword_serp_daily_history`, and `campaign_dismissed_pins`.
--   - P1-07: Adds B-Tree keyset index `idx_kpph_recorded_date_keyset` (keeping
--     003 BRIN intact), partial `idx_wnp_ws_last_run`, partial Class B retention
--     indexes (`is_displaced = TRUE`, `is_active_latest = FALSE`, stale
--     `keyword_expansions`), and partial Class A intake-metadata presence
--     indexes (`workspace_keywords`, `tracked_keywords`).
--   - P2-20: Adds subquery-free immutable `LEFT(..., 255)` functional B-Tree
--     indexes (`idx_tk_interest_slug`, `idx_ke_interest_slug`) on '&'-free rows
--     plus tiny partial indexes on '&'-containing rows for Stage-2 `--finalize`.
--   - P2-26: Adds `idx_nrwi_workspace_id` closing 74th/74th FK coverage.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero new tables/matviews/functions/triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. B-Tree hygiene: rebuild idx_cp_verified_website_domain with LEFT(..., 255) bound
DROP INDEX IF EXISTS public.idx_cp_verified_website_domain;
CREATE INDEX IF NOT EXISTS idx_cp_verified_website_domain
  ON public.competitor_profiles (
    (LEFT(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(website_url, ''), E' \t\r\n\f')), '^https?://', ''), '[/?#].*$', ''), '^.*@', ''), ':[0-9]*$', ''), '\.+$', ''), '^www\.', ''), 255))
  )
  WHERE profile_status = 'active'
    AND deleted_at IS NULL
    AND metadata->'domain_verified' = 'true'::jsonb;

-- 2. P1-06: Eliminate all 5 sequential scans in DELETE /api/pins/:pin_id & sole-owner teardown
CREATE INDEX IF NOT EXISTS idx_kip_ws_pin
  ON public.keyword_ignored_pins (workspace_id, pin_id);

CREATE INDEX IF NOT EXISTS idx_kip_pin_id
  ON public.keyword_ignored_pins (pin_id);

CREATE INDEX IF NOT EXISTS idx_kspp_pin_ws
  ON public.keyword_serp_promoted_pins (pin_id, workspace_id)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksdh_pin_id
  ON public.keyword_serp_daily_history (pin_id)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cdp_pin_id
  ON public.campaign_dismissed_pins (pin_id);

-- 3. P1-07: 24/7 retention pruner scaling (keyset C2 + partial Class B & Class A indexes)
CREATE INDEX IF NOT EXISTS idx_kpph_recorded_date_keyset
  ON public.keyword_popular_pins_history (recorded_date, keyword_id, country, slot_rank);

CREATE INDEX IF NOT EXISTS idx_wnp_ws_last_run
  ON public.workspace_newborn_pins (workspace_id, last_run_id)
  WHERE last_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksp_displaced_retention
  ON public.keyword_serp_positions (workspace_id, displaced_date, updated_at)
  WHERE is_displaced = TRUE;

CREATE INDEX IF NOT EXISTS idx_ksgu_displaced_retention
  ON public.keyword_serp_guest_unresolved (workspace_id, displaced_date, last_seen_at)
  WHERE is_displaced = TRUE;

CREATE INDEX IF NOT EXISTS idx_kspp_inactive_retention
  ON public.keyword_serp_promoted_pins (workspace_id, last_seen_at)
  WHERE is_active_latest = FALSE;

CREATE INDEX IF NOT EXISTS idx_ke_stale_retention
  ON public.keyword_expansions (workspace_id, updated_at)
  WHERE routing_status IN ('suggested', 'dismissed');

CREATE INDEX IF NOT EXISTS idx_wk_intake_batches_present
  ON public.workspace_keywords (workspace_id, updated_at)
  WHERE metadata ?| ARRAY['intake_batches', 'intake_batch_id'];

CREATE INDEX IF NOT EXISTS idx_tk_intake_meta_present
  ON public.tracked_keywords (updated_at, id)
  WHERE metadata <> '{}'::jsonb;

-- 4. P2-20: Taxonomy Stage-2 --finalize expression indexes (subquery-free, LEFT(..., 255))
CREATE INDEX IF NOT EXISTS idx_tk_interest_slug
  ON public.tracked_keywords (
    (LEFT(BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(COALESCE(keyword, ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-'), 255))
  )
  WHERE POSITION('&' IN COALESCE(keyword, '')) = 0;

CREATE INDEX IF NOT EXISTS idx_tk_keyword_has_amp
  ON public.tracked_keywords (id)
  WHERE POSITION('&' IN COALESCE(keyword, '')) > 0;

CREATE INDEX IF NOT EXISTS idx_ke_interest_slug
  ON public.keyword_expansions (
    (LEFT(BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(COALESCE(expanded_term, ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-'), 255))
  )
  WHERE POSITION('&' IN COALESCE(expanded_term, '')) = 0;

CREATE INDEX IF NOT EXISTS idx_ke_expanded_has_amp
  ON public.keyword_expansions (workspace_id, id)
  WHERE POSITION('&' IN COALESCE(expanded_term, '')) > 0;

-- 5. P2-26: 74th/74th FK coverage on newborn_run_work_items(workspace_id)
CREATE INDEX IF NOT EXISTS idx_nrwi_workspace_id
  ON public.newborn_run_work_items (workspace_id);
