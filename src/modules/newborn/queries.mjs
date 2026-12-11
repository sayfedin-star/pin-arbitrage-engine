/**
 * src/modules/newborn/queries.mjs
 *
 * Read/Query & Staging Management Facade for `/newborn` Studio (`< 500 LOC`).
 * Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins` (zero rookie subsystem).
 */

import {
  SURFACES_CATALOG,
  OFFICIAL_L1_INTERESTS,
  getNewbornSettings,
  evaluateAutomationSchedule,
  getNewbornCookieStatus
} from './settings.mjs';
import { computeNextNewbornRehuntAt } from './settings-schedule.mjs';
import { buildNewbornCrossoverMatrix } from './intelligence.mjs';
import {
  assertFolderInWorkspace,
  buildRelatedPinsStatus,
  getWorkspaceSettingsBundle
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { buildNotDismissedInFolderSql } from './provenance-sql-helpers.mjs';
import {
  sanitizeNewbornRunRow,
  assertRunInWorkspace,
  listNewbornRuns,
  deleteNewbornRun,
  deleteNewbornRunsBulk,
  clearFailedAndEmptyNewbornRuns
} from './queries-runs.mjs';

export {
  sanitizeNewbornRunRow,
  assertRunInWorkspace,
  listNewbornRuns,
  deleteNewbornRun,
  deleteNewbornRunsBulk,
  clearFailedAndEmptyNewbornRuns
};

export {
  listNewbornCandidates,
  listNewbornDailyCatch,
  updateNewbornCandidateStage,
  deleteNewbornCandidate
} from './queries-candidates.mjs';

/**
 * Single-pass Executive Overview for `/api/newborn/overview`.
 */
export async function getNewbornOverview(sql, env = {}, { workspaceId = 1, folderId = null, includeHighlights = false } = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const fid = parseStrictPositiveInt(folderId);
  if (fid !== null) await assertFolderInWorkspace(sql, fid, wid);

  const fetchRecentRuns = () => sql`
    SELECT id, run_type, status, execution_mode, progress_stage, progress_detail, progress_pct, error_message,
           workspace_id, folder_id, cluster_id, seed_queries, surfaces_used, cookie_mode,
           candidates_discovered, candidates_qualified,
           golden_pins_count, auto_watchlisted_count, auto_promoted_count,
           snowball_hops_executed, shards_total, shards_completed, shards_failed,
           github_run_id, github_run_url, cancel_requested_at,
           telemetry, started_at, completed_at
    FROM newborn_runs
    WHERE workspace_id = ${wid}
      AND (${fid}::int IS NULL OR folder_id = ${fid})
    ORDER BY started_at DESC
    LIMIT 12;
  `;

  const notDismissedFolderSql = fid !== null ? buildNotDismissedInFolderSql(sql, fid, 'wnp') : sql`TRUE`;
  const notDismissedAnchorSql = fid !== null ? buildNotDismissedInFolderSql(sql, fid, 'wnp_a') : sql`TRUE`;

  const statsPromise = fid !== null
    ? sql`
        SELECT
          COUNT(*)::int AS total_candidates,
          COUNT(*) FILTER (WHERE wnp.stage = 'discovered')::int AS discovered_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'watchlist')::int AS watchlist_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'promoted')::int AS promoted_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'discarded')::int AS discarded_count,
          COUNT(*) FILTER (WHERE wnp.is_golden_pin = TRUE AND wnp.stage <> 'discarded')::int AS golden_pins_count,
          COUNT(*) FILTER (WHERE ump.is_linkless = TRUE AND wnp.stage <> 'discarded')::int AS linkless_vacuum_count,
          COUNT(*) FILTER (WHERE wnp.is_rookie_outlier = TRUE AND wnp.stage <> 'discarded')::int AS rookie_outliers_count,
          COUNT(*) FILTER (WHERE wnp.stage <> 'discarded' AND (wnp.first_surface = 'serp_dual_capture' OR wnp.discovered_surfaces ? 'serp_dual_capture'))::int AS daily_catch_count,
          COALESCE(ROUND(AVG(wnp.golden_score) FILTER (WHERE wnp.stage <> 'discarded')::numeric, 2), 0)::double precision AS avg_golden_score,
          (
            SELECT COUNT(*)::int FROM (
              SELECT wnp_a.pin_id FROM workspace_newborn_pins wnp_a
              WHERE wnp_a.workspace_id = ${wid} AND wnp_a.folder_id = ${fid} AND wnp_a.stage <> 'discarded' AND ${notDismissedAnchorSql}
              UNION
              SELECT ctp.pin_id FROM campaign_tracked_pins ctp
              WHERE ctp.workspace_id = ${wid} AND ctp.folder_id = ${fid} AND ctp.source_type = 'newborn' AND ctp.is_active = TRUE
            ) active_tracked
          ) AS active_daily_anchors_count
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE wnp.workspace_id = ${wid}
          AND wnp.folder_id = ${fid}
          AND ${notDismissedFolderSql};
      `
    : sql`
        SELECT
          COUNT(*)::int AS total_candidates,
          COUNT(*) FILTER (WHERE wnp.stage = 'discovered')::int AS discovered_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'watchlist')::int AS watchlist_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'promoted')::int AS promoted_count,
          COUNT(*) FILTER (WHERE wnp.stage = 'discarded')::int AS discarded_count,
          COUNT(*) FILTER (WHERE wnp.is_golden_pin = TRUE AND wnp.stage <> 'discarded')::int AS golden_pins_count,
          COUNT(*) FILTER (WHERE ump.is_linkless = TRUE AND wnp.stage <> 'discarded')::int AS linkless_vacuum_count,
          COUNT(*) FILTER (WHERE wnp.is_rookie_outlier = TRUE AND wnp.stage <> 'discarded')::int AS rookie_outliers_count,
          COUNT(*) FILTER (WHERE wnp.stage <> 'discarded' AND (wnp.first_surface = 'serp_dual_capture' OR wnp.discovered_surfaces ? 'serp_dual_capture'))::int AS daily_catch_count,
          COALESCE(ROUND(AVG(wnp.golden_score) FILTER (WHERE wnp.stage <> 'discarded')::numeric, 2), 0)::double precision AS avg_golden_score,
          (
            SELECT COUNT(*)::int FROM (
              SELECT wnp_a.pin_id FROM workspace_newborn_pins wnp_a
              WHERE wnp_a.workspace_id = ${wid} AND wnp_a.stage <> 'discarded'
              UNION
              SELECT ctp.pin_id FROM campaign_tracked_pins ctp
              WHERE ctp.workspace_id = ${wid} AND ctp.source_type = 'newborn' AND ctp.is_active = TRUE
              UNION
              SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww
              WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
            ) active_tracked
          ) AS active_daily_anchors_count
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE wnp.workspace_id = ${wid};
      `;

  const nextSchedulePromise = sql`
    SELECT MIN(newborn_next_hunt_at) AS next_rehunt_at
    FROM keyword_folders
    WHERE workspace_id = ${wid}
      AND newborn_crawl_enabled = TRUE
      AND newborn_next_hunt_at IS NOT NULL
      AND (${fid}::int IS NULL OR id = ${fid});
  `;

  const topCandidatesPromise = includeHighlights
    ? sql`
        SELECT wnp.pin_id, ump.title, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
               wnp.is_golden_pin, ump.is_linkless, wnp.golden_score,
               ump.repin_count, ump.save_count, ump.daily_repin_velocity AS repin_per_day, ump.visual_annotations
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE wnp.workspace_id = ${wid}
          AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})
          AND ${notDismissedFolderSql}
          AND wnp.stage IN ('discovered', 'watchlist', 'promoted')
        ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC, wnp.first_seen_at DESC
        LIMIT 100;
      `
    : Promise.resolve([]);

  const [bundle, statsRows, recentRuns, topCandidates, nextSchedRows] = await Promise.all([
    getWorkspaceSettingsBundle(sql, wid, { includeNewborn: true, includeCookieEnc: true, env }),
    statsPromise,
    includeHighlights ? fetchRecentRuns() : Promise.resolve([]),
    topCandidatesPromise,
    nextSchedulePromise.catch(() => [])
  ]);
  const wsSettings = bundle.wsSettings;
  const [settings, cookieStatus] = await Promise.all([
    getNewbornSettings(sql, { workspaceId: wid, preloadedRow: bundle.newbornSettings }),
    getNewbornCookieStatus(sql, env, { workspaceId: wid, resolvedCookie: bundle.resolvedCookie, wsSettings })
  ]);

  const counts = statsRows?.[0] || {};
  const schedule = evaluateAutomationSchedule(settings);
  const defaultNextRehuntAt = computeNextNewbornRehuntAt({
    cadenceDays: wsSettings?.default_newborn_cadence_days ?? 10
  });
  const realNextRehuntAt = nextSchedRows?.[0]?.next_rehunt_at
    ? new Date(nextSchedRows[0].next_rehunt_at).toISOString()
    : null;
  const crossoverHighlights = includeHighlights ? buildNewbornCrossoverMatrix(topCandidates || [], { limit: 10 }) : [];

  return {
    success: true,
    folder_id: fid,
    counts: {
      total_candidates: Number(counts.total_candidates || 0),
      discovered_count: Number(counts.discovered_count || 0),
      watchlist_count: Number(counts.watchlist_count || 0),
      promoted_count: Number(counts.promoted_count || 0),
      discarded_count: Number(counts.discarded_count || 0),
      golden_pins_count: Number(counts.golden_pins_count || 0),
      linkless_vacuum_count: Number(counts.linkless_vacuum_count || 0),
      rookie_outliers_count: Number(counts.rookie_outliers_count || 0),
      daily_catch_count: Number(counts.daily_catch_count || 0),
      avg_golden_score: Number(counts.avg_golden_score || 0),
      active_daily_anchors_count: Number(counts.active_daily_anchors_count || 0)
    },
    cookie_status: cookieStatus,
    automation_schedule: {
      ...schedule,
      next_rehunt_at: realNextRehuntAt,
      default_next_rehunt_at: defaultNextRehuntAt
    },
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules),
    surfaces_catalog: SURFACES_CATALOG,
    l1_interests_catalog: OFFICIAL_L1_INTERESTS,
    crossover_highlights: crossoverHighlights,
    recent_runs: (recentRuns || []).map(sanitizeNewbornRunRow)
  };
}
