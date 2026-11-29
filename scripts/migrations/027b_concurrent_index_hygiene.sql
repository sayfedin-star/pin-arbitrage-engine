-- ============================================================================
-- scripts/migrations/027b_concurrent_index_hygiene.sql
-- Version: 027b (concurrent_index_hygiene)
--
-- Wave 2 Non-Transactional Concurrent Index Hygiene (PostgreSQL 16):
--   - Pure CONCURRENTLY statements ONLY, ZERO DML, LF-only, 100% IF [NOT] EXISTS.
--   - Drops 8 verified 0-scan bloat indexes (6.41 MB reclaimed).
--   - Creates uq_cp_lower_username, idx_pvsc_expires, and restores
--     idx_nc_visual_annotations_tags_gin.
-- ============================================================================

DROP INDEX CONCURRENTLY IF EXISTS public.idx_cp_trgm_display_name;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_dir_trgm_domain;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_dir_lower_domain_pattern;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_tk_trgm_keyword;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_tk_lower_keyword;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nruns_started_at;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_competitor_profiles_tracking_mode;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_cp_source_folder_id;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_cp_lower_username
  ON public.competitor_profiles (LOWER(username));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pvsc_expires
  ON public.pin_visual_search_cache (expires_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nc_visual_annotations_tags_gin
  ON public.newborn_candidates
  USING GIN (public.pae_extract_annotation_tags(visual_annotations));
