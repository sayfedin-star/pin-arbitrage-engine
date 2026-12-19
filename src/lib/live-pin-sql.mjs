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

import { assertSafeTableAlias, assertSafeSqlColumn, makeRawSqlFragment } from './sql-guards.mjs';

const TOMBSTONED_STATUSES = new Set(['archived_404', 'deleted_404', 'deleted_410']);
const SAFE_GIN_COL_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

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

function hasNonEmptyTimestamp(val) {
  if (val instanceof Date) return !Number.isNaN(val.getTime());
  return typeof val === 'string' && val.trim().length > 0;
}

function isObjectTombstoned(obj) {
  if (!obj) return false;
  const pinStatus = String(obj.pin_status ?? '').trim().toLowerCase();
  if (pinStatus && TOMBSTONED_STATUSES.has(pinStatus)) {
    return true;
  }
  if (hasNonEmptyTimestamp(obj.deleted_at)) {
    return true;
  }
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
 * Pure PostgreSQL boolean predicate matching live non-tombstoned master pin rows
 * via indexed `universal_master_pins.pin_status = 'live'`.
 */
export function LIVE_MASTER_PIN_PREDICATE_SQL(alias = 'ump', _opts = {}) {
  const a = assertSafeTableAlias(alias);
  return `${a}.pin_status = 'live'`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `LIVE_MASTER_PIN_PREDICATE_SQL`.
 */
export function liveMasterPinPredicateSql(sql, alias = 'ump', opts = {}) {
  return makeRawSqlFragment(sql, LIVE_MASTER_PIN_PREDICATE_SQL(alias, opts));
}

/**
 * Matches live pins OR archived/deleted 404 pins that still carry non-empty `visual_annotations`
 * (used by Taxonomy & Displaced Vault annotation extraction).
 */
export function liveOrAnnotated404PinSql(sql, alias = 'ump') {
  const a = assertSafeTableAlias(alias);
  return makeRawSqlFragment(
    sql,
    `(${LIVE_MASTER_PIN_PREDICATE_SQL(a)} OR (${a}.pin_status IN ('archived_404', 'deleted_404') AND jsonb_typeof(${a}.visual_annotations) = 'array' AND jsonb_array_length(${a}.visual_annotations) > 0))`
  );
}

/**
 * Resolves canonical tombstone status (`archived_404` | `deleted_404` | `deleted_410`),
 * preserving HTTP 410 / `deleted_410` monotonically over generic 404 markers.
 */
export function resolveCanonicalDeletedStatus(input = {}, { fallback = 'archived_404', prevStatus = null } = {}) {
  const obj = parseMetadataObject(input) || {};
  const meta = parseMetadataObject(obj.metadata) || {};
  const extra = parseMetadataObject(obj.extra_meta) || {};
  const patch = parseMetadataObject(obj.metadata_patch) || {};
  const rawHttp = Number(obj.status ?? obj.http_status ?? obj.statusCode ?? meta.http_status ?? extra.http_status ?? 0);
  const explicitCandidates = [
    obj.pin_status, meta.pin_status, extra.pin_status, patch.pin_status,
    obj.deleted_status, meta.deleted_status, extra.deleted_status, patch.deleted_status,
    obj.status, meta.status, extra.status, patch.status
  ].map((v) => String(v ?? '').trim().toLowerCase());
  if (rawHttp === 410 || explicitCandidates.includes('deleted_410')) return 'deleted_410';
  const prevNorm = String(prevStatus ?? '').trim().toLowerCase();
  if (TOMBSTONED_STATUSES.has(prevNorm)) return prevNorm;
  for (const cand of explicitCandidates) {
    if (TOMBSTONED_STATUSES.has(cand)) return cand;
  }
  return TOMBSTONED_STATUSES.has(fallback) ? fallback : 'archived_404';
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
    return typeof sql === 'function' ? sql`FALSE` : makeRawSqlFragment(null, 'FALSE');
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
function RAW_JSONB_ANNOTATION_TERMS_SQL(colExpr = 'ump.visual_annotations') {
  const col = assertSafeSqlColumn(colExpr);
  return `(SELECT CASE WHEN jsonb_typeof(elem) = 'string' THEN elem #>> '{}' WHEN jsonb_typeof(elem) = 'object' AND jsonb_typeof(elem->'name') = 'string' THEN elem->>'name' ELSE NULL END AS term FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END) AS elem)`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `RAW_JSONB_ANNOTATION_TERMS_SQL`.
 */
export function rawJsonbAnnotationTermsSql(sql, colExpr = 'ump.visual_annotations') {
  return makeRawSqlFragment(sql, RAW_JSONB_ANNOTATION_TERMS_SQL(colExpr));
}
