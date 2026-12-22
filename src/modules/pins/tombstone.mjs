/**
 * src/modules/pins/tombstone.mjs
 *
 * Unified Transactional Master-Pin Tombstone & Displaced Vault Helper (`< 220 LOC`).
 * Single persistence authority for HTTP 404/410 confirmed master-pin tombstones:
 * - Atomically nulls all 8 live velocity & rolling gain columns on `universal_master_pins`
 * - Strips heavy dead bloat keys from `metadata` (including duplicated flat `visual_annotations`)
 *   while strictly preserving `annotations_with_links` (clickable idea links up to 9 tags)
 * - Monotonically preserves any existing first-deletion `metadata->>'deleted_at'` timestamp
 *   and `deleted_410` status while stamping fresh `last_scraped_at = NOW()` + `updated_at = NOW()`
 * - Atomically displaces active `keyword_serp_positions` rows into the Displaced Vault
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { isPinTombstoned, buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import { FORBIDDEN_UMP_METADATA_KEYS } from '../../domain/pin-intelligence-meta.mjs';
import { isValidNumericPinId, toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';

const TOMBSTONE_STATUS_SET = new Set(['archived_404', 'deleted_404', 'deleted_410']);
const STRICT_ISO_PRESERVE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function validateTombstoneTimestamp(raw) {
  const iso = toSafePgIsoTimestamp(raw);
  if (!iso) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (STRICT_ISO_PRESERVE_RE.test(trimmed)) return trimmed;
  }
  return iso;
}

const TOMBSTONE_STRIP_METADATA_KEYS = Object.freeze([
  'visual_annotations', 'rich_metadata', 'story_pin_data', 'carousel_data', 'embed_data',
  'native_pin_stats', 'pin_join_annotations', 'shopping_data', 'videos', 'images', 'raw_pin'
]);

const TOMBSTONE_STRIP_KEYS_LITERAL = `ARRAY[${[...TOMBSTONE_STRIP_METADATA_KEYS, ...FORBIDDEN_UMP_METADATA_KEYS].map((k) => `'${k}'`).join(',')}]::text[]`;

function isPidgetsMissingOnly(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (obj.is_missing === true && obj.confirmed_deleted !== true) return true;
  const src = String(obj._source ?? obj.source ?? '').trim().toLowerCase();
  return Boolean(src === 'pidgets' && obj.confirmed_deleted !== true);
}

/**
 * Zero-parameter SQL fragment emitting the canonical `text[]` array of heavy metadata
 * keys stripped whenever a master pin is tombstoned (never stripping `annotations_with_links`).
 */
export function tombstoneStripKeysSql(sql) {
  return makeRawSqlFragment(sql, TOMBSTONE_STRIP_KEYS_LITERAL);
}

/**
 * Resolves canonical tombstone status (`archived_404` | `deleted_404` | `deleted_410`),
 * preserving HTTP 410 / `deleted_410` monotonically over generic 404 markers.
 */
export function resolveCanonicalDeletedStatus(input = {}, { fallback = 'archived_404', prevStatus = null } = {}) {
  const obj = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const meta = (obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)) ? obj.metadata : {};
  const extra = (obj.extra_meta && typeof obj.extra_meta === 'object' && !Array.isArray(obj.extra_meta)) ? obj.extra_meta : {};
  const patch = (obj.metadata_patch && typeof obj.metadata_patch === 'object' && !Array.isArray(obj.metadata_patch)) ? obj.metadata_patch : {};
  const rawHttp = Number(obj.status ?? obj.http_status ?? obj.statusCode ?? meta.http_status ?? extra.http_status ?? 0);
  const explicitCandidates = [
    obj.pin_status, meta.pin_status, extra.pin_status, patch.pin_status,
    obj.deleted_status, meta.deleted_status, extra.deleted_status, patch.deleted_status,
    obj.status, meta.status, extra.status, patch.status
  ].map((v) => String(v ?? '').trim().toLowerCase());
  if (rawHttp === 410 || explicitCandidates.includes('deleted_410')) return 'deleted_410';
  const prevNorm = String(prevStatus ?? '').trim().toLowerCase();
  if (TOMBSTONE_STATUS_SET.has(prevNorm)) return prevNorm;
  for (const cand of explicitCandidates) {
    if (TOMBSTONE_STATUS_SET.has(cand)) return cand;
  }
  return TOMBSTONE_STATUS_SET.has(fallback) ? fallback : 'archived_404';
}

/**
 * Displaces active SERP rows for confirmed tombstoned pin IDs into the Displaced Vault
 * (`is_displaced = TRUE`, preserving `last_known_rank` / `last_known_guest_rank`).
 */
