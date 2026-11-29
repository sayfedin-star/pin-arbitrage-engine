-- ============================================================================
-- scripts/migrations/028_newborn_tenant_isolation.sql
-- Version: 028 (newborn_tenant_isolation)
--
-- Wave 3 Transactional Multi-Workspace Isolation for Newborn Tables (PG 16):
--   1. Add workspace_id INT NOT NULL DEFAULT 1 REFERENCES public.workspaces(id)
--      ON DELETE CASCADE to newborn_candidates, newborn_run_candidates,
--      newborn_candidate_snapshots, and newborn_rookie_accounts.
--   2. Backfill workspace_id cleanly from keyword_folders, newborn_runs
--      (via folder_id, last_run_id, first_run_id, newborn_run_candidates),
--      newborn_candidates, and competitor_profiles.
--   3. Drop incoming 1-column FKs and old 1-column PKs.
--   4. Add composite PKs:
--        - newborn_candidates (workspace_id, pin_id)
--        - newborn_candidate_snapshots (workspace_id, pin_id, recorded_date)
--        - newborn_rookie_accounts (workspace_id, username)
--      plus uq_nruns_id_workspace UNIQUE (id, workspace_id) on newborn_runs.
--   5. Clone cross-workspace colliding (workspace_id, pin_id) rows referenced
--      by newborn_run_candidates into newborn_candidates (stage = 'discovered',
--      folder_id = NULL) BEFORE recreating composite FKs.
--   6. Add composite FKs (workspace_id, pin_id) on newborn_run_candidates and
--      newborn_candidate_snapshots (ON DELETE CASCADE), composite FK
--      (run_id, workspace_id) on newborn_run_candidates, and composite FK
--      (folder_id, workspace_id) on newborn_candidates.
--   7. Create workspace-scoped indexes and secondary pin_id index.
--
-- Strictly transactional (zero non-transactional index DDL), LF-only,
-- zero standalone transaction control statements, zero schema_migrations DML,
-- 100% idempotent.
-- ============================================================================

-- ============================================================================
-- 1. ADD workspace_id COLUMNS TO NEWBORN TABLES
-- ============================================================================

ALTER TABLE public.newborn_candidates
  ADD COLUMN IF NOT EXISTS workspace_id INTEGER NOT NULL DEFAULT 1
    REFERENCES public.workspaces(id) ON DELETE CASCADE;

ALTER TABLE public.newborn_run_candidates
  ADD COLUMN IF NOT EXISTS workspace_id INTEGER NOT NULL DEFAULT 1
    REFERENCES public.workspaces(id) ON DELETE CASCADE;

ALTER TABLE public.newborn_candidate_snapshots
  ADD COLUMN IF NOT EXISTS workspace_id INTEGER NOT NULL DEFAULT 1
    REFERENCES public.workspaces(id) ON DELETE CASCADE;

ALTER TABLE public.newborn_rookie_accounts
  ADD COLUMN IF NOT EXISTS workspace_id INTEGER NOT NULL DEFAULT 1
    REFERENCES public.workspaces(id) ON DELETE CASCADE;

-- ============================================================================
-- 2. BACKFILL workspace_id CLEANLY BEFORE PK / FK SWAP
-- ============================================================================

-- 2A. Backfill newborn_run_candidates.workspace_id from parent newborn_runs
UPDATE public.newborn_run_candidates nrc
SET workspace_id = nr.workspace_id
FROM public.newborn_runs nr
WHERE nr.id = nrc.run_id
  AND nrc.workspace_id IS DISTINCT FROM nr.workspace_id;

-- 2B. Backfill newborn_candidates.workspace_id from keyword_folders / newborn_runs
UPDATE public.newborn_candidates nc
SET workspace_id = derived.ws_id
FROM (
  SELECT
    c.ctid AS row_ctid,
    COALESCE(
      kf.workspace_id,
      nr_last.workspace_id,
      nr_first.workspace_id,
      (
        SELECT nr_rc.workspace_id
        FROM public.newborn_run_candidates nrc_rc
        JOIN public.newborn_runs nr_rc ON nr_rc.id = nrc_rc.run_id
        WHERE nrc_rc.pin_id = c.pin_id
        ORDER BY nr_rc.started_at DESC NULLS LAST, nrc_rc.run_id DESC
        LIMIT 1
      ),
      1
    ) AS ws_id
  FROM public.newborn_candidates c
  LEFT JOIN public.keyword_folders kf ON kf.id = c.folder_id
  LEFT JOIN public.newborn_runs nr_last ON nr_last.id = c.last_run_id
  LEFT JOIN public.newborn_runs nr_first ON nr_first.id = c.first_run_id
) derived
WHERE nc.ctid = derived.row_ctid
  AND nc.workspace_id IS DISTINCT FROM derived.ws_id;

