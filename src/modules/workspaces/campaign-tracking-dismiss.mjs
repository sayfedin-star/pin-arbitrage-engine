/**
 * Campaign Tracked Pin Removal & Atomic Bulk Dismiss (`src/modules/workspaces/campaign-tracking-dismiss.mjs`)
 *
 * Extracted from `campaign-tracking-service.mjs` (re-exported via `removeCampaignTrackedPin`
 * and `bulkDismissCampaignTrackedPins`).
 *
 * Enforces:
 * - Server-side active-search guard on BOTH single-pin and bulk dismissal: live non-displaced
 *   organic search-ranked pins in the campaign are safely skipped without failing the batch.
 * - Up to 500 pin IDs per atomic, deterministic-order DB transaction (`runInTx`).
 * - Folder-scoped `dismissed_folder_ids` JSONB recording via `jsonbParam(tx, ...)` without
 *   globally setting `stage = 'discarded'` or touching `workspace_watchlist` or other campaigns.
 * - Atomic folder, crossover, taxonomy, and pulse cache eviction.
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';

const MAX_BULK_DISMISS_PIN_IDS = 500;
const VALID_NUMERIC_PIN_RE = /^[0-9]{10,30}$/;

function normalizeOptionalSourceType(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const clean = String(raw).trim().toLowerCase();
  if (!clean) return null;
  if (!VALID_TRACKING_SOURCES.includes(clean)) {
    throw createHttpError(400, `Invalid source_type "${String(raw)}". Allowed values: ${VALID_TRACKING_SOURCES.join(', ')}.`, {
      code: 'BAD_REQUEST'
    });
  }
  return clean;
}

async function queryActiveSearchCampaignPinIdsTx(tx, { fid, wid, sortedPinIds }) {
  if (!sortedPinIds.length) return new Set();
  const livePinSql = liveMasterPinPredicateSql(tx, 'ump');
  const rows = await tx`
    SELECT DISTINCT ksp.pin_id
    FROM keyword_serp_positions ksp
    JOIN keyword_folder_items fi
      ON fi.keyword_id = ksp.keyword_id
     AND fi.workspace_id = ksp.workspace_id
    JOIN universal_master_pins ump
      ON ump.pin_id = ksp.pin_id
    WHERE fi.folder_id = ${fid}
      AND fi.workspace_id = ${wid}
      AND ksp.workspace_id = ${wid}
      AND ksp.pin_id = ANY(${sortedPinIds}::text[])
      AND ksp.is_displaced = FALSE
      AND (
        (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1)
        OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1)
      )
      AND ${livePinSql}
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${wid}
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      )
    ORDER BY ksp.pin_id ASC;
  `;
  const activeSet = new Set();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const pid = String(r?.pin_id || '').trim();
    if (pid) activeSet.add(pid);
  }
  return activeSet;
}

async function executeAtomicCampaignDismiss(sql, {
  folderId,
  workspaceId,
  sortedPinIds,
  cleanSource,
  verifiedFolder
}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const dismissedIso = new Date().toISOString();

  let skippedActiveSearchIds = [];
  let deactivatedRows = [];
  let folderDismissedPinIds = [];
  let campaignDismissedPinIds = [];
  const dismissedSource = cleanSource || 'manual';

  await runInTx(sql, async (tx) => {
    const activeSearchSet = await queryActiveSearchCampaignPinIdsTx(tx, { fid, wid, sortedPinIds });
    skippedActiveSearchIds = sortedPinIds.filter((pid) => activeSearchSet.has(pid));
    const eligiblePinIds = sortedPinIds.filter((pid) => !activeSearchSet.has(pid));

    if (eligiblePinIds.length === 0) return;

    const rawDeactivated = await tx`
      UPDATE campaign_tracked_pins
      SET is_active = FALSE
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND pin_id = ANY(${eligiblePinIds}::text[])
        AND is_active = TRUE
        AND (${cleanSource}::text IS NULL OR source_type = ${cleanSource})
      RETURNING pin_id, source_type;
    `;
    deactivatedRows = Array.isArray(rawDeactivated) ? rawDeactivated : [];
    const deactivatedPinIds = Array.from(
      new Set(deactivatedRows.map((r) => String(r?.pin_id || '').trim()).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const dismissMetaPatch = { dismissed_at: dismissedIso, dismissed_from_folder_id: fid };
    const fidArrParam = jsonbParam(tx, [fid]);
    const nbOwnSql = buildFolderNewbornOwnershipSql(tx, wid, fid, { includeDismissed: true });

    const nbUpdated = await tx`
      UPDATE workspace_newborn_pins wnp
      SET metadata = (
            CASE WHEN jsonb_typeof(wnp.metadata) = 'object' THEN wnp.metadata ELSE '{}'::jsonb END
          )
          || ${jsonbParam(tx, dismissMetaPatch)}
          || jsonb_build_object(
            'dismissed_folder_ids',
            CASE
              WHEN jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
                AND (wnp.metadata->'dismissed_folder_ids') @> ${fidArrParam}
              THEN wnp.metadata->'dismissed_folder_ids'
              WHEN jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
              THEN (wnp.metadata->'dismissed_folder_ids') || ${fidArrParam}
              ELSE ${fidArrParam}
            END
          ),
          updated_at = NOW()
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ANY(${eligiblePinIds}::text[])
        AND (
          wnp.pin_id = ANY(${deactivatedPinIds}::text[])
          OR (${nbOwnSql})
        )
      RETURNING wnp.pin_id;
    `;
    folderDismissedPinIds = Array.from(
      new Set((Array.isArray(nbUpdated) ? nbUpdated : []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const alreadyMatched = Array.from(new Set([...deactivatedPinIds, ...folderDismissedPinIds]))
      .filter((pid) => VALID_NUMERIC_PIN_RE.test(pid))
      .sort((a, b) => a.localeCompare(b));
    const numericEligible = eligiblePinIds
      .filter((pid) => VALID_NUMERIC_PIN_RE.test(pid))
      .sort((a, b) => a.localeCompare(b));

    if (numericEligible.length > 0) {
      const cdpRows = await tx`
        INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id, dismissed_source, dismissed_at)
        SELECT ${wid}, ${fid}, p_id, ${dismissedSource}, NOW()
        FROM UNNEST(${numericEligible}::text[]) AS p_id
        WHERE p_id ~ '^[0-9]{10,30}$'
          AND (
            p_id = ANY(${alreadyMatched}::text[])
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_d
              JOIN keyword_serp_positions ksp_d
                ON ksp_d.workspace_id = ${wid} AND ksp_d.keyword_id = kfi_d.keyword_id AND ksp_d.pin_id = p_id
              WHERE kfi_d.folder_id = ${fid} AND kfi_d.workspace_id = ${wid} AND ksp_d.is_displaced = TRUE
            )
            OR EXISTS (
              SELECT 1 FROM campaign_pin_graph_seeds cpgs_d
              JOIN candidate_graph_nodes cgn_d ON cgn_d.seed_pin_id = cpgs_d.seed_pin_id
              WHERE cpgs_d.folder_id = ${fid} AND cpgs_d.workspace_id = ${wid} AND cgn_d.candidate_pin_id = p_id
            )
          )
        ORDER BY p_id ASC
        ON CONFLICT (workspace_id, folder_id, pin_id) DO UPDATE SET
          dismissed_source = EXCLUDED.dismissed_source,
          dismissed_at = NOW()
        RETURNING pin_id;
      `;
      campaignDismissedPinIds = Array.from(
        new Set((Array.isArray(cdpRows) ? cdpRows : []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b));
    }
  });

  const dismissedSet = new Set([
    ...deactivatedRows.map((r) => String(r?.pin_id || '').trim()).filter(Boolean),
    ...folderDismissedPinIds,
    ...campaignDismissedPinIds
  ]);
  const dismissedPinIds = sortedPinIds.filter((pid) => dismissedSet.has(pid));
  const skippedSet = new Set(skippedActiveSearchIds);
  const notTrackedPinIds = sortedPinIds.filter((pid) => !dismissedSet.has(pid) && !skippedSet.has(pid));
  const deactivatedSources = Array.from(new Set(deactivatedRows.map((r) => r.source_type).filter(Boolean)));

  if (dismissedPinIds.length > 0) {
    invalidateFolderCache(fid, wid);
    invalidateWorkspaceCaches(wid, { folderId: fid, scopes: ['folders', 'taxonomy', 'newborn'] });
    await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  }

  return {
    folder_id: fid,
    workspace_id: wid,
    requested_count: sortedPinIds.length,
    dismissed_count: dismissedPinIds.length,
    removed: deactivatedRows.length > 0 ? deactivatedRows.length : dismissedPinIds.length,
    dismissed_pin_ids: dismissedPinIds,
    skipped_active_search_count: skippedActiveSearchIds.length,
    skipped_active_search_pin_ids: skippedActiveSearchIds,
    active_search_skipped_count: skippedActiveSearchIds.length,
    active_search_skipped_pin_ids: skippedActiveSearchIds,
    not_tracked_count: notTrackedPinIds.length,
    deactivated_sources: deactivatedSources,
    dismissed_folder_id: fid,
    folder_scoped_dismiss: folderDismissedPinIds.length > 0,
    discarded_newborn: false,
    preserved_folder_id: fid
  };
}

/**
 * Atomically removes / dismisses a single tracked/newborn pin from a Campaign (`folderId`)
 * with server-side active-search protection and zero global discard / watchlist side effects.
 */
