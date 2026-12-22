/**
 * src/modules/newborn/harvester-db.mjs
 *
 * Harvester DB Persistence (`< 390 LOC`).
 * Enforces:
 * - `upsertStagedCandidatesBatch` ALWAYS invokes `ingestPinsBatch` BEFORE upserting
 *   `workspace_newborn_pins` and BEFORE `newborn_run_candidates`.
 * - Resolves and stamps `source_keyword_id` via `workspace_keywords JOIN tracked_keywords`
 *   matching `LOWER(BTRIM(tk.keyword))` so both direct and fleet runs populate `source_keyword_id`.
 * - Delegates pre-hydration, target synchronization & streak/outlier math to `./harvester-prehydrate.mjs`.
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import {
  clampPgVarchar,
  clampPgInt4,
  toFiniteNumberOr,
  toSafePgIsoTimestamp,
  toSafePgDate,
  isValidNumericPinId,
  stripPgNulAndLoneSurrogates
} from '../../domain/pg-payload-guards.mjs';
import { stripForbiddenPinMetadataKeys } from '../../domain/pin-intelligence-meta.mjs';
import { normalizeCandidateForMasterIngest } from '../keywords/campaign-enrollment.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  computeNextConsecutiveDays,
  resolveCandidateOutlierRatio,
  applyWorkspaceExtractionTargetsToSettings
} from './harvester-prehydrate.mjs';
import { persistStagedCandidatesTx } from './harvester-db-upsert-sql.mjs';

export {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-prehydrate.mjs';
export { applyWorkspaceExtractionTargetsToSettings };

const SQL_BATCH_CHUNK_SIZE = 500;
const VALID_WNP_STAGES = new Set(['discovered', 'watchlist', 'promoted', 'discarded']);

function toIsoDateUtc(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseOptionalPositiveInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Atomically ingests canonical pins into `universal_master_pins` + `pins_daily_metrics` FIRST
 * via `ingestPinsBatch`, then upserts the 30-column workspace overlay into `workspace_newborn_pins`,
 * and finally upserts `newborn_run_candidates`.
 */
