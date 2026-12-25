/**
 * scripts/lib/keyword-velocity-hydrate.mjs
 *
 * Layer-6 leaf helper for Phase 1B Two-Pass Skinny Manifest & Chunked PK Hydration (`<= 200 NL`, 0 SCCs):
 * - Force-flag resolution + NULL-safe same-day UTC skip SQL predicate (`phase1bDuePinPredicateSql`)
 * - Workspace/global `empty_annotation_retry` config resolver (`resolvePhase1BEmptyAnnotationRetryConfig`)
 * - Pass 2 O(1) PK chunk hydration (`hydratePhase1BChunkPins`) dropping `ump.description` and
 *   replacing bulky `jsonb_agg(folder_positions)` with lean `ARRAY_AGG(DISTINCT ksp.keyword_id)`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { activeVelocityCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../../src/modules/workspaces/settings-helpers.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { buildPhase1BDuePinPredicateSql } from './keyword-velocity-due-sql.mjs';

export function resolvePhase1BForceFlags(options = {}) {
  const rawForce = String(process.env.FORCE_REFRESH ?? '').trim().toLowerCase();
  const force = options?.force !== undefined
    ? Boolean(options.force)
    : ((rawForce === 'false' || rawForce === '0') ? false : (process.argv.includes('--force') || rawForce === 'true' || rawForce === '1'));
  const forceDeep = options?.forceDeep !== undefined
    ? Boolean(options.forceDeep)
    : (options?.forceDeepRefresh !== undefined
      ? Boolean(options.forceDeepRefresh)
      : (process.argv.includes('--force-deep') || process.env.FORCE_DEEP_REFRESH === 'true' || process.env.FORCE_DEEP_REFRESH === '1'));
  return { force, forceDeep, bypassSameDaySkip: Boolean(force || forceDeep || options?.skipSameDayUtc === false) };
}

export async function resolvePhase1BEmptyAnnotationRetryConfig() {
  return {
    emptyAnnotationRetryEnabled: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled,
    emptyAnnotationRetryDays: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days
  };
}

export function phase1bDuePinPredicateSql(targetSql, options = {}) {
  return buildPhase1BDuePinPredicateSql(targetSql, options);
}

function isSkinnyManifestPin(pin) {
  if (!pin || typeof pin !== 'object' || !pin.pin_id) return false;
  return !['is_hydrated', 'save_count', 'last_scraped_at', 'metadata', 'visual_annotations'].some(
    (k) => Object.prototype.hasOwnProperty.call(pin, k)
  );
}

function hydrateUmpColsSql(hydrateSql) {
  return hydrateSql`
    ump.pin_id, ump.creator_username, ump.board_name, ump.board_id, ump.board_url,
    ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count,
    ump.save_count, ump.repin_count, ump.created_at_pinterest, ump.creation_method,
    COALESCE(ump.is_hydrated, FALSE) AS is_hydrated, COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
    ump.last_scraped_at, ump.visual_annotations, ump.image_signature,
    ump.is_repin, ump.root_age_verified, ump.root_pin_id, ump.pin_status, ump.deleted_at,
    ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain,
    ump.destination_url, ump.image_url
  `;
}

function buildChunkSerpKeywordsCteSql(hydrateSql, { skinnyPinIds, cleanWid, cleanFolderId, cleanKwIds, cleanTerms }) {
  const notIgnoredSql = hydrateSql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  if (cleanFolderId !== null) {
    const tkJoinSql = cleanTerms.length > 0 ? hydrateSql`JOIN tracked_keywords tk ON tk.id = ksp.keyword_id` : hydrateSql``;
    const termsFilterSql = cleanTerms.length > 0 ? hydrateSql`AND LOWER(tk.keyword) = ANY(${cleanTerms})` : hydrateSql``;
    const kwFilterSql = (cleanTerms.length === 0 && cleanKwIds.length > 0) ? hydrateSql`AND ksp.keyword_id = ANY(${cleanKwIds}::int[])` : hydrateSql``;
    return hydrateSql`
      SELECT ksp.pin_id, ARRAY_AGG(DISTINCT ksp.keyword_id ORDER BY ksp.keyword_id ASC) AS keyword_ids
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id ${tkJoinSql}
      WHERE ksp.pin_id = ANY(${skinnyPinIds}::text[]) AND kfi.folder_id = ${cleanFolderId}
        AND (${cleanWid}::int IS NULL OR kfi.workspace_id = ${cleanWid}) AND kfi.is_active = TRUE
        ${termsFilterSql} ${kwFilterSql} AND ${notIgnoredSql}
      GROUP BY ksp.pin_id`;
  }
  if (cleanKwIds.length > 0) {
    return hydrateSql`
      SELECT ksp.pin_id, ARRAY_AGG(DISTINCT ksp.keyword_id ORDER BY ksp.keyword_id ASC) AS keyword_ids
      FROM keyword_serp_positions ksp
      WHERE ksp.pin_id = ANY(${skinnyPinIds}::text[]) AND ksp.keyword_id = ANY(${cleanKwIds}::int[])
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid}) AND ${notIgnoredSql}
      GROUP BY ksp.pin_id`;
  }
  return hydrateSql`
    SELECT ksp.pin_id, ARRAY_AGG(DISTINCT ksp.keyword_id ORDER BY ksp.keyword_id ASC) AS keyword_ids
    FROM keyword_serp_positions ksp
    WHERE ksp.pin_id = ANY(${skinnyPinIds}::text[]) AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid}) AND ${notIgnoredSql}
      AND (EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
          WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(hydrateSql, 'kf')})
        OR (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
          AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id WHERE kfi_any.workspace_id = ksp.workspace_id AND kfi_any.keyword_id = ksp.keyword_id AND kf_any.workspace_id = ksp.workspace_id)))
    GROUP BY ksp.pin_id`;
}

export async function hydratePhase1BChunkPins(sql, chunkPins, {
  workspaceId = null, folderId = null, keywordIds = null, targetTerms = null, includeSerpKeywordIds = false, signal = null
} = {}) {
  if (!Array.isArray(chunkPins) || chunkPins.length === 0) return [];
  if (typeof sql !== 'function' || signal?.aborted) return chunkPins;
  const skinnyPinIds = Array.from(new Set(
    chunkPins.filter(isSkinnyManifestPin).map((p) => String(p.pin_id).trim()).filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));
  if (skinnyPinIds.length === 0) return chunkPins;

  const hydrateSql = sql?.noRetry || sql;
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const cleanFolderId = toPositiveIntOrNull(folderId);
  const cleanKwIds = Array.isArray(keywordIds)
    ? Array.from(new Set(keywordIds.map(toPositiveIntOrNull).filter((n) => n !== null))).sort((a, b) => a - b) : [];
  const cleanTerms = Array.isArray(targetTerms)
    ? Array.from(new Set(targetTerms.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))) : [];
  const retryOpts = { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 4000, retryOnStatementTimeout: true, signal };
  const rows = await withDbRetry(() => (includeSerpKeywordIds
    ? hydrateSql`
        WITH chunk_ksp_keywords AS (${buildChunkSerpKeywordsCteSql(hydrateSql, { skinnyPinIds, cleanWid, cleanFolderId, cleanKwIds, cleanTerms })})
        SELECT ${hydrateUmpColsSql(hydrateSql)}, COALESCE(ck.keyword_ids, ARRAY[]::int[]) AS keyword_ids
        FROM universal_master_pins ump LEFT JOIN chunk_ksp_keywords ck ON ck.pin_id = ump.pin_id
        WHERE ump.pin_id = ANY(${skinnyPinIds}::text[]);`
    : hydrateSql`SELECT ${hydrateUmpColsSql(hydrateSql)} FROM universal_master_pins ump WHERE ump.pin_id = ANY(${skinnyPinIds}::text[]);`), retryOpts);

  const byPinId = new Map((Array.isArray(rows) ? rows : []).filter((r) => r?.pin_id).map((r) => [String(r.pin_id), r]));
  const hydrated = [];
  for (const pin of chunkPins) {
    if (!isSkinnyManifestPin(pin)) { hydrated.push(pin); continue; }
    const umpRow = byPinId.get(String(pin.pin_id).trim());
    if (!umpRow) continue;
    const { keyword_ids: rawKwIds, ...umpFields } = umpRow;
    const kwIds = Array.isArray(rawKwIds)
      ? Array.from(new Set(rawKwIds.map(toPositiveIntOrNull).filter((n) => n !== null))).sort((a, b) => a - b) : [];
    const directKwId = toPositiveIntOrNull(pin.keyword_id);
    const hasPos = Array.isArray(pin.folder_positions) && pin.folder_positions.length > 0;
    const mappedPositions = !hasPos && kwIds.length > 0
      ? kwIds.map((keyword_id) => (keyword_id === directKwId
        ? { keyword_id, rank_position: pin.rank_position ?? null, guest_rank_position: pin.guest_rank_position ?? null, last_known_rank: pin.last_known_rank ?? null, last_known_guest_rank: pin.last_known_guest_rank ?? null, is_displaced: Boolean(pin.is_displaced) }
        : { keyword_id }))
      : null;
    hydrated.push({
      ...umpFields, ...pin,
      keyword_id: directKwId ?? (kwIds.length > 0 ? kwIds[0] : null),
      ...(mappedPositions ? { folder_positions: mappedPositions } : {})
    });
  }
  return hydrated;
}
