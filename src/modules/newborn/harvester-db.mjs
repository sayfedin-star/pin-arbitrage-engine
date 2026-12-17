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
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { normalizeCandidateForMasterIngest } from '../keywords/campaign-enrollment.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { formatPinterestBoardUrl } from './surface-normalizers.mjs';
import {
  computeNextConsecutiveDays,
  resolveCandidateOutlierRatio,
  applyWorkspaceExtractionTargetsToSettings
} from './harvester-prehydrate.mjs';

export {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-prehydrate.mjs';
export { applyWorkspaceExtractionTargetsToSettings };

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
  const normalizedRootSeedQuery = typeof rootSeedQuery === 'string' && rootSeedQuery.trim()
    ? rootSeedQuery.trim().toLowerCase()
    : null;

  const dedupMap = new Map();
  for (const c of candidates) {
    const pid = String(c?.pin_id || '').trim();
    if (pid) dedupMap.set(pid, c);
  }
  const pinIds = Array.from(dedupMap.keys()).sort((a, b) => a.localeCompare(b));
  if (pinIds.length === 0) return { upserted: 0, rows: [] };

  const uniqueLowerSeedQueries = Array.from(new Set(
    pinIds
      .flatMap((pid) => {
        const cand = dedupMap.get(pid);
        return [
          String(cand?.seed_query || '').trim().toLowerCase(),
          String(cand?.root_seed_query ?? cand?.metadata?.root_seed_query ?? normalizedRootSeedQuery ?? '').trim().toLowerCase()
        ];
      })
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  const [existingRows, kwLookupRows] = await Promise.all([
    sql`
      SELECT
        wnp.pin_id, wnp.stage, wnp.discovered_surfaces, wnp.consecutive_qualifying_days,
        wnp.last_qualified_date, wnp.watchlist_added_at, wnp.promoted_at, wnp.promoted_destinations,
        ump.repin_count, ump.save_count
      FROM workspace_newborn_pins wnp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ANY(${pinIds}::text[]);
    `,
    uniqueLowerSeedQueries.length > 0
      ? sql`
          SELECT wk.keyword_id, LOWER(BTRIM(tk.keyword)) AS lower_keyword
          FROM workspace_keywords wk
          JOIN tracked_keywords tk ON tk.id = wk.keyword_id
          WHERE wk.workspace_id = ${wid}
            AND LOWER(BTRIM(tk.keyword)) = ANY(${uniqueLowerSeedQueries}::text[])
          UNION
          SELECT kfi.keyword_id, LOWER(BTRIM(tk.keyword)) AS lower_keyword
          FROM keyword_folder_items kfi
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.workspace_id = ${wid}
            AND LOWER(BTRIM(tk.keyword)) = ANY(${uniqueLowerSeedQueries}::text[])
          ORDER BY keyword_id ASC;
        `
      : Promise.resolve([])
  ]);

  const existingMap = new Map((existingRows || []).map((r) => [String(r.pin_id), r]));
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
    if (prev?.stage === 'discarded') {
      discardedSkippedCount++;
      continue;
    }
    if (!prev) netNewCount++;
    const mergedSurfaces = Array.from(new Set([
      ...(Array.isArray(prev?.discovered_surfaces) ? prev.discovered_surfaces : []),
      ...(Array.isArray(c.discovered_surfaces) ? c.discovered_surfaces : [c.first_surface || 'pin_serp_capsules'])
    ].filter((s) => s && String(s).toLowerCase() !== 'pin_resource')));

    let nextStage = c.stage || prev?.stage || 'discovered';
    if (prev?.stage === 'promoted') nextStage = prev.stage;
    else if (prev?.stage === 'watchlist' && nextStage === 'discovered') nextStage = 'watchlist';

    const consec = computeNextConsecutiveDays(
      prev?.consecutive_qualifying_days ?? c.consecutive_qualifying_days ?? 0,
      prev?.last_qualified_date ?? c.last_qualified_date ?? null,
      todayDate,
      c.qualified !== false
    );

    const prevRepins = prev?.repin_count != null ? Number(prev.repin_count) : null;
    const prevSaves = prev?.save_count != null ? Number(prev.save_count) : null;
    const dailyRepinDelta = (c.repin_count != null && prevRepins != null) ? Math.max(0, Number(c.repin_count) - prevRepins) : (c.daily_repin_delta ?? null);
    const dailySaveDelta = (c.save_count != null && prevSaves != null) ? Math.max(0, Number(c.save_count) - prevSaves) : (c.daily_save_delta ?? null);
    const watchlistAddedAt = nextStage === 'watchlist'
      ? (prev?.watchlist_added_at ? new Date(prev.watchlist_added_at).toISOString() : nowIso)
      : (prev?.watchlist_added_at ? new Date(prev.watchlist_added_at).toISOString() : null);

    const outlierRatio = resolveCandidateOutlierRatio(c);
    const pinnerPinCount = c.pinner_pin_count ?? c.creator_pin_count ?? null;
    const rawSeedQuery = String(c.seed_query || '').trim();
    const lowerSeedQuery = rawSeedQuery.toLowerCase();
    const lowerRootSeedQuery = String(
      c.root_seed_query ?? c.metadata?.root_seed_query ?? normalizedRootSeedQuery ?? ''
    ).trim().toLowerCase();
    const explicitPivotQuery = String(c.pivot_query ?? c.metadata?.pivot_query ?? '').trim();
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
    const metadata = sanitizeForJsonb({
      disqualification_reasons: c.disqualification_reasons || [],
      qualified: c.qualified !== false,
      root_pin_id: c.root_pin_id || c.canonical_pin_id || pid,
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
    });

    const masterRecord = normalizeCandidateForMasterIngest({
      ...c,
      pin_id: pid,
      board_name: c.pin_board_name || c.board_name || c.discovery_board_name || null,
      board_url: formatPinterestBoardUrl(c.pin_board_url || c.board_url || c.discovery_board_url || '')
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
      first_surface: c.first_surface || 'pin_serp_capsules',
      discovered_surfaces: mergedSurfaces,
      seed_query: rawSeedQuery || lowerRootSeedQuery || null,
      snowball_parent_pin_id: c.snowball_parent_pin_id || null,
      snowball_hop: Number(c.snowball_hop ?? 0),
      discovery_board_name: c.discovery_board_name || null,
      discovery_board_url: formatPinterestBoardUrl(c.discovery_board_url || ''),
      golden_score: Number(c.golden_score ?? 0),
      is_golden_pin: Boolean(c.is_golden_pin),
      is_rookie_outlier: Boolean(c.is_rookie_outlier),
      outlier_ratio: outlierRatio,
      consecutive_qualifying_days: consec.consecutive_qualifying_days,
      last_qualified_date: consec.last_qualified_date,
      crossover_blueprint: c.crossover_blueprint && typeof c.crossover_blueprint === 'object' && !Array.isArray(c.crossover_blueprint) ? c.crossover_blueprint : {},
      promoted_destinations: Array.isArray(prev?.promoted_destinations) ? prev.promoted_destinations : [],
      watchlist_added_at: watchlistAddedAt,
      promoted_at: prev?.promoted_at ? new Date(prev.promoted_at).toISOString() : null,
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
        qualified_in_run: Boolean(r.qualified),
        golden_score_in_run: Number(r.golden_score ?? 0)
      }))
    : [];

  await runInTx(sql, async (tx) => {
    // 1. MANDATORY ORDERING INVARIANT: ALWAYS call ingestPinsBatch BEFORE workspace_newborn_pins!
    await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });

    // 2. Upsert lean 30-column workspace overlay in deterministic (workspace_id, pin_id) lock order
    await tx`
      INSERT INTO workspace_newborn_pins (
        workspace_id, pin_id, stage, qualified, folder_id, source_keyword_id,
        first_run_id, last_run_id, first_surface, discovered_surfaces, seed_query,
        snowball_parent_pin_id, snowball_hop, discovery_board_name, discovery_board_url,
        golden_score, is_golden_pin, is_rookie_outlier, outlier_ratio,
        consecutive_qualifying_days, last_qualified_date, crossover_blueprint,
        promoted_destinations, watchlist_added_at, promoted_at, last_polled_at,
        first_seen_at, last_seen_at, updated_at, metadata
      )
      SELECT
        u.workspace_id, u.pin_id, u.stage, u.qualified, u.folder_id, u.source_keyword_id,
        u.first_run_id, u.last_run_id, u.first_surface, COALESCE(u.discovered_surfaces, '[]'::jsonb), u.seed_query,
        u.snowball_parent_pin_id, u.snowball_hop, u.discovery_board_name, u.discovery_board_url,
        u.golden_score, u.is_golden_pin, u.is_rookie_outlier, u.outlier_ratio,
        u.consecutive_qualifying_days, NULLIF(u.last_qualified_date, '')::date,
        COALESCE(u.crossover_blueprint, '{}'::jsonb), COALESCE(u.promoted_destinations, '[]'::jsonb),
        NULLIF(u.watchlist_added_at, '')::timestamptz, NULLIF(u.promoted_at, '')::timestamptz,
        NULLIF(u.last_polled_at, '')::timestamptz, NOW(), NOW(), NOW(), COALESCE(u.metadata, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(tx, wnpRecords)}) AS u(
        workspace_id int, pin_id text, stage text, qualified boolean, folder_id int, source_keyword_id int,
        first_run_id bigint, last_run_id bigint, first_surface text, discovered_surfaces jsonb, seed_query text,
        snowball_parent_pin_id text, snowball_hop int, discovery_board_name text, discovery_board_url text,
        golden_score double precision, is_golden_pin boolean, is_rookie_outlier boolean, outlier_ratio double precision,
        consecutive_qualifying_days int, last_qualified_date text, crossover_blueprint jsonb,
        promoted_destinations jsonb, watchlist_added_at text, promoted_at text, last_polled_at text, metadata jsonb
      )
      ORDER BY u.workspace_id ASC, u.pin_id ASC
      ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
        stage = CASE WHEN workspace_newborn_pins.stage IN ('promoted', 'discarded') THEN workspace_newborn_pins.stage ELSE EXCLUDED.stage END,
        qualified = EXCLUDED.qualified,
        folder_id = COALESCE(EXCLUDED.folder_id, workspace_newborn_pins.folder_id),
        source_keyword_id = COALESCE(EXCLUDED.source_keyword_id, workspace_newborn_pins.source_keyword_id),
        first_run_id = COALESCE(workspace_newborn_pins.first_run_id, EXCLUDED.first_run_id),
        last_run_id = COALESCE(EXCLUDED.last_run_id, workspace_newborn_pins.last_run_id),
        discovered_surfaces = COALESCE((
          SELECT jsonb_agg(DISTINCT elem) FROM (
            SELECT jsonb_array_elements(COALESCE(workspace_newborn_pins.discovered_surfaces, '[]'::jsonb)) AS elem
            UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.discovered_surfaces, '[]'::jsonb)) AS elem
          ) ms WHERE elem #>> '{}' <> 'pin_resource'
        ), '[]'::jsonb),
        seed_query = COALESCE(EXCLUDED.seed_query, workspace_newborn_pins.seed_query),
        snowball_parent_pin_id = COALESCE(workspace_newborn_pins.snowball_parent_pin_id, EXCLUDED.snowball_parent_pin_id),
        discovery_board_name = COALESCE(workspace_newborn_pins.discovery_board_name, EXCLUDED.discovery_board_name),
        discovery_board_url = COALESCE(workspace_newborn_pins.discovery_board_url, EXCLUDED.discovery_board_url),
        golden_score = EXCLUDED.golden_score,
        is_golden_pin = EXCLUDED.is_golden_pin,
        is_rookie_outlier = EXCLUDED.is_rookie_outlier,
        outlier_ratio = COALESCE(EXCLUDED.outlier_ratio, workspace_newborn_pins.outlier_ratio),
        crossover_blueprint = CASE WHEN EXCLUDED.crossover_blueprint <> '{}'::jsonb THEN EXCLUDED.crossover_blueprint ELSE workspace_newborn_pins.crossover_blueprint END,
        consecutive_qualifying_days = CASE WHEN EXCLUDED.qualified = TRUE THEN GREATEST(workspace_newborn_pins.consecutive_qualifying_days, EXCLUDED.consecutive_qualifying_days) ELSE 0 END,
        last_qualified_date = COALESCE(EXCLUDED.last_qualified_date, workspace_newborn_pins.last_qualified_date),
        watchlist_added_at = COALESCE(workspace_newborn_pins.watchlist_added_at, EXCLUDED.watchlist_added_at),
        last_polled_at = COALESCE(EXCLUDED.last_polled_at, workspace_newborn_pins.last_polled_at),
        metadata = jsonb_set(
          COALESCE(workspace_newborn_pins.metadata, '{}'::jsonb) || jsonb_strip_nulls(COALESCE(EXCLUDED.metadata, '{}'::jsonb)),
          '{root_age_verified}',
          to_jsonb(COALESCE((workspace_newborn_pins.metadata->>'root_age_verified')::boolean, false) OR COALESCE((EXCLUDED.metadata->>'root_age_verified')::boolean, false)),
          true
        ),
        last_seen_at = NOW(),
        updated_at = NOW();
    `;

    // 3. Upsert run-scoped junction table AFTER workspace_newborn_pins
    if (runCandidatesRecords.length > 0) {
      await tx`
        INSERT INTO newborn_run_candidates (
          workspace_id, run_id, pin_id, seed_query, matched_queries, surface, surfaces, qualified_in_run, golden_score_in_run, created_at
        )
        SELECT
          r.workspace_id, r.run_id, r.pin_id, r.seed_query, COALESCE(r.matched_queries, '[]'::jsonb),
          r.surface, COALESCE(r.surfaces, jsonb_build_array(r.surface)), r.qualified_in_run, r.golden_score_in_run, NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, runCandidatesRecords)}) AS r(
          workspace_id int, run_id bigint, pin_id text, seed_query text, matched_queries jsonb,
          surface text, surfaces jsonb, qualified_in_run boolean, golden_score_in_run double precision
        )
        ORDER BY r.workspace_id ASC, r.pin_id ASC
        ON CONFLICT (run_id, pin_id) DO UPDATE SET
          seed_query = COALESCE(EXCLUDED.seed_query, newborn_run_candidates.seed_query),
          matched_queries = COALESCE((
            SELECT jsonb_agg(DISTINCT elem) FROM (
              SELECT jsonb_array_elements(COALESCE(newborn_run_candidates.matched_queries, '[]'::jsonb)) AS elem
              UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.matched_queries, '[]'::jsonb)) AS elem
            ) mq
          ), '[]'::jsonb),
          surfaces = COALESCE((
            SELECT jsonb_agg(DISTINCT elem) FROM (
              SELECT jsonb_array_elements(COALESCE(newborn_run_candidates.surfaces, '[]'::jsonb)) AS elem
              UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.surfaces, '[]'::jsonb)) AS elem
            ) mrs WHERE elem #>> '{}' <> 'pin_resource'
          ), '[]'::jsonb),
          surface = CASE
            WHEN newborn_run_candidates.surface IS NOT NULL AND newborn_run_candidates.surface <> ''
              AND newborn_run_candidates.surface <> 'related_pin_snowball' AND newborn_run_candidates.surface <> 'pin_resource'
            THEN newborn_run_candidates.surface
            ELSE COALESCE(NULLIF(EXCLUDED.surface, ''), newborn_run_candidates.surface)
          END,
          qualified_in_run = (newborn_run_candidates.qualified_in_run OR EXCLUDED.qualified_in_run),
          golden_score_in_run = GREATEST(COALESCE(newborn_run_candidates.golden_score_in_run, 0), COALESCE(EXCLUDED.golden_score_in_run, 0));
      `;
    }
  });

  if (enrichedRows.length > 0) {
    invalidateWorkspaceCaches(wid, {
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
