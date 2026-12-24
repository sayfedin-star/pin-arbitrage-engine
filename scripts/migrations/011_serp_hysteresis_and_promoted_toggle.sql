-- ============================================================================
-- scripts/migrations/011_serp_hysteresis_and_promoted_toggle.sql
-- Version: 011 (serp_hysteresis_and_promoted_toggle)
--
-- Canonical V6 Dual-SERP 2-Consecutive-UTC-Day Hysteresis, Workspace Promoted
-- Ads Capture Toggle & Idempotent Taxonomy Metadata Backfill:
--   - Adds `missed_auth_days`, `auth_last_miss_date`, `missed_guest_days`,
--     `guest_last_miss_date` to `public.keyword_serp_positions` with non-negative
--     CHECK constraints, expands `chk_ksp_active_has_slot` to allow `'grace'`
--     rows (`is_displaced = FALSE` with vacant rank slots and non-null miss date),
--     and idempotently upgrades generated `serp_presence` to emit `'grace'`.
--   - Adds `missed_guest_days` and `guest_last_miss_date` to
--     `public.keyword_serp_guest_unresolved`.
--   - Adds `capture_promoted_ads BOOLEAN NOT NULL DEFAULT FALSE` to
--     `public.workspace_settings`.
--   - Performs an idempotent metadata-only backfill from
--     `public.pinterest_interest_taxonomy` (`country = 'US'`, `slug`) onto
--     `public.tracked_keywords` (stamping `taxonomy_checked_at` for both mapped
--     and unmapped matches, and filling missing `search_volume`, `interest_id`,
--     and `seo_breadcrumbs` when `mapped = TRUE` without clobbering existing values).
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - Zero synthetic Day-1 rank or Displaced Vault reconstruction.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Dual-SERP hysteresis columns & constraints on `public.keyword_serp_positions`
ALTER TABLE public.keyword_serp_positions
  ADD COLUMN IF NOT EXISTS missed_auth_days SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auth_last_miss_date DATE NULL,
  ADD COLUMN IF NOT EXISTS missed_guest_days SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS guest_last_miss_date DATE NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ksp_missed_auth_days'
      AND conrelid = 'public.keyword_serp_positions'::regclass
  ) THEN
    ALTER TABLE public.keyword_serp_positions
      ADD CONSTRAINT chk_ksp_missed_auth_days CHECK (missed_auth_days >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ksp_missed_guest_days'
      AND conrelid = 'public.keyword_serp_positions'::regclass
  ) THEN
    ALTER TABLE public.keyword_serp_positions
      ADD CONSTRAINT chk_ksp_missed_guest_days CHECK (missed_guest_days >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ksp_active_has_slot'
      AND conrelid = 'public.keyword_serp_positions'::regclass
      AND pg_get_constraintdef(oid) ILIKE '%auth_last_miss_date%'
      AND pg_get_constraintdef(oid) ILIKE '%guest_last_miss_date%'
  ) THEN
    ALTER TABLE public.keyword_serp_positions
      DROP CONSTRAINT IF EXISTS chk_ksp_active_has_slot;
    ALTER TABLE public.keyword_serp_positions
      ADD CONSTRAINT chk_ksp_active_has_slot CHECK (
        is_displaced = TRUE
        OR rank_position IS NOT NULL
        OR guest_rank_position IS NOT NULL
        OR auth_last_miss_date IS NOT NULL
        OR guest_last_miss_date IS NOT NULL
      );
  END IF;
END $$;

-- 2. Upgrade generated `serp_presence` column ONLY when expression lacks `'grace'`
DO $$
DECLARE
  v_expr text;
BEGIN
  SELECT pg_get_expr(d.adbin, d.adrelid)
  INTO v_expr
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.keyword_serp_positions'::regclass
    AND a.attname = 'serp_presence'
    AND NOT a.attisdropped;

  IF v_expr IS NULL OR POSITION('''grace''' IN v_expr) = 0 THEN
    ALTER TABLE public.keyword_serp_positions
      DROP COLUMN IF EXISTS serp_presence;
    ALTER TABLE public.keyword_serp_positions
      ADD COLUMN serp_presence VARCHAR(16) GENERATED ALWAYS AS (
        CASE
          WHEN rank_position IS NOT NULL AND guest_rank_position IS NOT NULL THEN 'dual'
          WHEN rank_position IS NOT NULL THEN 'auth_only'
          WHEN guest_rank_position IS NOT NULL THEN 'guest_only'
          WHEN is_displaced = FALSE THEN 'grace'
          ELSE 'displaced'
        END
      ) STORED;
  END IF;
END $$;

-- 3. Guest unresolved hysteresis columns & constraint on `public.keyword_serp_guest_unresolved`
ALTER TABLE public.keyword_serp_guest_unresolved
  ADD COLUMN IF NOT EXISTS missed_guest_days SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS guest_last_miss_date DATE NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ksgu_missed_guest_days'
      AND conrelid = 'public.keyword_serp_guest_unresolved'::regclass
  ) THEN
    ALTER TABLE public.keyword_serp_guest_unresolved
      ADD CONSTRAINT chk_ksgu_missed_guest_days CHECK (missed_guest_days >= 0);
  END IF;
END $$;

-- 4. Workspace-scoped Promoted Ads capture toggle (`DEFAULT FALSE`)
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS capture_promoted_ads BOOLEAN NOT NULL DEFAULT FALSE;

