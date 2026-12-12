/**
 * Canonical Live-Pin Tombstone & Raw JSONB Annotation Extraction SSOT (`src/lib/live-pin-sql.mjs`)
 *
 * Layer-1 pure leaf (imports ONLY `./sql-guards.mjs`; zero DB/HTTP I/O, < 160 LOC).
 * Centralizes:
 * - Non-tombstoned `universal_master_pins` SQL predicate (`LIVE_MASTER_PIN_PREDICATE_SQL`, `liveMasterPinPredicateSql`)
 * - JS tombstone detection & metadata merge (`isPinTombstoned`, `buildCanonicalTombstoneMetadata`)
 * - Raw JSONB annotation term SQL extractor (`RAW_JSONB_ANNOTATION_TERMS_SQL`, `rawJsonbAnnotationTermsSql`)
 *   preserving raw entity bytes and rejecting non-string JSONB primitives (`12345`, booleans, nulls).
 */

import { assertSafeTableAlias, assertSafeSqlColumn } from './sql-guards.mjs';

const TOMBSTONED_STATUSES = new Set(['archived_404', 'deleted_404', 'deleted_410']);

function makeRawFragment(sql, rawSql) {
  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(rawSql);
  }
  return {
    __sqlFrag: true,
    __isSqlFragment: true,
    text: rawSql,
    values: [],
    strings: [rawSql],
    raw: [rawSql],
    args: [],
    toString: () => rawSql
  };
}

function parseMetadataObject(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (_) { return null; }
    if (typeof obj === 'string') {
      try { obj = JSON.parse(obj); } catch (_) { return null; }
    }
  }
  return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : null;
}

function isObjectTombstoned(obj) {
  if (!obj) return false;
  if (obj.is_deleted === true || String(obj.is_deleted ?? '').trim().toLowerCase() === 'true') {
    return true;
  }
  const deletedStatus = String(obj.deleted_status ?? '').trim().toLowerCase();
  if (deletedStatus && TOMBSTONED_STATUSES.has(deletedStatus)) {
    return true;
  }
  const status = String(obj.status ?? '').trim().toLowerCase();
  return Boolean(status && TOMBSTONED_STATUSES.has(status));
}

/**
 * Pure PostgreSQL boolean predicate matching non-tombstoned master pin rows.
 * Uses single-pass `?| ARRAY[...]` fast-path and optional `pg_column_size > 1024`
 * PGLZ/TOAST skip when `hasVelocityColumn = true` on `universal_master_pins` aliases.
 */
export function LIVE_MASTER_PIN_PREDICATE_SQL(alias = 'ump', { hasVelocityColumn = false } = {}) {
  const a = assertSafeTableAlias(alias);
  const toastSkip = hasVelocityColumn
    ? ` OR (pg_column_size(${a}.metadata) > 1024 AND ${a}.daily_save_velocity IS NOT NULL)`
    : '';
  return `(${a}.metadata IS NULL OR pg_column_size(${a}.metadata) <= 16${toastSkip} OR NOT (${a}.metadata ?| ARRAY['is_deleted', 'deleted_status', 'status']) OR CASE WHEN jsonb_typeof(${a}.metadata) = 'object' THEN (COALESCE(${a}.metadata->>'is_deleted', 'false') <> 'true' AND COALESCE(${a}.metadata->>'deleted_status', '') NOT IN ('archived_404', 'deleted_404', 'deleted_410') AND COALESCE(${a}.metadata->>'status', '') <> 'archived_404') ELSE TRUE END)`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `LIVE_MASTER_PIN_PREDICATE_SQL`.
 */
export function liveMasterPinPredicateSql(sql, alias = 'ump', opts = {}) {
  return makeRawFragment(sql, LIVE_MASTER_PIN_PREDICATE_SQL(alias, opts));
}

/**
 * Returns true if `pinOrMeta` (top-level or `.metadata`, including JSON-stringified metadata)
 * carries any canonical 404/410 tombstone marker.
 */
export function isPinTombstoned(pinOrMeta) {
  const root = parseMetadataObject(pinOrMeta);
  if (!root) return false;
  if (isObjectTombstoned(root)) return true;
  const nestedMeta = parseMetadataObject(root.metadata);
  return isObjectTombstoned(nestedMeta);
}

/**
 * Returns a clean merged metadata object preserving all prior historical fields while
 * stamping canonical 404/410 tombstone markers (`deleted_at` preserved if already stamped).
 */
export function buildCanonicalTombstoneMetadata(prevMeta = {}, deletedAtIso = new Date().toISOString()) {
  const base = parseMetadataObject(prevMeta) || {};
  const existingDeletedAt = typeof base.deleted_at === 'string' && base.deleted_at.trim()
    ? base.deleted_at.trim()
    : '';
  const fallbackIso = typeof deletedAtIso === 'string' && deletedAtIso.trim()
    ? deletedAtIso.trim()
    : new Date().toISOString();
  return {
    ...base,
    is_deleted: true,
    deleted_status: 'archived_404',
    deleted_at: existingDeletedAt || fallbackIso
  };
}

/**
 * PostgreSQL set-returning table expression extracting raw string / object-`name`
 * annotation terms with ZERO HTML entity pre-decoding while ignoring non-string JSONB primitives.
 */
export function RAW_JSONB_ANNOTATION_TERMS_SQL(colExpr = 'ump.visual_annotations') {
  const col = assertSafeSqlColumn(colExpr);
  return `(SELECT CASE WHEN jsonb_typeof(elem) = 'string' THEN elem #>> '{}' WHEN jsonb_typeof(elem) = 'object' AND jsonb_typeof(elem->'name') = 'string' THEN elem->>'name' ELSE NULL END AS term FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END) AS elem)`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `RAW_JSONB_ANNOTATION_TERMS_SQL`.
 */
export function rawJsonbAnnotationTermsSql(sql, colExpr = 'ump.visual_annotations') {
  return makeRawFragment(sql, RAW_JSONB_ANNOTATION_TERMS_SQL(colExpr));
}
