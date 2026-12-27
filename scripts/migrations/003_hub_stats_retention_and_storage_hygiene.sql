-- ============================================================================
-- scripts/migrations/003_hub_stats_retention_and_storage_hygiene.sql
-- Version: 003 (hub_stats_retention_and_storage_hygiene)
--
-- Canonical V6 Rev 7.0+ Schema Expansion (43 -> 44 Base Tables):
--   - Adds `public.folder_summary_stats` (fillfactor=80, PK-only, zero
--     secondary indexes for 100% PG16 HOT updates) with composite workspace-
--     scoped FK to `keyword_folders (id, workspace_id)`.
--   - Adds daily Newborn re-hunt budget & opt-in retention controls to
--     `public.workspace_settings` (`newborn_max_daily_campaigns`,
--     `retention_enabled` defaulting to FALSE for 100% data preservation, and
--     `retention_days`).
--   - Applies non-destructive PG16 storage & query hygiene: fillfactor=100 on
--     append-only history tables, BRIN `recorded_date` indexes (preserving all
--     existing B-tree indexes), composite `idx_kfi_ws_folder_kw`, and tighter
--     autovacuum scale factors on high-churn tables.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - Zero dropped active columns or indexes.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- Guard composite unique target on keyword_folders (declared as uq_kf_id_workspace in 001_clean_schema.sql)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.keyword_folders'::regclass
      AND contype = 'u'
      AND conname = 'uq_kf_id_workspace'
  ) THEN
    ALTER TABLE public.keyword_folders
      ADD CONSTRAINT uq_kf_id_workspace UNIQUE (id, workspace_id);
  END IF;
END $$;

-- (44/44) folder_summary_stats (PK-only, zero secondary indexes -> 100% PG16 HOT updates)
CREATE TABLE IF NOT EXISTS public.folder_summary_stats (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL,
  keyword_count INTEGER NOT NULL DEFAULT 0,
  creator_count INTEGER NOT NULL DEFAULT 0,
  pinned_domain_count INTEGER NOT NULL DEFAULT 0,
  unique_pins_count INTEGER NOT NULL DEFAULT 0,
  active_pins_count INTEGER NOT NULL DEFAULT 0,
  vault_pins_count INTEGER NOT NULL DEFAULT 0,
  newborn_inbox_count INTEGER NOT NULL DEFAULT 0,
  domain_count INTEGER NOT NULL DEFAULT 0,
  discovered_creator_count INTEGER NOT NULL DEFAULT 0,
  taxonomy_terms_count INTEGER NOT NULL DEFAULT 0,
  promoted_ads_count INTEGER NOT NULL DEFAULT 0,
  pin_graph_seeds_count INTEGER NOT NULL DEFAULT 0,
  keywords_preview JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_fss_keywords_preview_arr CHECK (jsonb_typeof(keywords_preview) = 'array'),
  dirty_version BIGINT NOT NULL DEFAULT 1,
  synced_version BIGINT NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, folder_id),
  CONSTRAINT fk_fss_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

-- Add opt-in retention controls unconditionally to workspace_settings (idempotent)
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS retention_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS retention_days SMALLINT NOT NULL DEFAULT 95;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ws_retention_days'
      AND conrelid = 'public.workspace_settings'::regclass
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_retention_days
      CHECK (retention_days BETWEEN 30 AND 3650);
  END IF;
END $$;

-- Guard pre-014 daily Newborn re-hunt cap (skipped once 014 promotes taxonomy_refresh_days; 0 attnum churn)
DO $mig003_guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'taxonomy_refresh_days'
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD COLUMN IF NOT EXISTS newborn_max_daily_campaigns SMALLINT NOT NULL DEFAULT 5;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'chk_ws_newborn_max_daily_campaigns'
        AND conrelid = 'public.workspace_settings'::regclass
    ) THEN
      ALTER TABLE public.workspace_settings
        ADD CONSTRAINT chk_ws_newborn_max_daily_campaigns
        CHECK (newborn_max_daily_campaigns BETWEEN 1 AND 50);
    END IF;
  END IF;
END $mig003_guard$;

-- Non-destructive storage hygiene: append-only fillfactor=100 + tighter autovacuum scale factors
ALTER TABLE public.keyword_serp_daily_history SET (
  fillfactor = 100,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.keyword_popular_pins_history SET (
  fillfactor = 100,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.competitor_history_snapshots SET (
  fillfactor = 100
);

ALTER TABLE public.candidate_graph_nodes SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.keyword_folder_items SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.competitor_profiles SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

-- Non-destructive BRIN date indexes on append-only history tables (existing B-tree indexes untouched)
CREATE INDEX IF NOT EXISTS idx_ksdh_recorded_date_brin
  ON public.keyword_serp_daily_history
  USING brin (recorded_date) WITH (pages_per_range = 32);

CREATE INDEX IF NOT EXISTS idx_kpph_recorded_date_brin
  ON public.keyword_popular_pins_history
  USING brin (recorded_date) WITH (pages_per_range = 32);

-- Composite workspace-folder-keyword index for fast campaign summary & membership scans
CREATE INDEX IF NOT EXISTS idx_kfi_ws_folder_kw
  ON public.keyword_folder_items (workspace_id, folder_id, keyword_id);
