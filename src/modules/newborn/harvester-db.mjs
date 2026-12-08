/**
 * src/modules/newborn/harvester-db.mjs
 *
 * Harvester DB Persistence & Workspace Target Synchronization (`< 500 LOC`).
 * Enforces:
 * - `upsertStagedCandidatesBatch` ALWAYS invokes `ingestPinsBatch` BEFORE upserting
 *   `workspace_newborn_pins` and BEFORE `newborn_run_candidates`.
 * - Computes `outlier_ratio = saves / GREATEST(follower_count, 50)` from Pidgets `pinner.{follower_count, pin_count}`.
 * - Persists strictly into canonical `universal_master_pins`, `workspace_newborn_pins`, and `newborn_run_candidates`.
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { normalizeCandidateForMasterIngest } from '../keywords/campaign-enrollment.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  EXTRACTION_TARGET_BOUNDS,
  normalizeRelatedPinEngineMode,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { formatPinterestBoardUrl } from './surface-normalizers.mjs';

export {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-prehydrate.mjs';

function toIsoDateUtc(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function computeNextConsecutiveDays(prevDays, prevDateVal, todayDateStr, qualified) {
  if (!qualified) {
    return { consecutive_qualifying_days: 0, last_qualified_date: prevDateVal ? String(prevDateVal).slice(0, 10) : null };
  }
  const prevStr = prevDateVal
    ? (prevDateVal instanceof Date ? prevDateVal.toISOString().slice(0, 10) : String(prevDateVal).slice(0, 10))
    : null;
  if (prevStr === todayDateStr) {
    return { consecutive_qualifying_days: Math.max(1, Number(prevDays || 0)), last_qualified_date: todayDateStr };
  }
  if (prevStr) {
    const diffDays = Math.round((Date.parse(`${todayDateStr}T00:00:00Z`) - Date.parse(`${prevStr}T00:00:00Z`)) / 86_400_000);
    if (diffDays === 1) {
      return { consecutive_qualifying_days: Math.max(0, Number(prevDays || 0)) + 1, last_qualified_date: todayDateStr };
    }
  }
  return { consecutive_qualifying_days: 1, last_qualified_date: todayDateStr };
}

function resolveCandidateOutlierRatio(c) {
  if (c.outlier_ratio !== null && c.outlier_ratio !== undefined && Number.isFinite(Number(c.outlier_ratio))) {
    return Math.round(Number(c.outlier_ratio) * 100) / 100;
  }
  const savesVal = c.save_count != null ? Number(c.save_count) : (c.repin_count != null ? Number(c.repin_count) : null);
  const followersVal = c.effective_creator_followers ?? c.pinner_followers ?? c.origin_creator_followers ?? null;
  if (savesVal === null || !Number.isFinite(savesVal) || followersVal === null || !Number.isFinite(Number(followersVal))) {
    return null;
  }
  return Math.round((savesVal / Math.max(50, Number(followersVal))) * 100) / 100;
}

/**
 * Maps `workspace_settings.extraction_targets` onto normalized Newborn `settings.discovery.surfaces`
 * while keeping `related_pin_snowball.enabled` and `snowball.enabled` synchronized (zero deadlock).
 */