-- 2C. Null out any impossible cross-workspace folder_id mismatch on newborn_candidates
UPDATE public.newborn_candidates nc
SET folder_id = NULL
FROM public.keyword_folders kf
WHERE kf.id = nc.folder_id
  AND kf.workspace_id <> nc.workspace_id;

-- 2D. Backfill newborn_candidate_snapshots.workspace_id from owning newborn_candidates
UPDATE public.newborn_candidate_snapshots ncs
SET workspace_id = derived.ws_id
FROM (
  SELECT
    s.ctid AS row_ctid,
    COALESCE(
      (
        SELECT c.workspace_id
        FROM public.newborn_candidates c
        WHERE c.pin_id = s.pin_id
        ORDER BY (c.workspace_id = s.workspace_id) DESC, c.updated_at DESC NULLS LAST, c.workspace_id ASC
        LIMIT 1
      ),
      1
    ) AS ws_id
  FROM public.newborn_candidate_snapshots s
) derived
WHERE ncs.ctid = derived.row_ctid
  AND ncs.workspace_id IS DISTINCT FROM derived.ws_id;

-- 2E. Backfill newborn_rookie_accounts.workspace_id from newborn_candidates / competitor_profiles
UPDATE public.newborn_rookie_accounts nra
SET workspace_id = derived.ws_id
FROM (
  SELECT
    r.ctid AS row_ctid,
    COALESCE(
      (
        SELECT nc.workspace_id
        FROM public.newborn_candidates nc
        WHERE LOWER(COALESCE(nc.effective_creator_username, nc.origin_creator_username, nc.pinner_username, '')) = LOWER(r.username)
        ORDER BY (nc.folder_id IS NOT NULL) DESC, nc.last_seen_at DESC NULLS LAST, nc.workspace_id ASC
        LIMIT 1
      ),
      (
        SELECT kf.workspace_id
        FROM public.competitor_profiles cp
        JOIN public.keyword_folders kf ON kf.id = cp.source_folder_id
        WHERE cp.id = r.promoted_competitor_id
        LIMIT 1
      ),
      1
    ) AS ws_id
  FROM public.newborn_rookie_accounts r
) derived
WHERE nra.ctid = derived.row_ctid
  AND nra.workspace_id IS DISTINCT FROM derived.ws_id;

-- ============================================================================
-- 3. DROP INCOMING 1-COLUMN FKs AND OLD 1-COLUMN PKs
-- ============================================================================

ALTER TABLE public.newborn_candidate_snapshots
  DROP CONSTRAINT IF EXISTS newborn_candidate_snapshots_pin_id_fkey;

ALTER TABLE public.newborn_candidate_snapshots
  DROP CONSTRAINT IF EXISTS newborn_candidate_snapshots_ws_pin_fkey;

ALTER TABLE public.newborn_run_candidates
  DROP CONSTRAINT IF EXISTS newborn_run_candidates_pin_id_fkey;

ALTER TABLE public.newborn_run_candidates
  DROP CONSTRAINT IF EXISTS newborn_run_candidates_ws_pin_fkey;

ALTER TABLE public.newborn_run_candidates
  DROP CONSTRAINT IF EXISTS newborn_run_candidates_run_id_fkey;

ALTER TABLE public.newborn_run_candidates
  DROP CONSTRAINT IF EXISTS fk_nrc_run_workspace;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS newborn_candidates_folder_id_fkey;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS fk_nc_folder_workspace;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS newborn_candidates_first_run_id_fkey;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS newborn_candidates_last_run_id_fkey;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS fk_nc_first_run_workspace;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS fk_nc_last_run_workspace;

ALTER TABLE public.newborn_candidates
  DROP CONSTRAINT IF EXISTS newborn_candidates_pkey;

ALTER TABLE public.newborn_candidate_snapshots
  DROP CONSTRAINT IF EXISTS newborn_candidate_snapshots_pkey;

ALTER TABLE public.newborn_rookie_accounts
  DROP CONSTRAINT IF EXISTS newborn_rookie_accounts_pkey;

-- ============================================================================
-- 4. ADD COMPOSITE PRIMARY KEYS & newborn_runs COMPOSITE UNIQUE KEY
-- ============================================================================

ALTER TABLE public.newborn_candidates
  ADD CONSTRAINT newborn_candidates_pkey
  PRIMARY KEY (workspace_id, pin_id);

ALTER TABLE public.newborn_candidate_snapshots
  ADD CONSTRAINT newborn_candidate_snapshots_pkey
  PRIMARY KEY (workspace_id, pin_id, recorded_date);

ALTER TABLE public.newborn_rookie_accounts
  ADD CONSTRAINT newborn_rookie_accounts_pkey
  PRIMARY KEY (workspace_id, username);

