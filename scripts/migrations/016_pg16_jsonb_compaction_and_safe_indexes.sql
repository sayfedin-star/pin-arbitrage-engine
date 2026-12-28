-- ============================================================================
-- scripts/migrations/016_pg16_jsonb_compaction_and_safe_indexes.sql
-- Version: 016 (pg16_jsonb_compaction_and_safe_indexes)
--
-- Canonical V6 PR-10 PG16 LZ4 TOAST Compression, Lossless JSONB Compaction &
-- Safe Index Hygiene:
--   1. Enables PG16 `COMPRESSION lz4` BEFORE row rewrites on UMP & taxonomy TOAST cols.
--   2. Strips dead board keys (`board_cover_url`, `board_thumbnail_url`, `board_name`)
--      from `universal_master_pins.metadata` and losslessly compacts derivable
--      `annotations_with_links` `/ideas/<slug>/<idea_id>/` URLs.
--   3. Compacts `pinterest_interest_taxonomy.{related_interests,ideas_pivots}` objects
--      into canonical positional tuples (preserving `breadcrumbs`, `updated_at`, `expires_at`).
--   4. Drops redundant `public.idx_ksdh_pin_id` LAST.
-- Rules: LF-only, 0 BOM, 0 BEGIN/COMMIT, 0 CONCURRENTLY, 0 DELETE schema_migrations, 100% idempotent.
-- ============================================================================

-- 1. Enable PG16 LZ4 TOAST compression BEFORE row rewrites (attcompression = 'l')
ALTER TABLE public.universal_master_pins
  ALTER COLUMN metadata SET COMPRESSION lz4,
  ALTER COLUMN description SET COMPRESSION lz4;

ALTER TABLE public.pinterest_interest_taxonomy
  ALTER COLUMN breadcrumbs SET COMPRESSION lz4,
  ALTER COLUMN related_interests SET COMPRESSION lz4,
  ALTER COLUMN ideas_pivots SET COMPRESSION lz4;