export async function displaceTombstonedSerpPositionsTx(tx, pinIds = []) {
  if (typeof tx !== 'function') return 0;
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim())
      .filter((id) => isValidNumericPinId(id))
  )).sort((a, b) => a.localeCompare(b));
  if (cleanIds.length === 0) return 0;
  if (cleanIds.length === 1) {
    await tx`
      UPDATE keyword_serp_positions
      SET
        is_displaced = TRUE,
        last_known_rank = COALESCE(rank_position, last_known_rank),
        last_known_guest_rank = COALESCE(guest_rank_position, last_known_guest_rank),
        rank_position = NULL,
        guest_rank_position = NULL,
        displaced_date = COALESCE(displaced_date, NOW()),
        updated_at = NOW()
      WHERE pin_id = ${cleanIds[0]}
        AND (is_displaced = FALSE OR rank_position IS NOT NULL OR guest_rank_position IS NOT NULL);
    `;
    return 1;
  }
  await tx`
    UPDATE keyword_serp_positions
    SET
      is_displaced = TRUE,
      last_known_rank = COALESCE(rank_position, last_known_rank),
      last_known_guest_rank = COALESCE(guest_rank_position, last_known_guest_rank),
      rank_position = NULL,
      guest_rank_position = NULL,
      displaced_date = COALESCE(displaced_date, NOW()),
      updated_at = NOW()
    WHERE pin_id = ANY(${cleanIds}::text[])
      AND (is_displaced = FALSE OR rank_position IS NOT NULL OR guest_rank_position IS NOT NULL);
  `;
  return cleanIds.length;
}

/**
 * Propagates confirmed 404/410 live-scrape flags and canonical `deleted_status` onto
 * normalized `ingestPinsBatch` rows so tombstones always stamp `last_scraped_at = NOW()`.
 */
export function applyLiveTombstoneOverrides(pins = [], rows = [], { isLiveSync = false } = {}) {
  const overrides = new Map();
  for (const p of (Array.isArray(pins) ? pins : [])) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    if (isPidgetsMissingOnly(p)) continue;
    const rawHttp = Number(p.status ?? p.http_status ?? p.metadata?.http_status ?? 0);
    if (!isPinTombstoned(p) && p.confirmed_deleted !== true && rawHttp !== 404 && rawHttp !== 410) continue;
    const rawId = String(p.pin_id ?? p.id ?? '').trim();
    if (!isValidNumericPinId(rawId)) continue;
    const liveScraped = !(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
    const delStatus = resolveCanonicalDeletedStatus(p);
    const prev = overrides.get(rawId);
    overrides.set(rawId, {
      wasLiveScraped: Boolean(prev?.wasLiveScraped || liveScraped),
      deletedStatus: delStatus !== 'archived_404' ? delStatus : (prev?.deletedStatus || delStatus)
    });
  }
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (isPinTombstoned(r)) {
      const ov = overrides.get(r.pin_id);
      if (ov?.wasLiveScraped || !r.is_cached_carryover) r.was_live_scraped = true;
      const effStatus = ov?.deletedStatus || resolveCanonicalDeletedStatus(r);
      r.pin_status = effStatus;
      r.deleted_at = validateTombstoneTimestamp(r.deleted_at) || validateTombstoneTimestamp(r.metadata?.deleted_at) || new Date().toISOString();
      if (r.metadata && typeof r.metadata === 'object') {
        r.metadata.deleted_status = effStatus;
        r.metadata.deleted_at = validateTombstoneTimestamp(r.metadata.deleted_at) || r.deleted_at;
      }
    } else if (isLiveSync && !r.is_cached_carryover) {
      r.was_live_scraped = true;
      r.pin_status = 'live';
      r.deleted_at = null;
    }
  }
}

