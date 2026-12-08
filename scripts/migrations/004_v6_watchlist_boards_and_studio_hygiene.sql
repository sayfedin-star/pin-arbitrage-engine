-- 004_v6_watchlist_boards_and_studio_hygiene.sql
-- Unified V6 Clean-Slate Schema Hygiene:
-- 1. Watchlist Pins opt-in daily auto-related settings
-- 2. Zero-Cookie Competitor Boards metadata baseline, deltas & nullable unswept pin metrics
-- 3. Pre-constraint purge of preview_*/reserved handles & legacy dead_strike_dates ghosts
-- 4. Symmetric creator handle CHECK constraints on competitor_profiles & workspace_watchlist
-- 5. Transactional partial/composite indexes for Watchlist Pins & Standalone Keyword Newborn
-- Note: Executed in a single transaction by scripts/migrate.mjs (0 BEGIN/COMMIT, 0 CONCURRENTLY).

-- 1. Workspace Settings: Watchlist Pins Daily Auto-Related Controls (opt-in, Zero-VPS-Egress)
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS watchlist_pins_auto_related_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS watchlist_pins_related_limit INTEGER NOT NULL DEFAULT 30;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_ws_watchlist_pins_related_limit'
      AND conrelid = 'public.workspace_settings'::regclass
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_watchlist_pins_related_limit
      CHECK (watchlist_pins_related_limit BETWEEN 10 AND 50);
  END IF;
END $$;

-- 2. Competitor Profiles & Boards: Zero-Cookie Metadata Baseline, Daily Deltas & Nullable Unswept Sums
ALTER TABLE public.competitor_profiles
  ADD COLUMN IF NOT EXISTS boards_baseline_indexed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS boards_last_synced_at TIMESTAMPTZ;

ALTER TABLE public.competitor_boards
  ADD COLUMN IF NOT EXISTS prev_pin_count INT,
  ADD COLUMN IF NOT EXISTS pin_count_delta INT,
  ADD COLUMN IF NOT EXISTS follower_count_delta INT,
  ADD COLUMN IF NOT EXISTS section_count_delta INT,
  ADD COLUMN IF NOT EXISTS prev_last_pinned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS is_new_board BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS last_metadata_synced_at TIMESTAMPTZ;

ALTER TABLE public.competitor_boards
  ALTER COLUMN total_saves DROP NOT NULL,
  ALTER COLUMN total_saves DROP DEFAULT,
  ALTER COLUMN total_repins DROP NOT NULL,
  ALTER COLUMN total_repins DROP DEFAULT,
  ALTER COLUMN saves_gain_last_sweep DROP NOT NULL,
  ALTER COLUMN saves_gain_last_sweep DROP DEFAULT,
  ALTER COLUMN repins_gain_last_sweep DROP NOT NULL,
  ALTER COLUMN repins_gain_last_sweep DROP DEFAULT,
  ALTER COLUMN pins_gain_last_sweep DROP NOT NULL,
  ALTER COLUMN pins_gain_last_sweep DROP DEFAULT;

UPDATE public.competitor_boards
SET total_saves = NULL,
    total_repins = NULL,
    saves_gain_last_sweep = NULL,
    repins_gain_last_sweep = NULL,
    pins_gain_last_sweep = NULL
WHERE last_swept_at IS NULL
  AND (total_saves IS NOT NULL OR total_repins IS NOT NULL);

UPDATE public.competitor_profiles cp
SET boards_baseline_indexed_at = COALESCE(cp.boards_baseline_indexed_at, agg.min_created),
    boards_last_synced_at = COALESCE(cp.boards_last_synced_at, agg.max_updated)
FROM (
  SELECT competitor_id, MIN(created_at) AS min_created, MAX(updated_at) AS max_updated
  FROM public.competitor_boards
  GROUP BY competitor_id
) agg
WHERE cp.id = agg.competitor_id
  AND (cp.boards_baseline_indexed_at IS NULL OR cp.boards_last_synced_at IS NULL);