-- 2. Idempotent universal_master_pins.metadata dead-key strip + lossless AWL URL compaction
UPDATE public.universal_master_pins ump
SET metadata = CASE
  WHEN jsonb_typeof(ump.metadata->'annotations_with_links') = 'array' THEN
    jsonb_set(
      ump.metadata - ARRAY['board_cover_url', 'board_thumbnail_url', 'board_name']::text[],
      '{annotations_with_links}',
      COALESCE((
        SELECT jsonb_agg(
          CASE
            WHEN s.sql_slug <> ''
              AND regexp_replace(COALESCE(e.val->>'url', ''), '^https://(www\.)?pinterest\.com', '', 'i')
                  = ('/ideas/' || s.sql_slug || '/' || (e.val->>'idea_id') || '/')
            THEN e.val - 'url' ELSE e.val
          END
          ORDER BY e.ord
        )
        FROM jsonb_array_elements(ump.metadata->'annotations_with_links') WITH ORDINALITY AS e(val, ord)
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN jsonb_typeof(e.val) = 'object' AND (e.val ? 'url')
              AND jsonb_typeof(e.val->'url') = 'string' AND jsonb_typeof(e.val->'name') = 'string'
              AND COALESCE(e.val->>'idea_id', '') ~ '^[1-9][0-9]{0,29}$'
              AND COALESCE(e.val->>'name', '') <> '' AND POSITION('&' IN COALESCE(e.val->>'name', '')) = 0
            THEN LEFT(BTRIM(regexp_replace(LOWER(translate(
              regexp_replace(normalize(LOWER(translate(COALESCE(e.val->>'name', ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'),
              U&'\0027\2019\2018\201B\02BC\0060\00B4', ''
            )), '[^a-z0-9]+', '-', 'g'), '-'), 255)
            ELSE ''
          END AS sql_slug
        ) s
      ), '[]'::jsonb),
      FALSE
    )
  ELSE ump.metadata - ARRAY['board_cover_url', 'board_thumbnail_url', 'board_name']::text[]
END
WHERE jsonb_typeof(ump.metadata) = 'object'
  AND (
    ump.metadata ?| ARRAY['board_cover_url', 'board_thumbnail_url', 'board_name']::text[]
    OR (
      jsonb_typeof(ump.metadata->'annotations_with_links') = 'array'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(ump.metadata->'annotations_with_links') AS e(val)
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN jsonb_typeof(e.val) = 'object' AND (e.val ? 'url')
              AND jsonb_typeof(e.val->'url') = 'string' AND jsonb_typeof(e.val->'name') = 'string'
              AND COALESCE(e.val->>'idea_id', '') ~ '^[1-9][0-9]{0,29}$'
              AND COALESCE(e.val->>'name', '') <> '' AND POSITION('&' IN COALESCE(e.val->>'name', '')) = 0
            THEN LEFT(BTRIM(regexp_replace(LOWER(translate(
              regexp_replace(normalize(LOWER(translate(COALESCE(e.val->>'name', ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'),
              U&'\0027\2019\2018\201B\02BC\0060\00B4', ''
            )), '[^a-z0-9]+', '-', 'g'), '-'), 255)
            ELSE ''
          END AS sql_slug
        ) s
        WHERE s.sql_slug <> ''
          AND regexp_replace(COALESCE(e.val->>'url', ''), '^https://(www\.)?pinterest\.com', '', 'i')
              = ('/ideas/' || s.sql_slug || '/' || (e.val->>'idea_id') || '/')
      )
    )
  );

-- 3. Idempotent pinterest_interest_taxonomy positional tuple compaction (breadcrumbs untouched)
UPDATE public.pinterest_interest_taxonomy pit
SET
  related_interests = CASE
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(pit.related_interests) x WHERE jsonb_typeof(x) = 'object') THEN
      COALESCE((
        SELECT jsonb_agg(
          CASE
            WHEN jsonb_typeof(e.val) = 'array' THEN e.val
            WHEN jsonb_typeof(e.val) = 'string' THEN jsonb_build_array(BTRIM(e.val #>> '{}'))
            WHEN u.v_non_std_url IS NOT NULL THEN jsonb_build_array(r.v_name, r.v_id, u.v_non_std_url)
            WHEN r.v_id IS NOT NULL THEN jsonb_build_array(r.v_name, r.v_id)
            ELSE jsonb_build_array(r.v_name)
          END ORDER BY e.ord
        )
        FROM jsonb_array_elements(pit.related_interests) WITH ORDINALITY AS e(val, ord)
        CROSS JOIN LATERAL (
          SELECT
            CASE WHEN jsonb_typeof(e.val) = 'object'
              THEN COALESCE(NULLIF(BTRIM(e.val->>'name'), ''), NULLIF(BTRIM(e.val->>'key'), ''), '') ELSE '' END AS v_name,
            CASE
              WHEN jsonb_typeof(e.val) <> 'object' THEN NULL
              WHEN LTRIM(BTRIM(COALESCE(e.val->>'id', '')), '0') ~ '^[1-9][0-9]{0,29}$' THEN LTRIM(BTRIM(e.val->>'id'), '0')
              WHEN LTRIM(BTRIM(COALESCE(e.val->>'origin_interest_id', '')), '0') ~ '^[1-9][0-9]{0,29}$' THEN LTRIM(BTRIM(e.val->>'origin_interest_id'), '0')
              ELSE NULL
            END AS v_id,
            CASE WHEN jsonb_typeof(e.val) = 'object' THEN BTRIM(COALESCE(e.val->>'url', '')) ELSE '' END AS v_raw_url
        ) r
        CROSS JOIN LATERAL (
          SELECT CASE WHEN r.v_raw_url = '' OR r.v_name = '' OR POSITION('&' IN r.v_name) = 0 THEN r.v_name
            ELSE COALESCE((
              SELECT string_agg(CASE WHEN rm.m[1] IS NULL THEN rm.m[2]
                WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN CASE WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END
                ELSE CASE LOWER(rm.m[1])
                  WHEN '&amp;' THEN '&' WHEN '&lt;' THEN '<' WHEN '&gt;' THEN '>' WHEN '&quot;' THEN '"' WHEN '&apos;' THEN '''' WHEN '&nbsp;' THEN ' '
                  WHEN '&rsquo;' THEN U&'\2019' WHEN '&lsquo;' THEN U&'\2018' WHEN '&rdquo;' THEN U&'\201D' WHEN '&ldquo;' THEN U&'\201C'
                  WHEN '&ndash;' THEN U&'\2013' WHEN '&mdash;' THEN U&'\2014' WHEN '&hellip;' THEN U&'\2026'
                  WHEN '&copy;' THEN U&'\00A9' WHEN '&reg;' THEN U&'\00AE' WHEN '&trade;' THEN U&'\2122' ELSE rm.m[1] END END, '' ORDER BY rm.ord)
              FROM regexp_matches(r.v_name, '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord)
              CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL
                WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6
                  THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END
                ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7
                  THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp
            ), '') END AS v_decoded
        ) dec
        CROSS JOIN LATERAL (
          SELECT
            CASE WHEN r.v_raw_url = '' OR r.v_name = '' THEN ''
              ELSE LEFT(BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(dec.v_decoded, U&'\00B4', '')), NFKD),
                U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-'), 255) END AS v_slug,
            regexp_replace(r.v_raw_url, '^https://([a-z0-9-]+\.)?pinterest\.com', '', 'i') AS v_stripped
        ) sl
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN r.v_raw_url = '' THEN NULL
            WHEN sl.v_slug = '' THEN r.v_raw_url
            WHEN (CASE WHEN POSITION('?' IN sl.v_stripped) > 0 OR POSITION('#' IN sl.v_stripped) > 0 OR RIGHT(sl.v_stripped, 1) = '/'
              THEN sl.v_stripped ELSE sl.v_stripped || '/' END)
              = (CASE WHEN r.v_id IS NOT NULL THEN '/ideas/' || sl.v_slug || '/' || r.v_id || '/' ELSE '/ideas/' || sl.v_slug || '/' END) THEN NULL
            ELSE r.v_raw_url END AS v_non_std_url
        ) u
        WHERE jsonb_typeof(e.val) = 'array' OR (jsonb_typeof(e.val) = 'string' AND BTRIM(e.val #>> '{}') <> '') OR (jsonb_typeof(e.val) = 'object' AND r.v_name <> '')
      ), '[]'::jsonb)
    ELSE pit.related_interests
  END,
  ideas_pivots = CASE
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(pit.ideas_pivots) x WHERE jsonb_typeof(x) = 'object') THEN
      COALESCE((
        SELECT jsonb_agg(
          CASE
            WHEN jsonb_typeof(e.val) = 'array' THEN e.val
            WHEN jsonb_typeof(e.val) = 'string' THEN jsonb_build_array(BTRIM(e.val #>> '{}'))
            WHEN u.v_non_std_url IS NOT NULL THEN jsonb_build_array(p.v_label, p.v_id, p.v_distinct_full, u.v_non_std_url)
            WHEN p.v_distinct_full IS NOT NULL THEN jsonb_build_array(p.v_label, p.v_id, p.v_distinct_full)
            WHEN p.v_id IS NOT NULL THEN jsonb_build_array(p.v_label, p.v_id)
            ELSE jsonb_build_array(p.v_label)
          END ORDER BY e.ord
        )
        FROM jsonb_array_elements(pit.ideas_pivots) WITH ORDINALITY AS e(val, ord)
        CROSS JOIN LATERAL (
          SELECT
            CASE WHEN jsonb_typeof(e.val) = 'object' THEN COALESCE(NULLIF(BTRIM(e.val->>'label'), ''), NULLIF(BTRIM(e.val->>'pivot_display_text'), ''), '') ELSE '' END AS v_raw_label,
            CASE WHEN jsonb_typeof(e.val) = 'object' THEN COALESCE(NULLIF(BTRIM(e.val->>'full_name'), ''), NULLIF(BTRIM(e.val->>'pivot_full_name'), ''), '') ELSE '' END AS v_raw_full,
            CASE WHEN jsonb_typeof(e.val) = 'object' THEN COALESCE(NULLIF(BTRIM(e.val->>'url'), ''), NULLIF(BTRIM(e.val->>'pivot_url'), ''), '') ELSE '' END AS v_raw_url
        ) r
        CROSS JOIN LATERAL (
          SELECT
            COALESCE(NULLIF(r.v_raw_label, ''), r.v_raw_full) AS v_label,
            CASE WHEN r.v_raw_full <> '' AND r.v_raw_full <> COALESCE(NULLIF(r.v_raw_label, ''), r.v_raw_full) THEN r.v_raw_full ELSE NULL END AS v_distinct_full,
            COALESCE(NULLIF(r.v_raw_full, ''), r.v_raw_label) AS v_term,
            CASE
              WHEN jsonb_typeof(e.val) <> 'object' THEN NULL
              WHEN LTRIM(BTRIM(COALESCE(e.val->>'id', '')), '0') ~ '^[1-9][0-9]{0,29}$' THEN LTRIM(BTRIM(e.val->>'id'), '0')
              ELSE substring(regexp_replace(regexp_replace(r.v_raw_url, '[?#].*$', ''),
                '^https://([a-z0-9-]+\.)*pinterest\.(com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})/', '/', 'i')
                FROM '(?i)^/ideas/[^/]+/([1-9][0-9]{0,29})/?$')
            END AS v_id
        ) p
        CROSS JOIN LATERAL (
          SELECT CASE WHEN r.v_raw_url = '' OR p.v_label = '' OR POSITION('&' IN p.v_term) = 0 THEN p.v_term
            ELSE COALESCE((
              SELECT string_agg(CASE WHEN rm.m[1] IS NULL THEN rm.m[2]
                WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN CASE WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END
                ELSE CASE LOWER(rm.m[1])
                  WHEN '&amp;' THEN '&' WHEN '&lt;' THEN '<' WHEN '&gt;' THEN '>' WHEN '&quot;' THEN '"' WHEN '&apos;' THEN '''' WHEN '&nbsp;' THEN ' '
                  WHEN '&rsquo;' THEN U&'\2019' WHEN '&lsquo;' THEN U&'\2018' WHEN '&rdquo;' THEN U&'\201D' WHEN '&ldquo;' THEN U&'\201C'
                  WHEN '&ndash;' THEN U&'\2013' WHEN '&mdash;' THEN U&'\2014' WHEN '&hellip;' THEN U&'\2026'
                  WHEN '&copy;' THEN U&'\00A9' WHEN '&reg;' THEN U&'\00AE' WHEN '&trade;' THEN U&'\2122' ELSE rm.m[1] END END, '' ORDER BY rm.ord)
              FROM regexp_matches(p.v_term, '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord)
              CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL
                WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6
                  THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END
                ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7
                  THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp
            ), '') END AS v_decoded
        ) dec
        CROSS JOIN LATERAL (
          SELECT
            CASE WHEN r.v_raw_url = '' OR p.v_label = '' THEN ''
              ELSE LEFT(BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(dec.v_decoded, U&'\00B4', '')), NFKD),
                U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-'), 255) END AS v_slug,
            regexp_replace(r.v_raw_url, '^https://([a-z0-9-]+\.)?pinterest\.com', '', 'i') AS v_stripped
        ) sl
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN r.v_raw_url = '' THEN NULL
            WHEN sl.v_slug = '' THEN r.v_raw_url
            WHEN (CASE WHEN POSITION('?' IN sl.v_stripped) > 0 OR POSITION('#' IN sl.v_stripped) > 0 OR RIGHT(sl.v_stripped, 1) = '/'
              THEN sl.v_stripped ELSE sl.v_stripped || '/' END)
              = (CASE WHEN p.v_id IS NOT NULL THEN '/ideas/' || sl.v_slug || '/' || p.v_id || '/' ELSE '/ideas/' || sl.v_slug || '/' END) THEN NULL
            ELSE r.v_raw_url END AS v_non_std_url
        ) u
        WHERE jsonb_typeof(e.val) = 'array' OR (jsonb_typeof(e.val) = 'string' AND BTRIM(e.val #>> '{}') <> '') OR (jsonb_typeof(e.val) = 'object' AND p.v_label <> '')
      ), '[]'::jsonb)
    ELSE pit.ideas_pivots
  END
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(pit.related_interests) e WHERE jsonb_typeof(e) = 'object')
   OR EXISTS (SELECT 1 FROM jsonb_array_elements(pit.ideas_pivots) e WHERE jsonb_typeof(e) = 'object');

-- 4. Safe Index Hygiene (DROP INDEX LAST to minimize lock hold)
DROP INDEX IF EXISTS public.idx_ksdh_pin_id;