export function applyWorkspaceExtractionTargetsToSettings(settings, workspaceSettings = null, explicitOverrides = null, { hasCustomProfile = false } = {}) {
  if (!settings || typeof settings !== 'object' || !workspaceSettings || typeof workspaceSettings !== 'object') return settings;

  const clamp = (val, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : null;
  };

  const qual = settings?.qualification;
  const ovQual = explicitOverrides?.qualification || {};
  if (qual && typeof qual === 'object' && !hasCustomProfile) {
    const maxAge = ovQual.max_age_days === undefined && ovQual.max_pin_age_days === undefined ? clamp(workspaceSettings.max_pin_age_days, 1, 3650) : null;
    const minRp = ovQual.min_repin_count === undefined ? clamp(workspaceSettings.min_repin_count, 0, 1000000) : null;
    const minSv = ovQual.min_save_count === undefined ? clamp(workspaceSettings.min_save_count, 0, 1000000) : null;
    if (maxAge !== null) qual.max_age_days = maxAge;
    if (minRp !== null) qual.min_repin_count = minRp;
    if (minSv !== null) qual.min_save_count = minSv;
  }

  if (settings.discovery && typeof settings.discovery === 'object' && !hasCustomProfile) {
    if (explicitOverrides?.discovery?.guest_only_discovery === undefined && typeof workspaceSettings.guest_only_discovery === 'boolean') {
      settings.discovery.guest_only_discovery = workspaceSettings.guest_only_discovery;
    }
    if (explicitOverrides?.discovery?.related_engine_mode === undefined && explicitOverrides?.discovery?.engine_mode === undefined && workspaceSettings.pin_graph_rules?.engine_mode) {
      settings.discovery.related_engine_mode = normalizeRelatedPinEngineMode(workspaceSettings.pin_graph_rules.engine_mode);
    }
  }

  const targets = workspaceSettings?.extraction_targets;
  const surfaces = settings?.discovery?.surfaces;
  if (!targets || typeof targets !== 'object' || !surfaces || typeof surfaces !== 'object' || hasCustomProfile) return settings;

  const ovSurfaces = explicitOverrides?.discovery?.surfaces || {};
  const ovEnabledList = Array.isArray(explicitOverrides?.discovery?.enabled_surfaces) ? new Set(explicitOverrides.discovery.enabled_surfaces) : null;
  const asOvObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (v && typeof v === 'object' ? v : null));
  const hasExplicitBool = (c, a) => typeof c?.enabled === 'boolean' || typeof a?.enabled === 'boolean';
  const hasExplicitProp = (c, a, prop) => c?.[prop] !== undefined || a?.[prop] !== undefined;

  const syncSimple = (surfaceKey, targetKey, aliasKey, bounds) => {
    const t = targets[targetKey];
    const s = surfaces[surfaceKey];
    if (!t || typeof t !== 'object' || !s) return;
    const cOv = asOvObj(ovSurfaces[surfaceKey]);
    const aOv = aliasKey ? asOvObj(ovSurfaces[aliasKey]) : null;
    if (typeof t.enabled === 'boolean' && !ovEnabledList && !hasExplicitBool(cOv, aOv)) s.enabled = t.enabled;
    const tp = clamp(t.target_pins, bounds.min, bounds.max);
    if (tp !== null && !hasExplicitProp(cOv, aOv, 'target_pins')) s.target_pins = tp;
  };

  syncSimple('pin_serp_capsules', 'search', 'search', EXTRACTION_TARGET_BOUNDS.search);
  syncSimple('ideas_feeds', 'idea_page', 'idea_page', EXTRACTION_TARGET_BOUNDS.idea_page);
  syncSimple('home_feed', 'home_feed', null, EXTRACTION_TARGET_BOUNDS.home_feed);

  if (targets.boards && typeof targets.boards === 'object') {
    const maxB = clamp(targets.boards.max_boards, EXTRACTION_TARGET_BOUNDS.boards_max_boards.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards.max);
    const perB = clamp(targets.boards.target_pins_per_board, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
    const boardsAliasOv = asOvObj(ovSurfaces.boards);
    for (const key of ['fresh_boards', 'board_more_ideas']) {
      if (!surfaces[key]) continue;
      const cOv = asOvObj(ovSurfaces[key]);
      if (typeof targets.boards.enabled === 'boolean' && !ovEnabledList && !hasExplicitBool(cOv, boardsAliasOv)) surfaces[key].enabled = targets.boards.enabled;
      if (perB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'target_pins_per_board')) surfaces[key].target_pins_per_board = perB;
      if (key === 'fresh_boards' && maxB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'max_boards_to_expand') && !hasExplicitProp(cOv, boardsAliasOv, 'max_boards')) {
        surfaces[key].max_boards_to_expand = maxB;
      }
    }
    const bfOv = asOvObj(ovSurfaces.board_feed);
    if (surfaces.board_feed && perB !== null && !hasExplicitProp(bfOv, boardsAliasOv, 'target_pins_per_board')) {
      surfaces.board_feed.target_pins_per_board = perB;
    }
  }

  if (targets.related_pins && typeof targets.related_pins === 'object' && surfaces.related_pin_snowball) {
    const cOv = asOvObj(ovSurfaces.related_pin_snowball);
    const aOv = asOvObj(ovSurfaces.related_pins);
    // [F-48] Manual-Only Related Pins: never auto-enable snowball from workspace defaults during general runs.
    if (!hasExplicitBool(cOv, aOv) && explicitOverrides?.discovery?.snowball?.enabled === undefined) {
      surfaces.related_pin_snowball.enabled = false;
      if (settings.discovery?.snowball) {
        settings.discovery.snowball.enabled = false;
        settings.discovery.snowball.max_hops = 0;
      }
    }
    const tp = clamp(targets.related_pins.target_pins, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max);
    if (tp !== null && !hasExplicitProp(cOv, aOv, 'target_pins')) surfaces.related_pin_snowball.target_pins = tp;
  }

  return settings;
}

