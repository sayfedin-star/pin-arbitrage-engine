/**
 * src/modules/pins/repository-upsert-meta-sql.mjs
 *
 * Layer L3 SQL builders for `universal_master_pins` TOAST-safe metadata updates
 * and inline `domain_official_username` projection (`<= 418 NL`, 0 SCCs):
 * - Preserves existing PG16 TOAST pointer (`0` TOAST rewrites) when computed metadata is unchanged
 * - Projects `domain_official_username` strictly from incoming metadata (0 `OLD.metadata` detoast,
 *   never strips `metadata->'domain_official_user'`)
 */

import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { tombstoneStripKeysSql } from './tombstone.mjs';

const SAFE_META_EXPR_RE = /^[a-z_][a-z0-9_.]*$/i;

/**
 * Pure JS counterpart matching Migration-013 `chk_ump_domain_official_username_canon` byte-for-byte.
 */
export function extractCanonicalDomainOfficialUsername(rawOfficialUser) {
  if (!rawOfficialUser || typeof rawOfficialUser !== 'object' || Array.isArray(rawOfficialUser)) return null;
  if (typeof rawOfficialUser.username !== 'string') return null;
  const cand = rawOfficialUser.username.replace(/^ +| +$/g, '').replace(/^@+/, '').toLowerCase().slice(0, 128);
  if (!cand || /[@\s/?#]/.test(cand)) return null;
  return cand;
}

/**
 * Canonical Migration-013-aligned SQL expression extracting normalized `domain_official_username`
 * (`VARCHAR(128)`) from an incoming metadata JSONB column without reading `OLD.metadata`.
 * Matches `chk_ump_domain_official_username_canon` byte-for-byte (coercing non-string, empty,
 * or invalid `[@\s/?#]` values to `NULL`).
 */
export function buildDomainOfficialUsernameFromMetaSql(tx, metaColExpr) {
  const expr = String(metaColExpr || '').trim();
  if (!SAFE_META_EXPR_RE.test(expr)) {
    throw new TypeError(`Invalid metadata column expression: ${metaColExpr}`);
  }
  const norm = `LEFT(LOWER(LTRIM(BTRIM(${expr}->'domain_official_user'->>'username'), '@')), 128)`;
  return makeRawSqlFragment(
    tx,
    `CASE WHEN jsonb_typeof(${expr}) = 'object' `
      + `AND jsonb_typeof(${expr}->'domain_official_user') = 'object' `
      + `AND jsonb_typeof(${expr}->'domain_official_user'->'username') = 'string' `
      + `AND ${norm} <> '' `
      + `AND ${norm} !~ '[@\\s/?#]' `
      + `THEN ${norm} `
      + `ELSE NULL END`
  );
}

function buildUmpMetadataCandidateSql(tx, { isLiveSync, stripToastMetaFrag, stripConflictMetaFrag }) {
  return tx`
    CASE
      WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN
        ((CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
          - ${tombstoneStripKeysSql(tx)} - '__pae_exp_repin')
        || jsonb_build_object(
          'is_deleted', true,
          'deleted_status', CASE
            WHEN jsonb_typeof(universal_master_pins.metadata) = 'object'
              AND LOWER(BTRIM(COALESCE(universal_master_pins.metadata->>'deleted_status', ''))) = 'deleted_410'
            THEN 'deleted_410'
            ELSE COALESCE(NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_status'), ''), 'archived_404')
          END,
          'deleted_at', COALESCE(
            CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN NULLIF(BTRIM(universal_master_pins.metadata->>'deleted_at'), '') ELSE NULL END,
            NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_at'), ''),
            to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
        )
      ELSE (
        (
          (
            CASE WHEN (${isLiveSync} = TRUE OR EXCLUDED.last_scraped_at IS NOT NULL)
              THEN (
                (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                - ARRAY['is_deleted','deleted_status','deleted_at']::text[]
              ) - CASE
                WHEN LOWER(BTRIM(COALESCE(universal_master_pins.metadata->>'status', ''))) IN ('archived_404', 'deleted_404', 'deleted_410')
                THEN 'status' ELSE ''
              END
              ELSE (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
            END
          )
          - ${stripToastMetaFrag}
          - ${stripConflictMetaFrag}
          - '__pae_exp_repin'
        )
        || (COALESCE(EXCLUDED.metadata, '{}'::jsonb) - ${stripToastMetaFrag} - ${stripConflictMetaFrag} - '__pae_exp_repin')
        || CASE
          WHEN jsonb_typeof(EXCLUDED.metadata->'reactions') = 'object' AND EXCLUDED.metadata->'reactions' <> '{}'::jsonb
          THEN jsonb_build_object('reactions', EXCLUDED.metadata->'reactions')
          WHEN jsonb_typeof(universal_master_pins.metadata->'reactions') = 'object' AND universal_master_pins.metadata->'reactions' <> '{}'::jsonb
          THEN jsonb_build_object('reactions', universal_master_pins.metadata->'reactions')
          ELSE '{}'::jsonb
        END
        || CASE
          WHEN (universal_master_pins.metadata ? 'title_tier') OR (EXCLUDED.metadata ? 'title_tier')
          THEN jsonb_build_object(
            'title_tier', GREATEST(
              CASE WHEN (universal_master_pins.metadata->>'title_tier') ~ '^\\d+$' THEN (universal_master_pins.metadata->>'title_tier')::int ELSE 0 END,
              CASE WHEN (EXCLUDED.metadata->>'title_tier') ~ '^\\d+$' THEN (EXCLUDED.metadata->>'title_tier')::int ELSE 0 END
            )
          )
          ELSE '{}'::jsonb
        END
        || CASE
          WHEN jsonb_typeof(universal_master_pins.metadata->'annotations_with_links') = 'array'
            AND jsonb_array_length(universal_master_pins.metadata->'annotations_with_links') > 0
          THEN jsonb_build_object('annotations_with_links', universal_master_pins.metadata->'annotations_with_links')
          ELSE '{}'::jsonb
        END
        || CASE
          WHEN ${isLiveSync} = TRUE AND COALESCE(universal_master_pins.save_count, 0) > 0
            AND universal_master_pins.last_scraped_at IS NOT NULL
            AND (universal_master_pins.last_scraped_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date
            AND ((EXCLUDED.save_count IS NOT NULL AND universal_master_pins.save_count IS DISTINCT FROM EXCLUDED.save_count)
              OR (EXCLUDED.repin_count IS NOT NULL AND universal_master_pins.repin_count IS DISTINCT FROM EXCLUDED.repin_count))
          THEN jsonb_build_object('intraday_snapshots', (
            SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb) FROM (
              SELECT elem, ord FROM jsonb_array_elements(
                (CASE WHEN jsonb_typeof(universal_master_pins.metadata->'intraday_snapshots') = 'array' THEN universal_master_pins.metadata->'intraday_snapshots' ELSE '[]'::jsonb END)
                || jsonb_build_array(jsonb_build_object(
                  'id', 'intra_' || (FLOOR(EXTRACT(EPOCH FROM universal_master_pins.last_scraped_at) * 1000))::bigint::text || '_' || (FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) % 10000)::int::text,
                  'snapshot_date', ((NOW() AT TIME ZONE 'UTC')::date)::text,
                  'recorded_at', to_char(universal_master_pins.last_scraped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                  'save_count', universal_master_pins.save_count, 'repin_count', universal_master_pins.repin_count,
                  'comment_count', universal_master_pins.comment_count, 'share_count', universal_master_pins.share_count
                ))
              ) WITH ORDINALITY AS t(elem, ord) ORDER BY ord DESC LIMIT 24
            ) recent_intra
          )) ELSE '{}'::jsonb
        END
      ) - CASE WHEN ${isLiveSync} = TRUE THEN 'deleted_snapshot_dates' ELSE '' END
        - CASE
            WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_utc'
            WHEN EXCLUDED.is_hydrated = TRUE AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_utc'
            ELSE ''
          END
        - CASE
            WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_at'
            WHEN EXCLUDED.is_hydrated = TRUE AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_at'
            ELSE ''
          END
        || CASE
          WHEN ${isLiveSync} = TRUE
            AND jsonb_typeof(universal_master_pins.metadata->'deleted_snapshot_dates') = 'array'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements_text(universal_master_pins.metadata->'deleted_snapshot_dates') AS elem
              WHERE elem <> (NOW() AT TIME ZONE 'UTC')::date::text
            )
          THEN jsonb_build_object('deleted_snapshot_dates', (
            SELECT jsonb_agg(elem)
            FROM jsonb_array_elements_text(universal_master_pins.metadata->'deleted_snapshot_dates') AS elem
            WHERE elem <> (NOW() AT TIME ZONE 'UTC')::date::text
          ))
          ELSE '{}'::jsonb
        END
    END
  `;
}

function wrapSingleEvalToastGuardSql(tx, candidateSql) {
  return tx`(
    SELECT CASE
      WHEN m.next_meta IS NOT DISTINCT FROM universal_master_pins.metadata
      THEN universal_master_pins.metadata
      ELSE m.next_meta
    END
    FROM (SELECT (${candidateSql}) AS next_meta OFFSET 0) m
  )`;
}

/**
 * TOAST-pointer-preserving single-eval `universal_master_pins.metadata` conflict expression for
 * `ingestPinsBatch`: evaluates the candidate strictly once (`OFFSET 0`) and returns the untouched
 * `universal_master_pins.metadata` Var (reusing PG16's external on-disk TOAST pointer with 0 TOAST
 * inserts/deletes) whenever the computed metadata is unchanged.
 */
export function buildGuardedUmpMetadataOnConflictSql(tx, opts) {
  return wrapSingleEvalToastGuardSql(tx, buildUmpMetadataCandidateSql(tx, opts));
}

function buildCatalogMetadataCandidateSql(tx, stripMetaFrag) {
  return tx`(
    ((CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END) - ${stripMetaFrag})
    || ((CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END) - ${stripMetaFrag})
    || CASE
         WHEN jsonb_typeof(universal_master_pins.metadata->'annotations_with_links') = 'array'
           AND jsonb_array_length(universal_master_pins.metadata->'annotations_with_links') > 0
         THEN jsonb_build_object('annotations_with_links', universal_master_pins.metadata->'annotations_with_links')
         ELSE '{}'::jsonb
       END
  ) - CASE
        WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_utc'
        WHEN COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_utc'
        ELSE ''
      END
    - CASE
        WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_at'
        WHEN COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_at'
        ELSE ''
      END`;
}

/**
 * TOAST-pointer-preserving single-eval `universal_master_pins.metadata` conflict expression for `catalog-hydration`.
 */
export function buildGuardedCatalogMetadataOnConflictSql(tx, stripMetaFrag) {
  return wrapSingleEvalToastGuardSql(tx, buildCatalogMetadataCandidateSql(tx, stripMetaFrag));
}

/**
 * TOAST-pointer-preserving single-eval `universal_master_pins.metadata` conflict expression for `quick-peek-track`.
 */
export function buildGuardedQuickPeekMetadataOnConflictSql(tx) {
  const candidate = tx`((CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END) || COALESCE(EXCLUDED.metadata, '{}'::jsonb))
    - CASE
        WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_utc'
        WHEN COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_utc'
        ELSE ''
      END
    - CASE
        WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_at'
        WHEN COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_at'
        ELSE ''
      END`;
  return wrapSingleEvalToastGuardSql(tx, candidate);
}