export async function removeCampaignTrackedPin(sql, {
  folderId,
  workspaceId,
  pinId,
  sourceType = null,
  verifiedFolder = null
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) {
    throw createHttpError(400, 'pin_id is required.', { code: 'BAD_REQUEST' });
  }
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;

  const result = await executeAtomicCampaignDismiss(sql, {
    folderId,
    workspaceId,
    sortedPinIds: [cleanPinId],
    cleanSource,
    verifiedFolder
  });

  return {
    ...result,
    pin_id: cleanPinId,
    active_search_skipped: result.skipped_active_search_count > 0
  };
}

/**
 * Atomically bulk-dismisses up to 500 tracked/newborn/related/displaced pins from a Campaign
 * in one deterministic-order transaction, safely skipping live active-search pins.
 */
export async function bulkDismissCampaignTrackedPins(sql, {
  folderId,
  workspaceId,
  pinIds = [],
  sourceType = null,
  verifiedFolder = null
} = {}) {
  if (!Array.isArray(pinIds) || pinIds.length === 0) {
    throw createHttpError(400, 'pin_ids must be a non-empty array of numeric pin IDs.', { code: 'BAD_REQUEST' });
  }
  if (pinIds.length > MAX_BULK_DISMISS_PIN_IDS) {
    throw createHttpError(400, `Bulk dismissal accepts at most ${MAX_BULK_DISMISS_PIN_IDS} pin IDs per request.`, {
      code: 'BAD_REQUEST'
    });
  }

  const normalized = [];
  for (const raw of pinIds) {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw createHttpError(400, 'Each entry in pin_ids must be a valid numeric pin ID (10-30 digits).', { code: 'BAD_REQUEST' });
    }
    const clean = String(raw).trim();
    if (!VALID_NUMERIC_PIN_RE.test(clean)) {
      throw createHttpError(400, `Invalid pin_id "${clean}". Expected a 10-30 digit numeric pin ID.`, { code: 'BAD_REQUEST' });
    }
    normalized.push(clean);
  }

  const sortedPinIds = Array.from(new Set(normalized)).sort((a, b) => a.localeCompare(b));
  const cleanSource = normalizeOptionalSourceType(sourceType);

  return await executeAtomicCampaignDismiss(sql, {
    folderId,
    workspaceId,
    sortedPinIds,
    cleanSource,
    verifiedFolder
  });
}