ALTER TABLE public.newborn_runs
  DROP CONSTRAINT IF EXISTS uq_nruns_id_workspace;

ALTER TABLE public.newborn_runs
  ADD CONSTRAINT uq_nruns_id_workspace
  UNIQUE (id, workspace_id);

-- ============================================================================
-- 5. CLONE CROSS-WORKSPACE COLLIDING (workspace_id, pin_id) ROWS
--    REFERENCED BY newborn_run_candidates BEFORE RECREATING COMPOSITE FKs
-- ============================================================================

INSERT INTO public.newborn_candidates (
  workspace_id,
  pin_id,
  stage,
  first_surface,
  discovered_surfaces,
  seed_query,
  snowball_parent_pin_id,
  snowball_hop,
  title,
  description,
  alt_text,
  image_url,
  image_signature,
  dominant_color,
  destination_url,
  clean_domain,
  is_linkless,
  pinner_username,
  pinner_full_name,
  pinner_followers,
  origin_creator_username,
  origin_creator_full_name,
  origin_creator_followers,
  effective_creator_username,
  effective_creator_followers,
  creator_monthly_reach,
  creator_profile_views,
  creator_pin_count,
  is_repin,
  board_id,
  board_name,
  board_url,
  board_order_modified_at,
  upload_provenance,
  raw_creation_method,
  has_ai_disclosure,
  is_video,
  is_carousel,
  is_product,
  created_at_pinterest,
  age_days,
  save_count,
  repin_count,
  comment_count,
  share_count,
  reaction_count,
  is_hydrated,
  repin_per_day,
  save_per_day,
  daily_repin_delta,
  daily_save_delta,
  golden_score,
  is_golden_pin,
  is_rookie_outlier,
  outlier_ratio,
  visual_annotations,
  guided_capsules,
  crossover_blueprint,
  consecutive_qualifying_days,
  last_qualified_date,
  watchlist_added_at,
  last_polled_at,
  promoted_at,
  promoted_destinations,
  profile_id,
  metadata,
  first_seen_at,
  last_seen_at,
  updated_at,
  qualified,
  first_run_id,
  last_run_id,
  folder_id,
  discovery_board_name,
  discovery_board_url,
  pin_board_name,
  pin_board_url
)
SELECT
  missing.workspace_id,
  src.pin_id,
  'discovered',
  src.first_surface,
  src.discovered_surfaces,
  COALESCE(missing.seed_query, src.seed_query),
  src.snowball_parent_pin_id,
  src.snowball_hop,
  src.title,
  src.description,
  src.alt_text,
  src.image_url,
  src.image_signature,
  src.dominant_color,
  src.destination_url,
  src.clean_domain,
  src.is_linkless,
  src.pinner_username,
  src.pinner_full_name,
  src.pinner_followers,
  src.origin_creator_username,
  src.origin_creator_full_name,
  src.origin_creator_followers,
  src.effective_creator_username,
  src.effective_creator_followers,
  src.creator_monthly_reach,
  src.creator_profile_views,
  src.creator_pin_count,
  src.is_repin,
  src.board_id,
  src.board_name,
  src.board_url,
  src.board_order_modified_at,
  src.upload_provenance,
  src.raw_creation_method,
  src.has_ai_disclosure,
  src.is_video,
  src.is_carousel,
  src.is_product,
  src.created_at_pinterest,
  src.age_days,
  src.save_count,
  src.repin_count,
  src.comment_count,
  src.share_count,
  src.reaction_count,
  src.is_hydrated,
  src.repin_per_day,
  src.save_per_day,
  src.daily_repin_delta,
  src.daily_save_delta,
  src.golden_score,
  src.is_golden_pin,
  src.is_rookie_outlier,
  src.outlier_ratio,
  src.visual_annotations,
  src.guided_capsules,
  src.crossover_blueprint,
  0,
  NULL,
  NULL,
  src.last_polled_at,
  NULL,
  '[]'::jsonb,
  NULL,
  src.metadata,
  src.first_seen_at,
  src.last_seen_at,
  src.updated_at,
  src.qualified,
  missing.first_run_id,
  missing.last_run_id,
  NULL,
  src.discovery_board_name,
  src.discovery_board_url,
  src.pin_board_name,
  src.pin_board_url
