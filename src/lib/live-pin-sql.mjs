/**
 * Canonical Live-Pin Tombstone, Functional GIN Annotation Filter & Raw JSONB Annotation SSOT (`src/lib/live-pin-sql.mjs`)
 *
 * Layer-1 pure leaf (imports ONLY `./sql-guards.mjs`; zero DB/HTTP I/O, < 185 LOC).
 * Centralizes:
 * - Non-tombstoned `universal_master_pins` SQL predicate (`LIVE_MASTER_PIN_PREDICATE_SQL`, `liveMasterPinPredicateSql`)
 * - JS tombstone detection & metadata merge (`isPinTombstoned`, `buildCanonicalTombstoneMetadata`)
 * - PG16-exact functional GIN visual-annotation normalizer & predicate (`normalizeAnnotationTagForGin`, `visualAnnotationHasTagGinSql`)
 * - Raw JSONB annotation term SQL extractor (`RAW_JSONB_ANNOTATION_TERMS_SQL`, `rawJsonbAnnotationTermsSql`)
 */

import { assertSafeTableAlias, assertSafeSqlColumn } from './sql-guards.mjs';

const TOMBSTONED_STATUSES = new Set(['archived_404', 'deleted_404', 'deleted_410']);
const SAFE_GIN_COL_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

function makeRawFragment(sql, rawSql) {
  if (sql && typeof sql.unsafe === 'function') return sql.unsafe(rawSql);
  return {
    __sqlFrag: true, __isSqlFragment: true, text: rawSql, values: [],
    strings: [rawSql], raw: [rawSql], args: [], toString: () => rawSql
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
 * Rejects `'archived_404'`, `'deleted_404'`, `'deleted_410'` identically on BOTH `deleted_status`
 * and `status` (lowercased + trimmed), while preserving `pg_column_size <= 16` and optional
 * `pg_column_size > 1024` PGLZ/TOAST fast-path skips.
 */
export function LIVE_MASTER_PIN_PREDICATE_SQL(alias = 'ump', { hasVelocityColumn = false } = {}) {
  const a = assertSafeTableAlias(alias);
  const m = `${a}.metadata`;
  const toastSkip = hasVelocityColumn
    ? ` OR (pg_column_size(${m}) > 1024 AND ${a}.daily_save_velocity IS NOT NULL)`
    : '';
  return `(${m} IS NULL OR pg_column_size(${m}) <= 16${toastSkip} OR NOT (${m} ?| ARRAY['is_deleted', 'deleted_status', 'status']) OR CASE WHEN jsonb_typeof(${m}) = 'object' THEN (LOWER(BTRIM(COALESCE(${m}->>'is_deleted', 'false'))) <> 'true' AND LOWER(BTRIM(COALESCE(${m}->>'deleted_status', ''))) NOT IN ('archived_404', 'deleted_404', 'deleted_410') AND LOWER(BTRIM(COALESCE(${m}->>'status', ''))) NOT IN ('archived_404', 'deleted_404', 'deleted_410')) ELSE TRUE END)`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `LIVE_MASTER_PIN_PREDICATE_SQL`.
 */
export function liveMasterPinPredicateSql(sql, alias = 'ump', opts = {}) {
  return makeRawFragment(sql, LIVE_MASTER_PIN_PREDICATE_SQL(alias, opts));
}

/**
 * Returns true if `pinOrMeta` (top-level, `.metadata`, `.extra_meta`, or `.ump_metadata`,
 * including JSON-stringified metadata) carries any canonical 404/410 tombstone marker.
 */
export function isPinTombstoned(pinOrMeta) {
  const root = parseMetadataObject(pinOrMeta);
  if (!root) return false;
  if (isObjectTombstoned(root)) return true;
  if (isObjectTombstoned(parseMetadataObject(root.metadata))) return true;
  if (isObjectTombstoned(parseMetadataObject(root.extra_meta))) return true;
  return isObjectTombstoned(parseMetadataObject(root.ump_metadata));
}

/**
 * Returns a clean merged metadata object preserving all prior historical fields while
 * stamping canonical 404/410 tombstone markers (`deleted_at` preserved if already stamped).
 */
export function buildCanonicalTombstoneMetadata(prevMeta = {}, deletedAtIso = new Date().toISOString(), { deletedStatus = null } = {}) {
  const base = parseMetadataObject(prevMeta) || {};
  const existingDeletedAt = typeof base.deleted_at === 'string' && base.deleted_at.trim()
    ? base.deleted_at.trim()
    : '';
  const fallbackIso = typeof deletedAtIso === 'string' && deletedAtIso.trim()
    ? deletedAtIso.trim()
    : new Date().toISOString();
  const explicitStatus = typeof deletedStatus === 'string' ? deletedStatus.trim().toLowerCase() : '';
  const prevStatus = typeof base.deleted_status === 'string' ? base.deleted_status.trim().toLowerCase() : '';
  const resolvedStatus = TOMBSTONED_STATUSES.has(explicitStatus)
    ? explicitStatus
    : (TOMBSTONED_STATUSES.has(prevStatus) ? prevStatus : 'archived_404');
  return {
    ...base,
    is_deleted: true,
    deleted_status: resolvedStatus,
    deleted_at: existingDeletedAt || fallbackIso
  };
}

/**
 * Mirrors PG16 `public.pae_extract_annotation_tags(p_va jsonb)` character-for-character:
 * 12 case-sensitive `replace` calls in exact order, ASCII-space `TRIM` (`0x20`), then `.toLowerCase()`.
 */
export function normalizeAnnotationTagForGin(rawTag) {
  if (rawTag === null || rawTag === undefined) return '';
  let text = '';
  if (typeof rawTag === 'string') {
    text = rawTag;
  } else if (typeof rawTag === 'number') {
    text = String(rawTag);
  } else if (typeof rawTag === 'object' && !Array.isArray(rawTag) && typeof rawTag.name === 'string') {
    text = rawTag.name;
  } else {
    return '';
  }
  if (text.replace(/^ +| +$/g, '') === '') return '';
  return text
    .replaceAll('&rsquo;', '\u2019')
    .replaceAll('&lsquo;', '\u2018')
    .replaceAll('&rdquo;', '\u201D')
    .replaceAll('&ldquo;', '\u201C')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replace(/^ +| +$/g, '')
    .toLowerCase();
}

/**
 * Emits a functional GIN `@>` array-containment predicate hitting `idx_ump_visual_annotations_tags_gin`.
 */
export function visualAnnotationHasTagGinSql(sql, rawTag, colExpr = 'ump.visual_annotations') {
  if (typeof colExpr !== 'string' || !SAFE_GIN_COL_RE.test(colExpr)) {
    throw new TypeError(`Invalid SQL column expression: ${JSON.stringify(colExpr)}`);
  }
  const norm = normalizeAnnotationTagForGin(rawTag);
  if (norm === '') {
    return typeof sql === 'function' ? sql`FALSE` : makeRawFragment(null, 'FALSE');
  }
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    return sql`public.pae_extract_annotation_tags(${sql.unsafe(colExpr)}) @> ARRAY[${norm}]::text[]`;
  }
  const s0 = `public.pae_extract_annotation_tags(${colExpr}) @> ARRAY[`;
  const s1 = ']::text[]';
  return {
    __sqlFrag: true, __isSqlFragment: true, text: `${s0}$1${s1}`, values: [norm],
    strings: [s0, s1], raw: [s0, s1], args: [norm], toString: () => `${s0}${JSON.stringify(norm)}${s1}`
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