-- 5. Idempotent `pinterest_interest_taxonomy` (US) -> `tracked_keywords` metadata backfill
WITH matched AS (
  SELECT
    tk.id AS keyword_id,
    pit.mapped,
    pit.interest_id,
    pit.search_volume,
    pit.has_explicit_volume,
    pit.breadcrumbs,
    pit.updated_at
  FROM public.tracked_keywords tk
  JOIN public.pinterest_interest_taxonomy pit
    ON pit.country = 'US'
   AND POSITION('&' IN COALESCE(tk.keyword, '')) = 0
   AND pit.slug = LEFT(
     BTRIM(
       regexp_replace(
         LOWER(
           translate(
             regexp_replace(
               normalize(LOWER(translate(COALESCE(tk.keyword, ''), U&'\00B4', '')), NFKD),
               U&'[\0300-\036f]+',
               '',
               'g'
             ),
             U&'\0027\2019\2018\201B\02BC\0060\00B4',
             ''
           )
         ),
         '[^a-z0-9]+',
         '-',
         'g'
       ),
       '-'
     ),
     255
   )
  UNION ALL
  SELECT
    tk.id AS keyword_id,
    pit.mapped,
    pit.interest_id,
    pit.search_volume,
    pit.has_explicit_volume,
    pit.breadcrumbs,
    pit.updated_at
  FROM public.tracked_keywords tk
  JOIN public.pinterest_interest_taxonomy pit
    ON pit.country = 'US'
   AND POSITION('&' IN COALESCE(tk.keyword, '')) > 0
   AND pit.slug = LEFT(
     BTRIM(
       regexp_replace(
         LOWER(
           translate(
             regexp_replace(
               normalize(
                 LOWER(
                   translate(
                     COALESCE((
                       SELECT string_agg(
                         CASE
                           WHEN rm.m[1] IS NULL THEN rm.m[2]
                           WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN
                             CASE
                               WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val)
                               ELSE rm.m[1]
                             END
                           ELSE CASE LOWER(rm.m[1])
                             WHEN '&amp;' THEN '&'
                             WHEN '&lt;' THEN '<'
                             WHEN '&gt;' THEN '>'
                             WHEN '&quot;' THEN '"'
                             WHEN '&apos;' THEN ''''
                             WHEN '&nbsp;' THEN ' '
                             WHEN '&rsquo;' THEN U&'\2019'
                             WHEN '&lsquo;' THEN U&'\2018'
                             WHEN '&rdquo;' THEN U&'\201D'
                             WHEN '&ldquo;' THEN U&'\201C'
                             WHEN '&ndash;' THEN U&'\2013'
                             WHEN '&mdash;' THEN U&'\2014'
                             WHEN '&hellip;' THEN U&'\2026'
                             WHEN '&copy;' THEN U&'\00A9'
                             WHEN '&reg;' THEN U&'\00AE'
                             WHEN '&trade;' THEN U&'\2122'
                             ELSE rm.m[1]
                           END
                         END,
                         '' ORDER BY rm.ord
                       )
                       FROM regexp_matches(COALESCE(tk.keyword, ''), '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord)
                       CROSS JOIN LATERAL (
                         SELECT CASE
                           WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL
                           WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN
                             CASE
                               WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6
                               THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int
                               ELSE -1
                             END
                           ELSE
                             CASE
                               WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7
                               THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int
                               ELSE -1
                             END
                         END AS val
                       ) cp
                     ), ''),
                     U&'\00B4',
                     ''
                   )
                 ),
                 NFKD
               ),
               U&'[\0300-\036f]+',
               '',
               'g'
             ),
             U&'\0027\2019\2018\201B\02BC\0060\00B4',
             ''
           )
         ),
         '[^a-z0-9]+',
         '-',
         'g'
       ),
       '-'
     ),
     255
   )
)
UPDATE public.tracked_keywords tk
SET
  search_volume = CASE
    WHEN m.mapped = TRUE
      AND tk.search_volume IS NULL
      AND m.search_volume IS NOT NULL
      AND (m.search_volume > 0 OR m.has_explicit_volume = TRUE)
    THEN m.search_volume
    ELSE tk.search_volume
  END,
  interest_id = CASE
    WHEN m.mapped = TRUE
      AND NULLIF(BTRIM(COALESCE(tk.interest_id, '')), '') IS NULL
      AND m.interest_id IS NOT NULL
      AND m.interest_id ~ '^[1-9][0-9]*$'
    THEN m.interest_id
    ELSE tk.interest_id
  END,
  seo_breadcrumbs = CASE
    WHEN m.mapped = TRUE
      AND (jsonb_typeof(tk.seo_breadcrumbs) <> 'array' OR jsonb_array_length(tk.seo_breadcrumbs) = 0)
      AND jsonb_typeof(m.breadcrumbs) = 'array'
      AND jsonb_array_length(m.breadcrumbs) > 0
    THEN m.breadcrumbs
    ELSE tk.seo_breadcrumbs
  END,
  taxonomy_checked_at = COALESCE(tk.taxonomy_checked_at, m.updated_at, NOW()),
  updated_at = NOW()
FROM matched m
WHERE tk.id = m.keyword_id
  AND (
    tk.taxonomy_checked_at IS NULL
    OR (
      m.mapped = TRUE AND (
        (tk.search_volume IS NULL AND m.search_volume IS NOT NULL AND (m.search_volume > 0 OR m.has_explicit_volume = TRUE))
        OR (NULLIF(BTRIM(COALESCE(tk.interest_id, '')), '') IS NULL AND m.interest_id IS NOT NULL AND m.interest_id ~ '^[1-9][0-9]*$')
        OR (
          (jsonb_typeof(tk.seo_breadcrumbs) <> 'array' OR jsonb_array_length(tk.seo_breadcrumbs) = 0)
          AND jsonb_typeof(m.breadcrumbs) = 'array'
          AND jsonb_array_length(m.breadcrumbs) > 0
        )
      )
    )
  );
