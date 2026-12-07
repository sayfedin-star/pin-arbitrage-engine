/**
 * Keyword Settings, Workspace SERP Quota Configuration & Dynamic Registration (`< 300 LOC`)
 *
 * Aligns 100% to V6 Clean-Slate `workspace_settings.default_serp_top_n` (`25`, `5..100`),
 * `auto_track_serp_creators` (`true`), `default_newborn_cadence_days` (`10`), and
 * workspace-scoped `keyword_folder_items.serp_top_n` / `keyword_serp_positions (workspace_id, keyword_id, pin_id)`.
 */

import { runInTx } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  normalizeNewbornCadenceDays,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { updateKeywordNewbornCadenceOverride } from '../newborn/cadence-store.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';

const MIN_SERP_QUOTA = 5;
const MAX_SERP_QUOTA = 2000;
const DEFAULT_SERP_QUOTA = 25;

export function clampSerpQuota(value, fallback = DEFAULT_SERP_QUOTA) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(MIN_SERP_QUOTA, Math.min(MAX_SERP_QUOTA, Math.round(parsed)));
}

export function clampSerpTopN(value, fallback = DEFAULT_SERP_QUOTA, { allowNull = false } = {}) {
  if (value === null) return allowNull ? null : fallback;
  if (value === undefined || value === '') return allowNull ? null : fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return allowNull ? null : fallback;
  return Math.max(5, Math.min(100, Math.round(parsed)));
}

/**
 * Precedence resolver for SERP pin harvest quota:
 * explicitMaxPins > folderMaxPins > keywordTargetPins > appSettings.default_serp_top_n/max_serp_pins > keywordPagesLimit * 25 > 25
 */
export function resolveEffectiveSerpQuota({
  explicitMaxPins = null,
  keywordTargetPins = null,
  keywordPagesLimit = null,
  folderMaxPins = null,
  appSettings = null
} = {}) {
  const candidates = [
    explicitMaxPins,
    folderMaxPins,
    keywordTargetPins,
    appSettings?.default_serp_top_n,
    appSettings?.max_serp_pins,
    (keywordPagesLimit !== undefined && keywordPagesLimit !== null && keywordPagesLimit !== '' && Number(keywordPagesLimit) > 0)
      ? Number(keywordPagesLimit) * 25
      : null
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const num = Number(candidate);
    if (Number.isFinite(num) && num > 0) {
      return clampSerpQuota(num, DEFAULT_SERP_QUOTA);
    }
  }
  return DEFAULT_SERP_QUOTA;
}

/**
 * Retrieves workspace-scoped keyword crawl intelligence settings from `workspace_settings` SSOT.
 * Never returns raw Pinterest cookies.
 */
