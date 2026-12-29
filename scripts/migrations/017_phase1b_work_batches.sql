-- ============================================================================
-- scripts/migrations/017_phase1b_work_batches.sql
-- Version: 017 (phase1b_work_batches)
--
-- Canonical V6 PR-13 Dynamic Phase-1B Work-Stealing Queue & Index Hygiene:
--   1. Creates LOGGED base table #46 `public.phase1b_work_batches` with
--      `batch_no = -1` atomic run-header seeding sentinel support, strict
--      named CHECK / UNIQUE / composite FK (`ON DELETE SET NULL (folder_id)`)
--      constraints, `pin_ids TEXT[] COMPRESSION lz4`, `fillfactor = 85`, and
--      tight heap + TOAST autovacuum thresholds.
--   2. Creates the 5 hot-path B-Tree & split partial indexes:
--        * idx_p1b_wb_workspace_created
--        * idx_p1b_wb_folder_ws (partial on folder_id IS NOT NULL)
--        * idx_p1b_wb_pending (partial on status = 'pending', batch_no >= 0,
--          attempt_count < 3, requeue_count < 10)
--        * idx_p1b_wb_claimed_lease (partial on status = 'claimed', batch_no >= 0,
--          attempt_count < 3, requeue_count < 10)
--        * idx_p1b_wb_created_at
--   3. Zero index-drop DDL on unrelated hot tables inside this transactional
--      migration (retirement of the 4 obsolete Phase-1B `% 20` indexes runs
--      non-blockingly one table at a time in `scripts/lib/migrate-data-hygiene.mjs`,
--      preserving `public.idx_cbp_hashtext_mod20` and `public.idx_wctp_active_mod20`).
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
  folder_id INTEGER NULL CONSTRAINT chk_p1b_wb_folder_id_pos CHECK (folder_id IS NULL OR folder_id > 0),
  batch_no INTEGER NOT NULL CONSTRAINT chk_p1b_wb_batch_no_bounds CHECK (batch_no >= -1),
  priority_tier SMALLINT NOT NULL DEFAULT 2 CONSTRAINT chk_p1b_wb_priority_tier CHECK (priority_tier BETWEEN 1 AND 3),
  pin_ids TEXT[] COMPRESSION lz4 NOT NULL CONSTRAINT chk_p1b_wb_pin_ids_bounds CHECK (
    (batch_no = -1 AND cardinality(pin_ids) = 0)
    OR (
      batch_no >= 0
      AND array_ndims(pin_ids) = 1
      AND cardinality(pin_ids) BETWEEN 1 AND 500
      AND array_position(pin_ids, NULL) IS NULL
      AND array_position(pin_ids, '') IS NULL
    )
  ),
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CONSTRAINT chk_p1b_wb_status CHECK (status IN ('seeding', 'seeded', 'pending', 'claimed', 'completed', 'failed')),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
  CONSTRAINT uq_p1b_wb_run_batch UNIQUE (run_key, batch_no),
  CONSTRAINT fk_p1b_wb_folder_ws FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT chk_p1b_wb_state_coherence CHECK (
    (
      (batch_no = -1 AND status IN ('seeding', 'seeded'))
      OR (batch_no >= 0 AND status IN ('pending', 'claimed', 'completed', 'failed'))
    )
    AND (
      CASE
        WHEN status IN ('pending', 'seeded') THEN
          lease_token IS NULL AND lease_until IS NULL AND claimed_by IS NULL AND claimed_at IS NULL
        WHEN status IN ('claimed', 'seeding') THEN
          lease_token IS NOT NULL AND length(BTRIM(lease_token)) > 0
          AND lease_until IS NOT NULL
          AND claimed_by IS NOT NULL
          AND claimed_at IS NOT NULL
          AND completed_at IS NULL
        WHEN status = 'completed' THEN
          completed_at IS NOT NULL AND lease_token IS NULL AND lease_until IS NULL
        WHEN status = 'failed' THEN
          lease_token IS NULL AND lease_until IS NULL
        ELSE FALSE
      END
    )
  )
) WITH (
  fillfactor = 85,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 10,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 10,
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 10
);

-- 2. Idempotent storage, heap/TOAST autovacuum & LZ4 compression parameters
ALTER TABLE public.phase1b_work_batches SET (
  fillfactor = 85,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 10,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 10,
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 10
);

ALTER TABLE public.phase1b_work_batches
  ALTER COLUMN pin_ids SET COMPRESSION lz4;

-- 3. Hot-path B-Tree & split partial work-stealing / retention indexes
CREATE INDEX IF NOT EXISTS idx_p1b_wb_workspace_created
  ON public.phase1b_work_batches (workspace_id, created_at);

CREATE INDEX IF NOT EXISTS idx_p1b_wb_folder_ws
  ON public.phase1b_work_batches (folder_id, workspace_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_p1b_wb_pending
  ON public.phase1b_work_batches (run_key, priority_tier ASC, batch_no ASC)
  WHERE status = 'pending' AND batch_no >= 0 AND attempt_count < 3 AND requeue_count < 10;

CREATE INDEX IF NOT EXISTS idx_p1b_wb_claimed_lease
  ON public.phase1b_work_batches (run_key, lease_until ASC)
  WHERE status = 'claimed' AND batch_no >= 0 AND attempt_count < 3 AND requeue_count < 10;

CREATE INDEX IF NOT EXISTS idx_p1b_wb_created_at
  ON public.phase1b_work_batches (created_at);