FROM (
  SELECT
    nrc.workspace_id,
    nrc.pin_id,
    MIN(nrc.run_id) AS first_run_id,
    MAX(nrc.run_id) AS last_run_id,
    MAX(NULLIF(TRIM(nrc.seed_query), '')) AS seed_query
  FROM public.newborn_run_candidates nrc
  LEFT JOIN public.newborn_candidates existing
    ON existing.workspace_id = nrc.workspace_id
   AND existing.pin_id = nrc.pin_id
  WHERE existing.pin_id IS NULL
  GROUP BY nrc.workspace_id, nrc.pin_id
) missing
JOIN LATERAL (
  SELECT c.*
  FROM public.newborn_candidates c
  WHERE c.pin_id = missing.pin_id
  ORDER BY c.updated_at DESC NULLS LAST, c.workspace_id ASC
  LIMIT 1
) src ON TRUE
ON CONFLICT (workspace_id, pin_id) DO NOTHING;

-- 5B. Realign first_run_id / last_run_id to same-workspace newborn_run_candidates (or NULL)
UPDATE public.newborn_candidates nc
SET
  first_run_id = CASE
    WHEN nc.first_run_id IS NULL THEN NULL
    WHEN EXISTS (
      SELECT 1 FROM public.newborn_runs nr
      WHERE nr.id = nc.first_run_id AND nr.workspace_id = nc.workspace_id
    ) THEN nc.first_run_id
    ELSE (
      SELECT MIN(nrc.run_id)
      FROM public.newborn_run_candidates nrc
      WHERE nrc.workspace_id = nc.workspace_id
        AND nrc.pin_id = nc.pin_id
    )
  END,
  last_run_id = CASE
    WHEN nc.last_run_id IS NULL THEN NULL
    WHEN EXISTS (
      SELECT 1 FROM public.newborn_runs nr
      WHERE nr.id = nc.last_run_id AND nr.workspace_id = nc.workspace_id
    ) THEN nc.last_run_id
    ELSE (
      SELECT MAX(nrc.run_id)
      FROM public.newborn_run_candidates nrc
      WHERE nrc.workspace_id = nc.workspace_id
        AND nrc.pin_id = nc.pin_id
    )
  END
WHERE (
  nc.first_run_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.newborn_runs nr
    WHERE nr.id = nc.first_run_id AND nr.workspace_id = nc.workspace_id
  )
)
OR (
  nc.last_run_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.newborn_runs nr
    WHERE nr.id = nc.last_run_id AND nr.workspace_id = nc.workspace_id
  )
);

-- ============================================================================
-- 6. RECREATE COMPOSITE FOREIGN KEYS
-- ============================================================================

ALTER TABLE public.newborn_run_candidates
  ADD CONSTRAINT newborn_run_candidates_ws_pin_fkey
  FOREIGN KEY (workspace_id, pin_id)
  REFERENCES public.newborn_candidates (workspace_id, pin_id)
  ON DELETE CASCADE;

ALTER TABLE public.newborn_run_candidates
  ADD CONSTRAINT fk_nrc_run_workspace
  FOREIGN KEY (run_id, workspace_id)
  REFERENCES public.newborn_runs (id, workspace_id)
  ON DELETE CASCADE;

ALTER TABLE public.newborn_candidate_snapshots
  ADD CONSTRAINT newborn_candidate_snapshots_ws_pin_fkey
  FOREIGN KEY (workspace_id, pin_id)
  REFERENCES public.newborn_candidates (workspace_id, pin_id)
  ON DELETE CASCADE;

ALTER TABLE public.newborn_candidates
  ADD CONSTRAINT fk_nc_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE SET NULL (folder_id);

ALTER TABLE public.newborn_candidates
  ADD CONSTRAINT fk_nc_first_run_workspace
  FOREIGN KEY (first_run_id, workspace_id)
  REFERENCES public.newborn_runs (id, workspace_id)
  ON DELETE SET NULL (first_run_id);

ALTER TABLE public.newborn_candidates
  ADD CONSTRAINT fk_nc_last_run_workspace
  FOREIGN KEY (last_run_id, workspace_id)
  REFERENCES public.newborn_runs (id, workspace_id)
  ON DELETE SET NULL (last_run_id);

-- ============================================================================
-- 7. WORKSPACE-SCOPED INDEXES (TRANSACTIONAL)
-- ============================================================================

DROP INDEX IF EXISTS public.idx_nc_stage_first_seen;
DROP INDEX IF EXISTS public.idx_nc_folder_id;
DROP INDEX IF EXISTS public.idx_nra_stage_first_seen;

CREATE INDEX IF NOT EXISTS idx_nc_ws_stage_first_seen
  ON public.newborn_candidates (workspace_id, stage, first_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_nc_ws_folder_id
  ON public.newborn_candidates (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nc_pin_id
  ON public.newborn_candidates (pin_id);

CREATE INDEX IF NOT EXISTS idx_nrc_ws_pin_id
  ON public.newborn_run_candidates (workspace_id, pin_id);

CREATE INDEX IF NOT EXISTS idx_nra_ws_stage_first_seen
  ON public.newborn_rookie_accounts (workspace_id, stage, first_seen_at DESC);