function normalizeTombstoneEntries(entries, { defaultStatus = null, defaultDeletedAt = null } = {}) {
  const rawList = Array.isArray(entries) ? entries : (entries != null ? [entries] : []);
  const fallbackIso = validateTombstoneTimestamp(defaultDeletedAt) || new Date().toISOString();
  const byId = new Map();

  for (const item of rawList) {
    const obj = (typeof item === 'string' || typeof item === 'number')
      ? { pin_id: String(item) }
      : (item && typeof item === 'object' && !Array.isArray(item) ? item : null);
    if (!obj || isPidgetsMissingOnly(obj)) continue;
    const pid = String(obj.pin_id ?? obj.id ?? obj.candidate_pin_id ?? '').trim();
    if (!isValidNumericPinId(pid)) continue;
    const prev = byId.get(pid);
    const prevStatus = prev?.pin_status || prev?.meta_patch?.deleted_status || defaultStatus || null;
    const deletedStatus = resolveCanonicalDeletedStatus(obj, { prevStatus });
    const rawDelAt = obj.metadata_patch?.deleted_at || obj.meta_patch?.deleted_at || obj.metadata?.deleted_at || obj.extra_meta?.deleted_at || obj.deleted_at;
    const resolvedDelAt = validateTombstoneTimestamp(rawDelAt)
      || validateTombstoneTimestamp(prev?.deleted_at)
      || validateTombstoneTimestamp(prev?.meta_patch?.deleted_at)
      || fallbackIso;
    byId.set(pid, {
      pin_id: pid,
      pin_status: deletedStatus,
      deleted_at: resolvedDelAt,
      meta_patch: buildCanonicalTombstoneMetadata({}, resolvedDelAt, { deletedStatus })
    });
  }

  return Array.from(byId.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
}

/**
 * Atomically tombstones one (single descriptor) or many (array of descriptors) master pins
 * on `universal_master_pins` and displaces active SERP rows into the Displaced Vault.
 *
 * @param {Function} sql - PostgreSQL client or active transaction handle
 * @param {string|object|Array<string|object>} entries - Single pin descriptor or batch array
 * @param {object} [options]
 * @param {boolean} [options.inTransaction=false] - True when `sql` is already an active `tx`
 * @param {boolean} [options.displaceSerp=true] - Whether to displace active SERP rows in same tx
 * @param {string|null} [options.deletedStatus=null] - Default canonical deleted_status override
 * @param {string|null} [options.deletedAt=null] - Fallback ISO deleted_at timestamp
 * @param {number} [options.chunkSize=250] - Batch chunk size (1..500) for array mode
 * @returns {Promise<{ tombstonedCount: number, displacedCount: number, pinIds: string[], deletedStatusByPinId: Record<string, string> }>}
 */
export async function tombstoneMasterPins(sql, entries, options = {}) {
  const empty = { tombstonedCount: 0, displacedCount: 0, pinIds: [], deletedStatusByPinId: {} };
  if (typeof sql !== 'function') return empty;

  const isBatchMode = Array.isArray(entries);
  const {
    inTransaction = false,
    displaceSerp = true,
    deletedStatus = null,
    deletedAt = null,
    chunkSize = 250
  } = options;

  const normalized = normalizeTombstoneEntries(entries, {
    defaultStatus: deletedStatus,
    defaultDeletedAt: deletedAt
  });
  if (normalized.length === 0) return empty;

  const safeChunkSize = Math.max(1, Math.min(500, Math.trunc(Number(chunkSize) || 250)));
  const deletedStatusByPinId = {};
  for (const row of normalized) deletedStatusByPinId[row.pin_id] = row.meta_patch.deleted_status;

  const runWork = async (tx) => {
    const stripKeysFrag = tombstoneStripKeysSql(tx);
    let tombstonedCount = 0;
    let displacedCount = 0;

    if (!isBatchMode && normalized.length === 1) {
      const entry = normalized[0];
      const res = await tx`
        WITH updated AS (
          UPDATE universal_master_pins
          SET
            pin_status = CASE
              WHEN universal_master_pins.pin_status = 'deleted_410'
                OR (jsonb_typeof(metadata) = 'object' AND LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) = 'deleted_410')
                THEN 'deleted_410'
              ELSE ${entry.pin_status}
            END,
            deleted_at = COALESCE(
              universal_master_pins.deleted_at,
              CASE
                WHEN jsonb_typeof(metadata) = 'object' AND NULLIF(BTRIM(metadata->>'deleted_at'), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                  THEN (metadata->>'deleted_at')::timestamptz
                ELSE NULL
              END,
              ${entry.deleted_at}::timestamptz,
              NOW()
            ),
            daily_save_velocity = NULL,
            daily_repin_velocity = NULL,
            delta_saves_24h = NULL,
            delta_repins_24h = NULL,
            gains_5d = NULL,
            gains_7d = NULL,
            gains_10d = NULL,
            gains_15d = NULL,
            visual_annotations = CASE
              WHEN jsonb_typeof(visual_annotations) = 'array' AND jsonb_array_length(visual_annotations) > 9
                THEN COALESCE((
                  SELECT jsonb_agg(elem ORDER BY ord)
                  FROM (SELECT elem, ord FROM jsonb_array_elements(visual_annotations) WITH ORDINALITY AS t(elem, ord) WHERE ord <= 9) va_cap
                ), '[]'::jsonb)
              ELSE visual_annotations
            END,
            metadata = (
              (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
              - ${stripKeysFrag}
            )
              || ${jsonbParam(tx, entry.meta_patch)}
              || CASE
                   WHEN jsonb_typeof(metadata) = 'object' AND NULLIF(BTRIM(metadata->>'deleted_at'), '') IS NOT NULL
                     THEN jsonb_build_object('deleted_at', metadata->>'deleted_at')
                   ELSE '{}'::jsonb
                 END
              || CASE
                   WHEN universal_master_pins.pin_status = 'deleted_410'
                     OR (jsonb_typeof(metadata) = 'object' AND LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) = 'deleted_410')
                     THEN jsonb_build_object('deleted_status', 'deleted_410')
                   ELSE '{}'::jsonb
                 END,
            last_scraped_at = NOW(),
            updated_at = NOW()
          WHERE pin_id = ${entry.pin_id}
          RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM updated;
      `;
      tombstonedCount += Number(res?.[0]?.cnt || 0);
      if (displaceSerp) {
        displacedCount += await displaceTombstonedSerpPositionsTx(tx, [entry.pin_id]);
      }
      return { tombstonedCount, displacedCount };
    }

    for (let i = 0; i < normalized.length; i += safeChunkSize) {
      const chunk = normalized.slice(i, i + safeChunkSize);
      const res = await tx`
        WITH updated AS (
          UPDATE universal_master_pins ump
          SET
            pin_status = CASE
              WHEN ump.pin_status = 'deleted_410'
                OR (jsonb_typeof(ump.metadata) = 'object' AND LOWER(BTRIM(COALESCE(ump.metadata->>'deleted_status', ''))) = 'deleted_410')
                THEN 'deleted_410'
              ELSE CASE
                WHEN x.pin_status IN ('archived_404', 'deleted_404', 'deleted_410') THEN x.pin_status
                ELSE 'archived_404'
              END
            END,
            deleted_at = COALESCE(
              ump.deleted_at,
              CASE
                WHEN jsonb_typeof(ump.metadata) = 'object' AND NULLIF(BTRIM(ump.metadata->>'deleted_at'), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                  THEN (ump.metadata->>'deleted_at')::timestamptz
                ELSE NULL
              END,
              NULLIF(BTRIM(x.deleted_at), '')::timestamptz,
              NOW()
            ),
            daily_save_velocity = NULL,
            daily_repin_velocity = NULL,
            delta_saves_24h = NULL,
            delta_repins_24h = NULL,
            gains_5d = NULL,
            gains_7d = NULL,
            gains_10d = NULL,
            gains_15d = NULL,
            visual_annotations = CASE
              WHEN jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 9
                THEN COALESCE((
                  SELECT jsonb_agg(elem ORDER BY ord)
                  FROM (SELECT elem, ord FROM jsonb_array_elements(ump.visual_annotations) WITH ORDINALITY AS t(elem, ord) WHERE ord <= 9) va_cap
                ), '[]'::jsonb)
              ELSE ump.visual_annotations
            END,
            metadata = (
              (CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata ELSE '{}'::jsonb END)
              - ${stripKeysFrag}
            )
              || x.meta_patch
              || CASE
                   WHEN jsonb_typeof(ump.metadata) = 'object' AND NULLIF(BTRIM(ump.metadata->>'deleted_at'), '') IS NOT NULL
                     THEN jsonb_build_object('deleted_at', ump.metadata->>'deleted_at')
                   ELSE '{}'::jsonb
                 END
              || CASE
                   WHEN ump.pin_status = 'deleted_410'
                     OR (jsonb_typeof(ump.metadata) = 'object' AND LOWER(BTRIM(COALESCE(ump.metadata->>'deleted_status', ''))) = 'deleted_410')
                     THEN jsonb_build_object('deleted_status', 'deleted_410')
                   ELSE '{}'::jsonb
                 END,
            last_scraped_at = NOW(),
            updated_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(pin_id text, pin_status text, deleted_at text, meta_patch jsonb)
          WHERE ump.pin_id = x.pin_id
            AND x.pin_id ~ '^[0-9]{10,30}$'
            AND jsonb_typeof(COALESCE(x.meta_patch, '{}'::jsonb)) = 'object'
          RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM updated;
      `;
      tombstonedCount += Number(res?.[0]?.cnt || 0);
      if (displaceSerp) {
        displacedCount += await displaceTombstonedSerpPositionsTx(tx, chunk.map((c) => c.pin_id));
      }
    }
    return { tombstonedCount, displacedCount };
  };

  const { tombstonedCount, displacedCount } = inTransaction
    ? await runWork(sql)
    : await runInTx(sql, runWork);

  return {
    tombstonedCount,
    displacedCount,
    pinIds: normalized.map((r) => r.pin_id),
    deletedStatusByPinId
  };
}
