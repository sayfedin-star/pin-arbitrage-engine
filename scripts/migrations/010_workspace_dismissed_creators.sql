-- ============================================================================
-- scripts/migrations/010_workspace_dismissed_creators.sql
-- Version: 010 (workspace_dismissed_creators)
--
-- Canonical V6 Relational Creator Dismissals SSOT (Pillar B):
--   - Creates `public.workspace_dismissed_creators` with PG16 native
--     `UNIQUE NULLS NOT DISTINCT (workspace_id, folder_id, username)` so both
--     workspace-wide (`folder_id IS NULL`) and campaign-scoped (`folder_id = X`)
--     dismissals are atomic, indexed, and strictly tenant-isolated via composite
--     FK `(folder_id, workspace_id) -> keyword_folders (id, workspace_id)`.
--   - Idempotently migrates legacy JSONB dismissal arrays from
--     `workspace_settings.extraction_targets->'dismissed_creator_handles'` and
--     `keyword_folders.metadata->'dismissed_creators'` into the relational table,
--     then strips both legacy JSONB keys cleanly.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Create relational `public.workspace_dismissed_creators` SSOT table
CREATE TABLE IF NOT EXISTS public.workspace_dismissed_creators (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER NULL,
  username VARCHAR(128) NOT NULL CONSTRAINT chk_wdc_username_canon CHECK (
    username = LOWER(BTRIM(username))
    AND username <> ''
    AND POSITION('@' IN username) = 0
  ),
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_wdc_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT uq_wdc_ws_folder_username
    UNIQUE NULLS NOT DISTINCT (workspace_id, folder_id, username)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_wdc_username_workspace
  ON public.workspace_dismissed_creators (username, workspace_id);

-- 2. Idempotently migrate & strip legacy workspace-level JSONB dismissals (`folder_id = NULL`) when pre-014 extraction_targets exists
DO $mig010_guard$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'extraction_targets'
  ) THEN
    EXECUTE $mig010_ins$
      INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username)
      SELECT DISTINCT
        ws.workspace_id,
        NULL::integer AS folder_id,
        norm.username
      FROM public.workspace_settings ws
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(ws.extraction_targets) = 'object'
            AND jsonb_typeof(ws.extraction_targets->'dismissed_creator_handles') = 'array'
          THEN ws.extraction_targets->'dismissed_creator_handles'
          ELSE '[]'::jsonb
        END
      ) AS raw(elem)
      CROSS JOIN LATERAL (
        SELECT LOWER(BTRIM(REPLACE(COALESCE(raw.elem #>> '{}', ''), '@', ''), E' \t\r\n')) AS username
      ) AS norm
      WHERE jsonb_typeof(ws.extraction_targets) = 'object'
        AND jsonb_typeof(ws.extraction_targets->'dismissed_creator_handles') = 'array'
        AND jsonb_typeof(raw.elem) = 'string'
        AND norm.username <> ''
        AND CHAR_LENGTH(norm.username) <= 50
        AND norm.username ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
        AND norm.username !~ '^(preview_|__system_)'
        AND norm.username = LOWER(BTRIM(norm.username))
        AND POSITION('@' IN norm.username) = 0
      ON CONFLICT (workspace_id, folder_id, username) DO NOTHING
    $mig010_ins$;

    EXECUTE $mig010_upd$
      UPDATE public.workspace_settings
      SET extraction_targets = extraction_targets - 'dismissed_creator_handles'
      WHERE jsonb_typeof(extraction_targets) = 'object'
        AND extraction_targets ? 'dismissed_creator_handles'
    $mig010_upd$;
  END IF;
END $mig010_guard$;

-- 3. Idempotently migrate legacy folder-level JSONB dismissals (`folder_id = kf.id`)
INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username)
SELECT DISTINCT
  kf.workspace_id,
  kf.id AS folder_id,
  norm.username
FROM public.keyword_folders kf
CROSS JOIN LATERAL jsonb_array_elements(
  CASE
    WHEN jsonb_typeof(kf.metadata) = 'object'
      AND jsonb_typeof(kf.metadata->'dismissed_creators') = 'array'
    THEN kf.metadata->'dismissed_creators'
    ELSE '[]'::jsonb
  END
) AS raw(elem)
CROSS JOIN LATERAL (
  SELECT LOWER(BTRIM(REPLACE(COALESCE(raw.elem #>> '{}', ''), '@', ''), E' \t\r\n')) AS username
) AS norm
WHERE jsonb_typeof(kf.metadata) = 'object'
  AND jsonb_typeof(kf.metadata->'dismissed_creators') = 'array'
  AND jsonb_typeof(raw.elem) = 'string'
  AND norm.username <> ''
  AND CHAR_LENGTH(norm.username) <= 50
  AND norm.username ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
  AND norm.username !~ '^(preview_|__system_)'
  AND norm.username = LOWER(BTRIM(norm.username))
  AND POSITION('@' IN norm.username) = 0
ON CONFLICT (workspace_id, folder_id, username) DO NOTHING;

-- 4. Strip legacy JSONB dismissal array from `keyword_folders`
UPDATE public.keyword_folders
SET metadata = metadata - 'dismissed_creators'
WHERE jsonb_typeof(metadata) = 'object'
  AND metadata ? 'dismissed_creators';
