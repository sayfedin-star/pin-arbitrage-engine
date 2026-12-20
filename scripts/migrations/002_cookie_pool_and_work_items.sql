-- ============================================================================
-- scripts/migrations/002_cookie_pool_and_work_items.sql
-- Version: 002 (cookie_pool_and_work_items)
--
-- Canonical V6 Rev 7.0+ Schema Expansion (41 -> 43 Base Tables):
--   - Adds `public.workspace_cookie_pool` (multi-cookie Zone-A auth pool with
--     fillfactor=80 and immutable-only secondary indexes for 100% PG16 HOT updates).
--   - Idempotently backfills legacy `workspace_settings.pinterest_cookie_enc`
--     into `workspace_cookie_pool` (preserving workspace-scoped AAD with zero
--     SQL re-encryption and leaving `cookie_fingerprint = NULL` for deterministic
--     SHA-256 backfill via `scripts/encrypt-workspace-cookies.mjs`).
--   - Adds `workspace_settings.auth_max_concurrent_shards_per_cookie` (0..20,
--     default 4) and atomically drops the 7 retired single-cookie/auth columns
--     from `workspace_settings`.
--   - Adds regular logged `public.newborn_run_work_items` (fillfactor=85) with
--     composite workspace-scoped FK to `newborn_runs (id, workspace_id)` and
--     partial pending work-queue index.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- (42/43) workspace_cookie_pool
CREATE TABLE IF NOT EXISTS public.workspace_cookie_pool (
  id SERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  label VARCHAR(64) NOT NULL DEFAULT '',
  cookie_enc TEXT NOT NULL CONSTRAINT chk_wcp_cookie_enc_v1 CHECK (cookie_enc LIKE 'enc:v1:%'),
  cookie_fingerprint CHAR(64) NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cookie_health VARCHAR(24) NOT NULL DEFAULT 'untested' CONSTRAINT chk_wcp_cookie_health CHECK (cookie_health IN ('untested', 'valid', 'expired', 'decrypt_failed')),
  cookie_checked_at TIMESTAMPTZ,
  cookie_last_error VARCHAR(128),
  auth_cooldown_until TIMESTAMPTZ,
  auth_daily_date DATE,
  auth_daily_requests INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

-- Immutable-column indexes ONLY (zero secondary indexes on mutable columns -> 100% PG16 HOT updates)
CREATE INDEX IF NOT EXISTS idx_wcp_workspace
  ON public.workspace_cookie_pool (workspace_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wcp_ws_fingerprint
  ON public.workspace_cookie_pool (workspace_id, cookie_fingerprint)
  WHERE cookie_fingerprint IS NOT NULL;

-- Pure-SQL idempotent backfill from legacy workspace_settings cookie columns (zero SQL re-encryption)
DO $_$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'pinterest_cookie_enc'
  ) THEN
    EXECUTE $backfill$
      INSERT INTO public.workspace_cookie_pool (
        workspace_id,
        label,
        cookie_enc,
        cookie_fingerprint,
        is_enabled,
        cookie_health,
        cookie_checked_at,
        cookie_last_error,
        auth_cooldown_until,
        auth_daily_date,
        auth_daily_requests,
        created_at,
        updated_at
      )
      SELECT
        ws.workspace_id,
        'Primary',
        BTRIM(ws.pinterest_cookie_enc),
        NULL,
        TRUE,
        CASE
          WHEN ws.cookie_health IN ('untested', 'valid', 'expired', 'decrypt_failed') THEN ws.cookie_health
          ELSE 'untested'
        END,
        ws.cookie_checked_at,
        ws.cookie_last_error,
        ws.auth_cooldown_until,
        ws.auth_daily_date,
        COALESCE(ws.auth_daily_requests, 0),
        COALESCE(ws.updated_at, NOW()),
        COALESCE(ws.updated_at, NOW())
      FROM public.workspace_settings ws
      WHERE ws.pinterest_cookie_enc IS NOT NULL
        AND BTRIM(ws.pinterest_cookie_enc) LIKE 'enc:v1:%'
        AND NOT EXISTS (
          SELECT 1
          FROM public.workspace_cookie_pool p
          WHERE p.workspace_id = ws.workspace_id
            AND p.cookie_enc = BTRIM(ws.pinterest_cookie_enc)
        )
    $backfill$;
  END IF;
END $_$;

-- Add shard-per-cookie concurrency setting on workspace_settings (idempotent)
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS auth_max_concurrent_shards_per_cookie SMALLINT NOT NULL DEFAULT 4;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ws_settings_auth_max_shards'
      AND conrelid = 'public.workspace_settings'::regclass
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_settings_auth_max_shards
      CHECK (auth_max_concurrent_shards_per_cookie BETWEEN 0 AND 20);
  END IF;
END $$;

-- Atomically retire the 7 legacy single-cookie/auth columns from workspace_settings
ALTER TABLE public.workspace_settings
  DROP COLUMN IF EXISTS pinterest_cookie_enc,
  DROP COLUMN IF EXISTS cookie_health,
  DROP COLUMN IF EXISTS cookie_checked_at,
  DROP COLUMN IF EXISTS cookie_last_error,
  DROP COLUMN IF EXISTS auth_cooldown_until,
  DROP COLUMN IF EXISTS auth_daily_date,
  DROP COLUMN IF EXISTS auth_daily_requests;

-- Guard composite unique target on newborn_runs (already declared as uq_nruns_id_workspace in 001_clean_schema.sql)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.newborn_runs'::regclass
      AND contype = 'u'
      AND conname = 'uq_nruns_id_workspace'
  ) THEN
    ALTER TABLE public.newborn_runs
      ADD CONSTRAINT uq_nruns_id_workspace UNIQUE (id, workspace_id);
  END IF;
END $$;

-- (43/43) newborn_run_work_items (regular logged table; never UNLOGGED)
CREATE TABLE IF NOT EXISTS public.newborn_run_work_items (
  run_id BIGINT NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  item_kind VARCHAR(16) NOT NULL CONSTRAINT chk_nrwi_item_kind CHECK (item_kind IN ('keyword', 'pivot', 'board')),
  item_key VARCHAR(255) NOT NULL,
  shard_index SMALLINT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CONSTRAINT chk_nrwi_status CHECK (status IN ('pending', 'completed', 'skipped', 'failed')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nrwi_payload_obj CHECK (jsonb_typeof(payload) = 'object'),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (run_id, item_kind, item_key),
  CONSTRAINT fk_nrwi_run_workspace
    FOREIGN KEY (run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 85);

CREATE INDEX IF NOT EXISTS idx_nrwi_run_shard_pending
  ON public.newborn_run_work_items (run_id, shard_index, item_kind)
  WHERE status = 'pending';