export async function upsertStagedCandidatesBatch(
  sql,
  candidates = [],
  { runId = null, folderId = null, sourceKeywordId = null, rootSeedQuery = null, workspaceId = DEFAULT_WORKSPACE_ID, nowMs = Date.now(), isWatchlistPoll = false } = {}
) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) {
    return { upserted: 0, rows: [] };
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const todayDate = toIsoDateUtc(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const numericRunId = runId != null && Number(runId) > 0 ? Number(runId) : null;
  const numericFolderId = folderId != null && Number(folderId) > 0 ? Number(folderId) : null;
  const numericSourceKwId = parseOptionalPositiveInt(sourceKeywordId);
  const normalizedRootSeedQuery = clampPgVarchar(
    typeof rootSeedQuery === 'string' ? rootSeedQuery : '',
    240,
    { trim: true }
  ).toLowerCase() || null;

  const dedupMap = new Map();
  for (const c of candidates) {
    const pid = stripPgNulAndLoneSurrogates(c?.pin_id).trim();
    if (isValidNumericPinId(pid)) dedupMap.set(pid, c);
  }
  const pinIds = Array.from(dedupMap.keys()).sort((a, b) => a.localeCompare(b));
  if (pinIds.length === 0) return { upserted: 0, rows: [] };

  const uniqueLowerSeedQueries = Array.from(new Set(
    pinIds
      .flatMap((pid) => {
        const cand = dedupMap.get(pid);
        return [
          clampPgVarchar(cand?.seed_query, 240, { trim: true }).toLowerCase(),
          clampPgVarchar(cand?.root_seed_query ?? cand?.metadata?.root_seed_query ?? normalizedRootSeedQuery ?? '', 240, { trim: true }).toLowerCase()
        ];
      })
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  const existingRows = [];
  const dismissedRows = [];
  const kwLookupRows = [];

  await Promise.all([
    (async () => {
      for (let offset = 0; offset < pinIds.length; offset += SQL_BATCH_CHUNK_SIZE) {
        const batchPinIds = pinIds.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
        const [batchExisting, batchDismissed] = await Promise.all([
          sql`
            SELECT
              wnp.pin_id, wnp.stage, wnp.discovered_surfaces, wnp.consecutive_qualifying_days,
              wnp.last_qualified_date, wnp.watchlist_added_at, wnp.promoted_at, wnp.promoted_destinations,
              ump.repin_count, ump.save_count
            FROM workspace_newborn_pins wnp
            LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
            WHERE wnp.workspace_id = ${wid}
              AND wnp.pin_id = ANY(${batchPinIds}::text[]);
          `,
          numericFolderId !== null
            ? sql`
                SELECT pin_id
                FROM campaign_dismissed_pins
                WHERE workspace_id = ${wid}
                  AND folder_id = ${numericFolderId}
                  AND pin_id = ANY(${batchPinIds}::text[]);
              `
            : Promise.resolve([])
        ]);
        if (Array.isArray(batchExisting) && batchExisting.length > 0) existingRows.push(...batchExisting);
        if (Array.isArray(batchDismissed) && batchDismissed.length > 0) dismissedRows.push(...batchDismissed);
      }
    })(),
    (async () => {
      for (let offset = 0; offset < uniqueLowerSeedQueries.length; offset += SQL_BATCH_CHUNK_SIZE) {
        const batchQueries = uniqueLowerSeedQueries.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
        const batchKwRows = await sql`
          SELECT wk.keyword_id, LOWER(BTRIM(tk.keyword)) AS lower_keyword
          FROM workspace_keywords wk
          JOIN tracked_keywords tk ON tk.id = wk.keyword_id
          WHERE wk.workspace_id = ${wid}
            AND LOWER(BTRIM(tk.keyword)) = ANY(${batchQueries}::text[])
          UNION
          SELECT kfi.keyword_id, LOWER(BTRIM(tk.keyword)) AS lower_keyword
          FROM keyword_folder_items kfi
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.workspace_id = ${wid}
            AND LOWER(BTRIM(tk.keyword)) = ANY(${batchQueries}::text[])
          ORDER BY keyword_id ASC;
        `;
        if (Array.isArray(batchKwRows) && batchKwRows.length > 0) kwLookupRows.push(...batchKwRows);
      }
    })()
  ]);

  const existingMap = new Map((existingRows || []).map((r) => [String(r.pin_id), r]));
  const folderDismissedSet = new Set(
    (dismissedRows || []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean)
  );
  const kwIdByLowerQuery = new Map();
  for (const row of (Array.isArray(kwLookupRows) ? kwLookupRows : [])) {
    const kId = parseOptionalPositiveInt(row?.keyword_id ?? row?.id);
    const lowerKw = String(row?.lower_keyword ?? row?.keyword ?? '').trim().toLowerCase();
    if (kId !== null && lowerKw && !kwIdByLowerQuery.has(lowerKw)) {
      kwIdByLowerQuery.set(lowerKw, kId);
    }
  }

  const wnpRecords = [];
  const masterBatch = [];
  const enrichedRows = [];
  let discardedSkippedCount = 0;
  let netNewCount = 0;

  for (const pid of pinIds) {
    const c = dedupMap.get(pid);
    const prev = existingMap.get(pid) || null;
    if (prev?.stage === 'discarded' || folderDismissedSet.has(pid)) {
      discardedSkippedCount++;
      continue;
    }
    if (!prev) netNewCount++;
    const mergedSurfaces = Array.from(new Set([
      ...(Array.isArray(prev?.discovered_surfaces) ? prev.discovered_surfaces : []),
      ...(Array.isArray(c.discovered_surfaces) ? c.discovered_surfaces : [c.first_surface || 'pin_serp_capsules'])
    ].filter((s) => s && String(s).toLowerCase() !== 'pin_resource')));

    const rawStage = clampPgVarchar(c.stage || prev?.stage || 'discovered', 32, { trim: true }).toLowerCase();
    let nextStage = VALID_WNP_STAGES.has(rawStage) ? rawStage : 'discovered';
    if (prev?.stage === 'promoted') nextStage = prev.stage;
    else if (prev?.stage === 'watchlist' && nextStage === 'discovered') nextStage = 'watchlist';

    const consec = computeNextConsecutiveDays(
      prev?.consecutive_qualifying_days ?? c.consecutive_qualifying_days ?? 0,
      prev?.last_qualified_date ?? c.last_qualified_date ?? null,
      todayDate,
      c.qualified !== false
    );

    const prevRepins = toFiniteNumberOr(prev?.repin_count, null);
    const prevSaves = toFiniteNumberOr(prev?.save_count, null);
    const curRepins = toFiniteNumberOr(c.repin_count, null);
    const curSaves = toFiniteNumberOr(c.save_count, null);
    const dailyRepinDelta = (curRepins !== null && prevRepins !== null) ? Math.max(0, curRepins - prevRepins) : toFiniteNumberOr(c.daily_repin_delta, null);
    const dailySaveDelta = (curSaves !== null && prevSaves !== null) ? Math.max(0, curSaves - prevSaves) : toFiniteNumberOr(c.daily_save_delta, null);
    const prevWatchlistIso = toSafePgIsoTimestamp(prev?.watchlist_added_at);
    const watchlistAddedAt = nextStage === 'watchlist' ? (prevWatchlistIso || nowIso) : prevWatchlistIso;

    const outlierRatio = resolveCandidateOutlierRatio(c);
    const pinnerPinCount = c.pinner_pin_count ?? c.creator_pin_count ?? null;
    const rawSeedQuery = clampPgVarchar(c.seed_query, 240, { trim: true });
    const lowerSeedQuery = rawSeedQuery.toLowerCase();
    const lowerRootSeedQuery = clampPgVarchar(
      c.root_seed_query ?? c.metadata?.root_seed_query ?? normalizedRootSeedQuery ?? '',
      240,
      { trim: true }
    ).toLowerCase();
    const explicitPivotQuery = clampPgVarchar(c.pivot_query ?? c.metadata?.pivot_query ?? '', 240, { trim: true });
    const derivedPivotQuery = explicitPivotQuery || (
      lowerRootSeedQuery && lowerSeedQuery && lowerSeedQuery !== lowerRootSeedQuery ? rawSeedQuery : ''
    );
    const matchedQueries = Array.from(new Set([
      ...(Array.isArray(c.matched_queries) ? c.matched_queries : []),
      ...(rawSeedQuery ? [rawSeedQuery] : []),
      ...(lowerRootSeedQuery ? [lowerRootSeedQuery] : [])
    ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));

    const resolvedSourceKwId =
      parseOptionalPositiveInt(c.source_keyword_id)
      ?? numericSourceKwId
      ?? (lowerRootSeedQuery ? (kwIdByLowerQuery.get(lowerRootSeedQuery) ?? null) : null)
      ?? (lowerSeedQuery ? (kwIdByLowerQuery.get(lowerSeedQuery) ?? null) : null);

    const domainOfficialUser = extractDomainOfficialUser(c);
    const metadata = stripForbiddenPinMetadataKeys(sanitizeForJsonb({
      disqualification_reasons: c.disqualification_reasons || [],
      qualified: c.qualified !== false,
      root_age_verified: Boolean(c.is_hydrated && c.root_age_verified === true),
      ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
      ...(lowerRootSeedQuery ? { root_seed_query: lowerRootSeedQuery } : {}),
      ...(derivedPivotQuery ? { pivot_query: derivedPivotQuery } : {}),
      ...(c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at ? { deep_dna_checked_at: c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at } : {}),
      ...(c.metadata?.empty_annotation_retried_at || c.empty_annotation_retried_at ? { empty_annotation_retried_at: c.metadata?.empty_annotation_retried_at || c.empty_annotation_retried_at } : {}),
      ...(c.pinner_followers != null ? { pinner_followers: Math.round(Number(c.pinner_followers)) } : {}),
      ...(pinnerPinCount != null ? { pinner_pin_count: Math.round(Number(pinnerPinCount)), creator_pin_count: Math.round(Number(pinnerPinCount)) } : {}),
      ...(c.origin_creator_followers != null ? { origin_creator_followers: Math.round(Number(c.origin_creator_followers)) } : {}),
      ...(c.effective_creator_followers != null ? { effective_creator_followers: Math.round(Number(c.effective_creator_followers)) } : {}),
      ...(c.creator_monthly_reach != null ? { creator_monthly_reach: Math.round(Number(c.creator_monthly_reach)) } : {}),
      ...(c.creator_profile_views != null ? { creator_profile_views: Math.round(Number(c.creator_profile_views)) } : {}),
      ...(c.board_pin_count != null ? { board_pin_count: Math.round(Number(c.board_pin_count)) } : {}),
      ...(c.board_follower_count != null ? { board_follower_count: Math.round(Number(c.board_follower_count)) } : {}),
      ...(Array.isArray(c.guided_capsules) && c.guided_capsules.length > 0 ? { guided_capsules: c.guided_capsules } : {}),
      ...(dailyRepinDelta != null ? { daily_repin_delta: dailyRepinDelta } : {}),
      ...(dailySaveDelta != null ? { daily_save_delta: dailySaveDelta } : {})
    }));

    const masterRecord = normalizeCandidateForMasterIngest({
      ...c,
      pin_id: pid,
      board_name: c.pin_board_name || c.board_name || c.discovery_board_name || null,
      board_url: formatPinterestBoardUrl(c.pin_board_url || c.board_url || c.discovery_board_url || '') || null
    });
    const hasLiveSaves = masterRecord.save_count !== null && masterRecord.save_count !== undefined && Number.isFinite(Number(masterRecord.save_count));
    const isConfirmedDeleted = isPinTombstoned(c);
    if (isWatchlistPoll && c.was_live_scraped === true && hasLiveSaves && !isConfirmedDeleted) {
      masterRecord.was_live_scraped = true;
    } else {
      masterRecord.was_live_scraped = false;
    }
    masterRecord.metadata = sanitizeForJsonb({
      ...(masterRecord.metadata || {}),
      newborn_promoted: nextStage === 'promoted',
      newborn_staged: true,
      ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
      ...(c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at ? { deep_dna_checked_at: c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at } : {}),
      ...(c.metadata?.empty_annotation_retried_at || c.empty_annotation_retried_at ? { empty_annotation_retried_at: c.metadata?.empty_annotation_retried_at || c.empty_annotation_retried_at } : {}),
      ...(c.pinner_followers != null ? { pinner_followers: Math.round(Number(c.pinner_followers)) } : {}),
      ...(pinnerPinCount != null ? { pinner_pin_count: Math.round(Number(pinnerPinCount)) } : {})
    });
    masterBatch.push(masterRecord);

    const wnpRow = {
      workspace_id: wid,
      pin_id: pid,
      stage: nextStage,
      qualified: c.qualified !== false,
      folder_id: numericFolderId,
      source_keyword_id: resolvedSourceKwId,
      first_run_id: numericRunId,
      last_run_id: numericRunId,
      first_surface: clampPgVarchar(c.first_surface, 64, { trim: true }) || 'pin_serp_capsules',
      discovered_surfaces: mergedSurfaces,
      seed_query: clampPgVarchar(rawSeedQuery || lowerRootSeedQuery, 240, { trim: true }) || null,
      snowball_parent_pin_id: clampPgVarchar(c.snowball_parent_pin_id, 64, { trim: true }) || null,
      snowball_hop: clampPgInt4(c.snowball_hop, { fallback: 0, min: 0 }),
      discovery_board_name: c.discovery_board_name || null,
      discovery_board_url: formatPinterestBoardUrl(c.discovery_board_url || '') || null,
      golden_score: toFiniteNumberOr(c.golden_score, 0),
      is_golden_pin: Boolean(c.is_golden_pin),
      is_rookie_outlier: Boolean(c.is_rookie_outlier),
      outlier_ratio: toFiniteNumberOr(outlierRatio, null),
      consecutive_qualifying_days: clampPgInt4(consec.consecutive_qualifying_days, { fallback: 0, min: 0 }),
      last_qualified_date: toSafePgDate(consec.last_qualified_date),
      crossover_blueprint: c.crossover_blueprint && typeof c.crossover_blueprint === 'object' && !Array.isArray(c.crossover_blueprint) ? c.crossover_blueprint : {},
      promoted_destinations: Array.isArray(prev?.promoted_destinations) ? prev.promoted_destinations : [],
      watchlist_added_at: watchlistAddedAt,
      promoted_at: toSafePgIsoTimestamp(prev?.promoted_at),
      last_polled_at: isWatchlistPoll ? nowIso : null,
      metadata
    };
    wnpRecords.push(wnpRow);
    enrichedRows.push({
      ...c,
      ...wnpRow,
      matched_queries: matchedQueries,
      pinner_pin_count: pinnerPinCount,
      daily_repin_delta: dailyRepinDelta,
      daily_save_delta: dailySaveDelta
    });
  }

  if (wnpRecords.length === 0) {
    return { upserted: 0, net_new_count: 0, discarded_skipped_count: discardedSkippedCount, rows: [] };
  }

  const runCandidatesRecords = numericRunId !== null
    ? enrichedRows.map((r) => ({
        workspace_id: wid,
        run_id: numericRunId,
        pin_id: r.pin_id,
        seed_query: r.seed_query || null,
        matched_queries: Array.isArray(r.matched_queries) ? r.matched_queries : [],
        surface: r.first_surface || 'pin_serp_capsules',
        surfaces: Array.isArray(r.discovered_surfaces) ? r.discovered_surfaces : [r.first_surface || 'pin_serp_capsules'],
        qualified_in_run: Boolean(r.qualified)
      }))
    : [];

  await persistStagedCandidatesTx(sql, { masterBatch, wnpRecords, runCandidatesRecords });

  if (enrichedRows.length > 0) {
    invalidateWorkspaceMutation(wid, {
      ...(numericFolderId !== null ? { folderId: numericFolderId } : {}),
      scopes: ['folders', 'newborn']
    });
  }

  return {
    upserted: enrichedRows.length,
    net_new_count: netNewCount,
    discarded_skipped_count: discardedSkippedCount,
    rows: enrichedRows
  };
}