export async function getAppSettings(sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let defaultSerpTopN = DEFAULT_SERP_QUOTA;
  let autoTrackSerpCreators = true;
  let defaultNewbornCadenceDays = 10;
  let maxPinAgeDays = 30;
  let minRepinCount = 20;
  let minSaveCount = 0;
  let executionMode = 'fleet';
  let pinGraphRules = {};

  if (sql && typeof sql === 'function') {
    const rows = await sql`
      SELECT
        default_serp_top_n,
        auto_track_serp_creators,
        default_newborn_cadence_days,
        max_pin_age_days,
        min_repin_count,
        min_save_count,
        execution_mode,
        pin_graph_rules,
        updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
    const row = rows?.[0] || null;
    if (row) {
      if (row.default_serp_top_n != null) defaultSerpTopN = clampSerpTopN(row.default_serp_top_n, DEFAULT_SERP_QUOTA);
      if (typeof row.auto_track_serp_creators === 'boolean') autoTrackSerpCreators = row.auto_track_serp_creators;
      if (row.default_newborn_cadence_days != null) {
        defaultNewbornCadenceDays = normalizeNewbornCadenceDays(row.default_newborn_cadence_days, 10);
      }
      if (row.max_pin_age_days != null) maxPinAgeDays = Math.max(1, Math.min(3650, Math.round(Number(row.max_pin_age_days) || 30)));
      if (row.min_repin_count != null) minRepinCount = Math.max(0, Math.round(Number(row.min_repin_count) || 0));
      if (row.min_save_count != null) minSaveCount = Math.max(0, Math.round(Number(row.min_save_count) || 0));
      if (row.execution_mode) executionMode = String(row.execution_mode);
      if (row.pin_graph_rules && typeof row.pin_graph_rules === 'object') pinGraphRules = row.pin_graph_rules;
    }
  }

  const cookieState = await resolveActivePinterestCookie(sql, { workspaceId: wid, env });
  if (cookieState?.decryptFailed) {
    const err = new Error(`Workspace ${wid} Pinterest cookie decryption failed (${cookieState.errorCode || 'SECRET_DECRYPT_FAILED'}).`);
    err.status = 500;
    err.statusCode = 500;
    err.code = cookieState.errorCode || 'SECRET_DECRYPT_FAILED';
    throw err;
  }

  return {
    workspace_id: wid,
    enable_serp_harvest: true,
    default_serp_top_n: defaultSerpTopN,
    auto_track_serp_creators: autoTrackSerpCreators,
    default_newborn_cadence_days: defaultNewbornCadenceDays,
    max_serp_pins: defaultSerpTopN,
    max_catalog_inspect: 0,
    default_crawl_scope: 'all_pins',
    exclude_promoted: true,
    exclude_boards_and_suggestions: true,
    exclude_ignored_pins: true,
    execution_mode: executionMode,
    max_pin_age_days: maxPinAgeDays,
    min_repin_count: minRepinCount,
    min_save_count: minSaveCount,
    pin_graph_rules: pinGraphRules,
    has_pinterest_cookie: Boolean(cookieState?.hasCookie)
  };
}

/**
 * Updates workspace-scoped keyword SERP quota (`keyword_folder_items.serp_top_n`)
 * and atomically demotes excess active auth ranks for `(workspace_id, keyword_id)` to Displaced Vault.
 */
export async function updateKeywordSettings(sql, keywordId, settings = {}, options = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');
  const rawWorkspaceId = options?.workspaceId ?? settings?.workspaceId ?? settings?.workspace_id ?? null;
  const wid = parsePositiveWorkspaceId(rawWorkspaceId) || DEFAULT_WORKSPACE_ID;
  if (rawWorkspaceId !== null && rawWorkspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, wid);
  }
  const hasExplicitSerpTopN = settings.serp_top_n !== undefined && settings.serp_top_n !== null && settings.serp_top_n !== '';
  const clearSerpTopN = Object.prototype.hasOwnProperty.call(settings, 'serp_top_n') && settings.serp_top_n === null;
  const hasExplicitPins = settings.target_pin_count !== undefined && settings.target_pin_count !== null && settings.target_pin_count !== '';
  if (hasExplicitSerpTopN && typeof settings.serp_top_n !== 'number' && typeof settings.serp_top_n !== 'string') {
    throw Object.assign(new Error('serp_top_n must be a positive number.'), { status: 400, statusCode: 400 });
  }
  if (hasExplicitPins && typeof settings.target_pin_count !== 'number' && typeof settings.target_pin_count !== 'string') {
    throw Object.assign(new Error('target_pin_count must be a positive number.'), { status: 400, statusCode: 400 });
  }
  const pinCount = hasExplicitSerpTopN
    ? clampSerpTopN(settings.serp_top_n, DEFAULT_SERP_QUOTA)
    : (hasExplicitPins ? clampSerpTopN(settings.target_pin_count, DEFAULT_SERP_QUOTA) : null);

  const hasCadenceOverride = Object.prototype.hasOwnProperty.call(settings, 'newborn_cadence_override_days') || settings.reset_newborn_cadence_override_days === true;
  const rawCadenceOverride = settings.reset_newborn_cadence_override_days === true ? null : settings.newborn_cadence_override_days;
  const targetFolderId = Number.isInteger(Number(settings.folder_id ?? options?.folderId)) && Number(settings.folder_id ?? options?.folderId) > 0
    ? Number(settings.folder_id ?? options?.folderId)
    : null;

  return await runInTx(sql, async (tx) => {
    if (pinCount !== null) {
      await tx`
        UPDATE keyword_folder_items
        SET serp_top_n = ${pinCount}
        WHERE workspace_id = ${wid} AND keyword_id = ${kid};
      `;
      await tx`
        UPDATE keyword_serp_positions ksp
        SET
          last_known_rank = CASE WHEN ksp.rank_position > ${pinCount} THEN COALESCE(ksp.rank_position, ksp.last_known_rank) ELSE ksp.last_known_rank END,
          rank_position = CASE WHEN ksp.rank_position > ${pinCount} THEN NULL ELSE ksp.rank_position END,
          last_known_guest_rank = CASE WHEN ksp.guest_rank_position > ${pinCount} THEN COALESCE(ksp.guest_rank_position, ksp.last_known_guest_rank) ELSE ksp.last_known_guest_rank END,
          guest_rank_position = CASE WHEN ksp.guest_rank_position > ${pinCount} THEN NULL ELSE ksp.guest_rank_position END,
          is_displaced = (
            (CASE WHEN ksp.rank_position > ${pinCount} THEN NULL ELSE ksp.rank_position END) IS NULL
            AND (CASE WHEN ksp.guest_rank_position > ${pinCount} THEN NULL ELSE ksp.guest_rank_position END) IS NULL
          ),
          displaced_date = CASE
            WHEN (CASE WHEN ksp.rank_position > ${pinCount} THEN NULL ELSE ksp.rank_position END) IS NULL
             AND (CASE WHEN ksp.guest_rank_position > ${pinCount} THEN NULL ELSE ksp.guest_rank_position END) IS NULL
            THEN COALESCE(ksp.displaced_date, NOW())
            ELSE NULL
          END,
          updated_at = NOW()
        WHERE ksp.workspace_id = ${wid}
          AND ksp.keyword_id = ${kid}
          AND ksp.is_displaced = FALSE
          AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position > ${pinCount})
            OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position > ${pinCount}));
      `;
    } else if (clearSerpTopN) {
      await tx`
        UPDATE keyword_folder_items
        SET serp_top_n = NULL
        WHERE workspace_id = ${wid} AND keyword_id = ${kid};
      `;
    }
    let cadenceRes = null;
    if (hasCadenceOverride) {
      cadenceRes = await updateKeywordNewbornCadenceOverride(tx, {
        workspaceId: wid,
        keywordId: kid,
        folderId: targetFolderId,
        cadenceDays: rawCadenceOverride
      });
    }
    const [row] = await tx`
      SELECT id, keyword, canonical_keyword, category
      FROM tracked_keywords
      WHERE id = ${kid}
      LIMIT 1;
    `;
    const resolvedTopN = clearSerpTopN ? null : (pinCount ?? DEFAULT_SERP_QUOTA);
    return row
      ? {
        ...row,
        serp_top_n: resolvedTopN,
        target_pin_count: resolvedTopN ?? DEFAULT_SERP_QUOTA,
        ...(cadenceRes ? { newborn_cadence_override_days: cadenceRes.newborn_cadence_override_days } : {})
      }
      : null;
  });
}

export { addKeyword, resolveKeywordBySlug } from './keyword-registration.mjs';
