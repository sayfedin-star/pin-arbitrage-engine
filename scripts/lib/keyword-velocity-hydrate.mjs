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
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { activeVelocityCampaignFilterSql, assertSafeTableAlias, makeRawSqlFragment } from '../../src/lib/sql-guards.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { normalizeEmptyAnnotationRetryEnabled, normalizeEmptyAnnotationRetryDays } from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const ISO_TS_PG_REGEX = '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$';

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

export async function resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId = null, logPrefix = '[Velocity]' } = {}) {
  const cleanWorkspaceId = toPositiveIntOrNull(workspaceId);
  let wsSettings = null;
  if (cleanWorkspaceId !== null) {
    wsSettings = await getWorkspaceSettings(sql, cleanWorkspaceId).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`${logPrefix} Workspace ${cleanWorkspaceId} settings lookup warning:`, redactSecrets(err?.message || String(err)));
      return null;
    });
  } else if (typeof sql === 'function') {
    wsSettings = await sql`
      WITH ws_retry AS (
        SELECT
          COALESCE(CASE WHEN LOWER(COALESCE(ws.extraction_targets->>'empty_annotation_retry_enabled', '')) IN ('true', 'false') THEN (ws.extraction_targets->>'empty_annotation_retry_enabled')::boolean ELSE NULL END, TRUE) AS retry_enabled,
          COALESCE(CASE WHEN (ws.extraction_targets->>'empty_annotation_retry_days') ~ '^[0-9]+$' THEN (ws.extraction_targets->>'empty_annotation_retry_days')::int ELSE NULL END, 7) AS retry_days
        FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
      )
      SELECT COALESCE(BOOL_OR(retry_enabled), FALSE) AS empty_annotation_retry_enabled,
        (MIN(retry_days) FILTER (WHERE retry_enabled = TRUE))::int AS empty_annotation_retry_days
      FROM ws_retry;
    `.then((rows) => rows?.[0] || null).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`${logPrefix} Global workspace settings lookup warning:`, redactSecrets(err?.message || String(err)));
      return null;
    });
  }
  return {
    emptyAnnotationRetryEnabled: normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true),
    emptyAnnotationRetryDays: normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7)
  };
}

export function phase1bDuePinPredicateSql(targetSql, {
  alias = 'ump', bypassSameDaySkip = false, emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
} = {}) {
  if (bypassSameDaySkip) return makeRawSqlFragment(targetSql, '');
  const a = assertSafeTableAlias(alias);
  const retryEnabled = normalizeEmptyAnnotationRetryEnabled(emptyAnnotationRetryEnabled, true);
  const retryDays = normalizeEmptyAnnotationRetryDays(emptyAnnotationRetryDays, 7);
  const hasAnnotationsSql = `COALESCE(jsonb_typeof(${a}.visual_annotations) = 'array' AND jsonb_array_length(${a}.visual_annotations) > 0, FALSE)`;
  const hasCheckedSql = `COALESCE(${a}.metadata->>'deep_dna_checked_at', '') ~ '${ISO_TS_PG_REGEX}'`;
  const hasRetriedSql = `COALESCE(${a}.metadata->>'empty_annotation_retried_at', '') ~ '${ISO_TS_PG_REGEX}'`;
  const annotationSatisfiedSql = retryEnabled
    ? `(${hasAnnotationsSql} OR (${hasCheckedSql} AND (${hasRetriedSql} OR CASE WHEN ${hasCheckedSql} THEN (${a}.metadata->>'deep_dna_checked_at')::timestamptz <= NOW() AND (${a}.metadata->>'deep_dna_checked_at')::timestamptz > NOW() - INTERVAL '${retryDays} days' ELSE FALSE END)))`
    : `(${hasAnnotationsSql} OR ${hasCheckedSql})`;
  return makeRawSqlFragment(targetSql, `AND NOT (
    (${a}.last_scraped_at IS NOT NULL AND (${a}.last_scraped_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date
      AND ${a}.is_hydrated = TRUE AND ${a}.save_count IS NOT NULL AND ${a}.created_at_pinterest IS NOT NULL
      AND COALESCE(${a}.creation_method, '') <> 'unhydrated_stub' AND ${annotationSatisfiedSql})
    OR (COALESCE(${a}.metadata->>'hydration_attempted_utc', '') = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD')
      AND (${a}.save_count IS NULL OR ${a}.is_hydrated = FALSE))
  )`);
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
  if (byPinId.size === 0) return chunkPins;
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