-- 3. Pre-Constraint Hygiene: Purge preview_*/reserved handles & unprotected dead_strike_dates ghosts
--    Strictly preserves 100% of universal_master_pins (incl. 11 preview_* brand-alias pins!)
--    and strictly protects explicit user-watchlisted creators.
WITH doomed_cp AS (
  SELECT cp.id, LOWER(BTRIM(cp.username)) AS uname
  FROM public.competitor_profiles cp
  WHERE (
      BTRIM(COALESCE(cp.username, '')) = ''
      OR cp.username ~ '[[:space:]/?#@]'
      OR LOWER(BTRIM(cp.username)) LIKE 'preview\_%' ESCAPE '\'
      OR LOWER(BTRIM(cp.username)) LIKE '\_\_system\_%' ESCAPE '\'
      OR LOWER(BTRIM(cp.username)) !~ '^[a-z0-9][a-z0-9._-]{1,49}$'
      OR LOWER(BTRIM(cp.username)) IN (
        'pin','pins','ideas','idea','search','today','explore','business','settings',
        'login','signup','logout','about','help','topics','categories','blog','shop',
        'shopping','watch','videos','create','convert','source','redirect','offsite',
        'ads','creators','newsroom','policy','legal','insights','trends','developers',
        'press','careers','invite','oauth','resource','v3','api','static','assets',
        'images','cdn','www','preview','user','users','pinner','pinners','account',
        'accounts','profile','profiles','discover','home','saved','created',
        'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
      )
    )
    OR (
      cp.last_synced_at IS NULL
      AND jsonb_typeof(cp.metadata) = 'object'
      AND cp.metadata ? 'dead_strike_dates'
      AND NOT EXISTS (
        SELECT 1 FROM public.workspace_watchlist ww
        WHERE ww.entity_type = 'creator'
          AND LOWER(ww.entity_key) = LOWER(cp.username)
          AND (
            ww.sweep_mode = 'full_sweep'
            OR ww.added_from_folder_id IS NOT NULL
            OR BTRIM(COALESCE(ww.notes, '')) <> ''
          )
      )
    )
),
d_cbp AS (DELETE FROM public.competitor_board_pins WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_cb  AS (DELETE FROM public.competitor_boards WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_chs AS (DELETE FROM public.competitor_history_snapshots WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_csp AS (DELETE FROM public.competitor_seed_pins WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_wcp AS (DELETE FROM public.workspace_creator_tracked_pins WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_fci AS (DELETE FROM public.folder_competitor_items WHERE competitor_id IN (SELECT id FROM doomed_cp)),
d_ww  AS (
  DELETE FROM public.workspace_watchlist
  WHERE entity_type = 'creator'
    AND (
      LOWER(BTRIM(entity_key)) IN (SELECT uname FROM doomed_cp)
      OR LOWER(BTRIM(entity_key)) LIKE 'preview\_%' ESCAPE '\'
      OR LOWER(BTRIM(entity_key)) LIKE '\_\_system\_%' ESCAPE '\'
      OR LOWER(BTRIM(entity_key)) !~ '^[a-z0-9][a-z0-9._-]{1,49}$'
      OR LOWER(BTRIM(entity_key)) IN (
        'pin','pins','ideas','idea','search','today','explore','business','settings',
        'login','signup','logout','about','help','topics','categories','blog','shop',
        'shopping','watch','videos','create','convert','source','redirect','offsite',
        'ads','creators','newsroom','policy','legal','insights','trends','developers',
        'press','careers','invite','oauth','resource','v3','api','static','assets',
        'images','cdn','www','preview','user','users','pinner','pinners','account',
        'accounts','profile','profiles','discover','home','saved','created',
        'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
      )
    )
)
DELETE FROM public.competitor_profiles WHERE id IN (SELECT id FROM doomed_cp);

UPDATE public.competitor_profiles
SET metadata = metadata - 'dead_strike_dates', updated_at = NOW()
WHERE jsonb_typeof(metadata) = 'object' AND metadata ? 'dead_strike_dates';

-- 4. Symmetric Creator Handle Integrity Constraints (SQLSTATE 23514-proof after Step 3)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cp_valid_creator_handle'
      AND conrelid = 'public.competitor_profiles'::regclass
  ) THEN
    ALTER TABLE public.competitor_profiles
      ADD CONSTRAINT chk_cp_valid_creator_handle CHECK (
        LOWER(BTRIM(username)) !~ '^(preview_|__system_)'
        AND LOWER(BTRIM(username)) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
        AND LOWER(BTRIM(username)) NOT IN (
          'pin','pins','ideas','idea','search','today','explore','business','settings',
          'login','signup','logout','about','help','topics','categories','blog','shop',
          'shopping','watch','videos','create','convert','source','redirect','offsite',
          'ads','creators','newsroom','policy','legal','insights','trends','developers',
          'press','careers','invite','oauth','resource','v3','api','static','assets',
          'images','cdn','www','preview','user','users','pinner','pinners','account',
          'accounts','profile','profiles','discover','home','saved','created',
          'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_ww_valid_creator_handle'
      AND conrelid = 'public.workspace_watchlist'::regclass
  ) THEN
    ALTER TABLE public.workspace_watchlist
      ADD CONSTRAINT chk_ww_valid_creator_handle CHECK (
        entity_type <> 'creator' OR (
          LOWER(BTRIM(entity_key)) !~ '^(preview_|__system_)'
          AND LOWER(BTRIM(entity_key)) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
          AND LOWER(BTRIM(entity_key)) NOT IN (
            'pin','pins','ideas','idea','search','today','explore','business','settings',
            'login','signup','logout','about','help','topics','categories','blog','shop',
            'shopping','watch','videos','create','convert','source','redirect','offsite',
            'ads','creators','newsroom','policy','legal','insights','trends','developers',
            'press','careers','invite','oauth','resource','v3','api','static','assets',
            'images','cdn','www','preview','user','users','pinner','pinners','account',
            'accounts','profile','profiles','discover','home','saved','created',
            'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
          )
        )
      );
  END IF;
END $$;

-- 5. Safe Cross-Tenant Backfill for Pre-Existing Crawled Watchlist Pins
--    Stamps ONLY WS1's 3 pins crawled after watchlisting (1098245059159013984, 1098245059161615952,
--    710513278754151604); leaves WS2's 1098245059159013984 (watchlisted 5m after crawl) strictly NULL!
UPDATE public.workspace_watchlist ww
SET last_swept_at = cs.last_crawled_at, updated_at = NOW()
FROM public.cluster_seeds cs
WHERE ww.entity_type = 'pin'
  AND ww.entity_key = cs.pin_id
  AND ww.last_swept_at IS NULL
  AND cs.last_crawled_at IS NOT NULL
  AND cs.last_crawled_at >= ww.created_at;

-- 6. Supporting Transactional Partial/Composite Indexes (0 CONCURRENTLY, 0 secondary indexes on competitor_boards)
CREATE INDEX IF NOT EXISTS idx_ww_pin_related_due
  ON public.workspace_watchlist (workspace_id, last_swept_at ASC NULLS FIRST)
  WHERE entity_type = 'pin' AND is_paused = FALSE;

CREATE INDEX IF NOT EXISTS idx_wnp_ws_source_kw_seen
  ON public.workspace_newborn_pins (workspace_id, source_keyword_id, first_seen_at DESC)
  WHERE source_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_ws_seed_query_lower_seen
  ON public.workspace_newborn_pins (workspace_id, LOWER(BTRIM(seed_query)), first_seen_at DESC)
  WHERE seed_query IS NOT NULL;
