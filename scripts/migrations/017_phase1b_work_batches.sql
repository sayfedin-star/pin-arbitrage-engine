-- ============================================================================
-- scripts/migrations/017_phase1b_work_batches.sql
-- Version: 017 (phase1b_work_batches)
--
-- Canonical V6 PR-13 Dynamic Phase-1B Work-Stealing Queue & Index Hygiene:
--   1. Creates LOGGED base table #46 `public.phase1b_work_batches` with strict
--      named CHECK / UNIQUE constraints, `fillfactor = 70`, and tight heap +
--      TOAST autovacuum thresholds.
--   2. Creates the 3 hot-path B-Tree / partial indexes:
--        * idx_p1b_wb_workspace_id
--        * idx_p1b_wb_claimable (partial on status IN ('pending', 'claimed'))
--        * idx_p1b_wb_created_at
--   3. Drops ONLY the 4 obsolete Phase-1B `% 20` expression indexes LAST
--      (preserving `public.idx_cbp_hashtext_mod20` and
--      `public.idx_wctp_active_mod20` intact).
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero DELETE FROM schema_migrations.
--   - 100% idempotent on fresh DB, live V6 upgrade, double replay & `--force`.
-- ============================================================================

-- 1. Base Table #46: LOGGED public.phase1b_work_batches
CREATE TABLE IF NOT EXISTS public.phase1b_work_batches (
  batch_id BIGSERIAL PRIMARY KEY,
  run_key VARCHAR(255) NOT NULL CONSTRAINT chk_p1b_wb_run_key_nonempty CHECK (length(BTRIM(run_key)) > 0),
  mode VARCHAR(32) NOT NULL DEFAULT 'keyword_sweep' CONSTRAINT chk_p1b_wb_mode CHECK (mode IN ('keyword_sweep', 'folder_pin_partition', 'pin_partition')),
  workspace_id INTEGER NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER NULL,
  batch_no INTEGER NOT NULL CONSTRAINT chk_p1b_wb_batch_no_nonneg CHECK (batch_no >= 0),
  priority_tier SMALLINT NOT NULL DEFAULT 2 CONSTRAINT chk_p1b_wb_priority_tier CHECK (priority_tier BETWEEN 1 AND 3),
  pin_ids TEXT[] NOT NULL CONSTRAINT chk_p1b_wb_pin_ids_bounds CHECK (cardinality(pin_ids) BETWEEN 1 AND 500),
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CONSTRAINT chk_p1b_wb_status CHECK (status IN ('pending', 'claimed', 'completed', 'failed')),
  claimed_by VARCHAR(96) NULL,
  lease_token VARCHAR(96) NULL,
  claimed_at TIMESTAMPTZ NULL,
  lease_until TIMESTAMPTZ NULL,
  attempt_count SMALLINT NOT NULL DEFAULT 0 CONSTRAINT chk_p1b_wb_attempt_nonneg CHECK (attempt_count >= 0),
  requeue_count SMALLINT NOT NULL DEFAULT 0 CONSTRAINT chk_p1b_wb_requeue_nonneg CHECK (requeue_count >= 0),
  completed_at TIMESTAMPTZ NULL,
  last_error VARCHAR(240) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_p1b_wb_run_batch UNIQUE (run_key, batch_no)
) WITH (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 10,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 10,
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 10
);

-- 2. Idempotent storage & heap/TOAST autovacuum parameters
ALTER TABLE public.phase1b_work_batches SET (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 10,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 10,
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 10
);

-- 3. Hot-path B-Tree & partial claim indexes
CREATE INDEX IF NOT EXISTS idx_p1b_wb_workspace_id
  ON public.phase1b_work_batches (workspace_id);

CREATE INDEX IF NOT EXISTS idx_p1b_wb_claimable
  ON public.phase1b_work_batches (run_key, priority_tier ASC, batch_no ASC)
  WHERE status IN ('pending', 'claimed');

CREATE INDEX IF NOT EXISTS idx_p1b_wb_created_at
  ON public.phase1b_work_batches (created_at);

-- 4. Drop ONLY the 4 obsolete Phase-1B `% 20` indexes LAST
-- (preserving public.idx_cbp_hashtext_mod20 and public.idx_wctp_active_mod20 intact)
DROP INDEX IF EXISTS public.idx_ksp_hashtext_mod20;
DROP INDEX IF EXISTS public.idx_ctp_active_mod20;
DROP INDEX IF EXISTS public.idx_wnp_active_mod20;
DROP INDEX IF EXISTS public.idx_ww_pin_active_mod20;