/**
 * Atomically ingests canonical pins into `universal_master_pins` + `pins_daily_metrics` FIRST
 * via `ingestPinsBatch`, then upserts the 31-column workspace overlay into `workspace_newborn_pins`,
 * and finally upserts `newborn_run_candidates`.
 */
export async function upsertStagedCandidatesBatch(
  sql,
  candidates = [],
  { runId = null, folderId = null, sourceKeywordId = null, workspaceId = DEFAULT_WORKSPACE_ID, nowMs = Date.now(), isWatchlistPoll = false } = {}
) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) {
    return { upserted: 0, rows: [] };
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const todayDate = toIsoDateUtc(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const numericRunId = runId != null && Number(runId) > 0 ? Number(runId) : null;
  const numericFolderId = folderId != null && Number(folderId) > 0 ? Number(folderId) : null;
  const numericSourceKwId = sourceKeywordId != null && Number(sourceKeywordId) > 0 ? Number(sourceKeywordId) : null;

  const dedupMap = new Map();
  for (const c of candidates) {
    const pid = String(c?.pin_id || '').trim();
    if (pid) dedupMap.set(pid, c);
  }
  const pinIds = Array.from(dedupMap.keys()).sort((a, b) => a.localeCompare(b));
  if (pinIds.length === 0) return { upserted: 0, rows: [] };

  const existingRows = await sql`
    SELECT
      wnp.pin_id, wnp.stage, wnp.discovered_surfaces, wnp.consecutive_qualifying_days,
      wnp.last_qualified_date, wnp.watchlist_added_at, wnp.promoted_at, wnp.promoted_destinations,
      ump.repin_count, ump.save_count
    FROM workspace_newborn_pins wnp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${wid}
      AND wnp.pin_id = ANY(${pinIds}::text[]);
  `;
  const existingMap = new Map((existingRows || []).map((r) => [String(r.pin_id), r]));

  const wnpRecords = [];
  const masterBatch = [];
  const enrichedRows = [];
  let discardedSkippedCount = 0;
  let netNewCount = 0;

  for (const pid of pinIds) {
    const c = dedupMap.get(pid);
    const prev = existingMap.get(pid) || null;
    // Permanent Dismiss Memory: never re-ingest or re-surface a dismissed pin in Newborn runs.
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
    const matchedQueries = Array.from(new Set([
      ...(Array.isArray(c.matched_queries) ? c.matched_queries : []),
      ...(c.seed_query ? [c.seed_query] : [])
    ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));

    const metadata = sanitizeForJsonb({
      disqualification_reasons: c.disqualification_reasons || [],
      qualified: c.qualified !== false,
      root_pin_id: c.root_pin_id || c.canonical_pin_id || pid,
      root_age_verified: Boolean(c.is_hydrated && c.root_age_verified === true),
      ...(c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at ? { deep_dna_checked_at: c.metadata?.deep_dna_checked_at || c.deep_dna_checked_at } : {}),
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
    if (isWatchlistPoll && c.was_live_scraped === true) {
      masterRecord.was_live_scraped = true;
    }
    masterRecord.metadata = sanitizeForJsonb({
      ...(masterRecord.metadata || {}),
      newborn_promoted: nextStage === 'promoted',
      newborn_staged: true,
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
      source_keyword_id: numericSourceKwId,
      first_run_id: numericRunId,
      last_run_id: numericRunId,
      first_surface: c.first_surface || 'pin_serp_capsules',
      discovered_surfaces: mergedSurfaces,
      seed_query: c.seed_query || null,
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

  return {
    upserted: enrichedRows.length,
    net_new_count: netNewCount,
    discarded_skipped_count: discardedSkippedCount,
    rows: enrichedRows
  };
}
